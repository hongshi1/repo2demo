"""BM25 + cosine vector retrieval, RRF fusion, and marginal-cost evidence packing."""
from collections import Counter
import hashlib
import math
import re

import numpy as np


QUESTION_WORDS = frozenset(
    "a an the is are was were be do does did what which how when where of to in on for and or "
    "的 了 吗 呢 是 什么 多少 如何 哪个".split()
)


def tokenize(text):
    latin = re.findall(r"[a-z0-9_]+", text.lower())
    cjk = re.findall(r"[\u4e00-\u9fff]+", text)
    for run in cjk:
        latin.extend(run)
        latin.extend(run[i:i + 2] for i in range(len(run) - 1))
    return latin


def matching_terms(text, query_terms):
    """Also recognize field names split by ASR, for example 'time out' for 'timeout'."""
    pairs = re.findall(r"\b([a-z0-9_]+)\s+(?=([a-z0-9_]+)\b)", text.lower(), flags=re.ASCII)
    joined = {left + right for left, right in pairs}
    return query_terms.intersection(set(tokenize(text)) | joined)


def scene_anchor(packed, query_terms):
    """Choose a speech interval by query coverage, independently of context packing order."""
    candidates = []
    for row in packed:
        if row["source"] in {"asr", "subtitle"}:
            matched = matching_terms(row["text"], query_terms)
            if matched:
                candidates.append((row, matched))
    if not candidates:
        return None, set()

    best, terms = max(candidates, key=lambda pair: (len(pair[1]), pair[0]["score"]))
    if best["source"] == "subtitle":
        # Subtitles can lead or lag narration. Use the aligned utterance as the
        # frame clock only when it independently matches the same query terms.
        aligned = []
        for row, matched in candidates:
            if row["source"] == "asr" and terms <= matched:
                overlap = min(row["end"], best["end"]) - max(row["start"], best["start"])
                span = max(row["end"], best["end"]) - min(row["start"], best["start"])
                if span > 0 and overlap >= span / 2:
                    aligned.append((overlap / span, row))
        if aligned:
            best = max(aligned, key=lambda pair: pair[0])[1]
    return best, terms


def estimate_units(text):
    """Heuristic context units, explicitly not a provider tokenizer measurement."""
    cjk = len(re.findall(r"[\u4e00-\u9fff]", text))
    return max(1, cjk + math.ceil((len(text) - cjk) / 4))


def hashed_vector(text, dimensions=384):
    vector = np.zeros(dimensions, dtype=float)
    for token in tokenize(text):
        index = int.from_bytes(hashlib.blake2b(token.encode(), digest_size=4).digest(), "little") % dimensions
        vector[index] += 1
    norm = np.linalg.norm(vector)
    return (vector / norm if norm else vector).tolist()


class HybridIndex:
    def __init__(self, evidence, vectors=None, vector_kind="hashed_lexical"):
        self.evidence = evidence
        self.documents = [Counter(tokenize(e["text"])) for e in evidence]
        self.avg_length = sum(sum(d.values()) for d in self.documents) / max(1, len(self.documents))
        self.df = Counter(t for d in self.documents for t in d)
        self.vectors = np.array(vectors if vectors is not None else [hashed_vector(e["text"]) for e in evidence])
        self.vector_kind = vector_kind

    def search(self, query, limit=12, query_vector=None, source=None):
        terms = tokenize(query)
        n = len(self.documents)
        lexical = []
        for doc in self.documents:
            score, length = 0.0, sum(doc.values())
            for term in terms:
                tf = doc[term]
                if tf:
                    idf = math.log(1 + (n - self.df[term] + 0.5) / (self.df[term] + 0.5))
                    score += idf * tf * 2.5 / (tf + 1.5 * (0.25 + 0.75 * length / max(1, self.avg_length)))
            lexical.append(score)
        qv = np.array(query_vector if query_vector is not None else hashed_vector(query))
        if self.vectors.shape[1] != len(qv):
            raise ValueError("Embedding dimensions differ between query and index")
        norms = np.linalg.norm(self.vectors, axis=1) * np.linalg.norm(qv)
        dense = np.divide(self.vectors @ qv, norms, out=np.zeros(n), where=norms > 0)
        fused = np.zeros(n)
        for values in [np.array(lexical), dense]:
            order = np.argsort(-values, kind="stable")
            for rank, i in enumerate(order):
                if values[i] > 0:
                    fused[i] += 1 / (60 + rank + 1)
        order = sorted(range(n), key=lambda i: (-fused[i], self.evidence[i]["start"], i))
        return [{**self.evidence[i], "score": round(float(fused[i]), 6)} for i in order
                if fused[i] > 0 and (source is None or self.evidence[i]["source"] == source)][:limit]


def pack_evidence(candidates, budget):
    """Greedy score-per-new-unit selection. Identical source text is charged once."""
    selected, used, seen = [], 0, set()
    pending = list(candidates)
    while pending:
        ranked = []
        for i, item in enumerate(pending):
            key = " ".join(item["text"].split()).lower()
            cost = estimate_units(item["text"]) + 12
            if key in seen or cost + used > budget:
                continue
            diversity = 1.0 if item["source"] not in {e["source"] for e in selected} else 0.85
            ranked.append((item.get("score", 1) * diversity / cost, i, key, cost))
        if not ranked:
            break
        _, index, key, cost = max(ranked, key=lambda x: x[0])
        item = pending.pop(index)
        selected.append(item)
        seen.add(key)
        used += cost
    return selected, used
