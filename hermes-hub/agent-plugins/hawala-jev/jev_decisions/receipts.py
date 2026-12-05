"""Decision receipts: what was asked, what came back, never the evidence.

One JSONL line per decision under `$HERMES_HOME/jev/receipts.jsonl` so an
operator can audit which model answered what, with which confidence, without
the file ever holding the state that was sent. Rotates at 5 MB, keeps one
previous file, and is best-effort: a receipt failure must never fail a turn.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

MAX_BYTES = 5 * 1024 * 1024


def answer_summary(answers: dict[str, Any]) -> dict[str, Any]:
    """Compact, evidence-free view of an answer set for logs and receipts."""
    summary: dict[str, Any] = {}
    for name, answer in answers.items():
        kind = answer.get("type")
        value = answer.get(kind) if kind in {"noul", "choice", "score"} else None
        entry: dict[str, Any] = {"type": kind, "value": value}
        if "confidence" in answer:
            entry["confidence"] = answer["confidence"]
        summary[name] = entry
    return summary


class ReceiptLog:
    def __init__(self, path: Path | None = None) -> None:
        home = Path(os.environ.get("HERMES_HOME", "/opt/data"))
        self.path = path or home / "jev" / "receipts.jsonl"

    def record(self, kind: str, **fields: Any) -> None:
        record = {"ts": round(time.time(), 3), "kind": kind, **fields}
        record.pop("state", None)
        try:
            self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if self.path.exists() and self.path.stat().st_size > MAX_BYTES:
                os.replace(self.path, self.path.with_suffix(".jsonl.1"))
            descriptor = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(descriptor, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
        except OSError:
            return
