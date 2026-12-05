"""Deterministic gate — the last word on what enters memory.db.

Model output is advisory; this code decides. Mirrors the deployed
MemoryCurator rules: credential double-check, sensitive-category handling,
forced actor scope, and promotion thresholds (confidence >= 0.80 AND
durability >= 0.75).

Sensitivity policy (user-controlled, 2026-08-07 decision):
- strict:   identity-category content is rejected outright (deployed default).
- personal: identity-category content is stored but flagged sensitivity=high;
            recall-time controls decide where it may surface.
Credentials are never stored under any policy.
"""

from __future__ import annotations

import re

from .secretfilter import scrub

CONFIDENCE_FLOOR = 0.80
DURABILITY_FLOOR = 0.75

_SENSITIVE = re.compile(
    r"(?i)\b(kyc|passport|ssn|social security|seed phrase|private key|"
    r"driver'?s license|id card number)\b"
    r"|护照|身份证号|社保号|助记词|私钥"
)


def evaluate(candidate: dict, *, policy: str, actor_id: str) -> dict:
    """Return a gate decision: {status, sensitivity, reason} for one candidate."""
    content = (candidate.get("content") or "").strip()
    if not content:
        return {"status": "rejected", "sensitivity": "none", "reason": "empty content"}

    _, credential_hits = scrub(content)
    if credential_hits:
        return {"status": "rejected", "sensitivity": "high",
                "reason": f"credential pattern: {','.join(credential_hits)}"}

    sensitivity = "none"
    if _SENSITIVE.search(content):
        if policy != "personal":
            return {"status": "rejected", "sensitivity": "high",
                    "reason": "sensitive category under strict policy"}
        sensitivity = "high"

    if not actor_id:
        return {"status": "rejected", "sensitivity": sensitivity,
                "reason": "no trusted actor_id"}

    try:
        confidence = float(candidate.get("confidence", 0))
        durability = float(candidate.get("durability", 0))
    except (TypeError, ValueError):
        return {"status": "rejected", "sensitivity": sensitivity,
                "reason": "non-numeric confidence/durability"}

    if confidence >= CONFIDENCE_FLOOR and durability >= DURABILITY_FLOOR:
        status, reason = "approved", f"promoted c={confidence:.2f} d={durability:.2f}"
    else:
        status, reason = "candidate", f"below floor c={confidence:.2f} d={durability:.2f}"
    return {"status": status, "sensitivity": sensitivity, "reason": reason}


def clamp_importance(value) -> int:
    try:
        return max(0, min(3, int(value)))
    except (TypeError, ValueError):
        return 1
