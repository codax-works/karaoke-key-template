from __future__ import annotations

import json
import logging
import re
import shutil
import subprocess
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yt_dlp

logger = logging.getLogger(__name__)


@dataclass
class FetchResult:
    wav_path: Path
    title: str
    artist: str
    source_url: str
    duration: float


class AudioFetcher:
    """yt-dlp + VocaDB API を用いた公式原曲取得・44.1kHz/16bit WAV 正規化モジュール"""

    EXCLUDE_SUBSTRINGS = [
        "歌ってみた",
        "謳ってみた",
        "うたってみた",
        "歌いました",
        "short ver",
        "short version",
        "ショート",
        "カバー",
        "セルフカバー",
        "self cover",
        "self-cover",
        "first take",
        "弾き語り",
        "アコースティック",
        "ニコカラ",
        "カラオケ",
        "off vocal",
        "offvocal",
        "弾いてみた",
        "夜好性",
        "メドレー",
        "オルゴール",
        "8bit",
        "合唱",
        "ピアノ",
        "楽譜",
        "アレンジ",
        "ソロ",
        "演奏",
        "弾いた",
        "ギター",
        "ベース",
        "ドラム",
        "バイオリン",
        "吹奏楽",
        "bgm",
        "piano",
        "solo",
        "arrange",
        "sheet",
        "midi",
        "synthesia",
        "mmd",
        "踊ってみた",
        "モーション",
        "振り付け",
        "アナザーボーカル",
        "another vocal",
        "セカイver",
        "プロセカ",
        "project sekai",
        "covered",
        "歌い手",
        "ボイストレーナー",
        "歌い方",
        "解説",
        "ハモリ",
        "harmony",
        "ガイド",
        "guide",
        "原曲歌手",
        "歌っちゃ王",
        "dam",
        "joysound",
        "karaoke",
        "ガイドメロディ",
        "メロディガイド",
        "練習用",
        "本人歌唱",
        "cover",
        "festival",
        "budokan",
        "武道館",
        "ライブ",
        "tour",
        "concert",
        "fes",
    ]
    EXCLUDE_WORD_PATTERN = re.compile(
        r"(?<![a-zA-Z])(cover|inst|instrumental|live|remix|karaoke|acoustic)(?![a-zA-Z])",
        re.IGNORECASE,
    )
    VOCALOID_KEYWORDS = ("初音ミク", "miku", "vocaloid", "ボカロ", "gumi", "flower", "可不", "鏡音", "巡音", "ia", "重音テト", "テト", "kaito", "one")

    MIN_DURATION_SEC = 90
    MAX_DURATION_SEC = 600

    def __init__(self, tmp_dir: Path, cookies_from_browser: str | None = None) -> None:
        self.tmp_dir = tmp_dir
        self.tmp_dir.mkdir(parents=True, exist_ok=True)
        self.cookies_from_browser = cookies_from_browser

    @staticmethod
    def is_url(text: str) -> bool:
        return text.startswith(("http://", "https://"))

    def _base_ydl_opts(self) -> dict[str, Any]:
        opts: dict[str, Any] = {
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "socket_timeout": 20,
            "remote_components": ["ejs:github"],
        }
        node_bin = shutil.which("node")
        if node_bin:
            opts["js_runtimes"] = {"node": {"path": node_bin}}
        if self.cookies_from_browser:
            opts["cookiesfrombrowser"] = (self.cookies_from_browser,)
        return opts

    def _lookup_vocadb_original_pvs(self, title: str, artist: str) -> list[dict[str, Any]]:
        """VocaDB Public API からボカロ原曲の公式 Original PV (YouTube / ニコニコ) を取得する"""
        params = urllib.parse.urlencode(
            {
                "query": title,
                "songTypes": "Original",
                "fields": "PVs,Artists",
                "lang": "Japanese",
                "maxResults": 5,
            }
        )
        url = f"https://vocadb.net/api/songs?{params}"
        req = urllib.request.Request(url, headers={"User-Agent": "KaraokeRangeAnalyzer/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            logger.warning("VocaDB API 参照スキップ (%s): %s", title, exc)
            return []

        items = data.get("items") or []
        artist_lower = artist.lower().strip()
        pvs_out: list[dict[str, Any]] = []

        for item in items:
            if item.get("name", "").lower() != title.lower() and title.lower() not in item.get("defaultName", "").lower():
                continue
            item_artists = " ".join(str(a.get("name", "")) for a in (item.get("artists") or [])).lower()
            if artist_lower and artist_lower not in item_artists and artist_lower not in str(item.get("artistString", "")).lower():
                continue

            for pv in item.get("pvs") or []:
                if pv.get("pvType") != "Original" or pv.get("disabled"):
                    continue
                service = pv.get("service", "")
                pv_url = pv.get("url", "")
                if service in ("Youtube", "NicoNicoDouga") and pv_url:
                    pvs_out.append(
                        {
                            "title": f"[VocaDB:{service}] {pv.get('name') or title}",
                            "webpage_url": pv_url,
                            "duration": float(pv.get("length") or item.get("lengthSeconds") or 0.0),
                            "artist": artist or item.get("artistString", ""),
                            "_priority": 0 if service == "Youtube" else 1,
                        }
                    )
            if pvs_out:
                break

        pvs_out.sort(key=lambda x: x["_priority"])
        return pvs_out

    def fetch(
        self,
        target: str,
        artist: str = "",
        explicit_title: str = "",
        search_hint: str = "",
    ) -> FetchResult:
        if self.is_url(target):
            source_url = target
            meta = self._extract_metadata(source_url)
            resolved_title = explicit_title or meta.get("track") or meta.get("title") or "unknown"
            resolved_artist = artist or meta.get("artist") or meta.get("uploader") or ""
            duration = float(meta.get("duration") or 0.0)
            wav_path = self._download_and_convert_wav(source_url)
            return FetchResult(
                wav_path=wav_path,
                title=resolved_title,
                artist=resolved_artist,
                source_url=source_url,
                duration=duration,
            )

        resolved_title = explicit_title or target
        resolved_artist = artist
        hint_lower = search_hint.lower().strip()

        candidates: list[dict[str, Any]] = []
        # ボカロ曲はまず VocaDB 公式 Original PV を最優先候補に追加
        if hint_lower and any(v in hint_lower for v in self.VOCALOID_KEYWORDS):
            candidates.extend(self._lookup_vocadb_original_pvs(resolved_title, resolved_artist))

        candidates.extend(self._search_candidates(resolved_title, resolved_artist, search_hint=search_hint))

        last_err: Exception | None = None
        seen_urls: set[str] = set()
        for idx, entry in enumerate(candidates[:7], start=1):
            source_url = entry.get("webpage_url") or entry.get("url") or ""
            if not source_url.startswith("http"):
                source_url = f"https://www.youtube.com/watch?v={entry.get('id')}"
            if source_url in seen_urls:
                continue
            seen_urls.add(source_url)

            duration = float(entry.get("duration") or 0.0)
            cand_artist = resolved_artist or entry.get("artist") or entry.get("uploader") or entry.get("channel") or ""
            try:
                print(f"  [Fetcher] 取得音源: {entry.get('title')} ({source_url})", flush=True)
                wav_path = self._download_and_convert_wav(source_url)
                return FetchResult(
                    wav_path=wav_path,
                    title=resolved_title,
                    artist=cand_artist,
                    source_url=source_url,
                    duration=duration,
                )
            except Exception as exc:
                last_err = exc
                logger.warning(
                    "候補動画 (%d/%d: %s) の取得に失敗、次候補へ切替: %s",
                    idx,
                    min(len(candidates), 7),
                    entry.get("title"),
                    exc,
                )

        raise RuntimeError(f"全候補動画のダウンロードに失敗しました ({resolved_title}): {last_err}")

    def _extract_metadata(self, url: str) -> dict[str, Any]:
        ydl_opts = self._base_ydl_opts()
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
            return info or {}

    def _search_candidates(self, title: str, artist: str, search_hint: str = "") -> list[dict[str, Any]]:
        if search_hint:
            queries = [
                f"ytsearch6:{title} {artist} {search_hint} Topic".strip(),
                f"ytsearch8:{title} {search_hint} {artist}".strip(),
                f"ytsearch8:{title} {search_hint}".strip(),
            ]
        else:
            queries = [
                f"ytsearch6:{title} {artist} Topic".strip(),
                f"ytsearch6:{title} {artist} 公式".strip(),
                f"ytsearch8:{title} {artist}".strip(),
            ]

        seen_ids: set[str] = set()
        scored_candidates: list[tuple[int, dict[str, Any]]] = []

        for query in queries:
            ydl_opts = {
                **self._base_ydl_opts(),
                "extract_flat": "in_playlist",
            }
            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(query, download=False)
            except Exception as exc:
                logger.warning("検索クエリ失敗 (%s): %s", query, exc)
                continue

            entries = [e for e in (info or {}).get("entries", []) if e]
            for rank_idx, entry in enumerate(entries):
                vid_id = str(entry.get("id") or entry.get("url") or "")
                if not vid_id or vid_id in seen_ids:
                    continue
                seen_ids.add(vid_id)

                score = self._score_candidate(
                    entry,
                    title=title,
                    artist=artist,
                    search_hint=search_hint,
                    rank_idx=rank_idx,
                )
                if score is not None:
                    scored_candidates.append((score, entry))

        if not scored_candidates:
            return []

        scored_candidates.sort(key=lambda x: x[0], reverse=True)
        best_score, best_entry = scored_candidates[0]
        logger.info("選択動画: %s (score=%d)", best_entry.get("title"), best_score)
        return [entry for _, entry in scored_candidates]

    def _score_candidate(
        self,
        entry: dict[str, Any],
        title: str,
        artist: str,
        search_hint: str,
        rank_idx: int,
    ) -> int | None:
        video_title = str(entry.get("title") or "")
        video_title_lower = video_title.lower()
        title_lower = title.lower()
        artist_lower = artist.lower().strip()
        hint_lower = search_hint.lower().strip()

        duration = entry.get("duration")
        if duration is None or not (self.MIN_DURATION_SEC <= float(duration) <= self.MAX_DURATION_SEC):
            return None

        title_for_excl = video_title_lower
        if hint_lower and any(k in hint_lower for k in ("self cover", "self-cover", "セルフカバー")):
            for allow_kw in ("self cover", "self-cover", "セルフカバー"):
                title_for_excl = title_for_excl.replace(allow_kw, "")

        for kw in self.EXCLUDE_SUBSTRINGS:
            kw_lower = kw.lower()
            if kw_lower not in title_lower and kw_lower in title_for_excl:
                return None

        word_match = self.EXCLUDE_WORD_PATTERN.search(title_for_excl)
        if word_match and word_match.group(1).lower() not in title_lower:
            return None

        channel = str(entry.get("channel") or entry.get("uploader") or "")
        channel_lower = channel.lower()
        combined_text = f"{video_title_lower} {channel_lower}"

        if hint_lower and any(v in hint_lower for v in self.VOCALOID_KEYWORDS):
            if not any(v in combined_text for v in self.VOCALOID_KEYWORDS):
                return None

        score = max(0, (5 - rank_idx) * 3)
        if title_lower in video_title_lower:
            score += 25
        if hint_lower and hint_lower in combined_text:
            score += 45

        if "- topic" in channel_lower:
            score += 55
        elif "official" in channel_lower or "公式" in channel_lower:
            score += 25

        if "official" in video_title_lower or "公式" in video_title_lower:
            score += 30
        if re.search(r"(?<![a-zA-Z])mv(?![a-zA-Z])|music\s*video", video_title_lower):
            score += 20
        if entry.get("channel_is_verified"):
            score += 15

        if artist_lower:
            if artist_lower in channel_lower:
                score += 35
            if artist_lower in video_title_lower:
                score += 25

        return score

    def _download_and_convert_wav(self, url: str) -> Path:
        uid = uuid.uuid4().hex[:10]
        dl_template = str(self.tmp_dir / f"dl_{uid}.%(ext)s")
        target_wav = self.tmp_dir / f"raw_{uid}.wav"

        # 2026年実測通過ラダー: mediaconnect -> ios_music -> android_vr -> web_safari
        attempt_configs: list[dict[str, Any]] = [
            {
                "format": "bestaudio/best",
                "extractor_args": {"youtube": {"player_client": ["mediaconnect"]}},
            },
            {
                "format": "bestaudio/best",
                "extractor_args": {"youtube": {"player_client": ["ios_music"]}},
            },
            {
                "format": "bestaudio/best",
                "extractor_args": {"youtube": {"player_client": ["android_vr"]}},
            },
            {
                "format": "bestaudio[ext=m4a]/bestaudio/best",
                "extractor_args": {"youtube": {"player_client": ["web_safari"]}},
            },
        ]

        downloaded_file: Path | None = None
        last_error: Exception | None = None

        for attempt_idx, extra_opts in enumerate(attempt_configs, start=1):
            ydl_opts: dict[str, Any] = {
                **self._base_ydl_opts(),
                "outtmpl": dl_template,
                "retries": 2,
                "fragment_retries": 2,
                **extra_opts,
            }
            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(url, download=True)
                    prepared = Path(ydl.prepare_filename(info))
                    if prepared.exists():
                        downloaded_file = prepared
                    else:
                        matches = list(self.tmp_dir.glob(f"dl_{uid}.*"))
                        if matches:
                            downloaded_file = matches[0]
                if downloaded_file and downloaded_file.exists():
                    break
            except Exception as exc:
                last_error = exc
                logger.warning("音源取得リトライ (%d/%d): %s", attempt_idx, len(attempt_configs), exc)
                for leftover in self.tmp_dir.glob(f"dl_{uid}.*"):
                    leftover.unlink(missing_ok=True)
                # 年齢制限はクライアント切替では解けないため即座に抜ける
                if "Sign in to confirm your age" in str(exc):
                    break

        if not downloaded_file or not downloaded_file.exists():
            raise RuntimeError(f"音源のダウンロードに失敗しました ({url}): {last_error}")

        try:
            cmd = [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(downloaded_file),
                "-vn",
                "-ar",
                "44100",
                "-ac",
                "2",
                "-c:a",
                "pcm_s16le",
                str(target_wav),
            ]
            subprocess.run(cmd, check=True)
        finally:
            downloaded_file.unlink(missing_ok=True)

        if not target_wav.exists():
            raise RuntimeError("FFmpeg による WAV 変換に失敗しました。")

        return target_wav
