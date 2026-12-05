"""Distill stage: archive.db -> Extractor -> dedupe -> Curator -> gate -> memory.db.

The Extractor and Curator are advisors bound by JSON contracts; gate.py holds
write authority. Checkpoints in archive.db make the stage resumable, and
distilled_hash bookkeeping makes it incremental across repeat imports.

Chunks are independent, so --parallel runs the model calls concurrently
(IO-bound: 47 chunks x 2 calls is ~75min serial, ~15-20min at 4 workers).
Correctness is preserved by a single writer lock: dedupe, upsert, graph
writes, checkpoints and progress all happen under it, so cross-chunk
duplicates cannot slip in no matter how chunks interleave.
"""

from __future__ import annotations

import json
import pathlib
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

from . import ARCHIVE_DB, MEMORY_DB
from . import archive as archive_mod
from . import gate, memorydb
from .chunker import build_chunks
from .engines import make_engine, parse_json_reply
from .pipeline import Progress

EXTRACTOR_SYSTEM = """You are the memory Extractor for a personal AI assistant. You read archived \
conversations a user had with AI assistants and extract durable facts worth remembering long-term.

For EACH conversation in the input, output:
- tags: 1-3 topical labels from: personal, work, finance, health, legal, travel, tech, learning, other
- candidates: 0-5 memory candidates. Only durable information about the USER: identity facts, stable \
preferences, decisions made, ongoing projects, relationships, recurring constraints. NOT: one-off \
questions, generic knowledge the assistant explained, transient logistics, anything about third \
parties with no lasting relevance to the user.
- entities: 0-8 durable named things the user works with or cares about (people, organizations, \
 projects, places, topics, tools). Each: {"name":"canonical display name","type":"person|organization|project|place|topic|tool|other"}.
- relations: 0-10 durable relationships BETWEEN those entities (or between an entity and the user). \
 Each: {"subject":"<entity name>","predicate":"<lowercase verb phrase>","object":"<entity name>"}. \
 Good predicates: works_at, owns, built, manages, prefers, lives_in, part_of, collaborates_with, uses, related_to.

Each candidate: a single self-contained English sentence (resolve pronouns, use absolute dates), plus \
kind (fact|preference|decision|project), confidence 0-1 (how certain the conversation supports it), \
durability 0-1 (how likely still true in a year), importance 0-3, and entity_refs: names (from the \
entities list, in the same spelling) that this candidate is about.

Respond with ONLY this JSON, no prose:
{"conversations":[{"conv_id":"<id from the ## header>","tags":[...],"entities":[{"name":"...","type":"..."}],"relations":[{"subject":"...","predicate":"...","object":"..."}],"candidates":[{"content":"...","kind":"...","confidence":0.0,"durability":0.0,"importance":0,"entity_refs":["..."]}]}]}
Skip conversations with nothing durable (empty candidates array). Quality over quantity."""

CURATOR_SYSTEM = """You are the memory Curator for a personal AI assistant. You receive memory candidates \
extracted from a user's archived conversations. For each, decide: retain or drop. Drop near-duplicates \
within this batch, trivia, stale or one-off items. You may adjust confidence, durability and importance \
(0-3). You may NOT rewrite content or change what a memory is about.

Input JSON: {"candidates":[{"i":0,"content":"...","kind":"...","confidence":0.0,"durability":0.0,"importance":0}]}
Respond with ONLY this JSON, no prose:
{"decisions":[{"i":0,"action":"retain|drop","confidence":0.0,"durability":0.0,"importance":0,"reason":"..."}]}
Every input index must appear exactly once in decisions."""

_TOKEN = re.compile(r"[a-z0-9一-鿿]+")


class ChunkFailure(RuntimeError):
    """A chunk whose model calls never produced parseable JSON."""


def _call_json(engine, system: str, user: str, attempts: int = 3) -> dict:
    last: Exception | None = None
    for _ in range(attempts):
        try:
            return parse_json_reply(engine.complete(system, user))
        except (json.JSONDecodeError, ValueError) as exc:
            last = exc
    raise ChunkFailure(f"unparseable model reply after {attempts} attempts: {last}")


def _tokens(text: str) -> set[str]:
    return set(_TOKEN.findall(text.lower()))


def _is_duplicate(content: str, seen: list[set[str]]) -> bool:
    tokens = _tokens(content)
    if not tokens:
        return True
    for other in seen:
        overlap = len(tokens & other)
        if overlap / max(min(len(tokens), len(other)), 1) >= 0.75:
            return True
    return False


def _parse_extraction(
    conn,
    chunk: dict,
    extraction: dict,
) -> tuple[list[dict], list[dict], list[dict]]:
    """Turn one extractor reply into candidates/entities/relations.

    Writes conversation tags (archive db). Caller holds the writer lock when
    this runs under --parallel.
    """
    candidates: list[dict] = []
    conv_entities: list[dict] = []
    conv_relations: list[dict] = []
    # Observation time comes from the archived conversation itself (per-message
    # timestamps are already captured by the archive layer). The extractor
    # sees the conversation start date in the chunk header; stamping the
    # deterministic value here means memory.db carries the real "when did the
    # user say this" instead of the import batch time.
    conv_ids = [cid for cid in chunk.get("conv_ids") or [] if cid]
    times: dict[str, tuple[str, str]] = {}
    if conv_ids:
        placeholders = ",".join("?" * len(conv_ids))
        for conv in conn.execute(
            f"SELECT id, started_at, ended_at FROM conversations "
            f"WHERE id IN ({placeholders})",
            conv_ids,
        ):
            times[str(conv["id"])] = (
                str(conv["started_at"] or ""),
                str(conv["ended_at"] or ""),
            )
    for conv_result in extraction.get("conversations", []):
        conv_id = conv_result.get("conv_id") or ""
        if conv_id in chunk["conv_ids"] and conv_result.get("tags"):
            archive_mod.set_tags(conn, conv_id, [str(t) for t in conv_result["tags"]][:3])
        for entry in conv_result.get("entities", []) or []:
            if isinstance(entry, dict) and isinstance(entry.get("name"), str) and entry["name"].strip():
                conv_entities.append({
                    "name": entry["name"].strip(),
                    "type": str(entry.get("type") or "other"),
                })
        for entry in conv_result.get("relations", []) or []:
            if isinstance(entry, dict):
                conv_relations.append(entry)
        for cand in conv_result.get("candidates", []) or []:
            if isinstance(cand, dict) and cand.get("content"):
                cand["conv_id"] = conv_id
                started, ended = times.get(conv_id, ("", ""))
                cand["observed_at"] = started or ended or ""
                candidates.append(cand)
    return candidates, conv_entities, conv_relations


def _curate(engine, fresh: list[dict]) -> dict[int, dict]:
    """Advisory retain/drop pass. No DB access, safe to run concurrently."""
    decisions_by_index: dict[int, dict] = {}
    if fresh:
        curator_input = json.dumps({"candidates": [
            {"i": i, "content": c["content"], "kind": c.get("kind", "fact"),
             "confidence": c.get("confidence", 0), "durability": c.get("durability", 0),
             "importance": c.get("importance", 1)}
            for i, c in enumerate(fresh)
        ]}, ensure_ascii=False)
        try:
            curation = _call_json(engine, CURATOR_SYSTEM, curator_input)
        except ChunkFailure:
            # Curator is advisory; on persistent parse failure fall back to
            # retain-as-extracted — the deterministic gate still decides.
            curation = {"decisions": []}
        for decision in curation.get("decisions", []):
            if isinstance(decision, dict) and isinstance(decision.get("i"), int):
                decisions_by_index[decision["i"]] = decision
    return decisions_by_index


def run_distill(
    data_dir: pathlib.Path,
    *,
    policy: str,
    actor_id: str,
    engine_name: str = "anthropic",
    model: str | None = None,
    job_id: str = "adhoc",
    max_chunks: int | None = None,
    progress: Progress | None = None,
    parallel: int = 1,
) -> dict:
    progress = progress or Progress(None)
    engine = make_engine(engine_name, model)
    # --parallel runs process_chunk on worker threads. Every DB access inside
    # process_chunk is already serialized by write_lock, so sharing the two
    # connections is safe; check_same_thread=False simply lets SQLite allow
    # that sequential cross-thread use.
    conn = archive_mod.connect(data_dir / ARCHIVE_DB, check_same_thread=False)
    mem = memorydb.connect(data_dir / MEMORY_DB, check_same_thread=False)

    # Resume relies on distilled_hash alone: conversations already fully
    # distilled are excluded from pending, so chunk indexes never need to line
    # up across invocations. Checkpoints are written as a progress log only.
    pending = archive_mod.pending_conversations(conn)
    chunks = build_chunks(conn, pending)
    if max_chunks is not None:
        chunks = chunks[:max_chunks]

    seen_tokens = [_tokens(content) for _, content in memorydb.existing_contents(mem)]
    totals = {"candidates": 0, "deduped": 0, "retained": 0, "rejected": 0,
              "held_candidate": 0, "facts_retained": 0, "failed_chunks": 0}
    progress.emit(stage="distilling", chunks_total=len(chunks), chunks_done=0)

    # Single writer lock: dedupe, upsert, graph writes, checkpoints, progress
    # and the shared seen_tokens set are all guarded by it, so concurrent
    # chunks can never double-write an equivalent memory.
    write_lock = threading.Lock()
    completed = 0

    def process_chunk(chunk: dict, index: int) -> None:
        nonlocal completed
        try:
            extraction = _call_json(engine, EXTRACTOR_SYSTEM, chunk["text"])
        except ChunkFailure as exc:
            with write_lock:
                totals["failed_chunks"] += 1
                conn.execute(
                    "INSERT OR REPLACE INTO import_checkpoints (job_id, chunk_index, status, counts) "
                    "VALUES (?, ?, 'failed', ?)",
                    (job_id, index, json.dumps({"error": str(exc)[:300]})),
                )
                conn.commit()
                completed += 1
                progress.emit(stage="distilling", chunks_total=len(chunks),
                              chunks_done=completed, **totals)
            return

        with write_lock:
            candidates, conv_entities, conv_relations = _parse_extraction(
                conn, chunk, extraction)
            totals["candidates"] += len(candidates)
            fresh = []
            for cand in candidates:
                if _is_duplicate(cand["content"], seen_tokens):
                    totals["deduped"] += 1
                else:
                    fresh.append(cand)

        # Model call — outside the lock so one slow chunk does not stall the
        # other workers.
        decisions_by_index = _curate(engine, fresh)

        with write_lock:
            chunk_counts = {"written": 0}
            for i, cand in enumerate(fresh):
                decision = decisions_by_index.get(i, {"action": "retain"})
                if decision.get("action") != "retain":
                    totals["rejected"] += 1
                    continue
                # Re-check under the lock: another chunk may have written an
                # equivalent memory while this chunk ran its curator.
                if _is_duplicate(cand["content"], seen_tokens):
                    totals["deduped"] += 1
                    continue
                merged = {
                    "content": cand["content"].strip(),
                    "confidence": decision.get("confidence", cand.get("confidence", 0)),
                    "durability": decision.get("durability", cand.get("durability", 0)),
                }
                verdict = gate.evaluate(merged, policy=policy, actor_id=actor_id)
                if verdict["status"] == "rejected":
                    totals["rejected"] += 1
                    continue
                anchor = f"archive://{cand.get('conv_id') or 'unknown'}#chunk{index}"
                written = memorydb.upsert_memory(mem, {
                    "content": merged["content"],
                    "scope": "actor",
                    "actor_id": actor_id,
                    "source_type": "imported_archive",
                    "source_anchor": anchor,
                    "observed_at": cand.get("observed_at") or "",
                    "importance": gate.clamp_importance(
                        decision.get("importance", cand.get("importance", 1))),
                    "status": verdict["status"],
                    "sensitivity": verdict["sensitivity"],
                    "reason": verdict["reason"],
                    "metadata": {"job_id": job_id, "kind": cand.get("kind", "fact"),
                                 "policy": policy,
                                 "durability": round(float(merged["durability"] or 0), 3)},
                })
                if written:
                    refs = cand.get("entity_refs")
                    refs = [str(name) for name in refs if isinstance(name, str) and name.strip()] \
                        if isinstance(refs, list) else []
                    memorydb.record_memory_graph(
                        mem,
                        memorydb.memory_id(anchor, merged["content"]),
                        entities=conv_entities,
                        relations=conv_relations,
                        refs=refs,
                    )
                    seen_tokens.append(_tokens(merged["content"]))
                    chunk_counts["written"] += 1
                    if verdict["status"] == "approved":
                        totals["facts_retained"] += 1
                    else:
                        totals["held_candidate"] += 1
                totals["retained"] += 1

            if chunk["final_conv_ids"]:
                archive_mod.mark_distilled(conn, chunk["final_conv_ids"])
            conn.execute(
                "INSERT OR REPLACE INTO import_checkpoints (job_id, chunk_index, status, counts) "
                "VALUES (?, ?, 'done', ?)",
                (job_id, index, json.dumps(chunk_counts)),
            )
            conn.commit()
            mem.commit()
            completed += 1
            progress.emit(stage="distilling", chunks_total=len(chunks),
                          chunks_done=completed, **totals)

    if parallel > 1:
        with ThreadPoolExecutor(max_workers=parallel) as pool:
            # Preserve submission order; completion order is whatever the
            # gateway allows. A hard failure inside a chunk (non-ChunkFailure)
            # still aborts the run, same as serial.
            list(pool.map(
                lambda args: process_chunk(*args),
                ((chunk, index) for index, chunk in enumerate(chunks)),
            ))
    else:
        for index, chunk in enumerate(chunks):
            process_chunk(chunk, index)

    progress.emit(stage="done", chunks_total=len(chunks), **totals)
    conn.close()
    mem.close()
    return totals


def main_distill(argv: list[str]) -> int:
    import argparse

    parser = argparse.ArgumentParser(prog="personal_import distill")
    parser.add_argument("--data-dir", type=pathlib.Path, required=True)
    parser.add_argument("--job-dir", type=pathlib.Path, default=None)
    parser.add_argument("--job-id", default="adhoc")
    parser.add_argument("--policy", choices=("strict", "personal"), default="strict")
    parser.add_argument("--actor-id", required=True)
    parser.add_argument("--engine", choices=("anthropic", "openai", "mock"), default="anthropic")
    parser.add_argument("--model", default=None)
    parser.add_argument("--max-chunks", type=int, default=None)
    parser.add_argument("--parallel", type=int, default=1,
                        help="distil this many chunks concurrently (model calls are "
                             "IO-bound; 4 is a good default on 2-vCPU runtimes)")
    args = parser.parse_args(argv)
    totals = run_distill(
        args.data_dir, policy=args.policy, actor_id=args.actor_id,
        engine_name=args.engine, model=args.model, job_id=args.job_id,
        max_chunks=args.max_chunks, progress=Progress(args.job_dir),
        parallel=max(1, args.parallel),
    )
    json.dump(totals, sys.stdout, ensure_ascii=False, indent=2)
    print()
    return 0
