"""Regression checks for the media index, evidence budget and scene-local verification."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analyze import Settings, answer, index_video
from media import build_context, parse_srt
from retrieval import HybridIndex, estimate_units, pack_evidence


def segment(source, start, text):
    return {"source": source, "start": start, "end": start + 1, "text": text}


def track(segments):
    return {"segments": segments, "frames": [], "engine": "fixture", "warnings": []}


class EvidenceTests(unittest.TestCase):
    def test_chapter_membership_and_distinct_modalities(self):
        subtitles = parse_srt("1\n00:00:01,000 --> 00:00:02,000\nTimeout 30", 72)
        audio = track(subtitles + [segment("asr", 1, "Timeout 30")])
        visual = track([segment("ocr", t, "Saved") for t in (1, 2, 68)])
        context = build_context({"duration": 72}, audio, visual)
        self.assertEqual([c["start"] for c in context["chapters"]], [0, 60])
        rows = context["evidence"]
        self.assertEqual(len(rows), 4)
        self.assertEqual([r["end"] for r in rows if r["source"] == "ocr"], [3, 69])
        self.assertEqual(set(r["id"] for r in rows),
                         {i for c in context["chapters"] for i in c["evidence_ids"]})

    def test_rank_fusion_rewards_agreement_and_budget_charges_duplicates_once(self):
        rows = [{**segment("ocr", i, text), "id": str(i)}
                for i, text in enumerate(("timeout", "timeout setting", "latency limit"))]
        index = HybridIndex(rows, vectors=[[0, 1], [1, 0], [0.9, 0.1]])
        hits = index.search("timeout", query_vector=[1, 0])
        self.assertEqual(hits[0]["id"], "1")
        duplicate = {**hits[0], "source": "asr", "text": "Timeout   Setting"}
        budget = estimate_units(hits[0]["text"]) + 12
        selected, cost = pack_evidence([hits[0], duplicate], budget * 2)
        self.assertEqual([r["id"] for r in selected], ["1"])
        self.assertEqual(cost, budget)
        self.assertEqual(pack_evidence([hits[0]], budget - 1), ([], 0))

    def test_distant_ocr_cannot_verify_the_current_scene(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            audio = track([segment("asr", 1, "Timeout is 30 seconds")])
            visual = track([segment("ocr", 65, "Timeout is 300 seconds")])
            context = build_context({"duration": 80}, audio, visual)
            context["retrieval"] = "bm25+hashed_lexical"
            (folder / "video-context.json").write_text(json.dumps(context), encoding="utf-8")
            near = {**segment("ocr", 1, "timeout=30"), "id": "V000010"}
            with patch("analyze.verify_frames", return_value=([near], 3)) as probe:
                result = answer(folder, "timeout", 160)
            probe.assert_called_once()
            step = next(s for s in result["trace"] if s.get("operation") == "targeted_frame_ocr")
            self.assertEqual((step["frames"], step["matched"]), (3, 1))
            self.assertIn(near["id"], [c["evidence_id"] for c in result["claims"]])
            self.assertLessEqual(result["estimated_context_units"], 160)
            with patch("analyze.verify_frames", side_effect=AssertionError("unexpected OCR")):
                self.assertEqual(answer(folder, "summary", 160)["mode"], "summary")
                self.assertEqual(answer(folder, "zzzzzz", 160)["status"], "insufficient_evidence")

    def test_frame_probe_uses_the_matched_utterance_not_the_cheapest_passage(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            speech = track([segment("asr", 1.5, "Set the request time out to 30 seconds."),
                            segment("subtitle", 1.7, "Set the request timeout to thirty seconds."),
                            segment("asr", 12, "Reload the page.")])
            context = build_context({"duration": 25}, speech, track([]))
            context["retrieval"] = "bm25+hashed_lexical"
            (folder / "video-context.json").write_text(json.dumps(context), encoding="utf-8")
            with patch("analyze.verify_frames", return_value=([], 3)) as probe:
                result = answer(folder, "What is the request timeout?", 200)
            anchor = probe.call_args.args[1]
            self.assertEqual((anchor["source"], anchor["start"]), ("asr", 1.5))
            step = next(s for s in result["trace"] if s.get("operation") == "targeted_frame_ocr")
            self.assertEqual((step["anchor"], step["terms"]), (anchor["id"], ["request", "timeout"]))
            with patch("analyze.verify_frames", side_effect=AssertionError("no relevant text anchor")):
                self.assertEqual(answer(folder, "What is the license?", 200)["status"], "insufficient_evidence")

    def test_failed_visual_stage_reuses_audio_and_changed_model_invalidates_it(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            audio = track([segment("asr", 1, "adjust timeout")])
            visual = track([segment("ocr", 1, "timeout=30")])
            with (patch("analyze.metadata", return_value={"duration": 10}),
                  patch("analyze.transcribe", return_value=audio) as transcribe,
                  patch("analyze.extract_visual", side_effect=[RuntimeError("interrupted"), visual]) as ocr):
                settings = Settings(asr_model="fixture-one", embedding_model="")
                with self.assertRaisesRegex(RuntimeError, "interrupted"):
                    index_video(folder, settings)
                self.assertTrue((folder / "audio-checkpoint.json").exists())
                self.assertFalse((folder / "visual-checkpoint.json").exists())
                self.assertEqual(index_video(folder, settings)["reused"], ["audio"])
                changed = Settings(asr_model="fixture-two", embedding_model="")
                self.assertEqual(index_video(folder, changed)["reused"], ["visual"])
                self.assertEqual((transcribe.call_count, ocr.call_count), (2, 2))


if __name__ == "__main__":
    unittest.main()
