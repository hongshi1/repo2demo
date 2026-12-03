"""Verify a recorded demo can be indexed and queried directly through the local API."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import UUID


def request(base, path, method="GET", body=None, expected=200, timeout=120):
    headers = {"Content-Type": "application/json"} if body is not None else {}
    data = json.dumps(body).encode() if body is not None else None
    req = Request(base + path, data=data, headers=headers, method=method)
    try:
        response = urlopen(req, timeout=timeout)
    except HTTPError as error:
        with error:
            detail = error.read(800).decode(errors="replace")
        raise RuntimeError(f"{method} {path} returned {error.code}: {detail}") from error
    with response:
        if response.status != expected:
            raise RuntimeError(f"{method} {path} returned {response.status}; expected {expected}")
        return json.load(response)


def file_digest(base, path):
    checksum = sha256()
    with urlopen(base + path, timeout=90) as response:
        while block := response.read(1024 * 1024):
            checksum.update(block)
    return checksum.digest()


def wait_done(base, path, limit):
    deadline = monotonic() + limit
    stage = None
    while monotonic() < deadline:
        status = request(base, path, timeout=max(1, min(15, deadline - monotonic())))
        stage = status.get("stage")
        if stage == "done":
            return status
        if stage in {"interrupted", "failed"}:
            raise RuntimeError(f"{path} reached {stage}: {status.get('error', '')}")
        sleep(min(1, max(0, deadline - monotonic())))
    raise TimeoutError(f"{path} did not finish in {limit}s; last stage was {stage}")


def confirm_claims(result, context):
    roles = [entry["role"] for entry in result["trace"]]
    assert roles[0] == "planner" and "executor" in roles[1:-1] and roles[-1] == "critic", roles
    indexed = {row["id"]: row for row in context["evidence"]}
    duration = context["metadata"]["duration"]
    claims = result["claims"]
    assert claims and result["status"] == "evidence_found", result
    assert result["trace"][-1]["accepted"] == len(claims)
    for claim in claims:
        assert claim["quote"].strip() and 0 <= claim["start"] < claim["end"] <= duration + 0.5, claim
        key = claim["evidence_id"]
        if key in indexed:
            row = indexed[key]
            assert (claim["source"], claim["quote"], claim["start"], claim["end"]) == (
                row["source"], row["text"], row["start"], row["end"]), claim
        else:
            # The executor can produce an additional, timestamped OCR frame during a query.
            assert re.fullmatch(r"V\d+", key) and claim["source"] == "ocr" and claim["frame"], claim
    assert any(c["evidence_id"] in indexed for c in claims), claims


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://127.0.0.1:8080")
    parser.add_argument("--run-id", type=UUID,
                        help="Inspect an already analyzed recording without submitting an import or edit")
    parser.add_argument("--record-timeout", type=int, default=240, metavar="SECONDS")
    parser.add_argument("--index-timeout", type=int, default=300, metavar="SECONDS")
    parser.add_argument("--check-cut", action="store_true",
                        help="Also edit and export the newly created test recording")
    args = parser.parse_args()
    if min(args.record_timeout, args.index_timeout) < 1:
        parser.error("Timeouts must be positive")
    if args.check_cut and args.run_id:
        parser.error("--check-cut edits a disposable recording and must run without --run-id")
    base = args.base.rstrip("/")
    run_id = str(args.run_id) if args.run_id else request(
        base, "/api/demos", "POST", {"goal": "Set the request timeout"}, expected=202)["id"]
    recording = f"/api/demos/{UUID(run_id)}"
    print(f"Checking recording {run_id}", file=sys.stderr, flush=True)
    run = wait_done(base, recording, args.record_timeout)
    verification = run["verification"]
    assert verification["result"] == "passed" and verification["steps"], verification
    assert {"tutorial.mp4", "captions.srt"} <= set(run["artifacts"]), run["artifacts"]

    if args.run_id:
        video_id = run.get("analysisId")
        if not video_id:
            raise RuntimeError("This recording has no linked analysis. Analyze it before using --run-id.")
    else:
        video_id = request(base, recording + "/analysis", "POST", expected=202)["id"]
        assert request(base, recording + "/analysis", "POST", expected=202)["id"] == video_id
        assert request(base, recording)["analysisId"] == video_id
    assert re.fullmatch(r"[a-f0-9]{64}", video_id), video_id
    movie_hash = file_digest(base, recording + "/files/tutorial.mp4")
    caption_hash = file_digest(base, recording + "/files/captions.srt")
    assert sha256(movie_hash + caption_hash).hexdigest() == video_id, "Recording content ID mismatch"

    video = "/api/video/" + video_id
    status = wait_done(base, video, args.index_timeout)
    assert run_id in status["recordingIds"], status.get("recordingIds")
    assert status["sourceCounts"]["subtitle"] > 0, status["sourceCounts"]
    assert file_digest(base, video + "/files/video.mp4") == movie_hash, "Indexed MP4 differs from recording"
    context = request(base, video + "/files/video-context.json")
    question = (verification["steps"][0]["narration"] if args.run_id else
                "What is the request timeout?")
    result = request(base, video + "/query", "POST", {"question": question}, timeout=180)
    confirm_claims(result, context)
    if not args.run_id:
        assert any(re.search(r"\b(?:30|thirty)\b", c["quote"], re.IGNORECASE)
                   for c in result["claims"]), result["claims"]
    if args.check_cut:
        subprocess.run([sys.executable, str(Path(__file__).with_name("check-video-cut.py")),
                        video_id, "--base", base], check=True)
    print(json.dumps({"runId": run_id, "videoId": video_id, "verification": verification["result"],
                      "sourceCounts": status["sourceCounts"], "duration": status["duration"],
                      "evidenceIds": [c["evidence_id"] for c in result["claims"]],
                      "traceRoles": [step["role"] for step in result["trace"]]}))


if __name__ == "__main__":
    main()
