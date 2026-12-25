from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import time
import unicodedata
import uuid
from pathlib import Path
from typing import Any, Callable

BASE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BASE_DIR.parent
DEFAULT_INITIAL_SONGS_JS = PROJECT_ROOT / "data" / "initialSongs.js"
DEFAULT_SERVICE_ACCOUNT = BASE_DIR / "serviceAccountKey.json"

ANALYSIS_REQUESTS_COLLECTION = "analysis_requests"
APP_DATA_COLLECTION = "appData"
APP_DATA_DOCUMENT = "karaoke"
VALID_VOCAL_TYPES = ("auto", "human", "vocaloid")
ACTIVE_STATUSES = ("pending", "processing")
DEFAULT_POLL_INTERVAL_SEC = 20

logger = logging.getLogger("karaoke-analysis-worker")


def now_millis() -> int:
    return int(time.time() * 1000)


def normalize_title(value: Any) -> str:
    text = unicodedata.normalize("NFKC", str(value or "")).strip().lower()
    return re.sub(r"[\s\u3000]+", "", text)


def normalize_vocal_type(value: Any) -> str:
    normalized = str(value or "").strip().lower()
    return normalized if normalized in VALID_VOCAL_TYPES else "auto"


def normalize_request(doc_id: str, data: dict[str, Any] | None) -> dict[str, Any]:
    payload = data or {}
    created_at = _as_int(payload.get("createdAt"), now_millis())
    updated_at = _as_int(payload.get("updatedAt"), created_at)
    result_range = payload.get("resultRange")
    if isinstance(result_range, dict):
        result_range = {
            "low": result_range.get("low"),
            "high": result_range.get("high"),
        }
    else:
        result_range = None
    return {
        "id": str(payload.get("id") or doc_id),
        "songId": None if payload.get("songId") in (None, "") else str(payload.get("songId")),
        "title": str(payload.get("title") or "").strip(),
        "artist": str(payload.get("artist") or "").strip(),
        "vocalType": normalize_vocal_type(payload.get("vocalType")),
        "youtubeUrl": str(payload.get("youtubeUrl") or "").strip() or None,
        "source": "app" if payload.get("source") == "app" else "external",
        "status": str(payload.get("status") or "pending"),
        "resultRange": result_range,
        "error": None if payload.get("error") in (None, "") else str(payload.get("error")),
        "createdAt": created_at,
        "updatedAt": updated_at,
    }


def _as_int(value: Any, default: int) -> int:
    try:
        if value is None:
            return default
        if hasattr(value, "to_datetime"):
            return int(value.to_datetime().timestamp() * 1000)
        return int(value)
    except Exception:
        return default


def _hiragana_to_katakana(text: str) -> str:
    converted = []
    for ch in text:
        code = ord(ch)
        if 0x3041 <= code <= 0x3096:
            converted.append(chr(code + 0x60))
        else:
            converted.append(ch)
    return "".join(converted)


def generate_title_reading(title: str) -> str:
    """Best-effort title reading used when adding a new song automatically."""
    text = unicodedata.normalize("NFKC", str(title or "")).strip()
    if not text:
        return ""
    return _hiragana_to_katakana(text)


def _next_song_id(songs: list[dict[str, Any]]) -> str:
    numbers = []
    for song in songs:
        match = re.match(r"^s-(\d+)$", str(song.get("id") or ""))
        if match:
            numbers.append(int(match.group(1)))
    return f"s-{max(numbers, default=0) + 1}"


def build_new_song(
    song_id: str,
    title: str,
    artist: str,
    low: str,
    high: str,
    now: int | None = None,
) -> dict[str, Any]:
    timestamp = int(now if now is not None else now_millis())
    return {
        "id": song_id,
        "title": title,
        "titleReading": generate_title_reading(title),
        "artist": artist,
        "artistReading": "",
        "keys": [{"value": 0, "status": "guess", "memo": "", "octaveDown": False}],
        "range": {"low": low, "high": high, "falsetto": None, "estimated": True},
        "memo": "",
        "youtube": [],
        "wantToSing": False,
        "score": None,
        "isBaseline": False,
        "findKey": False,
        "createdAt": timestamp,
        "updatedAt": timestamp,
    }


def apply_song_range_to_list(
    songs: list[dict[str, Any]] | None,
    song_id: str | None,
    title: str,
    artist: str,
    low: str,
    high: str,
    now: int | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Apply an analysis result to the appData songs array without mutating input."""
    timestamp = int(now if now is not None else now_millis())
    updated_songs = [dict(song) for song in (songs or [])]
    target_index = None

    if song_id:
        for index, song in enumerate(updated_songs):
            if str(song.get("id") or "") == str(song_id):
                target_index = index
                break

    if target_index is None and title:
        target_key = normalize_title(title)
        artist_key = normalize_title(artist)
        title_matches = [
            (index, song)
            for index, song in enumerate(updated_songs)
            if normalize_title(song.get("title")) == target_key
        ]
        if len(title_matches) > 1 and artist_key:
            artist_matches = [
                (index, song)
                for index, song in title_matches
                if normalize_title(song.get("artist")) == artist_key
            ]
            if artist_matches:
                title_matches = artist_matches
        if title_matches:
            target_index = title_matches[0][0]

    if target_index is not None:
        song = updated_songs[target_index]
        existing_range = song.get("range")
        range_obj = dict(existing_range) if isinstance(existing_range, dict) else {}
        range_obj["low"] = low
        range_obj["high"] = high
        range_obj["estimated"] = True
        if "falsetto" not in range_obj:
            range_obj["falsetto"] = None
        song["range"] = range_obj
        song["updatedAt"] = timestamp
        if not str(song.get("artist") or "").strip() and artist:
            song["artist"] = artist
        if not str(song.get("titleReading") or "").strip():
            song["titleReading"] = generate_title_reading(str(song.get("title") or title))
        updated_songs[target_index] = song
        return updated_songs, {"mode": "updated", "song": song, "index": target_index}

    new_song = build_new_song(
        _next_song_id(updated_songs), title, artist, low, high, timestamp
    )
    updated_songs.append(new_song)
    return updated_songs, {
        "mode": "created",
        "song": new_song,
        "index": len(updated_songs) - 1,
    }


def update_local_initial_songs_js(
    title: str,
    artist: str,
    low: str,
    high: str,
    *,
    song_id: str | None = None,
    path: Path | str | None = None,
) -> str:
    """Update data/initialSongs.js locally (existing song by id/title or append new)."""
    target_path = Path(path or DEFAULT_INITIAL_SONGS_JS)
    content = target_path.read_text(encoding="utf-8")
    range_obj = json.dumps({"low": low, "high": high, "estimated": True}, ensure_ascii=False)

    if song_id:
        id_pattern = re.compile(
            rf'(\{{\s*id:\s*"{re.escape(str(song_id))}",[^\n]*?\brange:\s*)'
            r"(null|\{[^}]*\})"
        )
        if id_pattern.search(content):
            updated = id_pattern.sub(
                lambda m: f"{m.group(1)}{range_obj}", content, count=1
            )
            target_path.write_text(updated, encoding="utf-8")
            return f"既存曲「{title}」({song_id}) の range を更新しました ({low} 〜 {high})"

    esc_title = re.escape(json.dumps(title, ensure_ascii=False))
    pattern = re.compile(
        rf'(\{{\s*id:\s*"s-\d+",\s*title:\s*{esc_title},[^\n]*?\brange:\s*)'
        r"(null|\{[^}]*\})"
    )
    if pattern.search(content):
        updated = pattern.sub(
            lambda m: f"{m.group(1)}{range_obj}", content, count=1
        )
        target_path.write_text(updated, encoding="utf-8")
        return f"既存曲「{title}」の range を更新しました ({low} 〜 {high})"

    ids = [int(m) for m in re.findall(r'id:\s*"s-(\d+)"', content)]
    next_id = max(ids, default=0) + 1
    reading = generate_title_reading(title)
    new_entry = (
        f'      {{ id: "s-{next_id}", title: {json.dumps(title, ensure_ascii=False)}, '
        f"titleReading: {json.dumps(reading, ensure_ascii=False)}, "
        f"artist: {json.dumps(artist, ensure_ascii=False)}, "
        'artistReading: "", '
        'keys: [{"value": 0, "status": "guess", "memo": "", "octaveDown": false}], '
        f'range: {range_obj}, memo: "", youtube: [] }}'
    )
    arr_end = re.search(r"(\n\s*\];\s*\n\s*export const KANJI_INDEX_MAP)", content)
    if not arr_end:
        raise RuntimeError("data/initialSongs.js の配列終端が見つかりませんでした。")
    insert_pos = arr_end.start()
    updated = content[:insert_pos] + ",\n" + new_entry + content[insert_pos:]
    target_path.write_text(updated, encoding="utf-8")
    return f"新規曲「{title}」(id=s-{next_id}) を追加しました ({low} 〜 {high})"


class FirestoreAnalysisStore:
    """Firestore adapter for the analysis_requests queue and appData/karaoke songs."""

    def __init__(
        self,
        service_account_path: Path | str | None = None,
        project_id: str | None = None,
        db: Any = None,
    ) -> None:
        self._db = db if db is not None else self._init_db(service_account_path, project_id)

    @staticmethod
    def _init_db(service_account_path: Path | str | None, project_id: str | None) -> Any:
        try:
            import firebase_admin
            from firebase_admin import credentials, firestore
        except ImportError as exc:
            raise RuntimeError(
                "firebase-admin がインストールされていません。"
                "analyzer/requirements.txt をインストールしてください。"
            ) from exc

        project = project_id or os.environ.get("FIREBASE_PROJECT_ID") or None
        if not firebase_admin._apps:
            cred = None
            key_path = Path(
                service_account_path
                or os.environ.get("FIREBASE_SERVICE_ACCOUNT")
                or DEFAULT_SERVICE_ACCOUNT
            )
            if key_path.exists():
                cred = credentials.Certificate(str(key_path))
            elif os.environ.get("FIREBASE_SERVICE_ACCOUNT_JSON"):
                try:
                    info = json.loads(os.environ["FIREBASE_SERVICE_ACCOUNT_JSON"])
                except json.JSONDecodeError as exc:
                    raise RuntimeError("FIREBASE_SERVICE_ACCOUNT_JSON が不正なJSONです。") from exc
                cred = credentials.Certificate(info)
            elif os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"):
                cred = credentials.ApplicationDefault()
            else:
                raise FileNotFoundError(
                    f"Firebase サービスアカウント鍵が見つかりません: {key_path}\n"
                    "analyzer/serviceAccountKey.json を配置するか、"
                    "FIREBASE_SERVICE_ACCOUNT_JSON / GOOGLE_APPLICATION_CREDENTIALS を設定してください。"
                )
            options = {"projectId": project} if project else None
            firebase_admin.initialize_app(cred, options)

        return firestore.client()

    @staticmethod
    def _firestore_module() -> Any:
        from firebase_admin import firestore

        return firestore

    def _requests_collection(self) -> Any:
        return self._db.collection(ANALYSIS_REQUESTS_COLLECTION)

    def _app_data_ref(self) -> Any:
        return self._db.collection(APP_DATA_COLLECTION).document(APP_DATA_DOCUMENT)

    def _query_pending(self) -> Any:
        col = self._requests_collection()
        try:
            from google.cloud.firestore_v1.base_query import FieldFilter

            return col.where(filter=FieldFilter("status", "==", "pending"))
        except Exception:
            return col.where("status", "==", "pending")

    def fetch_pending_requests(self, limit: int = 10) -> list[dict[str, Any]]:
        try:
            docs = list(self._query_pending().stream())
        except Exception as exc:
            logger.warning("pendingリクエスト取得に失敗したため全件走査します: %s", exc)
            docs = list(self._requests_collection().stream())
        requests = []
        for doc in docs:
            data = doc.to_dict() or {}
            if data.get("status") != "pending":
                continue
            requests.append(normalize_request(doc.id, data))
        requests.sort(key=lambda item: (item.get("createdAt") or 0, item["id"]))
        if limit and limit > 0:
            return requests[:limit]
        return requests

    def claim_request(self, request_id: str, now: int | None = None) -> dict[str, Any] | None:
        firestore = self._firestore_module()
        timestamp = int(now if now is not None else now_millis())
        col = self._requests_collection()
        claimed: dict[str, Any] = {}

        @firestore.transactional
        def _claim(transaction: Any) -> None:
            ref = col.document(request_id)
            snapshot = ref.get(transaction=transaction)
            if not getattr(snapshot, "exists", False):
                return
            data = snapshot.to_dict() or {}
            if data.get("status") != "pending":
                return
            transaction.update(
                ref,
                {
                    "status": "processing",
                    "error": None,
                    "updatedAt": timestamp,
                },
            )
            data = dict(data)
            data["status"] = "processing"
            data["updatedAt"] = timestamp
            claimed["request"] = normalize_request(request_id, data)

        _claim(self._db.transaction())
        return claimed.get("request")

    def complete_request(
        self, request_id: str, low: str, high: str, now: int | None = None
    ) -> None:
        timestamp = int(now if now is not None else now_millis())
        self._requests_collection().document(request_id).update(
            {
                "status": "completed",
                "resultRange": {"low": low, "high": high},
                "error": None,
                "updatedAt": timestamp,
            }
        )

    def fail_request(
        self, request_id: str, error: str, now: int | None = None
    ) -> None:
        timestamp = int(now if now is not None else now_millis())
        message = str(error or "unknown error")[:2000]
        self._requests_collection().document(request_id).update(
            {
                "status": "failed",
                "error": message,
                "updatedAt": timestamp,
            }
        )

    def apply_song_result(
        self,
        song_id: str | None,
        title: str,
        artist: str,
        low: str,
        high: str,
        now: int | None = None,
    ) -> dict[str, Any]:
        firestore = self._firestore_module()
        timestamp = int(now if now is not None else now_millis())
        doc_ref = self._app_data_ref()
        applied: dict[str, Any] = {}

        @firestore.transactional
        def _apply(transaction: Any) -> None:
            snapshot = doc_ref.get(transaction=transaction)
            data = snapshot.to_dict() if getattr(snapshot, "exists", False) else {}
            data = data or {}
            songs = data.get("songs") if isinstance(data.get("songs"), list) else []
            merged_songs, applied_result = apply_song_range_to_list(
                songs, song_id, title, artist, low, high, timestamp
            )
            transaction.set(
                doc_ref,
                {
                    "songs": merged_songs,
                    "deletedSongs": data.get("deletedSongs")
                    if isinstance(data.get("deletedSongs"), dict)
                    else {},
                    "updatedAt": timestamp,
                },
            )
            applied["result"] = applied_result

        _apply(self._db.transaction())
        return applied.get("result") or {}


def analyze_song_request(request: dict[str, Any]) -> tuple[str, str]:
    """Download, separate and analyze one request using add_song.py components."""
    if str(BASE_DIR) not in sys.path:
        sys.path.insert(0, str(BASE_DIR))

    import add_song
    from fetcher import AudioFetcher
    from pitch_analyzer import PitchAnalyzer, detect_app_low_prefix

    title = str(request.get("title") or "").strip()
    artist = str(request.get("artist") or "").strip()
    youtube_url = str(request.get("youtubeUrl") or "").strip()
    vocal_type = normalize_vocal_type(request.get("vocalType"))
    target = youtube_url or title
    if not target:
        raise RuntimeError("解析対象の曲名またはYouTube URLがありません。")

    job_id = uuid.uuid4().hex[:8]
    fetcher = AudioFetcher(tmp_dir=add_song.TMP_DIR)
    fetch_res = None
    lead_wav = None
    try:
        print(f"[worker] 音源取得中: {target}", flush=True)
        fetch_res = fetcher.fetch(
            target=target, artist=artist, explicit_title=title or ""
        )
        print("[worker] ボーカル分離中...", flush=True)
        lead_wav = add_song.separate_fast_cpu(fetch_res.wav_path, job_id)

        resolved_vocal_type = (
            add_song.detect_vocal_type(fetch_res.title, fetch_res.artist)
            if vocal_type == "auto"
            else vocal_type
        )
        print(f"[worker] 音域解析中 (mode={resolved_vocal_type})...", flush=True)
        analyzer = PitchAnalyzer(
            low_prefix_style=detect_app_low_prefix(PROJECT_ROOT)
        )
        res = analyzer.analyze(lead_wav, vocal_type=resolved_vocal_type)
        low = res.low.note_name if res.low else ""
        high = res.high.note_name if res.high else ""
        if not low or not high:
            raise RuntimeError("原曲音域を特定できませんでした。")
        return low, high
    finally:
        if fetch_res and Path(fetch_res.wav_path).exists():
            Path(fetch_res.wav_path).unlink(missing_ok=True)
        if lead_wav and Path(lead_wav).exists():
            Path(lead_wav).unlink(missing_ok=True)


class AnalysisWorker:
    def __init__(
        self,
        store: Any,
        analyzer: Callable[[dict[str, Any]], tuple[str, str]] | None = None,
        *,
        initial_songs_path: Path | str | None = None,
        update_local: bool = True,
    ) -> None:
        self.store = store
        self.analyzer = analyzer or analyze_song_request
        self.initial_songs_path = Path(initial_songs_path or DEFAULT_INITIAL_SONGS_JS)
        self.update_local = update_local

    def process_request(self, request: dict[str, Any]) -> dict[str, Any]:
        request_id = str(request.get("id") or "")
        if not request_id:
            return {"status": "skipped", "reason": "missing id"}
        claimed = self.store.claim_request(request_id)
        if not claimed:
            logger.info("リクエスト %s は既に処理中のためスキップします。", request_id)
            return {"status": "skipped", "id": request_id}

        try:
            low, high = self.analyzer(claimed)
            if not low or not high:
                raise RuntimeError("原曲音域を特定できませんでした。")
            applied = self.store.apply_song_result(
                claimed.get("songId"),
                claimed.get("title") or "",
                claimed.get("artist") or "",
                low,
                high,
            )
            if self.update_local:
                try:
                    message = update_local_initial_songs_js(
                        claimed.get("title") or "",
                        claimed.get("artist") or "",
                        low,
                        high,
                        song_id=(applied.get("song") or {}).get("id"),
                        path=self.initial_songs_path,
                    )
                    logger.info("ローカル反映: %s", message)
                except Exception as local_exc:
                    logger.warning(
                        "ローカル initialSongs.js 更新をスキップしました: %s", local_exc
                    )
            self.store.complete_request(request_id, low, high)
            logger.info(
                "解析完了 id=%s title=%s range=%s〜%s",
                request_id,
                claimed.get("title"),
                low,
                high,
            )
            return {
                "status": "completed",
                "id": request_id,
                "low": low,
                "high": high,
                "applied": applied,
            }
        except Exception as exc:
            logger.exception("解析失敗 id=%s", request_id)
            try:
                self.store.fail_request(request_id, str(exc))
            except Exception as fail_exc:
                logger.error("失敗ステータス更新にも失敗しました: %s", fail_exc)
            return {"status": "failed", "id": request_id, "error": str(exc)}

    def run_once(self, limit: int = 10) -> list[dict[str, Any]]:
        """Consume all pending requests, then return."""
        results: list[dict[str, Any]] = []
        while True:
            pending = self.store.fetch_pending_requests(limit=limit)
            pending = [item for item in pending if item.get("status") == "pending"]
            if not pending:
                break
            progressed = False
            for request in pending:
                result = self.process_request(request)
                results.append(result)
                if result.get("status") != "skipped":
                    progressed = True
            if not progressed:
                break
        return results

    def run_forever(
        self, interval: int = DEFAULT_POLL_INTERVAL_SEC, limit: int = 10
    ) -> None:
        logger.info(
            "解析ワーカーを開始しました (poll=%ss, collection=%s)",
            interval,
            ANALYSIS_REQUESTS_COLLECTION,
        )
        try:
            while True:
                results = self.run_once(limit=limit)
                processed = [r for r in results if r.get("status") in ("completed", "failed")]
                if processed:
                    logger.info("処理件数: %s", len(processed))
                time.sleep(max(1, int(interval)))
        except KeyboardInterrupt:
            logger.info("解析ワーカーを停止しました。")
        finally:
            unsubscribe = getattr(self, "unsubscribe", None)
            if callable(unsubscribe):
                unsubscribe()


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Firebase analysis_requests を消化して原曲音域を解析・反映するワーカー"
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="未処理リクエストをすべて消化して終了する",
    )
    parser.add_argument(
        "--interval",
        type=int,
        default=int(os.environ.get("ANALYSIS_WORKER_INTERVAL", DEFAULT_POLL_INTERVAL_SEC)),
        help="常駐時のポーリング間隔秒 (default: 20)",
    )
    parser.add_argument("--limit", type=int, default=10, help="1回の取得件数")
    parser.add_argument(
        "--service-account",
        default=os.environ.get("FIREBASE_SERVICE_ACCOUNT") or None,
        help="Firebase サービスアカウントJSONパス",
    )
    parser.add_argument(
        "--project-id",
        default=os.environ.get("FIREBASE_PROJECT_ID") or None,
        help="Firebase プロジェクトID",
    )
    parser.add_argument(
        "--no-local-update",
        action="store_true",
        help="data/initialSongs.js のローカル更新を行わない",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s"
    )
    try:
        store = FirestoreAnalysisStore(
            service_account_path=args.service_account,
            project_id=args.project_id,
        )
        worker = AnalysisWorker(
            store=store,
            update_local=not args.no_local_update,
        )
        if args.once:
            results = worker.run_once(limit=args.limit)
            completed = sum(1 for item in results if item.get("status") == "completed")
            failed = sum(1 for item in results if item.get("status") == "failed")
            print(
                f"解析完了: {completed}件 / 失敗: {failed}件 / 合計: {len(results)}件",
                flush=True,
            )
            return 0
        worker.run_forever(interval=args.interval, limit=args.limit)
        return 0
    except Exception as exc:
        logger.error("%s", exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
