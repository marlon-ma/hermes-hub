"""Controlled ingestion from reviewed company-knowledge artifacts only."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path
import uuid

from .engine import ContextMemoryStore, MemoryRecord, MemoryScope, SourceType


def ingest_approved_markdown(path: Path | str, store: ContextMemoryStore) -> int:
    """Import top-level bullet facts from a reviewed Markdown source.

    This intentionally accepts an explicit local file only. It does not read
    session transcripts, scrape Slack, or call an LLM to invent facts.
    Stable UUIDs make reruns idempotent and preserve retrieval counters.
    """
    source = Path(path)
    if not source.is_file():
        raise FileNotFoundError(source)
    count = 0
    for line_number, line in enumerate(source.read_text(encoding="utf-8").splitlines(), start=1):
        text = line.strip()
        if not text.startswith("- "):
            continue
        content = text[2:].strip()
        if not content:
            continue
        anchor = f"{source}#L{line_number}"
        record = MemoryRecord.new(
            content=content,
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            source_anchor=anchor,
            authority=3,
            importance=2,
        )
        stable_id = str(uuid.uuid5(uuid.NAMESPACE_URL, anchor + "\n" + content))
        store.upsert(replace(record, id=stable_id))
        count += 1
    return count
