"""The cheap filter that runs before the model sees anything.

Discovery returns everything a company has open — Stripe alone publishes 574
roles. Scoring all of them would cost more than the job hunt is worth, so a
deterministic pass first throws out what the person has already said they do
not want. Only what survives is worth a model call.

Every rule here is one the owner wrote down in Setup. Nothing is inferred.
"""

from __future__ import annotations

import hashlib
import re
import urllib.parse
from dataclasses import dataclass

# Money in a JD is written a dozen ways; this catches the shapes that carry a
# real number ("$180,000", "180k", "USD 180000") and ignores the rest.
_COMP = re.compile(
    r"(?:\$|usd\s*|eur\s*|£)\s*(\d{2,3}(?:[,.]\d{3})+|\d{2,3})\s*(k\b)?",
    re.I,
)
_WORD = re.compile(r"[a-z0-9+#]+")


def normalize_url(url: str) -> str:
    """Strip the parts of a posting URL that vary between two sightings of the
    same job: tracking parameters, fragments, and a trailing slash."""
    parts = urllib.parse.urlsplit(url.strip())
    query = [
        (key, value)
        for key, value in urllib.parse.parse_qsl(parts.query)
        if not key.lower().startswith(("utm_", "gh_src", "src", "ref"))
    ]
    path = parts.path.rstrip("/") or "/"
    return urllib.parse.urlunsplit((
        parts.scheme.lower(), parts.netloc.lower(), path,
        urllib.parse.urlencode(sorted(query)), "",
    ))


def url_hash(url: str) -> str:
    return hashlib.sha256(normalize_url(url).encode("utf-8")).hexdigest()


def _words(value: str | None) -> set[str]:
    return set(_WORD.findall((value or "").lower()))


def _mentions(haystack: str, needle: str) -> bool:
    """Whole-phrase, case-insensitive containment. Substring matching would let
    "go" match "category", which is how keyword filters get a bad name."""
    pattern = r"(?<![a-z0-9])" + re.escape(needle.strip().lower()) + r"(?![a-z0-9])"
    return re.search(pattern, haystack.lower()) is not None


def stated_base_comp(text: str | None) -> int | None:
    """The largest plausible salary figure stated in the text, or None.

    Ranges are common ("$180,000 - $220,000"); taking the maximum means a floor
    check never rejects a job whose top of band clears it.
    """
    if not text:
        return None
    best: int | None = None
    for amount, thousands in _COMP.findall(text):
        try:
            value = int(amount.replace(",", "").replace(".", ""))
        except ValueError:
            continue
        if thousands:
            value *= 1000
        # Below this and it is an hourly rate, an equity count, or a year.
        if value < 10000 or value > 10_000_000:
            continue
        best = value if best is None else max(best, value)
    return best


@dataclass
class Criteria:
    titles: list[str]
    locations: list[str]
    seniority: list[str]
    keywords: list[str]
    exclude_companies: list[str]
    remote: str = "any"
    min_base_comp: int | None = None

    @classmethod
    def from_row(cls, value: dict | None) -> "Criteria":
        raw = value or {}

        def strings(key: str) -> list[str]:
            entries = raw.get(key)
            if not isinstance(entries, list):
                return []
            return [entry for entry in entries if isinstance(entry, str) and entry.strip()]

        remote = raw.get("remote")
        floor = raw.get("min_base_comp")
        return cls(
            titles=strings("titles"),
            locations=strings("locations"),
            seniority=strings("seniority"),
            keywords=strings("keywords"),
            exclude_companies=strings("exclude_companies"),
            remote=remote if remote in ("remote", "onsite") else "any",
            min_base_comp=int(floor) if isinstance(floor, (int, float)) and floor > 0 else None,
        )


def screen(posting, criteria: Criteria) -> str | None:
    """None if the posting is worth scoring, else the reason it was dropped.

    The reason is shown to the owner verbatim, so it has to name which of their
    own rules did the rejecting.
    """
    haystack = " ".join(filter(None, [posting.title, posting.location, posting.jd_text]))

    for company in criteria.exclude_companies:
        if company.strip().lower() in (posting.company or "").lower():
            return f"{posting.company} is on your never-apply list."

    if criteria.titles and not any(_title_overlap(posting.title, want) for want in criteria.titles):
        return "The title does not match anything you are looking for."

    if criteria.seniority:
        # Seniority often lives only in the body, so a title miss is not fatal.
        in_title = any(_mentions(posting.title or "", level) for level in criteria.seniority)
        in_body = any(_mentions(posting.jd_text or "", level) for level in criteria.seniority)
        if not in_title and not in_body:
            return "The role is not at the seniority you asked for."

    if criteria.keywords and not any(_mentions(haystack, word) for word in criteria.keywords):
        return "None of your must-mention keywords appear in the posting."

    location = (posting.location or "").lower()
    remote_ish = any(word in location for word in ("remote", "anywhere", "distributed"))
    if criteria.remote == "remote" and not remote_ish:
        return "You are only looking for remote roles."
    if criteria.remote == "onsite" and remote_ish and not criteria.locations:
        return "You are only looking for on-site roles."
    if criteria.locations and not remote_ish:
        if not any(place.lower() in location for place in criteria.locations):
            return "The location is outside the places you named."

    if criteria.min_base_comp:
        stated = stated_base_comp(posting.compensation) or stated_base_comp(posting.jd_text)
        # Silence is not a rejection: most postings never state a number, and
        # dropping those would throw away most of the market.
        if stated is not None and stated < criteria.min_base_comp:
            return f"The stated pay tops out below your floor ({stated:,})."

    return None


def _title_overlap(title: str | None, wanted: str) -> bool:
    """A wanted title matches when the posting's title carries all of its
    meaningful words — "Backend Engineer" matches "Senior Backend Engineer,
    Payments" but not "Engineering Manager"."""
    wanted_words = _words(wanted) - {"a", "an", "the", "of", "and", "for"}
    if not wanted_words:
        return False
    return wanted_words.issubset(_words(title))
