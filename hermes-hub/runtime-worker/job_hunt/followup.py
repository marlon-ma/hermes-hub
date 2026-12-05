"""What happens after the application goes out.

Two jobs: read the replies that arrive and move the card, and nudge once when
nothing arrives at all.

Classification is deliberately conservative. Moving a card to "Interview"
because a mail says "interview" would misread every automated "your application
is under review — the interview process has five stages" acknowledgement, so
rejection and scheduling language is matched on the phrases that only appear
when a human means them.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta

# Ordered: the first pattern that matches wins, and rejection is checked first
# because a rejection letter often also describes the process it ended.
_RULES: list[tuple[str, re.Pattern[str]]] = [
    ("rejected", re.compile(
        r"\b(?:not\s+(?:be\s+)?(?:moving|proceeding)\s+forward"
        r"|decided\s+(?:not\s+to\s+(?:move|proceed)|to\s+move\s+forward\s+with\s+other)"
        r"|will\s+not\s+be\s+moving"
        r"|unfortunately[^.]{0,80}\b(?:not|other candidates)"
        r"|position\s+has\s+been\s+filled"
        r"|pursuing\s+other\s+candidates)\b", re.I)),
    ("offer", re.compile(
        r"\b(?:offer\s+of\s+employment|pleased\s+to\s+offer|extend\s+(?:you\s+)?an\s+offer)\b", re.I)),
    ("interview", re.compile(
        r"\b(?:schedule\s+(?:a|an|some)\s+(?:time|call|interview|chat)"
        r"|invite\s+you\s+to\s+(?:an?\s+)?(?:interview|conversation)"
        r"|available\s+for\s+a\s+(?:call|chat|conversation)"
        r"|book\s+a\s+time"
        r"|set\s+up\s+a\s+(?:call|time|chat))\b", re.I)),
    ("screening", re.compile(
        r"\b(?:recruiter\s+screen|initial\s+(?:call|screen)|phone\s+screen"
        r"|next\s+steps?\s+in\s+(?:the|our)\s+process)\b", re.I)),
    ("acknowledged", re.compile(
        r"\b(?:thank\s+you\s+for\s+(?:your\s+)?(?:applying|application|your\s+interest)"
        r"|we(?:'ve|\s+have)\s+received\s+your\s+application"
        r"|application\s+(?:has\s+been\s+)?received)\b", re.I)),
]

# An acknowledgement is a robot; everything above it implies a person read it.
AUTOMATED = {"acknowledged"}


def classify(subject: str | None, body: str | None) -> str | None:
    """The status a reply implies, or None when it says nothing decisive."""
    text = f"{subject or ''}\n{body or ''}"
    if not text.strip():
        return None
    for status, pattern in _RULES:
        if pattern.search(text):
            return status
    return None


def next_follow_up(
    *,
    applied_at: str | None,
    follow_up_count: int,
    after_days: int,
    max_follow_ups: int,
    last_reply_at: str | None = None,
) -> str | None:
    """When to nudge next, or None when nudging is finished.

    A reply of any kind ends the nudging: once someone has written back, a
    scheduled "just checking in" is noise at best.
    """
    if last_reply_at or follow_up_count >= max_follow_ups or not applied_at:
        return None
    try:
        base = datetime.fromisoformat(str(applied_at).replace("Z", "+00:00"))
    except ValueError:
        return None
    if base.tzinfo is None:
        base = base.replace(tzinfo=UTC)
    # Each nudge waits longer than the last: a week, then a fortnight.
    return (base + timedelta(days=after_days * (follow_up_count + 1))).isoformat()


def due(follow_up_at: str | None, now: datetime | None = None) -> bool:
    if not follow_up_at:
        return False
    try:
        when = datetime.fromisoformat(str(follow_up_at).replace("Z", "+00:00"))
    except ValueError:
        return False
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return when <= (now or datetime.now(UTC))


def nudge_body(posting: dict, applicant: dict, attempt: int) -> str:
    """A short, non-pestering check-in. Two sentences; no second ask."""
    name = applicant.get("full_name") or ""
    role = posting.get("title") or "the role"
    company = posting.get("company")
    opening = "Following up on my application" if attempt <= 1 else "One last note on my application"
    return (
        f"Hello,\n\n{opening} for {role}"
        f"{' at ' + company if company else ''}. "
        "I am still interested and happy to share anything else that would help.\n\n"
        f"Best regards,\n{name}".rstrip()
    )
