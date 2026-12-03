"""Exercise the real API with a multi-part video, interruption, and evidence checks."""

import argparse
import hashlib
import json
from pathlib import Path
import struct
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def call(base, path, method="GET", data=None, headers=None, expected=200):
    request = Request(base + path, data=data, method=method, headers=headers or {})
    try:
        with urlopen(request, timeout=105) as response:
            assert response.status == expected, (path, response.status)
            return response.read()
    except HTTPError as error:
        if error.code == expected:
            return error.read()
        raise


def encode(value):
    return json.dumps(value).encode("utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mp4", type=Path)
    parser.add_argument("srt", type=Path)
    parser.add_argument("--base", default="http://127.0.0.1:8080")
    parser.add_argument("--marker", default="", help="Keep each run independent by tagging the MP4 free-space box")
    args = parser.parse_args()
    base = args.base.rstrip("/")
    original = args.mp4.read_bytes()
    # ISO BMFF permits a free-space box. It preserves the streams and creates multiple chunks.
    size = 5 * 1024 * 1024
    marker = args.marker.encode("utf-8")
    if len(marker) > 128:
        parser.error("--marker must be 128 UTF-8 bytes or fewer")
    data = original + struct.pack(">I4s", size, b"free") + marker + b"\0" * (size - 8 - len(marker))
    json_headers = {"Content-Type": "application/json"}

    def new_upload():
        response = call(base, "/api/video/uploads", "POST",
                        encode({"name": "test.mp4", "size": len(data)}), json_headers, 201)
        return json.loads(response)

    def append_chunk(prefix, index, chunk, checksum, expected=204):
        headers = {"Content-Type": "application/octet-stream", "X-Chunk-Sha256": checksum}
        call(base, f"{prefix}/chunks/{index}", "PUT", chunk, headers, expected)

    def finish(prefix):
        call(base, prefix + "/subtitles", "PUT", args.srt.read_bytes(),
             {"Content-Type": "application/octet-stream"}, 204)
        return json.loads(call(base, prefix + "/complete", "POST", expected=202))["id"]

    def parts(upload):
        step = upload["chunkBytes"]
        return [data[start:start + step] for start in range(0, len(data), step)]

    first = new_upload()
    prefix = "/api/video/uploads/" + first["id"]
    chunks = parts(first)
    assert len(chunks) >= 2
    sha = hashlib.sha256(chunks[0]).hexdigest()
    append_chunk(prefix, 0, chunks[0], "0" * 64, expected=422)
    append_chunk(prefix, 0, chunks[0], sha)
    append_chunk(prefix, 0, chunks[0], sha)
    resume = json.loads(call(base, prefix))
    assert resume["received"] == [{"number": 0, "sha256": sha}]
    call(base, prefix + "/complete", "POST", expected=409)
    for index, chunk in enumerate(chunks[1:], start=1):
        append_chunk(prefix, index, chunk, hashlib.sha256(chunk).hexdigest())
    job_id = finish(prefix)
    assert json.loads(call(base, prefix + "/complete", "POST", expected=202))["id"] == job_id

    duplicate = new_upload()
    second_prefix = "/api/video/uploads/" + duplicate["id"]
    for index, chunk in enumerate(parts(duplicate)):
        append_chunk(second_prefix, index, chunk, hashlib.sha256(chunk).hexdigest())
    assert finish(second_prefix) == job_id

    route = "/api/video/" + job_id
    deadline = monotonic() + 180
    while monotonic() < deadline:
        status = json.loads(call(base, route))
        if status["stage"] == "done":
            break
        if status["stage"] in ("failed", "interrupted"):
            raise RuntimeError(json.dumps(status, ensure_ascii=False))
        sleep(1)
    else:
        raise TimeoutError("Index did not finish")
    assert all(status["sourceCounts"][source] > 0 for source in ("asr", "ocr", "subtitle")), status

    result = json.loads(call(base, route + "/query", "POST",
                             encode({"question": "What is the request timeout?"}), json_headers))
    assert result["claims"] and result["trace"][-1]["role"] == "critic"
    assert any("30" in row["quote"] or "thirty" in row["quote"].lower() for row in result["claims"]), result
    assert all(0 <= row["start"] < row["end"] <= status["duration"] + 0.5 for row in result["claims"])
    source_frame = next(row["frame"] for row in result["claims"] if row["frame"])
    assert call(base, route + "/" + source_frame).startswith(b"\xff\xd8")
    ranged = call(base, route + "/files/video.mp4", headers={"Range": "bytes=0-63"}, expected=206)
    assert ranged == data[:64]
    print(json.dumps({"video": job_id, "stages": status["sourceCounts"],
                      "retrieval": result["retrieval"], "claims": len(result["claims"]),
                      "resumable_parts": len(chunks), "idempotency": "verified"}))


if __name__ == "__main__":
    main()
