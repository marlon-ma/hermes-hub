"""Markdown → Slack mrkdwn conversion and long-message chunking.

The agent writes GitHub-flavored markdown; Slack's ``text`` field speaks
mrkdwn. Without conversion every reply shows literal ``**`` litter and dead
``[text](url)`` brackets, and anything past the 40k ceiling was amputated
mid-sentence. Pure functions, stdlib only, table-driven-tested in
test_slack_format.py.

Rules of the road:
- transforms run on prose only — fenced code blocks and inline code spans are
  passed through untouched (Slack shares the backtick syntax);
- HTML entities (&, <, >) are escaped per Slack's rules BEFORE link markup is
  inserted, so a literal ``<b>`` in prose survives but ``<url|label>`` links
  render;
- pipe tables have no mrkdwn equivalent — they are wrapped in a code fence so
  the columns still line up;
- chunking splits on paragraph boundaries, never inside a fence; a fence cut
  by the limit is closed and re-opened with the same language tag.
"""

from __future__ import annotations

import os
import re
from urllib.parse import quote

# Slack rejects text > 40,000 chars; chunks stay well under so the footer/link
# additions the caller makes cannot push one over.
CHUNK_LIMIT = 3900
MAX_CHUNKS = 8

# Slack error slugs that will never succeed on retry — a deleted channel, a
# revoked token, an edit racing a deleted placeholder, etc. Union of what the
# live reply path (chat.update / chat.postMessage, hermes_runtime_worker.py)
# and the proactive-nudge path (chat.postMessage only, personal_notifier.py)
# have each observed; shared so a slug learned on one path is treated as
# permanent on the other too, and there is one place to add a new one.
SLACK_PERMANENT_ERRORS = frozenset({
    "channel_not_found", "account_inactive", "token_revoked", "invalid_auth",
    "msg_too_long", "restricted_action", "not_in_channel", "is_archived",
    "no_permission", "users_not_found", "user_not_found", "cannot_dm_bot",
    # chat.update-only slugs: the placeholder is gone or uneditable, so
    # retrying the edit cannot succeed — fall through to a fresh
    # chat.postMessage instead.
    "message_not_found", "cant_update_message", "edit_window_closed",
})

# Cards created during a Slack-originated turn carry this session prefix
# (enqueue_personal_slack_event's stable id, stamped onto the card by
# kanban_create's origin binding). KanbanNotifier (hermes_runtime_worker.py)
# already threads a done/blocked/stalled reply onto the originating Slack
# message for exactly these cards; PersonalNotifier (personal_notifier.py)
# must skip them in its own board-event scan so a blocked card never produces
# two independent, contradictory Slack messages from two dedupe ledgers. See
# S4 in the 20260807 integration review.
KANBAN_NOTIFY_SESSION_PREFIX = "slack_personal_"

# Hub chat sessions are `hub_<workspace>_<identity hash>_<conversation id>`
# (lib/hermes/runtime-client.ts:identityPrefix). A card born in Hub chat can
# therefore name the conversation it came from, which is what lets a completion
# notice link back to the exact thread instead of the generic board.
_HUB_SESSION = re.compile(r"^hub_(company|personal)_[0-9a-f]+_(?P<conversation>.+)$")


def hub_conversation_link(session_id: object) -> str:
    """Deep link to the Hub conversation a card was created from, or "".

    Slack-born cards get a threaded reply from KanbanNotifier; Hub-born cards
    had no equivalent — the completion notice pointed at /tasks and the person
    had to find their way back to the conversation themselves. Returns "" for
    any session that is not a Hub chat session, and for a missing base URL, so
    callers fall back to the board link exactly as before.
    """
    base = hub_base()
    if not base or not isinstance(session_id, str):
        return ""
    match = _HUB_SESSION.match(session_id)
    if not match:
        return ""
    conversation = match.group("conversation").strip()
    # Conversation ids are opaque; keep them URL-safe and bounded rather than
    # trusting whatever the board reports.
    if not conversation or len(conversation) > 200 or not re.fullmatch(r"[A-Za-z0-9._:-]+", conversation):
        return ""
    workspace = "personal" if session_id.startswith("hub_personal_") else "company"
    return f"{base}/home?workspace={workspace}&conversation={quote(conversation, safe='')}"


def hub_base() -> str:
    """The Hub's public base URL for deep links, or "" when unset.

    No hardcoded fallback on purpose — a stale default (e.g. a staging host)
    silently mislinks every deploy that forgets to set this. Callers must
    treat "" as "omit the deep link", never substitute a guessed host.
    """
    for name in ("HERMES_HUB_BASE_URL", "HERMES_HUB_URL"):
        value = os.environ.get(name, "").strip().rstrip("/")
        if value:
            return value
    return ""

_FENCE_OPEN = re.compile(r"^\s{0,3}```([A-Za-z0-9_+.-]*)\s*$")
_FENCE_ANY = re.compile(r"^\s{0,3}```")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+(.*)$")
_BULLET = re.compile(r"^(\s*)[-*]\s+")
_TABLE_DIVIDER = re.compile(r"^\s*\|?[\s:|-]+\|?\s*$")
_LINK = re.compile(r"\[([^\]\n]+)\]\((https?://[^\s()<>]+)\)")
_BOLD_ITALIC = re.compile(r"\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*", re.DOTALL)
_BOLD_STARS = re.compile(r"\*\*(?=\S)(.+?)(?<=\S)\*\*", re.DOTALL)
_BOLD_UNDER = re.compile(r"__(?=\S)(.+?)(?<=\S)__", re.DOTALL)
_ITALIC_STAR = re.compile(r"(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![\w*])")
_STRIKE = re.compile(r"~~(?=\S)(.+?)(?<=\S)~~", re.DOTALL)
_INLINE_CODE = re.compile(r"(`+)([^`]|[^`].*?[^`])\1")

# Placeholder sentinels keep produced bold asterisks out of the italic pass.
_B0, _B1 = "\x00", "\x01"


def _escape_entities(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _transform_prose_segment(text: str) -> str:
    """Inline transforms for one prose run (no code spans inside)."""
    text = _escape_entities(text)
    # Links after escaping: the inserted < > must be the only raw angle
    # brackets. Slack expects & escaped inside URLs too, which escaping first
    # already handled (the regex below matches the escaped form).
    text = _LINK.sub(lambda m: f"<{m.group(2)}|{m.group(1)}>", text)
    # Bold first (into sentinels), then italics, then release the sentinels.
    # Triple stars would otherwise leave a stray asterisk on each side.
    text = _BOLD_ITALIC.sub(lambda m: f"{_B0}_{m.group(1)}_{_B1}", text)
    text = _BOLD_STARS.sub(lambda m: f"{_B0}{m.group(1)}{_B1}", text)
    text = _BOLD_UNDER.sub(lambda m: f"{_B0}{m.group(1)}{_B1}", text)
    text = _ITALIC_STAR.sub(lambda m: f"_{m.group(1)}_", text)
    text = _STRIKE.sub(lambda m: f"~{m.group(1)}~", text)
    return text.replace(_B0, "*").replace(_B1, "*")


def _transform_prose_line(line: str) -> str:
    """One prose line: block-level markers, then inline runs between code spans."""
    heading = _HEADING.match(line)
    if heading:
        title = _transform_prose_segment(heading.group(1).strip())
        return f"*{title}*"
    bullet = _BULLET.match(line)
    prefix = ""
    if bullet:
        prefix = f"{bullet.group(1)}• "
        line = line[bullet.end():]
    pieces: list[str] = []
    cursor = 0
    for match in _INLINE_CODE.finditer(line):
        pieces.append(_transform_prose_segment(line[cursor:match.start()]))
        pieces.append(match.group(0))  # code span verbatim
        cursor = match.end()
    pieces.append(_transform_prose_segment(line[cursor:]))
    return prefix + "".join(pieces)


def _is_table_block(lines: list[str], start: int) -> int:
    """Length of the pipe-table starting at ``start``, or 0."""
    if start + 1 >= len(lines):
        return 0
    if "|" not in lines[start] or not _TABLE_DIVIDER.match(lines[start + 1]):
        return 0
    if "-" not in lines[start + 1]:
        return 0
    end = start + 2
    while end < len(lines) and "|" in lines[end] and lines[end].strip():
        end += 1
    return end - start


def markdown_to_mrkdwn(text: str) -> str:
    lines = text.split("\n")
    out: list[str] = []
    in_fence = False
    index = 0
    while index < len(lines):
        line = lines[index]
        if _FENCE_ANY.match(line):
            in_fence = not in_fence
            out.append(line)
            index += 1
            continue
        if in_fence:
            out.append(line)
            index += 1
            continue
        table_len = _is_table_block(lines, index)
        if table_len:
            out.append("```")
            out.extend(lines[index:index + table_len])
            out.append("```")
            index += table_len
            continue
        out.append(_transform_prose_line(line))
        index += 1
    return "\n".join(out)


def _blocks(text: str) -> list[tuple[str, str]]:
    """("fence", body) | ("prose", paragraph) blocks, in order.

    A fence block includes its opening/closing markers; an unterminated fence
    runs to the end of the text (treated as code — safer than transforming it).
    """
    lines = text.split("\n")
    blocks: list[tuple[str, str]] = []
    paragraph: list[str] = []

    def flush() -> None:
        while paragraph and not paragraph[0].strip():
            paragraph.pop(0)
        while paragraph and not paragraph[-1].strip():
            paragraph.pop()
        if paragraph:
            blocks.append(("prose", "\n".join(paragraph)))
        paragraph.clear()

    index = 0
    while index < len(lines):
        line = lines[index]
        if _FENCE_ANY.match(line):
            flush()
            fence = [line]
            index += 1
            while index < len(lines):
                fence.append(lines[index])
                if _FENCE_ANY.match(lines[index]):
                    index += 1
                    break
                index += 1
            blocks.append(("fence", "\n".join(fence)))
            continue
        if not line.strip():
            flush()
        else:
            paragraph.append(line)
        index += 1
    flush()
    return blocks


def _fence_language(fence: str) -> str:
    match = _FENCE_OPEN.match(fence.split("\n", 1)[0])
    return match.group(1) if match else ""


def _split_fence(fence: str, limit: int) -> list[str]:
    """Split one oversized fence into several, re-opening with the language."""
    lines = fence.split("\n")
    language = _fence_language(fence)
    opener = f"```{language}"
    body = lines[1:-1] if len(lines) >= 2 and _FENCE_ANY.match(lines[-1]) else lines[1:]
    parts: list[str] = []
    current: list[str] = [opener]
    size = len(opener)
    for line in body:
        # +4 covers the newline and the closing fence margin.
        if size + len(line) + 5 > limit and len(current) > 1:
            current.append("```")
            parts.append("\n".join(current))
            current = [opener]
            size = len(opener)
        if len(line) > limit - 8:
            line = line[: limit - 8]
        current.append(line)
        size += len(line) + 1
    current.append("```")
    parts.append("\n".join(current))
    return parts


def chunk_mrkdwn(
    text: str,
    *,
    limit: int = CHUNK_LIMIT,
    max_chunks: int = MAX_CHUNKS,
    hub_link: str | None = None,
) -> list[str]:
    """Split mrkdwn into ≤max_chunks messages of ≤limit chars.

    Paragraph-boundary splits, fence-aware. When the cap truncates, the last
    chunk ends with an honest pointer at the full answer.
    """
    if len(text) <= limit:
        return [text]
    pieces: list[str] = []
    for kind, block in _blocks(text):
        if kind == "fence" and len(block) > limit:
            pieces.extend(_split_fence(block, limit))
        elif len(block) > limit:
            for start in range(0, len(block), limit):
                pieces.append(block[start:start + limit])
        else:
            pieces.append(block)
    chunks: list[str] = []
    current = ""
    for piece in pieces:
        candidate = f"{current}\n\n{piece}" if current else piece
        if len(candidate) > limit and current:
            chunks.append(current)
            current = piece
        else:
            current = candidate
    if current:
        chunks.append(current)
    if len(chunks) > max_chunks:
        chunks = chunks[:max_chunks]
        pointer = (
            f"…truncated — <{hub_link}|full answer in the Hub>"
            if hub_link else "…truncated — the full answer is in the Hub."
        )
        last = chunks[-1]
        if len(last) + len(pointer) + 1 > limit:
            last = last[: limit - len(pointer) - 1]
        chunks[-1] = f"{last}\n{pointer}"
    return chunks
