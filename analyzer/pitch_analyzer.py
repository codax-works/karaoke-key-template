from __future__ import annotations

# 191曲チューニング版2（2026-12-22）: 191版（288/382）を基底とし、
# lead支持の無い高音候補の内側ステップゲートを追加した完成版（293/382）。
# 詳細は iteration_191_log2.md を参照。

import logging
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
os.environ.setdefault("TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD", "1")

import numpy as np
import pretty_midi
import soundfile as sf

logger = logging.getLogger(__name__)

BASE_DIR = Path(__file__).resolve().parent
SOME_REPO_DIR = BASE_DIR / "some_repo"
SOME_MODEL_DIR = BASE_DIR / "models" / "some"
RMVPE_MODEL_PATH = BASE_DIR / "models" / "rmvpe" / "rmvpe.pt"

NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]

OCTAVE_PREFIX_NUMBERED = {
    1: "low3",
    2: "low2",
    3: "low1",
    4: "mid1",
    5: "mid2",
    6: "hi",
    7: "hihi",
    8: "hihihi",
}

OCTAVE_PREFIX_CLASSIC = {
    **OCTAVE_PREFIX_NUMBERED,
    2: "lowlow",
    3: "low",
}


def detect_app_low_prefix(project_root: Path) -> str:
    index_html = project_root / "index.html"
    if index_html.exists():
        try:
            content = index_html.read_text(encoding="utf-8", errors="ignore")
            if "low1" in content or "low2" in content:
                return "numbered"
            if re.search(r'["\']low[A-G]', content):
                return "classic"
        except Exception:
            pass
    return "numbered"


def midi_to_karaoke_note(midi_note: int, low_prefix_style: str = "numbered") -> str:
    pitch_class = midi_note % 12
    note_base = NOTE_NAMES[pitch_class]
    karaoke_oct = (midi_note + 3) // 12
    prefix_map = OCTAVE_PREFIX_CLASSIC if low_prefix_style == "classic" else OCTAVE_PREFIX_NUMBERED
    prefix = prefix_map.get(karaoke_oct, f"oct{karaoke_oct}")
    return f"{prefix}{note_base}"


def karaoke_note_to_midi(note_str: str) -> int:
    m = re.fullmatch(r"(low3|low2|lowlow|low1|low|mid1|mid2|hi|hihi|hihihi)([A-G]#?)", note_str.strip())
    if not m:
        raise ValueError(f"不正なカラオケ音名表記です: {note_str}")

    prefix, note_base = m.group(1), m.group(2)
    oct_lookup = {
        "low3": 1,
        "low2": 2,
        "lowlow": 2,
        "low1": 3,
        "low": 3,
        "mid1": 4,
        "mid2": 5,
        "hi": 6,
        "hihi": 7,
        "hihihi": 8,
    }
    karaoke_oct = oct_lookup[prefix]
    pitch_class = NOTE_NAMES.index(note_base)
    if pitch_class >= 9:
        return karaoke_oct * 12 - 3 + (pitch_class - 9)
    return karaoke_oct * 12 + pitch_class


@dataclass
class NoteSegment:
    start_time: float
    end_time: float
    duration: float
    midi_note: int
    note_name: str
    mean_conf: float
    rms_db: float = 0.0
    local_rel_db: float = 0.0


@dataclass
class NoteCandidate:
    midi_note: int
    note_name: str
    total_duration: float
    occurrences: list[NoteSegment] = field(default_factory=list)


@dataclass
class FakeCandidate:
    midi_note: int
    note_name: str
    segment: NoteSegment
    direction: str


@dataclass
class PitchAnalysisResult:
    low: NoteCandidate | None
    high: NoteCandidate | None
    fake_candidates: list[FakeCandidate]
    confidence_level: str
    voiced_ratio: float
    track_duration: float
    falsetto_high: NoteCandidate | None = None
    vocal_type: str | None = None


class PitchAnalyzer:
    """
    歌声専用MIDI採譜モデル (openvpi/SOME) ＋ 独立系F0 (FCPE) による極値窓二重照合・局所特徴量判定
    """

    MIN_MIDI_VALID = 38
    MAX_MIDI_VALID = 91  # hihiG; hihiE(88)等のクリップ回避
    MIN_NOTE_DURATION_SEC = 0.07
    NOTE_REL_DB_FLOOR = -16.0

    MAIN_MIN_NOTES = 2
    SINGLE_NOTE_MIN_DURATION_SEC = 0.14
    LOCAL_WINDOW_SEC = 2.0

    def __init__(self, low_prefix_style: str = "numbered") -> None:
        self.low_prefix_style = low_prefix_style
        self._ckpt_path = self._find_checkpoint()
        self._fcpe_model = self._load_fcpe_model()
        self._rmvpe_model = self._load_rmvpe_model()
        self._multistem = None  # optional lead/mix/res Top-3 tracks (merged env)

    @staticmethod
    def _find_checkpoint() -> Path:
        ckpts = sorted(SOME_MODEL_DIR.glob("*.ckpt"))
        # キャッシュ/マルチステム判定のみの環境では任意（推論時に必要）
        return ckpts[0] if ckpts else SOME_MODEL_DIR / "missing.ckpt"

    @staticmethod
    def _load_fcpe_model():
        try:
            import torchfcpe
            return torchfcpe.spawn_bundled_infer_model(device="cpu")
        except Exception as exc:
            logger.warning("torchfcpe のロードをスキップしました: %s", exc)
            return None

    @staticmethod
    def _load_rmvpe_model():
        if not RMVPE_MODEL_PATH.exists():
            return None
        try:
            import torch
            from rmvpe_core import RMVPE
            dev = "mps" if torch.backends.mps.is_available() else "cpu"
            return RMVPE(str(RMVPE_MODEL_PATH), is_half=False, device=dev)
        except Exception as exc:
            logger.warning("RMVPE のロードをスキップしました: %s", exc)
            return None

    def _extract_full_fcpe_track(self, mono: np.ndarray, sr: int) -> np.ndarray:
        return self._extract_fcpe_midi_track(mono, sr)

    def _extract_full_rmvpe_track(self, mono: np.ndarray, sr: int) -> np.ndarray:
        if self._rmvpe_model is None or len(mono) < int(sr * 0.08):
            return np.array([], dtype=np.float32)
        target_sr = 16000
        if sr != target_sr:
            new_len = max(1, int(round(len(mono) * target_sr / sr)))
            wav16 = np.interp(
                np.linspace(0.0, 1.0, new_len, endpoint=False),
                np.linspace(0.0, 1.0, len(mono), endpoint=False),
                mono,
            ).astype(np.float32)
        else:
            wav16 = mono.astype(np.float32)
        f0_hz = self._rmvpe_model.infer_from_audio(wav16, thred=0.03)
        mt = np.full_like(f0_hz, np.nan, dtype=np.float32)
        voiced = f0_hz > 40.0
        mt[voiced] = 69.0 + 12.0 * np.log2(f0_hz[voiced] / 440.0)
        return mt

    def _transcribe_to_midi(self, wav_path: Path, out_midi_path: Path) -> None:
        infer_script = SOME_REPO_DIR / "infer.py"
        env = os.environ.copy()
        env["TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD"] = "1"
        env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"

        cmd = [
            sys.executable,
            str(infer_script),
            "--model",
            str(self._ckpt_path),
            "--wav",
            str(wav_path),
            "--midi",
            str(out_midi_path),
        ]
        proc = subprocess.run(cmd, cwd=str(SOME_REPO_DIR), env=env, capture_output=True, text=True)
        if proc.returncode != 0 or not out_midi_path.exists():
            raise RuntimeError(
                f"SOME MIDI採譜に失敗しました (code={proc.returncode}):\n{proc.stderr or proc.stdout}"
            )

    def _extract_fcpe_midi_track(self, mono_chunk: np.ndarray, sr: int) -> np.ndarray:
        if self._fcpe_model is None or len(mono_chunk) < int(sr * 0.08):
            return np.array([], dtype=np.float32)

        import torch

        target_sr = 16000
        if sr != target_sr:
            new_len = max(1, int(round(len(mono_chunk) * target_sr / sr)))
            x_old = np.linspace(0.0, 1.0, len(mono_chunk), endpoint=False)
            x_new = np.linspace(0.0, 1.0, new_len, endpoint=False)
            wav_16k = np.interp(x_new, x_old, mono_chunk).astype(np.float32)
        else:
            wav_16k = mono_chunk.astype(np.float32)

        tensor = torch.from_numpy(wav_16k).unsqueeze(0).unsqueeze(-1)
        with torch.no_grad():
            f0 = self._fcpe_model.infer(
                tensor,
                sr=target_sr,
                decoder_mode="local_argmax",
                threshold=0.006,
            )
        f0_hz = f0.squeeze().cpu().numpy().astype(np.float32)
        midi_track = np.full_like(f0_hz, np.nan, dtype=np.float32)
        voiced = f0_hz > 40.0
        midi_track[voiced] = 69.0 + 12.0 * np.log2(f0_hz[voiced] / 440.0)
        return midi_track

    @staticmethod
    def _measure_f0_energy(mono_chunk: np.ndarray, sr: int, midi_pitch: int) -> float:
        n = len(mono_chunk)
        if n < 256:
            return 0.0
        n_fft = 1 << int(np.ceil(np.log2(max(n, 4096))))
        win = np.hanning(n)
        spec = np.abs(np.fft.rfft(mono_chunk * win, n=n_fft)) ** 2
        freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)

        f0 = 440.0 * (2.0 ** ((midi_pitch - 69) / 12.0))
        bw = f0 * 0.035
        mask = (freqs >= (f0 - bw)) & (freqs <= (f0 + bw))
        return float(np.max(spec[mask])) if np.any(mask) else 0.0

    def _correct_upper_octave_error(
        self,
        mono_chunk: np.ndarray,
        sr: int,
        raw_pitch: int,
        song_median_pitch: float,
    ) -> int:
        if raw_pitch < song_median_pitch + 10.0:
            return raw_pitch

        lower_oct = raw_pitch - 12
        if lower_oct < self.MIN_MIDI_VALID:
            return raw_pitch

        e_raw = self._measure_f0_energy(mono_chunk, sr, raw_pitch)
        if e_raw <= 1e-12:
            return raw_pitch

        e_lower = self._measure_f0_energy(mono_chunk, sr, lower_oct)
        if e_lower >= e_raw * 0.55:
            return lower_oct
        return raw_pitch

    def _correct_lower_octave_error(
        self,
        mono_chunk: np.ndarray,
        sr: int,
        raw_pitch: int,
        song_median_pitch: float,
    ) -> int:
        if raw_pitch > song_median_pitch - 5.0:
            return raw_pitch
        if raw_pitch + 12 > self.MAX_MIDI_VALID:
            return raw_pitch
        n = len(mono_chunk)
        if n >= 1024:
            mono_chunk = mono_chunk[int(n * 0.2):int(n * 0.8)]
        e_fund = self._measure_f0_energy(mono_chunk, sr, raw_pitch)
        e_second = self._measure_f0_energy(mono_chunk, sr, raw_pitch + 12)
        if e_second > 1e-12 and e_fund < 0.03 * e_second:
            return raw_pitch + 12
        return raw_pitch

    def _is_octave_down_contradiction(
        self,
        mono: np.ndarray,
        sr: int,
        cand: NoteCandidate,
    ) -> bool:
        fc = self._extract_full_fcpe_track(mono, sr) if self._fcpe_model is not None else np.array([], dtype=np.float32)
        rm = self._extract_full_rmvpe_track(mono, sr) if self._rmvpe_model is not None else np.array([], dtype=np.float32)
        pitch = float(cand.midi_note)

        if len(cand.occurrences) <= 8 and len(fc) > 0 and len(rm) > 0:
            oct_pitch = pitch + 12.0
            self_hits: list[float] = []
            oct_hits: list[float] = []
            for seg in cand.occurrences[:8]:
                s = max(0, int(round(seg.start_time * 100)))
                e = min(len(fc), len(rm), int(round(seg.end_time * 100)))
                if e <= s:
                    continue
                f_sub = fc[s:e]
                r_sub = rm[s:e]
                f_ok = ~np.isnan(f_sub)
                r_ok = ~np.isnan(r_sub)
                if not (np.any(f_ok) and np.any(r_ok)):
                    continue
                self_r = 0.5 * (
                    float(np.mean(f_ok & (np.abs(f_sub - pitch) <= 0.65)))
                    + float(np.mean(r_ok & (np.abs(r_sub - pitch) <= 0.65)))
                )
                oct_r = 0.5 * (
                    float(np.mean(f_ok & (np.abs(f_sub - oct_pitch) <= 0.75)))
                    + float(np.mean(r_ok & (np.abs(r_sub - oct_pitch) <= 0.75)))
                )
                self_hits.append(self_r)
                oct_hits.append(oct_r)
            if oct_hits and float(np.median(oct_hits)) >= 0.45 and float(np.max(self_hits)) < 0.35:
                return True

        if len(cand.occurrences) <= 6 and len(rm) > 0:
            max_rm_hit = 0.0
            for seg in cand.occurrences[:6]:
                s = max(0, int(round(seg.start_time * 100)))
                e = min(len(rm), int(round(seg.end_time * 100)))
                if e <= s:
                    continue
                sub = rm[s:e]
                hit = float(np.mean((~np.isnan(sub)) & (np.abs(sub - pitch) <= 0.65)))
                if hit > max_rm_hit:
                    max_rm_hit = hit
            if max_rm_hit < 0.15:
                return True

        return False


    def _model_support(self, mono, sr, cand):
        """FCPE/RMVPE が候補ピッチを支持するフレーム割合 (モデル平均)。
        SOME単独で出た低音リーク/ハモリは独立F0の支持が弱い。"""
        tracks = []
        if self._fcpe_model is not None:
            tracks.append(self._extract_full_fcpe_track(mono, sr))
        if self._rmvpe_model is not None:
            tracks.append(self._extract_full_rmvpe_track(mono, sr))
        tracks = [t for t in tracks if len(t) > 0]
        if not tracks:
            return 1.0
        ratios = []
        for tr in tracks:
            hits = total = 0
            for seg in cand.occurrences[:24]:
                a = max(0, int(round(seg.start_time * 100)))
                b = min(len(tr), int(round(seg.end_time * 100)))
                if b <= a:
                    continue
                sub = tr[a:b]
                ok = ~np.isnan(sub)
                total += int(np.sum(ok))
                hits += int(np.sum(ok & (np.abs(sub - float(cand.midi_note)) <= 0.65)))
            if total >= 10:
                ratios.append(hits / total)
        return float(np.mean(ratios)) if ratios else 1.0

    def _verify_extreme_segment(
        self,
        mono: np.ndarray,
        sr: int,
        seg: NoteSegment,
        direction: str,
    ) -> tuple[bool, str]:
        if seg.duration < self.SINGLE_NOTE_MIN_DURATION_SEC - 1e-4:
            return False, "short"

        if seg.local_rel_db < -6.5:
            return False, "local_quiet"

        if self._fcpe_model is None:
            return True, "no_fcpe"

        pad = 0.08
        s_idx = max(0, int(round((seg.start_time - pad) * sr)))
        e_idx = min(len(mono), int(round((seg.end_time + pad) * sr)))
        midi_track = self._extract_fcpe_midi_track(mono[s_idx:e_idx], sr)
        if len(midi_track) < 5:
            return True, "short_track"

        pad_frames = int(round(pad * 100))
        core = midi_track[pad_frames : max(pad_frames + 1, len(midi_track) - pad_frames)]
        valid_core = core[~np.isnan(core)]
        if len(valid_core) < 4:
            return False, "unvoiced_fcpe"

        in_band = np.abs(valid_core - float(seg.midi_note)) <= 0.5
        plateau_ms = int(np.sum(in_band)) * 10
        if plateau_ms < (40 if direction == "high" else 60):
            return False, f"no_plateau({plateau_ms}ms)"

        if direction == "low" and len(valid_core) >= 8:
            tail = valid_core[-min(len(valid_core), 15) :]
            t_sec = np.arange(len(tail), dtype=np.float32) * 0.01
            slope_semi_per_sec = float(np.polyfit(t_sec, tail, 1)[0])
            total_drop_semi = float(tail[0] - np.min(tail))
            min_pos_ratio = float(np.argmin(tail)) / max(1, len(tail) - 1)
            if total_drop_semi >= 0.7 and slope_semi_per_sec <= -4.0 and min_pos_ratio >= 0.75:
                return False, "tail_fall"

        return True, f"ok(plateau={plateau_ms}ms,local={seg.local_rel_db:+.1f}dB)"

    def _fcpe_extreme_rescue(
        self,
        mono: np.ndarray,
        sr: int,
        cand: NoteCandidate,
        direction: str,
        vocal_type: str | None = None,
    ) -> NoteCandidate | None:
        if self._fcpe_model is None:
            return None
        base = cand.midi_note
        max_off = 5 if vocal_type == "vocaloid" else 2
        offsets = list(range(max_off, 0, -1))
        targets = (
            [base + o for o in offsets] if direction == "high"
            else [base - o for o in offsets]
        )
        windows: list[tuple[float, float]] = []
        for seg in cand.occurrences[:8]:
            w = (max(0.0, seg.start_time - 5.0), seg.end_time + 5.0)
            if windows and w[0] <= windows[-1][1]:
                windows[-1] = (windows[-1][0], max(windows[-1][1], w[1]))
            else:
                windows.append(w)
        best: tuple[int, float, float] | None = None
        for w_start, w_end in windows:
            chunk = mono[int(w_start * sr) : int(w_end * sr)]
            if len(chunk) < sr // 2:
                continue
            track = self._extract_fcpe_midi_track(chunk, sr)
            if track is None or len(track) == 0:
                continue
            for pitch in targets:
                in_band = np.abs(track - float(pitch)) <= 0.5
                i = 0
                while i < len(in_band):
                    if not in_band[i]:
                        i += 1
                        continue
                    j = i
                    while j < len(in_band) and in_band[j]:
                        j += 1
                    run_len = j - i
                    min_run = 30 if abs(pitch - base) >= 3 else 20
                    if run_len >= min_run:
                        run_vals = track[i:j]
                        if abs(float(np.median(run_vals)) - pitch) <= 0.4:
                            start = w_start + i * 0.01
                            ctx = 5.0 if vocal_type == "vocaloid" else 2.0
                            if any(
                                abs(start - s.end_time) <= ctx or abs(start - s.start_time) <= ctx
                                for s in cand.occurrences
                            ):
                                if best is None or (
                                    (pitch > best[0]) if direction == "high" else (pitch < best[0])
                                ):
                                    best = (pitch, start, run_len * 0.01)
                    i = j
        if best is None:
            return None
        pitch, start, dur = best
        seg = NoteSegment(
            start_time=start,
            end_time=start + dur,
            duration=dur,
            midi_note=pitch,
            note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
            mean_conf=0.0,
            rms_db=-60.0,
            local_rel_db=0.0,
        )
        return NoteCandidate(
            midi_note=pitch,
            note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
            total_duration=dur,
            occurrences=[seg],
        )

    def _fcpe_vocaloid_global_high(
        self,
        mono: np.ndarray,
        sr: int,
        current_high: NoteCandidate,
    ) -> NoteCandidate | None:
        fc = self._extract_full_fcpe_track(mono, sr) if self._fcpe_model is not None else np.array([], dtype=np.float32)
        rm = self._extract_full_rmvpe_track(mono, sr) if self._rmvpe_model is not None else np.array([], dtype=np.float32)
        n_frames = max(len(fc), len(rm))
        if n_frames == 0:
            return None

        hop = max(1, int(round(0.01 * sr)))
        _starts = np.minimum(np.arange(n_frames) * hop, len(mono))
        _ends = np.minimum(_starts + hop * 2, len(mono))
        _energy = np.concatenate([[0.0], np.cumsum(np.square(mono, dtype=np.float64))])
        _cnt = np.maximum(_ends - _starts, 1)
        _rms = np.sqrt(np.maximum(_energy[_ends] - _energy[_starts], 0.0) / _cnt)
        frame_db = (20.0 * np.log10(np.maximum(_rms, 1e-8))).astype(np.float32)
        frame_db[_ends <= _starts] = -100.0

        ref_track = fc if len(fc) > 0 else rm
        v_mask = ~np.isnan(ref_track)
        if not np.any(v_mask):
            return None
        song_med_db = float(np.median(frame_db[:len(ref_track)][v_mask]))

        base = current_high.midi_note
        n_dual = min(len(fc), len(rm))

        def _check_run(mask: np.ndarray, tr_for_med: np.ndarray | None, pitch: int, min_ms: int, min_db: float) -> NoteSegment | None:
            i = 0
            n = len(mask)
            while i < n:
                if not mask[i]:
                    i += 1
                    continue
                j = i
                while j < n and mask[j]:
                    j += 1
                dur_ms = (j - i) * 10
                if dur_ms >= min_ms:
                    med_ok = True
                    if tr_for_med is not None:
                        med_ok = abs(float(np.median(tr_for_med[i:j])) - pitch) <= 0.35
                    if med_ok:
                        seg_db = float(np.median(frame_db[i:j]))
                        if (seg_db - song_med_db) >= min_db:
                            s_i = max(0, int(i * 0.01 * sr))
                            e_i = min(len(mono), int(j * 0.01 * sr))
                            e_fund = self._measure_f0_energy(mono[s_i:e_i], sr, pitch)
                            e_low = self._measure_f0_energy(mono[s_i:e_i], sr, pitch - 12)
                            if e_fund > 1e-12 and (e_low / e_fund) <= 0.6:
                                return NoteSegment(
                                    start_time=i * 0.01,
                                    end_time=j * 0.01,
                                    duration=dur_ms * 0.001,
                                    midi_note=pitch,
                                    note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
                                    mean_conf=0.9,
                                    rms_db=seg_db,
                                    local_rel_db=seg_db - song_med_db,
                                )
                i = j
            return None

        for pitch in range(self.MAX_MIDI_VALID, base, -1):
            seg: NoteSegment | None = None
            if len(fc) > 0:
                fc_mask = (~np.isnan(fc)) & (np.abs(fc - float(pitch)) <= 0.45)
                seg = _check_run(fc_mask, fc, pitch, min_ms=150, min_db=-3.0)
            if seg is None and n_dual > 0:
                dual_mask = (
                    (~np.isnan(fc[:n_dual])) & (~np.isnan(rm[:n_dual]))
                    & (np.abs(fc[:n_dual] - float(pitch)) <= 0.55)
                    & (np.abs(rm[:n_dual] - float(pitch)) <= 0.55)
                )
                seg = _check_run(dual_mask, None, pitch, min_ms=100, min_db=-2.0)
            if seg is None and len(rm) > 0:
                rm_mask = (~np.isnan(rm)) & (np.abs(rm - float(pitch)) <= 0.45)
                seg = _check_run(rm_mask, rm, pitch, min_ms=150, min_db=-2.0)
            if seg is not None:
                return NoteCandidate(
                    midi_note=pitch,
                    note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
                    total_duration=seg.duration,
                    occurrences=[seg],
                )
        return None

    def _candidate_timbre_features(
        self, mono: np.ndarray, sr: int, cand: NoteCandidate
    ) -> tuple[float, float]:
        long_segs = [s for s in cand.occurrences if s.duration >= 0.14] or list(cand.occurrences)
        segs = sorted(long_segs, key=lambda s: s.duration, reverse=True)[:32]
        h1h2_list: list[float] = []
        cent_list: list[float] = []
        f0 = 440.0 * (2.0 ** ((cand.midi_note - 69) / 12.0))
        for seg in segs:
            s_idx = max(0, int(round(seg.start_time * sr)))
            e_idx = min(len(mono), int(round(seg.end_time * sr)))
            chunk = mono[s_idx:e_idx]
            n = len(chunk)
            if n < 256:
                continue
            if n >= 1024:
                chunk = chunk[int(n * 0.2):int(n * 0.8)]
            e1 = self._measure_f0_energy(chunk, sr, cand.midi_note)
            e2 = self._measure_f0_energy(chunk, sr, cand.midi_note + 12)
            h1h2_list.append(10.0 * np.log10(max(e1, 1e-12) / max(e2, 1e-12)))
            win = np.hanning(len(chunk))
            spec = np.abs(np.fft.rfft(chunk * win)) ** 2
            freqs = np.fft.rfftfreq(len(chunk), d=1.0 / sr)
            cent = float(np.sum(freqs * spec) / max(np.sum(spec), 1e-12))
            cent_list.append(cent / f0)
        if not h1h2_list:
            return 0.0, 99.0
        return float(np.median(h1h2_list)), float(np.median(cent_list))

    def _is_falsetto_tail(
        self,
        mono: np.ndarray,
        sr: int,
        cand: NoteCandidate,
        main_candidates: dict[int, NoteCandidate],
        song_median_pitch: float,
        timbre_cache: dict[int, tuple[float, float]],
    ) -> bool:
        cur = cand.midi_note
        if cur < song_median_pitch + 8.0:
            return False
        below_dur = max(
            (main_candidates[p].total_duration for p in range(cur - 8, cur) if p in main_candidates),
            default=0.0,
        )
        if below_dur <= 0.0:
            return False
        if cur not in timbre_cache:
            timbre_cache[cur] = self._candidate_timbre_features(mono, sr, cand)
        h1h2, cent_ratio = timbre_cache[cur]
        if (
            len(cand.occurrences) <= 4
            and cand.total_duration <= 1.6
            and below_dur >= cand.total_duration * 3.0
            and cent_ratio <= 2.0
        ):
            return True
        if (
            cand.total_duration <= 2.5
            and below_dur >= cand.total_duration * 2.0
            and h1h2 >= 4.0
            and cent_ratio <= 3.0
        ):
            # 頻出する裏声テール: 基音優位 (H1-H2大) で下側の地声帯が支配的
            return True
        # 曲内自己校正: 中央値付近の地声帯と比べて基音が極端に優位なら裏声
        _song_end = max((s.end_time for c in main_candidates.values() for s in c.occurrences), default=1.0)
        _spread = (cand.occurrences[-1].end_time - cand.occurrences[0].start_time) / max(_song_end, 1.0)
        if cand.total_duration <= 4.5 and below_dur >= cand.total_duration * 2.0 and _spread <= 0.8:
            chest = [main_candidates[p] for p in range(int(song_median_pitch) - 3, int(song_median_pitch) + 4)
                     if p in main_candidates and main_candidates[p].total_duration >= 2.0]
            if len(chest) >= 2:
                chest_h1 = []
                chest_cent = []
                for ref_cand in chest:
                    rp = ref_cand.midi_note
                    if rp not in timbre_cache:
                        timbre_cache[rp] = self._candidate_timbre_features(mono, sr, ref_cand)
                    chest_h1.append(timbre_cache[rp][0])
                    chest_cent.append(timbre_cache[rp][1])
                if (h1h2 - float(np.median(chest_h1)) >= 8.0
                        and cent_ratio - float(np.median(chest_cent)) <= -0.5):
                    return True
        if cur >= song_median_pitch + 10.0 and below_dur >= cand.total_duration * 2.0:
            ref_values: list[float] = []
            for p in range(cur - 7, cur - 2):
                ref_cand = main_candidates.get(p)
                if ref_cand is not None and len(ref_cand.occurrences) >= 3:
                    if p not in timbre_cache:
                        timbre_cache[p] = self._candidate_timbre_features(mono, sr, ref_cand)
                    ref_values.append(timbre_cache[p][0])
            if ref_values and (h1h2 - float(np.median(ref_values))) >= 4.0:
                return True
        return False

    def analyze(
        self, lead_vocal_path: Path, vocal_type: str | None = None
    ) -> PitchAnalysisResult:
        if vocal_type not in (None, "human", "vocaloid"):
            raise ValueError(f"不正な vocal_type です: {vocal_type}")
        audio, sr = sf.read(str(lead_vocal_path), dtype="float32", always_2d=True)
        mono = audio.mean(axis=1)
        track_duration = float(len(mono) / sr)

        if track_duration < 1.0:
            return PitchAnalysisResult(
                low=None,
                high=None,
                fake_candidates=[],
                confidence_level="Low",
                voiced_ratio=0.0,
                track_duration=track_duration,
                vocal_type=vocal_type,
            )

        with tempfile.TemporaryDirectory() as tmp_dir:
            midi_path = Path(tmp_dir) / "transcribed.mid"
            self._transcribe_to_midi(lead_vocal_path, midi_path)
            pm = pretty_midi.PrettyMIDI(str(midi_path))

        prelim_notes: list[tuple[float, float, float, int, float, float]] = []
        for inst in pm.instruments:
            if inst.is_drum:
                continue
            for note in inst.notes:
                dur = float(note.end - note.start)
                pitch = int(note.pitch)
                if dur < self.MIN_NOTE_DURATION_SEC:
                    continue
                if not (self.MIN_MIDI_VALID <= pitch <= self.MAX_MIDI_VALID):
                    continue

                s_idx = max(0, int(round(note.start * sr)))
                e_idx = min(len(mono), int(round(note.end * sr)))
                if e_idx <= s_idx:
                    continue

                seg_rms = float(np.sqrt(np.mean(np.square(mono[s_idx:e_idx], dtype=np.float64))))
                seg_db = 20.0 * np.log10(max(seg_rms, 1e-8))
                conf_val = float(np.clip(note.velocity / 127.0, 0.5, 1.0))
                prelim_notes.append((float(note.start), float(note.end), dur, pitch, conf_val, seg_db))

        if not prelim_notes:
            return PitchAnalysisResult(
                low=None,
                high=None,
                fake_candidates=[],
                confidence_level="Low",
                voiced_ratio=0.0,
                track_duration=track_duration,
                vocal_type=vocal_type,
            )

        median_note_db = float(np.median([x[5] for x in prelim_notes]))
        voiced_notes = [x for x in prelim_notes if (x[5] - median_note_db) >= self.NOTE_REL_DB_FLOOR]
        if not voiced_notes:
            voiced_notes = prelim_notes

        weighted_pitches: list[int] = []
        for _, _, dur, pitch, _, _ in voiced_notes:
            weighted_pitches.extend([pitch] * max(1, int(round(dur * 100))))
        song_median_pitch = float(np.median(weighted_pitches))

        _voiced_mids = np.array([0.5 * (n[0] + n[1]) for n in voiced_notes])
        _voiced_order = np.argsort(_voiced_mids, kind="stable")
        _mids_sorted = _voiced_mids[_voiced_order]
        _voiced_dbs_sorted = np.array([n[5] for n in voiced_notes])[_voiced_order]
        segments: list[NoteSegment] = []
        for idx, (start_t, end_t, dur, raw_pitch, conf_val, seg_db) in enumerate(voiced_notes):
            s_idx = max(0, int(round(start_t * sr)))
            e_idx = min(len(mono), int(round(end_t * sr)))
            refined_pitch = self._correct_upper_octave_error(
                mono_chunk=mono[s_idx:e_idx],
                sr=sr,
                raw_pitch=raw_pitch,
                song_median_pitch=song_median_pitch,
            )
            refined_pitch = self._correct_lower_octave_error(
                mono_chunk=mono[s_idx:e_idx],
                sr=sr,
                raw_pitch=refined_pitch,
                song_median_pitch=song_median_pitch,
            )
            mid_t = 0.5 * (start_t + end_t)
            _mids = _voiced_mids
            _lo = int(np.searchsorted(_mids_sorted, mid_t - self.LOCAL_WINDOW_SEC, side="left"))
            _hi = int(np.searchsorted(_mids_sorted, mid_t + self.LOCAL_WINDOW_SEC, side="right"))
            _win = _voiced_dbs_sorted[_lo:_hi]
            if len(_win) > 1:
                _win = np.delete(_win, int(np.where(_voiced_order[_lo:_hi] == idx)[0][0]))
            local_ref_db = float(np.median(_win)) if len(_win) else median_note_db
            segments.append(
                NoteSegment(
                    start_time=start_t,
                    end_time=end_t,
                    duration=dur,
                    midi_note=refined_pitch,
                    note_name=midi_to_karaoke_note(refined_pitch, self.low_prefix_style),
                    mean_conf=conf_val,
                    rms_db=seg_db,
                    local_rel_db=seg_db - local_ref_db,
                )
            )

        total_voiced_sec = sum(s.duration for s in segments)
        voiced_ratio = float(min(1.0, total_voiced_sec / max(track_duration, 1e-6)))

        by_note: dict[int, list[NoteSegment]] = {}
        for seg in segments:
            by_note.setdefault(seg.midi_note, []).append(seg)

        main_candidates: dict[int, NoteCandidate] = {}
        for pitch, segs in by_note.items():
            total_dur = sum(s.duration for s in segs)
            if len(segs) >= self.MAIN_MIN_NOTES or total_dur >= (self.SINGLE_NOTE_MIN_DURATION_SEC - 1e-4):
                main_candidates[pitch] = NoteCandidate(
                    midi_note=pitch,
                    note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
                    total_duration=total_dur,
                    occurrences=sorted(segs, key=lambda s: s.start_time),
                )

        if not main_candidates:
            return PitchAnalysisResult(
                low=None,
                high=None,
                fake_candidates=[],
                confidence_level="Low",
                voiced_ratio=voiced_ratio,
                track_duration=track_duration,
                vocal_type=vocal_type,
            )

        sorted_all = sorted(main_candidates.keys())
        clusters: list[list[int]] = []
        for cp in sorted_all:
            if not clusters or (cp - clusters[-1][-1]) >= 4:
                clusters.append([cp])
            else:
                clusters[-1].append(cp)

        total_main_dur = sum(c.total_duration for c in main_candidates.values())
        while len(clusters) >= 2:
            lowest_cluster = clusters[0]
            c_dur = sum(main_candidates[cp].total_duration for cp in lowest_cluster)
            c_cnt = sum(len(main_candidates[cp].occurrences) for cp in lowest_cluster)
            if (c_dur / max(total_main_dur, 1e-6)) < 0.03 and c_cnt <= 2:
                for cp in lowest_cluster:
                    del main_candidates[cp]
                clusters.pop(0)
            else:
                break

        while len(clusters) >= 2:
            highest_cluster = clusters[-1]
            c_dur = sum(main_candidates[cp].total_duration for cp in highest_cluster)
            c_cnt = sum(len(main_candidates[cp].occurrences) for cp in highest_cluster)
            if (c_dur / max(total_main_dur, 1e-6)) < 0.03 and c_cnt <= 2:
                for cp in highest_cluster:
                    del main_candidates[cp]
                clusters.pop()
            else:
                break

        rejected_extremes: set[int] = set()
        falsetto_rejected: dict[int, NoteCandidate] = {}
        timbre_cache: dict[int, tuple[float, float]] = {}

        pc_hist = np.zeros(12)
        for pitch_key, segs_pc in by_note.items():
            pc_hist[pitch_key % 12] += sum(s.duration for s in segs_pc)
        _maj = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
        _min = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
        _best_key: tuple[float, int, bool] | None = None
        for _root in range(12):
            for _is_minor, _prof in ((False, _maj), (True, _min)):
                _corr = float(np.corrcoef(pc_hist, np.roll(_prof, _root))[0, 1])
                if _best_key is None or _corr > _best_key[0]:
                    _best_key = (_corr, _root, _is_minor)
        scale_pcs: set[int] = set()
        if _best_key is not None and _best_key[0] >= 0.7:
            _intervals = [0, 2, 3, 5, 7, 8, 10] if _best_key[2] else [0, 2, 4, 5, 7, 9, 11]
            scale_pcs = {(_best_key[1] + iv) % 12 for iv in _intervals}

        for direction in ("low", "high"):
            while len(main_candidates) >= 2:
                sorted_cands = sorted(main_candidates.keys())
                target_p = sorted_cands[0] if direction == "low" else sorted_cands[-1]
                cand = main_candidates[target_p]
                neighbor_p = sorted_cands[1] if direction == "low" else sorted_cands[-2]
                if direction == "high" and vocal_type == "human" and self._is_falsetto_tail(
                    mono, sr, cand, main_candidates, song_median_pitch, timbre_cache
                ):
                    rejected_extremes.add(target_p)
                    falsetto_rejected[target_p] = cand
                    del main_candidates[target_p]
                    continue
                if direction == "high" and vocal_type == "vocaloid":
                    below_dur = max(
                        (main_candidates[p].total_duration
                         for p in range(target_p - 8, target_p) if p in main_candidates),
                        default=0.0,
                    )
                    local_med = float(np.median([s.local_rel_db for s in cand.occurrences]))
                    if (
                        target_p >= song_median_pitch + 8.0
                        and len(cand.occurrences) <= 5
                        and cand.total_duration <= 1.0
                        and below_dur >= cand.total_duration * 3.0
                        and local_med <= -1.0
                    ):
                        if target_p not in timbre_cache:
                            timbre_cache[target_p] = self._candidate_timbre_features(mono, sr, cand)
                        if 2.0 <= timbre_cache[target_p][1] <= 2.5:
                            rejected_extremes.add(target_p)
                            del main_candidates[target_p]
                            continue
                if (
                    len(cand.occurrences) <= 2
                    and cand.total_duration < 0.4
                    and abs(neighbor_p - target_p) >= 2
                    and main_candidates[neighbor_p].total_duration > cand.total_duration * 5
                ):
                    rejected_extremes.add(target_p)
                    del main_candidates[target_p]
                    continue
                if direction == "low" and self._is_octave_down_contradiction(mono, sr, cand):
                    rejected_extremes.add(target_p)
                    del main_candidates[target_p]
                    continue
                if direction == "high" and vocal_type == "vocaloid":
                    # 独立F0がほぼ支持しない高音はSOMEの誤検出 (ハモリ/倍音) とみなす
                    if self._model_support(mono, sr, cand) < 0.3:
                        rejected_extremes.add(target_p)
                        del main_candidates[target_p]
                        continue
                if direction == "low" and cand.total_duration < 1.0:
                    if self._model_support(mono, sr, cand) < 0.55:
                        rejected_extremes.add(target_p)
                        del main_candidates[target_p]
                        continue
                # 調のスケール外で孤立した低音候補はハモリ/装飾の疑い
                if (direction == "low" and scale_pcs and (target_p % 12) not in scale_pcs
                        and cand.total_duration <= 1.5 and abs(neighbor_p - target_p) >= 2):
                    rejected_extremes.add(target_p)
                    del main_candidates[target_p]
                    continue
                if len(cand.occurrences) >= 2:
                    break
                if (
                    scale_pcs
                    and (target_p % 12) not in scale_pcs
                    and abs(neighbor_p - target_p) <= 2
                    and len(main_candidates[neighbor_p].occurrences) >= 4
                    and cand.occurrences[0].local_rel_db < 0.0
                ):
                    rejected_extremes.add(target_p)
                    del main_candidates[target_p]
                    continue
                ok, _ = self._verify_extreme_segment(mono, sr, cand.occurrences[0], direction=direction)
                if ok:
                    break
                rejected_extremes.add(target_p)
                del main_candidates[target_p]

        sorted_cands = sorted(main_candidates.keys())
        low_midi = sorted_cands[0]
        high_midi = sorted_cands[-1]
        low_cand = main_candidates[low_midi]
        high_cand = main_candidates[high_midi]

        rescued_low = self._fcpe_extreme_rescue(mono, sr, low_cand, "low", vocal_type)
        if rescued_low is not None:
            rm_trk = self._extract_full_rmvpe_track(mono, sr) if self._rmvpe_model is not None else np.array([], dtype=np.float32)
            rm_ok = True
            if len(rm_trk) > 0:
                seg0 = rescued_low.occurrences[0]
                s = max(0, int(round(seg0.start_time * 100)))
                e = min(len(rm_trk), int(round(seg0.end_time * 100)))
                if e > s:
                    sub = rm_trk[s:e]
                    rm_ok = float(np.mean((~np.isnan(sub)) & (np.abs(sub - float(rescued_low.midi_note)) <= 0.65))) >= 0.25
            if rm_ok:
                low_cand = rescued_low
                low_midi = rescued_low.midi_note
        if vocal_type == "vocaloid":
            global_hi = self._fcpe_vocaloid_global_high(mono, sr, high_cand)
            if global_hi is not None and global_hi.midi_note > high_cand.midi_note:
                high_cand = global_hi
                high_midi = global_hi.midi_note
        rescued_high = self._fcpe_extreme_rescue(mono, sr, high_cand, "high", vocal_type)
        if rescued_high is not None:
            if vocal_type == "human" and (
                rescued_high.midi_note in falsetto_rejected
                or self._is_falsetto_tail(
                    mono, sr, rescued_high, main_candidates, song_median_pitch, timbre_cache
                )
            ):
                falsetto_rejected[rescued_high.midi_note] = rescued_high
                rejected_extremes.add(rescued_high.midi_note)
            else:
                high_cand = rescued_high
                high_midi = rescued_high.midi_note

        fake_candidates: list[FakeCandidate] = []
        for pitch, segs in sorted(by_note.items()):
            if pitch in main_candidates:
                continue
            if pitch in rejected_extremes or (pitch < low_midi or pitch > high_midi):
                if (len(segs) == 1 and segs[0].duration >= 0.12) or pitch in falsetto_rejected:
                    direction = "low" if pitch < low_midi else "high"
                    fake_candidates.append(
                        FakeCandidate(
                            midi_note=pitch,
                            note_name=segs[0].note_name,
                            segment=segs[0],
                            direction=direction,
                        )
                    )

        if vocal_type == "human":
            stepped = self._multistem_sparse_human_high_step_inward(high_cand, by_note)
            if stepped.midi_note != high_cand.midi_note:
                falsetto_rejected[high_cand.midi_note] = high_cand
                high_cand = stepped
                high_midi = stepped.midi_note

        # 191曲チューニング版の後処理ゲート（マルチステム情報がある場合のみ）。
        # 通常WAV経路（_multistem / _stem_audio 無し）では151版と同一動作。
        low_cand, high_cand = self._postprocess_191(
            low_cand, high_cand, mono, sr, vocal_type
        )
        low_midi, high_midi = low_cand.midi_note, high_cand.midi_note
        fake_candidates = [
            f for f in fake_candidates
            if f.midi_note not in (low_midi, high_midi)
        ]

        confidence_level = self._evaluate_confidence(
            voiced_ratio=voiced_ratio,
            low_cand=low_cand,
            high_cand=high_cand,
        )

        falsetto_high = (
            falsetto_rejected[max(falsetto_rejected)] if falsetto_rejected else None
        )
        return PitchAnalysisResult(
            low=low_cand,
            high=high_cand,
            fake_candidates=fake_candidates,
            confidence_level=confidence_level,
            voiced_ratio=voiced_ratio,
            track_duration=track_duration,
            falsetto_high=falsetto_high,
            vocal_type=vocal_type,
        )


    def _multistem_sparse_human_high_step_inward(self, high_cand, by_note):
        """人間歌唱で疎な高音テール（出現<=2回・持続<=1.0秒）は裏声/ハモリの
        可能性が高い。同時発音する mix/res 主旋律が極端に離れておらず、
        内側に5倍以上支配的な地声帯候補がある場合のみ、その候補へ下げる。
        マルチステム情報が無い通常WAV経路では何もしない。"""
        ms = getattr(self, "_multistem", None)
        if not ms or high_cand is None:
            return high_cand
        if len(high_cand.occurrences) > 2 or high_cand.total_duration > 1.0:
            return high_cand
        gaps = []
        for seg in high_cand.occurrences:
            a, b = int(seg.start_time * 100), int(seg.end_time * 100)
            for stem in ("mix", "res"):
                tr = ms.get(f"{stem}_rm_midi")
                if tr is None:
                    continue
                sub = tr[a:b, 0]
                sub = sub[~np.isnan(sub)]
                if len(sub):
                    gaps.append(float(np.median(sub)) - high_cand.midi_note)
        if not gaps or float(np.median(gaps)) < -7.0:
            return high_cand
        inward = []
        for p in range(high_cand.midi_note - 1, high_cand.midi_note - 13, -1):
            segs = by_note.get(p, [])
            dur = sum(s.duration for s in segs)
            if dur >= 0.1:
                inward.append((p, dur, segs))
            if len(inward) >= 4:
                break
        for p, dur, segs in inward:
            if p <= high_cand.midi_note - 2 and dur >= 5.0 * high_cand.total_duration:
                return NoteCandidate(
                    midi_note=p,
                    note_name=midi_to_karaoke_note(p, self.low_prefix_style),
                    total_duration=dur,
                    occurrences=sorted(segs, key=lambda s: s.start_time),
                )
        return high_cand

    # ------------------------------------------------------------------
    # 191曲チューニング（2026-12-22）: マルチステム後処理ゲート
    # 151版（merged_best）の最終Low/Highに対して、lead/mix/res の
    # RMVPE/FCPE Top-3軌跡・SOME・ステム音量から候補特徴量を計算し、
    # 次の汎用ゲートだけを適用する。曲名分岐・正解値の参照は無い。
    #   1. vocaloid低音内側: lead FCPE支持がほぼ無い低音（ベース/伴奏
    #      リーク疑い）は、lead SOMEで十分持続する内側候補へ上げる。
    #   2. 低音救済: 旋律近傍（ctx_gap<=4）で高信頼・mix音量十分な
    #      候補が現在のLowより下にあれば採用する。
    #   3. vocaloid高音救済: 旋律近傍（ctx_gap<=3）・平行音程文脈・
    #      union持続・mix音量を満たす候補が上あれば採用する
    #      （156版ティア1のctx_gapを3に厳格化したもの）。
    #   4. human高音内側: 最長出現区間でresidualがleadより8dB以上
    #      小さい高音は、内側の支配的な地声帯候補へ下げる。
    # マルチステム情報が無い通常WAV経路では何もしない。
    # ------------------------------------------------------------------
    @staticmethod
    def _runs191(mask):
        m = np.concatenate(([0], mask.view(np.int8), [0]))
        d = np.diff(m)
        return list(zip(np.where(d == 1)[0].tolist(), np.where(d == -1)[0].tolist()))

    @staticmethod
    def _seg_db191(mono, sr, a_sec, b_sec):
        seg = mono[int(a_sec * sr):int(b_sec * sr)]
        if len(seg) >= 1024:
            seg = seg[int(len(seg) * 0.2):int(len(seg) * 0.8)]
        if len(seg) < 128:
            return -100.0
        rms = float(np.sqrt(np.mean(seg.astype(np.float64) ** 2)))
        return float(20 * np.log10(max(rms, 1e-8)))

    def _pitch_features191(self, pitch, audios, ms, med_db, some_totals):
        best = None  # (dur, a_frame, b_frame, conf)
        stem_dur = {}
        for stem in ("lead", "mix", "res"):
            for model in ("rm", "fc"):
                for topk in range(3):
                    tr = ms[f"{stem}_{model}_midi"][:, topk]
                    cf = ms[f"{stem}_{model}_conf"][:, topk]
                    mask = (~np.isnan(tr)) & (np.abs(tr - pitch) <= 0.55)
                    tot = 0.0
                    for a, b in self._runs191(mask):
                        dur = (b - a) * 0.01
                        if dur < 0.06:
                            continue
                        tot += dur
                        if best is None or dur > best[0]:
                            best = (dur, a, b, float(np.median(cf[a:b])))
                    if topk == 0:
                        stem_dur[f"{stem}_{model}_total"] = tot
        for stem in ("lead", "mix", "res"):
            stem_dur[f"{stem}_some_total"] = some_totals[stem].get(pitch, 0.0)
            for s, e, p, _vel in ms[f"{stem}_some"]:
                if int(round(p)) == pitch and e - s >= 0.06:
                    if best is None or e - s > best[0]:
                        best = (float(e - s), int(s * 100), int(e * 100), 0.5)
        if best is None:
            return None
        dur, a, b, conf = best
        feats = dict(dur=dur, conf=conf, a=a, b=b, **stem_dur)
        n_min = min(len(ms[f"{st}_{m}_midi"]) for st in ("lead", "mix", "res") for m in ("rm", "fc"))
        masks = {}
        for stem in ("lead", "mix", "res"):
            for model in ("rm", "fc"):
                tr = ms[f"{stem}_{model}_midi"][:n_min, 0]
                masks[f"{stem}_{model}"] = (~np.isnan(tr)) & (np.abs(tr - pitch) <= 0.55)
        union = np.any(np.stack(list(masks.values())), axis=0)
        feats["union_total"] = sum((y - x) * 0.01 for x, y in self._runs191(union) if y - x >= 6)
        lead_any = masks["lead_rm"] | masks["lead_fc"]
        feats["lead_total"] = sum((y - x) * 0.01 for x, y in self._runs191(lead_any) if y - x >= 6)
        mix_mono, mix_sr = audios["mix"]
        feats["mix_rel_db"] = self._seg_db191(mix_mono, mix_sr, a * 0.01, b * 0.01) - med_db["mix"]
        ctx = ms["lead_rm_midi"][max(0, a - 100):b + 100, 0]
        ctx = ctx[~np.isnan(ctx)]
        feats["ctx_gap"] = float(np.min(np.abs(ctx - pitch))) if len(ctx) else 99.0
        lt = ms["lead_rm_midi"][a:b, 0]
        lv = ~np.isnan(lt)
        if lv.sum() >= 3:
            iv = np.abs(np.round(lt[lv]) - pitch)
            feats["parallel_frac"] = float(np.mean(np.isin(iv, [3, 4, 5, 7, 12])))
            feats["same_frac"] = float(np.mean(iv <= 1))
        else:
            feats["parallel_frac"] = 0.0
            feats["same_frac"] = 0.0
        return feats

    def _make_candidate191(self, pitch, ms, feats):
        occs = []
        for s, e, p, _vel in ms["lead_some"]:
            if int(round(p)) == pitch and e > s:
                occs.append(NoteSegment(
                    start_time=float(s), end_time=float(e), duration=float(e - s),
                    midi_note=pitch,
                    note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
                    mean_conf=0.5,
                ))
        if not occs and feats is not None:
            occs = [NoteSegment(
                start_time=feats["a"] * 0.01, end_time=feats["b"] * 0.01,
                duration=feats["dur"], midi_note=pitch,
                note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
                mean_conf=feats["conf"],
            )]
        total = sum(o.duration for o in occs)
        return NoteCandidate(
            midi_note=pitch,
            note_name=midi_to_karaoke_note(pitch, self.low_prefix_style),
            total_duration=total,
            occurrences=sorted(occs, key=lambda o: o.start_time),
        )

    def _postprocess_191(self, low_cand, high_cand, mono, sr, vocal_type):
        ms = getattr(self, "_multistem", None)
        stem_audio = getattr(self, "_stem_audio", None)
        if not ms or not stem_audio or low_cand is None or high_cand is None:
            return low_cand, high_cand
        if "mix" not in stem_audio or "res" not in stem_audio:
            return low_cand, high_cand
        audios = {"lead": (mono, sr), "mix": stem_audio["mix"], "res": stem_audio["res"]}
        # med_db: lead有声フレームにおける各ステム音量の中央値
        n = len(ms["lead_rm_midi"])
        voiced = ~np.isnan(ms["lead_rm_midi"][:, 0])
        med_db = {}
        for stem, (smono, ssr) in audios.items():
            hop = int(round(0.01 * ssr))
            dbs = []
            for fi in range(0, n, 5):
                aa, bb = fi * hop, min(len(smono), fi * hop + hop * 2)
                if bb > aa and voiced[fi]:
                    dbs.append(20 * np.log10(max(
                        np.sqrt(np.mean(smono[aa:bb].astype(np.float64) ** 2)), 1e-8)))
            med_db[stem] = float(np.median(dbs)) if dbs else -40.0
        some_totals = {}
        for stem in ("lead", "mix", "res"):
            tot = {}
            for s, e, p, _vel in ms[f"{stem}_some"]:
                tot[int(round(p))] = tot.get(int(round(p)), 0.0) + float(e - s)
            some_totals[stem] = tot
        lo0, hi0 = low_cand.midi_note, high_cand.midi_note
        window = (set(range(max(38, lo0 - 8), min(91, lo0 + 20) + 1))
                  | set(range(max(38, hi0 - 22), min(91, hi0 + 12) + 1)))
        cache = {}

        def feats(pitch):
            if pitch not in window:
                return None
            if pitch not in cache:
                cache[pitch] = self._pitch_features191(
                    pitch, audios, ms, med_db, some_totals)
            return cache[pitch]

        lo, hi = lo0, hi0
        # 1. vocaloid低音内側（lead FCPE支持ほぼ無し＝ベース/伴奏リーク疑い）
        f = feats(lo)
        if vocal_type == "vocaloid" and f and f.get("lead_fc_total", 99) <= 0.25:
            need = max(2.0, 2.0 * f["lead_some_total"])
            cands = [p for p in range(lo + 2, lo + 21)
                     if feats(p) and feats(p)["lead_some_total"] >= need]
            if cands:
                lo = min(cands)
        # 2. 低音救済（旋律近傍・高信頼・mix音量十分）
        passing = [p for p in range(38, lo - 1)
                   if feats(p) and feats(p)["ctx_gap"] <= 4 and feats(p)["dur"] >= 0.1
                   and feats(p)["lead_total"] >= 0.1 and feats(p)["conf"] >= 0.6
                   and feats(p)["mix_rel_db"] >= -3]
        if passing:
            lo = min(passing)
        # 3. vocaloid高音救済（旋律近傍・平行文脈・union持続・mix音量）
        if vocal_type == "vocaloid":
            passing = [p for p in range(hi + 2, 92)
                       if feats(p) and feats(p)["ctx_gap"] <= 3
                       and feats(p)["mix_rel_db"] >= -3 and feats(p)["dur"] >= 0.15
                       and feats(p)["parallel_frac"] >= 0.5
                       and feats(p)["union_total"] >= 0.3]
            if passing:
                hi = max(passing)
        # 4. human高音内側（residual音量がleadより大幅に小さい）
        if vocal_type == "human":
            occs = [(float(s), float(e)) for s, e, p, _v in ms["lead_some"]
                    if int(round(p)) == hi]
            if occs:
                a, b = max(occs, key=lambda x: x[1] - x[0])
                res_db = self._seg_db191(audios["res"][0], audios["res"][1], a, b)
                lead_db = self._seg_db191(mono, sr, a, b)
                if res_db - lead_db <= -8:
                    cands = [(p, some_totals["lead"].get(p, 0.0))
                             for p in range(hi - 4, hi - 1)
                             if some_totals["lead"].get(p, 0.0) >= 0.5]
                    if cands:
                        hi = max(cands, key=lambda x: x[1])[0]
        # 5. 高音内側（lead Top-1支持がほぼ無い高音＝シンセ/ハモリ/裏声リーク疑い）
        #    vocaloidは支持ゼロかつ5半音以内の支配的内側候補へ（真のhihiを
        #    飛び越えないため距離を制限）、humanは支持<=0.25秒で広めに下げる。
        f = feats(hi)
        if f is not None:
            thr = 0.0 if vocal_type == "vocaloid" else 0.25
            drop = 5 if vocal_type == "vocaloid" else 20
            if f.get("lead_total", 99) <= thr:
                need = max(2.0, 2.0 * some_totals["lead"].get(hi, 0.0))
                cands = [p for p in range(hi - drop, hi - 1)
                         if some_totals["lead"].get(p, 0.0) >= need]
                if cands:
                    hi = max(cands)
        # 6. human高音内側（最長出現区間でlead RMVPEが一度も一致しない高音）
        if vocal_type == "human":
            f = feats(hi)
            if (f is not None and f.get("lead_total", 99) <= 2.0
                    and f.get("same_frac", 9) <= 0.0):
                need = max(2.0, 2.0 * some_totals["lead"].get(hi, 0.0))
                cands = [p for p in range(hi - 12, hi - 1)
                         if some_totals["lead"].get(p, 0.0) >= need]
                if cands:
                    hi = max(cands)
        new_low = low_cand if lo == lo0 else self._make_candidate191(lo, ms, feats(lo))
        new_high = high_cand if hi == hi0 else self._make_candidate191(hi, ms, feats(hi))
        return new_low, new_high

    def _evaluate_confidence(
        self,
        voiced_ratio: float,
        low_cand: NoteCandidate | None,
        high_cand: NoteCandidate | None,
    ) -> str:
        if low_cand is None or high_cand is None or low_cand.midi_note >= high_cand.midi_note:
            return "Low"
        if voiced_ratio < 0.08:
            return "Low"

        low_phrases = len(low_cand.occurrences)
        high_phrases = len(high_cand.occurrences)

        if voiced_ratio >= 0.15 and low_phrases >= 2 and high_phrases >= 2:
            return "High"
        return "Medium"
