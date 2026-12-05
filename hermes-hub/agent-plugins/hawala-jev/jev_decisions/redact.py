"""Egress hygiene for the evidence a decision request carries.

Mirrors the shapes in `lib/redaction-patterns.ts` (the Hub's publish-time
redactor) so both sides agree on what must never leave the trust boundary.
Structured secrets refuse the request outright; contact details are replaced
with typed tokens because they rarely carry the judgment and a third party has
no business receiving them. This is a warning mechanism, not a security
control: it catches the shapes people paste by accident.
"""

from __future__ import annotations

import re

SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private_key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")),
    ("aws_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("google_key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("slack_token", re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")),
    ("provider_key", re.compile(r"\b(?:sk|sb|ghp|github_pat)_[A-Za-z0-9_-]{12,}\b")),
    ("bearer", re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b", re.IGNORECASE)),
)
_EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_CARD = re.compile(r"\b(?:\d[ -]?){13,19}\b")


def luhn_valid(digits: str) -> bool:
    if not 13 <= len(digits) <= 19 or not digits.isdigit():
        return False
    total = 0
    double = False
    for char in reversed(digits):
        value = ord(char) - 48
        if double:
            value *= 2
            if value > 9:
                value -= 9
        total += value
        double = not double
    return total % 10 == 0


def find_secrets(text: str) -> list[str]:
    """Kinds of structured secrets present in `text`, in pattern order."""
    return [kind for kind, pattern in SECRET_PATTERNS if pattern.search(text)]


def redact_contacts(text: str) -> str:
    """Replace emails and Luhn-valid card numbers with typed tokens."""
    text = _EMAIL.sub("[REDACTED:email]", text)

    def card(match: re.Match[str]) -> str:
        digits = re.sub(r"[ -]", "", match.group(0))
        return "[REDACTED:card]" if luhn_valid(digits) else match.group(0)

    return _CARD.sub(card, text)
