"""Pack pending conversations into distillation chunks along conversation
boundaries. The candidate budget is per conversation (not per chunk), so chunk
size never caps how much a large history can yield."""

from __future__ import annotations

import sqlite3

from . import archive as archive_mod

CHUNK_CHAR_BUDGET = 72_000  # ~24K tokens: keeps extractor output well within limits


def _render_conversation(conv: sqlite3.Row, messages: list[sqlite3.Row],
                         part: int | None = None, parts: int | None = None) -> str:
    part_note = f" (part {part}/{parts})" if part else ""
    header = (
        f"## Conversation [{conv['id']}] {conv['title']}{part_note}\n"
        f"source={conv['source']} started={conv['started_at'][:10]}\n"
    )
    lines = [header]
    for msg in messages:
        speaker = "User" if msg["role"] == "user" else "Assistant"
        lines.append(f"{speaker}: {msg['text']}\n")
    return "\n".join(lines)


def build_chunks(conn: sqlite3.Connection, pending: list[sqlite3.Row]) -> list[dict]:
    """Return chunks: {"text": str, "conv_ids": [...], "final_conv_ids": [...]}.

    final_conv_ids lists conversations whose last part is in this chunk —
    only those may be marked distilled when the chunk completes.
    """
    chunks: list[dict] = []
    current: dict = {"text_parts": [], "size": 0, "conv_ids": set(), "final_conv_ids": set()}

    def flush() -> None:
        nonlocal current
        if current["text_parts"]:
            chunks.append({
                "text": "\n".join(current["text_parts"]),
                "conv_ids": sorted(current["conv_ids"]),
                "final_conv_ids": sorted(current["final_conv_ids"]),
            })
        current = {"text_parts": [], "size": 0, "conv_ids": set(), "final_conv_ids": set()}

    for conv in pending:
        messages = archive_mod.messages_for(conn, conv["id"])
        if not messages:
            continue
        pieces: list[list[sqlite3.Row]] = [[]]
        size = 0
        for msg in messages:
            if size + len(msg["text"]) > CHUNK_CHAR_BUDGET and pieces[-1]:
                pieces.append([])
                size = 0
            pieces[-1].append(msg)
            size += len(msg["text"])
        total = len(pieces)
        for index, piece in enumerate(pieces, start=1):
            rendered = _render_conversation(
                conv, piece,
                part=index if total > 1 else None,
                parts=total if total > 1 else None,
            )
            if current["size"] + len(rendered) > CHUNK_CHAR_BUDGET and current["text_parts"]:
                flush()
            current["text_parts"].append(rendered)
            current["size"] += len(rendered)
            current["conv_ids"].add(conv["id"])
            if index == total:
                current["final_conv_ids"].add(conv["id"])
    flush()
    return chunks
