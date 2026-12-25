from __future__ import annotations

import argparse
import json
import logging
import os
import re
import shutil
import sys
import time
import uuid
from pathlib import Path

os.environ.setdefault("TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD", "1")

from audio_separator.separator import Separator
from fetcher import AudioFetcher
from pitch_analyzer import PitchAnalyzer, detect_app_low_prefix

BASE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BASE_DIR.parent
MODELS_DIR = BASE_DIR / "models"
TMP_DIR = BASE_DIR / "tmp"
INITIAL_SONGS_JS = PROJECT_ROOT / "data" / "initialSongs.js"

VOCALOID_HINTS = (
    "初音ミク", "miku", "vocaloid", "ボカロ", "gumi", "flower",
    "可不", "鏡音", "巡音", "重音テト", "テト", "kaito",
)


def detect_vocal_type(title: str, artist: str) -> str:
    text = f"{title} {artist}".lower()
    return "vocaloid" if any(k in text for k in VOCALOID_HINTS) else "human"


def separate_fast_cpu(wav_path: Path, job_id: str) -> Path:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    sep = Separator(
        log_level=logging.ERROR,
        model_file_dir=str(MODELS_DIR),
        output_dir=str(TMP_DIR),
        output_format="WAV",
        output_single_stem="Vocals",
        mdx_params={"hop_length": 2048, "segment_size": 256, "overlap": 0.25, "batch_size": 1},
    )
    sep.load_model(model_filename="Kim_Vocal_2.onnx")
    outputs = sep.separate(str(wav_path))
    resolved = []
    for item in outputs:
        p = Path(item)
        if not p.is_absolute() and not p.exists():
            p = TMP_DIR / p.name
        if p.exists():
            resolved.append(p)
    if not resolved:
        raise RuntimeError("ボーカル分離ファイルが生成されませんでした。")
    lead = next((p for p in resolved if "vocal" in p.name.lower() and "inst" not in p.name.lower()), resolved[0])
    target = TMP_DIR / f"lead_cpu_{job_id}.wav"
    shutil.move(str(lead), str(target))
    for p in resolved:
        if p != lead and p.exists():
            p.unlink(missing_ok=True)
    return target


def update_initial_songs_js(title: str, artist: str, low: str, high: str) -> str:
    content = INITIAL_SONGS_JS.read_text(encoding="utf-8")
    range_obj = json.dumps({"low": low, "high": high, "estimated": True}, ensure_ascii=False)

    # 既存曲のタイトル一致を探す
    esc_title = re.escape(json.dumps(title, ensure_ascii=False))
    pattern = re.compile(rf'(\{{\s*id:\s*"s-\d+",\s*title:\s*{esc_title},[^\n]*?\brange:\s*)(null|\{{[^}}]*\}})')
    if pattern.search(content):
        updated = pattern.sub(rf"\g<1>{range_obj}", content, count=1)
        INITIAL_SONGS_JS.write_text(updated, encoding="utf-8")
        return f"既存曲「{title}」の range を更新しました ({low} 〜 {high})"

    # 未登録曲なら末尾に新規追加
    ids = [int(m) for m in re.findall(r'id:\s*"s-(\d+)"', content)]
    next_id = max(ids, default=0) + 1
    new_entry = (
        f'      {{ id: "s-{next_id}", title: {json.dumps(title, ensure_ascii=False)}, '
        f'titleReading: {json.dumps(title, ensure_ascii=False)}, '
        f'artist: {json.dumps(artist, ensure_ascii=False)}, '
        f'keys: [{{"value": 0, "status": "guess", "memo": ""}}], '
        f'range: {range_obj}, memo: "", youtube: [] }}'
    )
    arr_end = re.search(r'(\n\s*\];\s*\n\s*export const KANJI_INDEX_MAP)', content)
    if not arr_end:
        raise RuntimeError("data/initialSongs.js の配列終端が見つかりませんでした。")
    insert_pos = arr_end.start()
    updated = content[:insert_pos] + ",\n" + new_entry + content[insert_pos:]
    INITIAL_SONGS_JS.write_text(updated, encoding="utf-8")
    return f"新規曲「{title}」(id=s-{next_id}) を追加しました ({low} 〜 {high})"


def main() -> int:
    parser = argparse.ArgumentParser(description="Windows CPU高速版 音域解析＆アプリ登録ツール")
    parser.add_argument("target", help="曲名 または YouTube URL")
    parser.add_argument("--title", default="", help="登録する曲名（URL指定時などに明示）")
    parser.add_argument("--artist", default="", help="アーティスト名")
    parser.add_argument("--save", action="store_true", help="解析結果を data/initialSongs.js に書き込む")
    parser.add_argument("--vocal-type", choices=["auto", "human", "vocaloid"], default="auto")
    args = parser.parse_args()

    t0 = time.perf_counter()
    job_id = uuid.uuid4().hex[:8]
    fetcher = AudioFetcher(tmp_dir=TMP_DIR)
    fetch_res = None
    lead_wav = None

    try:
        print(f"[1/3] 音源取得中: {args.target}", flush=True)
        fetch_res = fetcher.fetch(target=args.target, artist=args.artist, explicit_title=args.title)

        print("[2/3] CPU高速ボーカル分離中 (Kim_Vocal_2.onnx)...", flush=True)
        t_sep = time.perf_counter()
        lead_wav = separate_fast_cpu(fetch_res.wav_path, job_id)
        print(f"      分離完了 ({time.perf_counter() - t_sep:.1f}s)", flush=True)

        vtype = detect_vocal_type(fetch_res.title, fetch_res.artist) if args.vocal_type == "auto" else args.vocal_type
        print(f"[3/3] 音域解析中 (mode={vtype})...", flush=True)
        analyzer = PitchAnalyzer(low_prefix_style=detect_app_low_prefix(PROJECT_ROOT))
        res = analyzer.analyze(lead_wav, vocal_type=vtype)

        low = res.low.note_name if res.low else ""
        high = res.high.note_name if res.high else ""
        print("=" * 55)
        print(f"曲名      : {fetch_res.title} / {fetch_res.artist}")
        print(f"原曲音域  : {low or '?'} 〜 {high or '?'}")
        print(f"所要時間  : {time.perf_counter() - t0:.1f}s")

        if args.save and low and high:
            msg = update_initial_songs_js(fetch_res.title, fetch_res.artist, low, high)
            print(f"アプリ反映: {msg}")
        elif args.save:
            print("アプリ反映: 音域を特定できなかったためスキップしました。")
        else:
            print("アプリ反映: 未実行（--save を付けると initialSongs.js に反映されます）")
        print("=" * 55)
        return 0
    finally:
        if fetch_res and fetch_res.wav_path.exists():
            fetch_res.wav_path.unlink(missing_ok=True)
        if lead_wav and lead_wav.exists():
            lead_wav.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.exit(main())
