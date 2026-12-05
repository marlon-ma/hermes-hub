"""Post-distill contradiction pass (Zep-style validity for stateful facts).

When a newer archived conversation states something that replaces an older
stored fact (new job, changed immigration status, new address), the two facts
would otherwise compete forever in both recall and the Memory page. This pass:

  1. finds new approved memories from the current import that plausibly talk
     about the same thing as an older approved memory (shared entity in the
     graph, or high token overlap),
  2. asks the curator model which pairs are true replacements
     (``supersede`` vs ``keep_both``),
  3. deterministically marks the old row ``superseded`` with ``valid_to`` set
     to the new fact's observation time.

History is preserved — nothing is deleted, and the recall engine's lifecycle
filter (status + valid_to) already hides superseded rows. The model is only an
advisor: the pass refuses to supersede when the new fact is not newer, and a
parse failure degrades to keeping both.
"""

from __future__ import annotations

import json
import pathlib
import sys
from datetime import datetime

from . import MEMORY_DB
from . import memorydb
from .distill import _tokens, _call_json
from .engines import make_engine


SUPERSEDE_SYSTEM = """You are the memory Curator for a personal AI assistant. A user's NEWER \
archived conversation produced a fact that may replace an OLDER stored fact about the same thing.

For each pair decide:
- "supersede": the new fact directly replaces the old one — same subject and same property, with a \
newer state. Examples: new employer vs old employer, "EAD card received" vs "EAD pending", new \
address vs old address.
- "keep_both": anything else. Complementary facts about different aspects, preferences that still \
hold, decisions that were not reversed, facts about different people/entities, or any doubt.

Never supersede merely because the new text is newer or better worded. Only a genuine state \
replacement counts.

Input: {"pairs":[{"pair_id":0,"new":"<new fact>","new_observed_at":"<iso date>","old":"<old fact>","old_observed_at":"<iso date>"}]}
Respond with ONLY this JSON, no prose:
{"decisions":[{"pair_id":0,"action":"supersede|keep_both","reason":"..."}]}
Every input pair_id must appear exactly once."""


def _load_pairs(conn, job_id: str, max_pairs: int) -> list[dict]:
    """Candidate (new, old) pairs for one import job.

    A pair is plausible when the two facts share at least one entity in the
    graph (memory_entity_links) or have >= 55% token overlap, AND the new fact
    was observed after the old one (a newer statement cannot be superseded by
    an older one). The old side must still be approved.
    """
    new_rows = conn.execute(
        """
        SELECT id, content, observed_at FROM memories
        WHERE status = 'approved'
          AND json_extract(metadata, '$.job_id') = ?
        ORDER BY observed_at DESC
        """,
        (job_id,),
    ).fetchall()
    if not new_rows:
        return []
    new_ids = [str(row["id"]) for row in new_rows]
    placeholders = ",".join("?" * len(new_ids))
    old_rows = conn.execute(
        f"""
        SELECT id, content, observed_at FROM memories
        WHERE status = 'approved' AND id NOT IN ({placeholders})
        """,
        new_ids,
    ).fetchall()
    if not old_rows:
        return []

    # entity-sharing pairs first (graph-backed), then token-overlap pairs.
    shared = conn.execute(
        f"""
        SELECT DISTINCT l_new.memory_id AS new_id, l_old.memory_id AS old_id
        FROM memory_entity_links l_new
        JOIN memory_entity_links l_old
          ON l_old.entity_id = l_new.entity_id
        WHERE l_new.memory_id IN ({placeholders})
          AND l_old.memory_id NOT IN ({placeholders})
        """,
        new_ids + new_ids,
    ).fetchall()
    pairs: dict[tuple[str, str], dict] = {}
    for row in shared:
        pairs[(str(row["new_id"]), str(row["old_id"]))] = {}

    by_id_new = {str(row["id"]): row for row in new_rows}
    by_id_old = {str(row["id"]): row for row in old_rows}
    new_tokens = {str(row["id"]): _tokens(str(row["content"])) for row in new_rows}
    for row in old_rows:
        old_id = str(row["id"])
        old_tokens = _tokens(str(row["content"]))
        for new_id, tokens in new_tokens.items():
            if (new_id, old_id) in pairs:
                continue
            overlap = len(tokens & old_tokens)
            if overlap and overlap / max(min(len(tokens), len(old_tokens)), 1) >= 0.55:
                pairs[(new_id, old_id)] = {}

    # Deterministic guard: only a genuinely newer fact can supersede.
    pairs = {
        key: value
        for key, value in pairs.items()
        if _ts(by_id_new[key[0]]["observed_at"]) and _ts(by_id_old[key[1]]["observed_at"])
        and _ts(by_id_new[key[0]]["observed_at"]) >= _ts(by_id_old[key[1]]["observed_at"])
    }
    ordered = sorted(
        pairs,
        key=lambda key: (
            _ts(by_id_new[key[0]]["observed_at"]) or 0,
            by_id_new[key[0]]["content"],
        ),
        reverse=True,
    )
    result: list[dict] = []
    for pair_id, (new_id, old_id) in enumerate(ordered[:max_pairs]):
        new_row = by_id_new[new_id]
        old_row = by_id_old[old_id]
        result.append({
            "pair_id": pair_id,
            "new_id": new_id,
            "old_id": old_id,
            "new": new_row["content"],
            "new_observed_at": new_row["observed_at"] or "",
            "old": old_row["content"],
            "old_observed_at": old_row["observed_at"] or "",
        })
    return result


def _ts(value: object) -> float:
    """Parse an ISO timestamp to epoch for ordering; 0 when unparseable."""
    if not value:
        return 0.0
    try:
        text = str(value)
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        return datetime.fromisoformat(text).timestamp()
    except (TypeError, ValueError):
        return 0.0


def run_supersede(
    data_dir: pathlib.Path,
    *,
    engine_name: str = "openai",
    model: str | None = None,
    job_id: str = "adhoc",
    max_pairs: int = 200,
) -> dict:
    """Run the contradiction pass for one import job. Best-effort by design."""
    conn = memorydb.connect(data_dir / MEMORY_DB)
    try:
        pairs = _load_pairs(conn, job_id, max_pairs)
        if not pairs:
            return {"pairs": 0, "superseded": 0, "kept": 0}
        engine = make_engine(engine_name, model)
        payload = {"pairs": [
            {"pair_id": p["pair_id"], "new": p["new"],
             "new_observed_at": p["new_observed_at"][:10],
             "old": p["old"], "old_observed_at": p["old_observed_at"][:10]}
            for p in pairs
        ]}
        try:
            reply = _call_json(engine, SUPERSEDE_SYSTEM, json.dumps(payload, ensure_ascii=False))
        except Exception:
            # Advisor failure must never hurt the import: keep both.
            return {"pairs": len(pairs), "superseded": 0, "kept": len(pairs),
                    "error": "model_reply_unparseable"}
        decisions = {
            int(decision["pair_id"]): decision
            for decision in reply.get("decisions", [])
            if isinstance(decision, dict)
            and isinstance(decision.get("pair_id"), int)
        }
        superseded = 0
        kept = 0
        for pair in pairs:
            decision = decisions.get(pair["pair_id"], {})
            if decision.get("action") != "supersede":
                kept += 1
                continue
            result = memorydb.mark_superseded(
                conn,
                pair["old_id"],
                valid_to=pair["new_observed_at"] or "",
                superseded_by=pair["new_id"],
                reason=decision.get("reason") or "newer_fact_replaces_old",
            )
            if result:
                superseded += 1
            else:
                kept += 1
        return {"pairs": len(pairs), "superseded": superseded, "kept": kept}
    finally:
        conn.close()


def main_supersede(argv: list[str]) -> int:
    import argparse
    parser = argparse.ArgumentParser(prog="personal_import supersede")
    parser.add_argument("--data-dir", type=pathlib.Path, required=True)
    parser.add_argument("--job-id", default="adhoc")
    parser.add_argument("--engine", choices=("anthropic", "openai", "mock"), default="openai")
    parser.add_argument("--model", default=None)
    parser.add_argument("--max-pairs", type=int, default=200)
    args = parser.parse_args(argv)
    summary = run_supersede(
        args.data_dir,
        engine_name=args.engine,
        model=args.model,
        job_id=args.job_id,
        max_pairs=args.max_pairs,
    )
    json.dump(summary, sys.stdout, ensure_ascii=False, indent=2)
    print()
    return 0
