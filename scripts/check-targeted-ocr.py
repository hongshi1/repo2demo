"""Replay the timeout tutorial with its indexed visuals removed and verify real OCR recovery."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "media"))
from analyze import answer


def check(mp4, context_file):
    context = json.loads(context_file.read_text(encoding="utf-8"))
    speech = [row for row in context["evidence"] if row["source"] in {"asr", "subtitle"}]
    if not speech:
        raise ValueError("The input index has no speech or subtitle evidence")
    # Build an isolated source-only index. No previous OCR frames, summaries or
    # learned vectors enter this query, so a returned visual quote must be re-read.
    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory)
        (folder / "frames").mkdir()
        try:
            os.link(mp4, folder / "video.mp4")
        except OSError:
            shutil.copyfile(mp4, folder / "video.mp4")
        stripped = {"metadata": context["metadata"], "evidence": speech, "retrieval": "bm25+hashed_lexical"}
        (folder / "video-context.json").write_text(json.dumps(stripped), encoding="utf-8")
        result = answer(folder, "What is the request timeout?", 900)
        probe = next(step for step in result["trace"] if step.get("operation") == "targeted_frame_ocr")
        anchor = next(row for row in speech if row["id"] == probe["anchor"])
        assert "timeout" in probe["terms"] and probe["frames"] == 3, probe
        assert "timeout" in "".join(anchor["text"].lower().split()), anchor
        field = re.compile(r"timeout\s*\(seconds\)\s*[|:=]?\s*30\b(?!\.\d)", re.IGNORECASE)
        matches = [claim for claim in result["claims"] if claim["source"] == "ocr"
                   and claim["evidence_id"].startswith("V") and field.search(claim["quote"])]
        assert matches, result["claims"]
        for row in matches:
            assert abs(row["start"] - (anchor["start"] + anchor["end"]) / 2) <= 1.051, row
            assert (folder / row["frame"]).read_bytes().startswith(b"\xff\xd8"), row
        return {"question": "What is the request timeout?", "anchor": anchor["id"],
                "utterance": anchor["text"], "samplesRead": probe["frames"],
                "visualEvidence": [{"time": row["start"], "text": row["quote"]} for row in matches]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mp4", type=Path)
    parser.add_argument("context", type=Path)
    args = parser.parse_args()
    print(json.dumps(check(args.mp4, args.context), ensure_ascii=False, indent=2))
