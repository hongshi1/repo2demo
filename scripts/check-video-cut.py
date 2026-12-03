"""Exercise the real cut API on a freshly indexed, disposable test video."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import re
import subprocess
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import imageio_ffmpeg


def check_cut(base, video_id):
    if not re.fullmatch("[a-f0-9]{64}", video_id):
        raise ValueError("Expected a 64-character video ID")
    route = f"/api/video/{video_id}"
    cut = route + "/cut"

    def request(path, method="GET", body=None, expected=200, byte_range=None):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        if byte_range:
            headers["Range"] = byte_range
        req = Request(base.rstrip("/") + path, data=data, method=method, headers=headers)
        try:
            response = urlopen(req, timeout=630)
        except HTTPError as error:
            response = error
        with response:
            valid = expected if isinstance(expected, tuple) else (expected,)
            assert response.status in valid, (method, path, valid, response.status, response.read(512))
            return response.status, response.read()

    def read(path):
        return json.loads(request(path)[1])

    def save(revision, clips, expected=200):
        return request(cut, "PUT", {"revision": revision, "clips": clips}, expected)

    def export(revision, expected=200):
        return request(cut + "/export", "POST", {"revision": revision}, expected)

    view = read(cut)
    if view["revision"] != 0 or view["clips"]:
        raise RuntimeError("This video already has a saved cut. Use a fresh test upload with --check-cut.")
    evidence = {row["id"]: row for row in view["evidence"]}
    indexed = {row["id"]: row for row in read(route + "/files/video-context.json")["evidence"]}
    assert evidence and all(re.fullmatch("E[0-9]{4,}", key) for key in evidence), "Expected indexed evidence"
    for key, row in evidence.items():
        assert row["source"] == indexed[key]["source"] and row["text"] == indexed[key]["text"]
        assert 0 <= row["start"] < row["end"] <= view["duration"]

    # Keep encoding fast, even for long source recordings. Pick opposite ends of the catalog.
    ordered = sorted(evidence.values(), key=lambda row: (row["start"], row["id"]))
    clips = [{"evidenceId": row["id"], "start": row["start"],
              "end": min(row["end"], row["start"] + 1.25)} for row in (ordered[0], ordered[-1])]
    if len(ordered) == 1:
        clips[0]["end"] = (clips[0]["start"] + clips[0]["end"]) / 2

    export(0, expected=409)
    save(0, [dict(clips[0], evidenceId="V999999")], expected=400)
    save(0, [dict(clips[0], start=-1)], expected=400)
    save(0, [clips[0]] * 25, expected=400)
    # Two clients read revision 0; exactly one edit may commit. Client-supplied text is untrusted.
    submitted = [dict(clip, text="untrusted test quote", source="untrusted source") for clip in clips]
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: save(0, submitted, expected=(200, 409)), range(2)))
    assert sorted(status for status, _ in responses) == [200, 409]
    saved = read(cut)
    assert saved["revision"] == 1 and saved["clips"] == clips

    def artifacts(revision, expected_clips):
        receipt = json.loads(export(revision)[1])
        prefix = f"{cut}/exports/{revision}/"
        assert receipt == {"revision":revision, "videoUrl":prefix+"video.mp4", "manifestUrl":prefix+"manifest.json"}
        manifest = read(receipt["manifestUrl"])
        assert manifest["videoId"] == video_id and manifest["revision"] == revision
        assert len(manifest["clips"]) == len(expected_clips)
        previous = 0
        for actual, clip in zip(manifest["clips"], expected_clips):
            row = indexed[clip["evidenceId"]]
            assert all(actual[key] == value for key, value in clip.items())
            assert actual["source"] == row["source"] and actual["text"] == row["text"]
            assert actual["outputStart"] == previous and actual["outputEnd"] > previous
            previous = actual["outputEnd"]
        assert manifest["duration"] == previous
        movie = request(receipt["videoUrl"])[1]
        assert b"ftyp" in movie[:32] and request(receipt["videoUrl"], byte_range="bytes=0-63", expected=206)[1] == movie[:64]
        # Decode every video frame. Check actual frame count against the manifest's output clock.
        decoded = subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-loglevel", "error",
                                  "-xerror", "-i", "pipe:0", "-map", "0:v:0", "-f", "framemd5", "-"],
                                 input=movie, capture_output=True, check=True, timeout=120)
        frames = sum(bool(line) and not line.startswith(b"#") for line in decoded.stdout.splitlines())
        assert frames == round(previous * manifest["fps"]), (frames, manifest)
        return receipt, manifest, movie

    first, first_manifest, _ = artifacts(1, clips)
    reversed_clips = list(reversed(clips))
    updated = json.loads(save(1, reversed_clips)[1])
    assert updated["revision"] == 2 and updated["clips"] == reversed_clips
    save(1, clips, expected=409)
    export(1, expected=409)
    second, manifest, movie = artifacts(2, reversed_clips)
    assert read(first["manifestUrl"]) == first_manifest
    assert json.loads(export(2)[1]) == second
    assert request(second["videoUrl"])[1] == movie
    return {"videoId": video_id, **second, "clips": len(reversed_clips),
            "duration": manifest["duration"], "mp4Bytes": len(movie)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video_id", help="Disposable indexed video with no existing saved cut")
    parser.add_argument("--base", default="http://127.0.0.1:8080")
    args = parser.parse_args()
    print(json.dumps(check_cut(args.base, args.video_id)))
