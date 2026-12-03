"""Real video decoding, optional local ASR/OCR, and a shared evidence timeline."""
import math
from pathlib import Path
import re
import subprocess
import wave

import cv2
import imageio_ffmpeg
import numpy as np


def parse_srt(text, duration=None):
    result = []
    text = text.lstrip("\ufeff").replace("\r\n", "\n")
    for block in re.split(r"\n\s*\n", text.strip()):
        lines = block.strip().splitlines()
        time_line = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if time_line is None:
            continue
        matches = re.findall(r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})", lines[time_line])
        if len(matches) != 2:
            raise ValueError("Invalid SRT timestamp")
        def seconds(parts):
            h, m, s, ms = map(int, parts)
            if m >= 60 or s >= 60:
                raise ValueError("Invalid SRT timestamp")
            return h * 3600 + m * 60 + s + ms / 1000
        start, end = map(seconds, matches)
        content = " ".join(lines[time_line + 1:]).strip()
        if start < 0 or end <= start or (duration is not None and end > duration + 0.5):
            raise ValueError("Subtitle interval is outside the video")
        if content:
            result.append({"start": start, "end": end, "text": content[:4000], "source": "subtitle"})
    if not result:
        raise ValueError("No valid subtitle cues found")
    return sorted(result, key=lambda x: (x["start"], x["end"]))


def metadata(path: Path):
    cap = cv2.VideoCapture(str(path))
    try:
        if not cap.isOpened():
            raise ValueError("The uploaded file is not a decodable video")
        fps = cap.get(cv2.CAP_PROP_FPS)
        frames = cap.get(cv2.CAP_PROP_FRAME_COUNT)
        if not (math.isfinite(fps) and math.isfinite(frames)) or fps <= 0 or frames <= 0:
            raise ValueError("Cannot determine video duration")
        return {"duration": round(frames / fps, 3), "fps": round(fps, 3),
                "width": int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)),
                "height": int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))}
    finally:
        cap.release()


def transcribe(folder: Path, settings):
    if not settings.enable_asr:
        return {"segments": [], "engine": "disabled", "warnings": ["ASR is disabled"]}
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        return {"segments": [], "engine": "unavailable",
                "warnings": ["Local ASR needs the media extra, or import an SRT file"]}
    wav = folder / "audio.wav"
    completed = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-y", "-i", str(folder / "video.mp4"),
                               "-vn", "-ac", "1", "-ar", "16000", str(wav)],
                              capture_output=True, timeout=180)
    if completed.returncode:
        return {"segments": [], "engine": "no_audio", "warnings": ["No decodable audio track"]}
    model = WhisperModel(settings.asr_model, device="cpu", compute_type="int8", cpu_threads=2)
    cues, language = [], None
    with wave.open(str(wav), "rb") as stream:
        rate, length = stream.getframerate(), stream.getnframes()
        window, overlap = 120 * rate, rate
        for start in range(0, length, window):
            begin, end = max(0, start - overlap), min(length, start + window + overlap)
            stream.setpos(begin)
            pcm = np.frombuffer(stream.readframes(end - begin), dtype="<i2").astype(np.float32) / 32768
            segments, info = model.transcribe(pcm, language=language, beam_size=3,
                                              vad_filter=True, word_timestamps=True)
            language = info.language
            offset = begin / rate
            for segment in segments:
                middle = begin + (segment.start + segment.end) * rate / 2
                if not (start <= middle < min(start + window, length)) or not segment.text.strip():
                    continue
                cues.append({
                    "start": round(offset + segment.start, 3),
                    "end": round(min(length / rate, offset + segment.end), 3),
                    "text": segment.text.strip(),
                    "source": "asr",
                    "words": [{"start": offset + word.start, "end": offset + word.end, "text": word.word}
                              for word in (segment.words or [])],
                })
    return {"segments": cues, "engine": f"faster-whisper/{settings.asr_model}",
            "language": language, "warnings": []}


def extract_visual(folder: Path, settings, meta):
    frame_dir = folder / "frames"
    frame_dir.mkdir(exist_ok=True)
    interval = max(settings.frame_interval, meta["duration"] / settings.max_frames)
    engine, ocr, warnings = "disabled", None, []
    if settings.enable_ocr:
        try:
            from rapidocr_onnxruntime import RapidOCR
            ocr = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
            engine = "rapidocr-onnxruntime"
        except ImportError:
            engine = "unavailable"
            warnings.append("OCR needs the media extra; sampled frames are still exported")
    cap = cv2.VideoCapture(str(folder / "video.mp4"))
    frames, evidence = [], []
    try:
        for index in range(min(settings.max_frames, math.ceil(meta["duration"] / interval))):
            timestamp = index * interval
            cap.set(cv2.CAP_PROP_POS_MSEC, timestamp * 1000)
            ok, image = cap.read()
            if not ok:
                continue
            if image.shape[1] > 1280:
                image = cv2.resize(image, (1280, round(image.shape[0] * 1280 / image.shape[1])))
            relative = f"frames/{index:05}.jpg"
            cv2.imwrite(str(folder / relative), image)
            frames.append({"time": round(timestamp, 3), "path": relative})
            if ocr is not None:
                results, _ = ocr(image)
                lines = [str(r[1]) for r in (results or []) if float(r[2]) >= 0.55]
                if lines:
                    evidence.append({"start": round(timestamp, 3),
                                     "end": round(min(meta["duration"], timestamp + interval), 3),
                                     "text": " | ".join(lines), "source": "ocr", "frame": relative})
    finally:
        cap.release()
    return {"segments": evidence, "frames": frames, "engine": engine, "warnings": warnings}


def build_context(meta, audio, visual):
    evidence = []
    seen = set()
    last_ocr = None
    for segment in sorted(audio["segments"] + visual["segments"],
                          key=lambda x: (x["start"], x["source"])):
        if not (0 <= segment["start"] < segment["end"] <= meta["duration"] + 0.5):
            raise ValueError("Evidence interval is outside the video")
        # Adjacent identical OCR observations are merged; speech remains distinct.
        if (last_ocr and segment["source"] == "ocr" and last_ocr["text"] == segment["text"]
                and segment["start"] <= last_ocr["end"] + 0.1):
            last_ocr["end"] = segment["end"]
            continue
        key = (segment["source"], segment["start"], segment["end"], segment["text"])
        if key in seen:
            continue
        seen.add(key)
        record = {"id": f"E{len(evidence) + 1:04}", **segment}
        evidence.append(record)
        if segment["source"] == "ocr":
            last_ocr = record
    if not evidence:
        raise ValueError("No text evidence extracted. Install media engines or import an SRT transcript.")
    chapters = []
    for start in range(0, max(1, math.ceil(meta["duration"])), 60):
        items = [e for e in evidence if start <= e["start"] < start + 60]
        if items:
            chapters.append({"start": start, "end": min(start + 60, meta["duration"]),
                             "evidence_ids": [e["id"] for e in items],
                             "summary": " / ".join(e["text"] for e in items[:3])[:600]})
    return {"schema_version": 1, "metadata": meta, "evidence": evidence, "chapters": chapters,
            "frames": visual["frames"], "engines": {"audio": audio["engine"], "visual": visual["engine"]},
            "warnings": audio["warnings"] + visual["warnings"],
            "summary_kind": "extractive", "provenance": "real_media_or_user_imported_subtitles"}
