"""Real video decoding, optional local ASR/OCR, and a shared evidence timeline."""
import math
from pathlib import Path
import re
import subprocess
import tempfile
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


def read_frame(cap, timestamp):
    cap.set(cv2.CAP_PROP_POS_MSEC, timestamp * 1000)
    ok, image = cap.read()
    if not ok:
        return None
    if image.shape[1] > 1280:
        image = cv2.resize(image, (1280, round(image.shape[0] * 1280 / image.shape[1])))
    return image


def open_video(path):
    return cv2.VideoCapture(str(path), cv2.CAP_FFMPEG, [cv2.CAP_PROP_N_THREADS, 2])


def save_frame(path, image):
    encoded, data = cv2.imencode(".jpg", image)
    if not encoded:
        raise ValueError("Cannot encode source frame")
    with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as temporary:
        pending = Path(temporary.name)
        temporary.write(data.tobytes())
    try:
        pending.replace(path)
    finally:
        pending.unlink(missing_ok=True)


def ocr_text(ocr, image):
    results, _ = ocr(image)
    return " | ".join(str(row[1]) for row in (results or []) if float(row[2]) >= 0.55)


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
    cap = open_video(folder / "video.mp4")
    frames, evidence = [], []
    previous = None
    last_kept = -10
    try:
        for index in range(min(settings.max_frames, math.ceil(meta["duration"] / interval))):
            timestamp = index * interval
            image = read_frame(cap, timestamp)
            if image is None:
                continue
            signature = cv2.resize(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), (192, 108))
            if previous is not None and timestamp - last_kept < 10:
                difference = cv2.absdiff(previous, signature)
                if np.mean(difference > 20) < 0.003:
                    continue
            previous, last_kept = signature, timestamp
            relative = f"frames/{index:05}.jpg"
            save_frame(folder / relative, image)
            frames.append({"time": round(timestamp, 3), "path": relative})
            if ocr is not None:
                content = ocr_text(ocr, image)
                if content:
                    evidence.append({"start": round(timestamp, 3),
                                     "end": round(min(meta["duration"], timestamp + interval), 3),
                                     "text": content, "source": "ocr", "frame": relative})
    finally:
        cap.release()
    return {"segments": evidence, "frames": frames, "engine": engine, "warnings": warnings}


def verify_frames(folder, seed, duration, terms, matching_terms):
    """Read a limited window around the speech, including frames omitted by indexing."""
    from rapidocr_onnxruntime import RapidOCR

    cap = open_video(folder / "video.mp4")
    ocr = RapidOCR(intra_op_num_threads=2, inter_op_num_threads=1)
    results = []
    examined = 0
    try:
        midpoint = (seed["start"] + seed["end"]) / 2
        for second in sorted({round(max(0, min(duration - 0.2, midpoint + delta)), 1)
                              for delta in (-1, 0, 1)}):
            image = read_frame(cap, second)
            if image is None:
                continue
            examined += 1
            content = ocr_text(ocr, image)
            if not matching_terms(content, terms):
                continue
            number = int(round(second * 10))
            relative = f"frames/verify-{number:06}.jpg"
            save_frame(folder / relative, image)
            results.append({"id": f"V{number:06}", "text": content, "source": "ocr",
                            "start": second, "end": min(duration, second + 0.2), "frame": relative})
    finally:
        cap.release()
    return results, examined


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
