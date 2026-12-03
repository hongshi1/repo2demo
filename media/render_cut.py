"""Export an ordered, evidence-linked edit as an MP4 and a source-time manifest."""
import argparse
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import imageio_ffmpeg

from media import metadata


FPS = 25
SAMPLE_RATE = 48000
MAX_CLIPS = 24
MAX_SECONDS = 300


def filesystem_path(path):
    """Use extended Windows paths for filesystem operations regardless of OS policy."""
    absolute = os.path.abspath(path)
    if os.name == "nt" and not absolute.startswith("\\\\?\\"):
        if absolute.startswith("\\\\"):
            absolute = "\\\\?\\UNC\\" + absolute[2:]
        else:
            absolute = "\\\\?\\" + absolute
    return Path(absolute)


def timeline(plan, duration):
    if not isinstance(plan, dict) or not isinstance(plan.get("videoId"), str) or not plan["videoId"]:
        raise ValueError("The plan needs a videoId")
    if type(plan.get("revision")) is not int or plan["revision"] < 0:
        raise ValueError("Invalid plan revision")
    clips = plan.get("clips")
    if not isinstance(clips, list) or not 1 <= len(clips) <= MAX_CLIPS:
        raise ValueError(f"An export needs 1 to {MAX_CLIPS} clips")
    result = []
    elapsed = 0.0
    previous_frame = 0
    for clip in clips:
        if not isinstance(clip, dict) or any(
            not isinstance(clip.get(key), str) for key in ("evidenceId", "source", "text")
        ) or not clip["evidenceId"]:
            raise ValueError("Each clip needs evidenceId, source and text")
        start, end = clip.get("start"), clip.get("end")
        if any(type(value) not in (int, float) or not math.isfinite(value) for value in (start, end)):
            raise ValueError("Clip times must be finite numbers in seconds")
        if not 0 <= start < end <= duration + 1e-8:
            raise ValueError("Clip lies outside the source video")
        elapsed += end - start
        if elapsed > MAX_SECONDS + 1e-8:
            raise ValueError(f"The edit exceeds {MAX_SECONDS} seconds")
        # Round cumulative time to avoid a frame of drift at every cut.
        next_frame = max(previous_frame + 1, math.floor(elapsed * FPS + 0.5))
        row = {key: clip[key] for key in ("evidenceId", "source", "text", "start", "end")}
        row.update(outputStart=previous_frame / FPS, outputEnd=next_frame / FPS)
        result.append(row)
        previous_frame = next_frame
    return result


def ffmpeg(args, *, cwd=None, check=True):
    result = subprocess.run(
        [imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-hide_banner", "-loglevel", "error", *args],
        cwd=cwd, capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if check and result.returncode:
        raise RuntimeError(f"FFmpeg failed: {result.stderr.strip()[-1500:]}")
    return result


def has_audio(source):
    probe = ffmpeg(["-i", str(source), "-map", "0:a:0", "-c", "copy", "-t", "0",
                    "-f", "null", "-"], check=False)
    if probe.returncode == 0:
        return True
    if "matches no streams" in probe.stderr.lower():
        return False
    raise RuntimeError(f"Cannot inspect source audio: {probe.stderr.strip()[-1500:]}")


def encode_clip(source, row, out_file, audio, source_fps):
    # Seek close to the edit, then cut decoded frames. Reading an earlier source
    # frame also covers short edits within the final frame of the recording.
    start = row["start"]
    anchor = max(0, math.floor(start - max(1.0, 2 / source_fps)))
    frame_count = round((row["outputEnd"] - row["outputStart"]) * FPS)
    first_frame = math.floor((start - anchor) * FPS + 1e-8)
    span = (first_frame + frame_count) / FPS + max(1.0, 2 / source_fps)
    video = (
        f"tpad=stop_mode=clone:stop_duration={max(1, math.ceil(2/source_fps))},"
        f"fps={FPS}:start_time=0,trim=start_frame={first_frame}:end_frame={first_frame + frame_count},"
        "setpts=PTS-STARTPTS,pad=ceil(iw/2)*2:ceil(ih/2)*2"
    )
    args = ["-ss", str(anchor), "-t", f"{span:.9f}", "-threads", "2", "-i", str(source),
            "-map", "0:v:0", "-filter_threads", "1", "-vf", video, "-c:v", "libx264",
            "-preset", "veryfast", "-crf", "19", "-bf", "0", "-threads", "2", "-pix_fmt", "yuv420p"]
    if audio:
        samples = frame_count * SAMPLE_RATE // FPS
        # Fill silence before the first sample or after the source audio ends.
        audio_filter = (
            f"aresample={SAMPLE_RATE}:first_pts=0,apad,atrim=start={start-anchor:.9f},"
            f"asetpts=PTS-STARTPTS,atrim=end_sample={samples}"
        )
        args.extend(["-map", "0:a:0", "-af", audio_filter, "-ac", "2", "-c:a", "pcm_s16le"])
    else:
        args.append("-an")
    ffmpeg([*args, str(out_file)])


def render(source, plan, output):
    source = Path(os.path.abspath(source))
    output = filesystem_path(output)
    if output.exists():
        raise FileExistsError("Output directory already exists")
    output.parent.mkdir(parents=True, exist_ok=True)
    # FFmpeg and OpenCV can have narrower path support than Python on Windows.
    scratch_parent = None if os.name == "nt" else output.parent
    with tempfile.TemporaryDirectory(dir=scratch_parent, prefix="r2d-") as work:
        work = Path(work)
        if os.name == "nt" and (len(str(source)) >= 240 or str(source).startswith("\\\\?\\")):
            local_source = work / "input.mp4"
            try:
                os.link(filesystem_path(source), local_source)
            except OSError:
                shutil.copyfile(filesystem_path(source), local_source)
            source = local_source
        info = metadata(source)
        rows = timeline(plan, info["duration"])
        audio = has_audio(source)
        parts = []
        for index, row in enumerate(rows):
            part = work / f"clip-{index:02}.mkv"
            encode_clip(source, row, part, audio, info["fps"])
            # A silent Matroska segment can report its final frame's start
            # as its duration. Give concat the full encoded frame interval.
            part_duration = row["outputEnd"] - row["outputStart"]
            parts.extend([f"file '{part.name}'", f"duration {part_duration:.9f}"])
        (work / "parts.txt").write_text("\n".join(parts) + "\n", encoding="ascii")
        audio_codec = ["-c:a", "aac", "-b:a", "160k"] if audio else ["-an"]
        ffmpeg(["-f", "concat", "-safe", "1", "-i", "parts.txt", "-c:v", "copy",
                *audio_codec, "-movflags", "+faststart", "video.mp4"], cwd=work)
        expected_duration = rows[-1]["outputEnd"]
        actual = metadata(work / "video.mp4")
        if abs(expected_duration - actual["duration"]) > 0.51 / FPS:
            raise RuntimeError("Rendered duration differs from the edit timeline")
        manifest = {"schemaVersion": 1, "videoId": plan["videoId"], "revision": plan["revision"],
                    "fps": FPS, "duration": expected_duration, "hasAudio": audio, "clips": rows}
        # The scratch directory can be on another volume. Stage both completed
        # files on the destination filesystem before a single directory rename.
        with tempfile.TemporaryDirectory(dir=output.parent, prefix=".publish-") as stage:
            publish = Path(stage) / "export"
            publish.mkdir()
            shutil.move(str(work / "video.mp4"), str(publish / "video.mp4"))
            (publish / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2),
                                                   encoding="utf-8")
            publish.rename(output)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("source", "plan", "output"):
        parser.add_argument(f"--{arg}", type=Path, required=True)
    args = parser.parse_args()
    try:
        plan = json.loads(filesystem_path(args.plan).read_text(encoding="utf-8-sig"))
        render(args.source, plan, args.output)
    except (OSError, ValueError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
