"""Local video indexing and evidence-backed retrieval for the Spring Boot worker."""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path
import sys

import numpy as np

from media import build_context, extract_visual, metadata, parse_srt, transcribe, verify_frames
from retrieval import HybridIndex, QUESTION_WORDS, matching_terms, pack_evidence, scene_anchor, tokenize


@dataclass(frozen=True)
class Settings:
    enable_asr: bool = True
    enable_ocr: bool = True
    asr_model: str = os.getenv("REPO2DEMO_ASR_MODEL", "tiny")
    frame_interval: float = 2.0
    max_frames: int = 360
    max_duration_seconds: int = 7200
    embedding_model: str = os.getenv("REPO2DEMO_EMBED_MODEL", "")


def write(folder, name, payload):
    path = folder / name
    pending = path.with_suffix(".tmp")
    pending.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    pending.replace(path)


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


@contextmanager
def index_lock(folder):
    # Keep a lock in the media process so a surviving child can finish after a JVM crash.
    with (folder / "index.lock").open("a+b") as handle:
        handle.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.lockf(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB, 1)
        except (BlockingIOError, PermissionError, OSError):
            raise SystemExit(75)
        yield


def embed(model_name, texts):
    from sentence_transformers import SentenceTransformer

    model = SentenceTransformer(model_name, device="cpu")
    vectors = model.encode(texts, normalize_embeddings=True, show_progress_bar=False)
    return vectors.tolist()


def index_video(folder, settings, reuse=True):
    status_path = folder / "media-status.json"
    status = {"stage": "probing", "completed": [], "reused": []}

    def progress(stage):
        status["stage"] = stage
        write(folder, status_path.name, status)

    progress("probing")
    meta = metadata(folder / "video.mp4")
    if meta["duration"] > settings.max_duration_seconds:
        raise ValueError("Video duration exceeds two hours")
    captions = folder / "captions.srt"
    if captions.is_file():
        if captions.stat().st_size > 1024**2:
            raise ValueError("Subtitle file is larger than 1 MiB")
        segments = parse_srt(captions.read_text(encoding="utf-8-sig"), meta["duration"])
    else:
        segments = []
    workers = {
        "audio": (transcribe, (folder, settings)),
        "visual": (extract_visual, (folder, settings, meta)),
    }
    signatures = {"audio": f"asr-window-v1/{settings.asr_model}",
                  "visual": f"scene-ocr-v3/{settings.frame_interval}/{settings.max_frames}"}
    if not settings.enable_asr:
        signatures["audio"] += "/disabled"
    if not settings.enable_ocr:
        signatures["visual"] += "/disabled"
    evidence = {}
    failures = {}
    progress("extracting")
    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = {}
        for key, (operation, args) in workers.items():
            checkpoint = folder / (key + "-checkpoint.json")
            cached = read(checkpoint) if reuse and checkpoint.is_file() else {}
            if cached.get("signature") == signatures[key]:
                evidence[key] = cached
                status["completed"].append(key)
                status["reused"].append(key)
            else:
                futures[executor.submit(operation, *args)] = key
        progress("extracting")
        for future in as_completed(futures):
            key = futures[future]
            try:
                result = future.result()
                if result["engine"] == "unavailable":
                    raise RuntimeError(result["warnings"][0])
                write(folder, key + "-checkpoint.json", {**result, "signature": signatures[key]})
                evidence[key] = result
                status["completed"].append(key)
            except Exception as error:
                failures[key] = str(error)
            progress("extracting")
    if failures:
        raise RuntimeError("Extraction failed: " + json.dumps(failures, ensure_ascii=False))
    progress("indexing")
    audio = {**evidence["audio"], "segments": evidence["audio"]["segments"] + segments}
    context = build_context(meta, audio, evidence["visual"])
    context["engines"]["subtitles"] = "srt" if segments else None
    chapters = context["chapters"]
    selected = np.linspace(0, len(chapters) - 1, min(6, len(chapters)), dtype=int)
    context["overview"] = " / ".join(chapters[position]["summary"] for position in selected)
    context["source_counts"] = {
        source: sum(item["source"] == source for item in context["evidence"])
        for source in ("asr", "subtitle", "ocr")
    }
    model = settings.embedding_model
    if model:
        vectors = embed(model, [item["text"] for item in context["evidence"]])
        write(folder, "embeddings.json", {"model": model, "vectors": vectors})
    context["retrieval"] = "bm25+embedding" if model else "bm25+hashed_lexical"
    write(folder, "video-context.json", context)
    progress("done")
    return {"stage": "done", "source_counts": context["source_counts"],
            "retrieval": context["retrieval"], "reused": status["reused"]}


def answer(folder, question, budget):
    ctx = read(folder / "video-context.json")
    terms = set(tokenize(question))
    if not terms or len(question) > 500:
        raise ValueError("Question should contain between 1 and 500 characters with searchable text")
    path = folder / "embeddings.json"
    vectors, query_vector = None, None
    if ctx["retrieval"] == "bm25+embedding":
        entry = read(path)
        vectors = entry["vectors"]
        query_vector = embed(entry["model"], [question])[0]
    mode = "summary" if terms & {"summary", "summarize", "摘要", "总结", "概括"} else "search"
    query_terms = terms - QUESTION_WORDS
    trace = [{"role": "planner", "mode": mode, "budget": budget}]
    rows = ctx["evidence"]
    index = HybridIndex(rows, vectors, ctx["retrieval"])
    if mode == "summary":
        chapters = ctx["chapters"]
        positions = np.linspace(0, len(chapters) - 1, min(10, len(chapters)), dtype=int)
        each_chapter = {chapters[position]["evidence_ids"][0] for position in positions}
        hits = [{**item, "score": 1} for item in rows if item["id"] in each_chapter]
    else:
        hits = index.search(question, limit=18, query_vector=query_vector)
        similarities = np.array(vectors) @ np.array(query_vector) if vectors is not None else None
        similarities_by_id = dict(zip((r["id"] for r in rows), similarities)) if similarities is not None else {}
        hits = [e for e in hits if matching_terms(e["text"], query_terms) or similarities_by_id.get(e["id"], 0) >= 0.30]
    trace.append({"role": "executor", "operation": "retrieve", "candidates": len(hits)})
    packed, cost = pack_evidence(hits, budget)
    seed, terms_to_recheck = scene_anchor(packed, query_terms) if mode == "search" else (None, set())
    if seed:

        def matches_scene(item):
            return (item["source"] == "ocr" and item["start"] <= seed["end"] + 4
                    and item["end"] >= seed["start"] - 4
                    and bool(matching_terms(item["text"], terms_to_recheck)))

        if not any(matches_scene(item) for item in packed):
            nearby = [item for item in rows if matches_scene(item)]
            if not nearby and terms_to_recheck and budget - cost >= 60:
                nearby, examined = verify_frames(folder, seed, ctx["metadata"]["duration"], terms_to_recheck, matching_terms)
                rows = rows + nearby
                trace.append({"role": "executor", "operation": "targeted_frame_ocr",
                              "frames": examined, "matched": len(nearby),
                              "anchor": seed["id"], "terms": sorted(terms_to_recheck)})
            supplement, added_cost = pack_evidence(nearby[:8], budget - cost)
            packed += supplement
            cost += added_cost
            trace.append({"role": "executor", "operation": "nearby_source_retrieval",
                          "evidence_ids": [item["id"] for item in supplement]})
    by_id = {source["id"]: source for source in rows}
    verified = []
    # Reserve visible space for successful supplemental evidence even when the initial retrieval was full.
    ordered = packed if len(packed) <= 10 else packed[:8] + packed[-2:]
    for evidence in ordered:
        source = by_id.get(evidence["id"])
        if source and source["text"] == evidence["text"] and 0 <= source["start"] < source["end"]:
            verified.append(source)
    trace.append({"role": "critic", "operation": "verify_source_and_time", "accepted": len(verified)})
    return {"status": "evidence_found" if verified else "insufficient_evidence", "mode": mode,
            "claims": [{"evidence_id": row["id"], "quote": row["text"],
                        "start": row["start"], "end": row["end"], "source": row["source"],
                        "frame": row.get("frame")} for row in verified],
            "trace": trace, "estimated_context_units": cost, "retrieval": ctx["retrieval"]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["index", "query"])
    parser.add_argument("folder", type=Path)
    parser.add_argument("--question", default="")
    parser.add_argument("--budget", type=int, default=900, choices=range(80, 4001), metavar="80..4000")
    args = parser.parse_args()
    try:
        if args.action == "index":
            with index_lock(args.folder):
                result = index_video(args.folder, Settings())
        else:
            result = answer(args.folder, args.question, args.budget)
        print(json.dumps(result, ensure_ascii=True), flush=True)
    except Exception as error:
        if args.action == "index":
            current = args.folder / "media-status.json"
            previous = read(current) if current.is_file() else {}
            write(args.folder, current.name, {**previous, "failedStage": previous.get("stage"),
                                              "stage": "failed", "error": str(error)[:350]})
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
