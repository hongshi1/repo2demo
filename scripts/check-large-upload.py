"""Verify an actual 1 GiB transfer and interrupted-chunk recovery without a large input fixture."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import socket
import struct
from time import monotonic
from urllib.parse import urlsplit

from importlib import import_module

helper = import_module("check-video-analysis")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mp4", type=Path)
    parser.add_argument("--base", default="http://127.0.0.1:8080")
    args = parser.parse_args()
    base = args.base.rstrip("/")
    target = urlsplit(base)
    assert target.scheme == "http" and target.hostname in {"127.0.0.1", "localhost"}
    video = args.mp4.read_bytes()
    size = 1024**3 + 128
    prefix = video + struct.pack(">I4s", size - len(video), b"free")
    request = lambda path, **kwargs: helper.call(base, path, **kwargs)

    upload = json.loads(request("/api/video/uploads", method="POST", expected=201,
                                data=helper.encode({"name": "large-test.mp4", "size": size}),
                                headers={"Content-Type": "application/json"}))
    route = "/api/video/uploads/" + upload["id"]
    unit = upload["chunkBytes"]
    total = upload["input"]["chunks"]
    file_hash = sha256()
    zero = b"\0" * unit
    started = monotonic()

    for index in range(total):
        start = index * unit
        limit = min(size - start, unit)
        head = prefix[start:start + limit]
        part = head + zero[:limit - len(head)] if head else zero[:limit]
        digest = sha256(part).hexdigest()
        headers = {"Content-Type": "application/octet-stream", "X-Chunk-Sha256": digest}
        path = f"{route}/chunks/{index}"
        if index == 17:
            with socket.create_connection((target.hostname, target.port or 80), timeout=8) as link:
                raw = (f"PUT {path} HTTP/1.1\r\nHost: {target.netloc}\r\n"
                       f"Content-Length: {len(part)}\r\n"
                       + "".join(f"{name}: {value}\r\n" for name, value in headers.items())
                       + "\r\n")
                link.sendall(raw.encode("ascii") + part[:65536])
                link.shutdown(socket.SHUT_WR)
            receipts = json.loads(request(route))["received"]
            assert [entry["number"] for entry in receipts] == list(range(index))
        request(path, method="PUT", data=part, headers=headers, expected=204)
        file_hash.update(part)
    video_id = json.loads(request(route + "/complete", method="POST", expected=202))["id"]
    status = json.loads(request("/api/video/" + video_id))
    assert status["input"]["sha256"] == file_hash.hexdigest()
    last = request("/api/video/" + video_id + "/files/video.mp4",
                   headers={"Range": f"bytes={size - 32}-{size - 1}"}, expected=206)
    assert last == b"\0" * 32
    print(json.dumps({"video": video_id, "bytes": size, "parts": total,
                      "seconds": round(monotonic() - started, 2),
                      "interrupted_part_verified": 17, "sha256": file_hash.hexdigest()}))


if __name__ == "__main__":
    main()
