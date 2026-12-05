"""Sniff official AI-chat exports and normalize them into one conversation shape.

Normalized conversation:
    {"source": str, "source_conv_id": str, "title": str,
     "messages": [{"role": "user"|"assistant", "text": str, "ts": str}]}

Supported sources:
    claude       Claude.ai data export (conversations.json)
    chatgpt      ChatGPT data export (conversations.json with mapping tree)
    gemini       Google Takeout / My Activity / Gemini Apps (MyActivity.html)
    claude_code  Claude Code session logs (*.jsonl)
"""

from __future__ import annotations

import datetime as _dt
import json
import pathlib
import re
from typing import Iterator

from .htmltext import html_to_text

_SYSTEM_REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.DOTALL)

_GEMINI_TZ = {
    "EDT": "-04:00", "EST": "-05:00", "CDT": "-05:00", "CST": "-06:00",
    "MDT": "-06:00", "MST": "-07:00", "PDT": "-07:00", "PST": "-08:00",
    "UTC": "+00:00", "GMT": "+00:00",
}
_GEMINI_TS = re.compile(
    r"([A-Z][a-z]{2} \d{1,2}, \d{4}), (\d{1,2}:\d{2}:\d{2}) ([AP]M) ([A-Z]{2,4})"
)


def sniff(root: pathlib.Path) -> str:
    """Detect export source from an extracted directory tree."""
    for path in root.rglob("MyActivity.html"):
        if "Gemini" in str(path):
            return "gemini"
    # Content-based detection so renamed official exports (chat.json,
    # conversations_backup.json, ...) still import. Canonical filenames sort
    # first so a large export tree is not forced to read every unrelated json.
    candidates = sorted(
        root.rglob("*.json"),
        key=lambda p: (p.name != "conversations.json", str(p)),
    )
    for path in candidates:
        try:
            head = path.read_text(encoding="utf-8", errors="replace")[:65536]
        except OSError:
            continue
        if '"chat_messages"' in head:
            return "claude"
        if '"mapping"' in head:
            return "chatgpt"
    if list(root.rglob("*.jsonl")):
        return "claude_code"
    raise ValueError(
        "Unrecognized export. Import one of the supported official exports: "
        "Google Takeout Gemini Apps activity (MyActivity.html), "
        "Claude.ai or ChatGPT conversations.json, or Claude Code .jsonl files."
    )


def iter_conversations(root: pathlib.Path, source: str) -> Iterator[dict]:
    if source == "claude":
        yield from _iter_claude(root)
    elif source == "chatgpt":
        yield from _iter_chatgpt(root)
    elif source == "gemini":
        yield from _iter_gemini(root)
    elif source == "claude_code":
        yield from _iter_claude_code(root)
    else:
        raise ValueError(f"unknown source: {source}")


# --- Claude.ai export -------------------------------------------------------

def _claude_text(message: dict) -> str:
    text = (message.get("text") or "").strip()
    if not text:
        blocks = message.get("content") or []
        text = "\n".join(
            (b.get("text") or "").strip()
            for b in blocks
            if isinstance(b, dict) and b.get("type") == "text"
        ).strip()
    names = [
        a.get("file_name") or a.get("file_url") or "file"
        for a in (message.get("attachments") or []) + (message.get("files") or [])
        if isinstance(a, dict)
    ]
    if names:
        text = (text + "\n" if text else text) + "[Attachments: " + ", ".join(names) + "]"
    return text


def _iter_claude(root: pathlib.Path) -> Iterator[dict]:
    for path in sorted(root.rglob("*.json")):
        try:
            head = path.read_text(encoding="utf-8", errors="replace")[:65536]
        except OSError:
            continue
        if '"chat_messages"' not in head:
            continue
        conversations = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(conversations, list):
            continue
        for conv in conversations:
            messages = []
            for msg in conv.get("chat_messages") or []:
                role = {"human": "user", "assistant": "assistant"}.get(msg.get("sender"))
                text = _claude_text(msg)
                if role and text:
                    messages.append({"role": role, "text": text, "ts": msg.get("created_at") or ""})
            if messages:
                yield {
                    "source": "claude",
                    "source_conv_id": conv.get("uuid") or "",
                    "title": (conv.get("name") or "").strip() or _title_from(messages),
                    "messages": messages,
                }
        break  # only the first conversations.json (top-level export file)


# --- ChatGPT export ---------------------------------------------------------

def _iter_chatgpt(root: pathlib.Path) -> Iterator[dict]:
    for path in sorted(root.rglob("*.json")):
        try:
            head = path.read_text(encoding="utf-8", errors="replace")[:65536]
        except OSError:
            continue
        if '"mapping"' not in head:
            continue
        conversations = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(conversations, list):
            continue
        for conv in conversations:
            entries = []
            for node in (conv.get("mapping") or {}).values():
                msg = (node or {}).get("message") or {}
                role = ((msg.get("author") or {}).get("role") or "")
                content = msg.get("content") or {}
                if role not in ("user", "assistant"):
                    continue
                if content.get("content_type") not in (None, "text", "multimodal_text"):
                    continue
                parts = [
                    p for p in (content.get("parts") or [])
                    if isinstance(p, str) and p.strip()
                ]
                if not parts:
                    continue
                entries.append((msg.get("create_time") or 0, role, "\n".join(parts)))
            entries.sort(key=lambda e: e[0])
            messages = [
                {"role": role, "text": text,
                 "ts": _dt.datetime.fromtimestamp(ts, _dt.timezone.utc).isoformat() if ts else ""}
                for ts, role, text in entries
            ]
            if messages:
                yield {
                    "source": "chatgpt",
                    "source_conv_id": conv.get("conversation_id") or conv.get("id") or "",
                    "title": (conv.get("title") or "").strip() or _title_from(messages),
                    "messages": messages,
                }
        break


# --- Gemini (Google Takeout, My Activity HTML) ------------------------------

def _gemini_ts_to_iso(match: re.Match) -> str:
    date_part, time_part, ampm, tz = match.groups()
    try:
        stamp = _dt.datetime.strptime(f"{date_part} {time_part} {ampm}", "%b %d, %Y %I:%M:%S %p")
    except ValueError:
        return ""
    return stamp.isoformat() + _GEMINI_TZ.get(tz, "")


def _gemini_prompt_text(fragment: str) -> tuple[str, list[str]]:
    """Split the pre-timestamp part into prompt text and attachment names."""
    attachments = [
        m.group(1).strip()
        for m in re.finditer(r"<a href=\"[^\"]*\">([^<]+)</a>", fragment)
    ]
    fragment = re.sub(r"Attached \d+ file[s]?\.", "", fragment)
    fragment = re.sub(r"-\s*<a href=\"[^\"]*\">[^<]*</a>", "", fragment)
    text = html_to_text(fragment)
    text = re.sub(r"^Prompted\s*", "", text).strip()
    return text, attachments


def _iter_gemini(root: pathlib.Path) -> Iterator[dict]:
    for path in sorted(root.rglob("MyActivity.html")):
        if "Gemini" not in str(path):
            continue
        html = path.read_text(encoding="utf-8")
        html = html.replace(" ", " ").replace("\xa0", " ")
        grouped: dict[str, list[dict]] = {}
        for cell in html.split('class="outer-cell')[1:]:
            conv_match = re.search(r"gemini\.google\.com/app/([0-9a-f]+)", cell)
            if not conv_match:
                continue  # Canvas-created / feedback events carry no conversation
            body_start = cell.find('mdl-typography--body-1">')
            if body_start < 0:
                continue
            body = cell[body_start + len('mdl-typography--body-1">'):]
            body_end = body.find('<div class="content-cell')
            if body_end >= 0:
                body = body[:body_end]
            ts_match = _GEMINI_TS.search(body)
            if not ts_match:
                continue
            prompt, attachments = _gemini_prompt_text(body[: ts_match.start()])
            response = html_to_text(body[ts_match.end():])
            if attachments:
                prompt = (prompt + "\n" if prompt else "") + "[Attachments: " + ", ".join(attachments) + "]"
            grouped.setdefault(conv_match.group(1), []).append(
                {"ts": _gemini_ts_to_iso(ts_match), "prompt": prompt, "response": response}
            )
        for conv_id, entries in grouped.items():
            entries.sort(key=lambda e: e["ts"])  # export lists newest first
            messages: list[dict] = []
            for entry in entries:
                if entry["prompt"]:
                    messages.append({"role": "user", "text": entry["prompt"], "ts": entry["ts"]})
                if entry["response"]:
                    messages.append({"role": "assistant", "text": entry["response"], "ts": entry["ts"]})
            if messages:
                yield {
                    "source": "gemini",
                    "source_conv_id": conv_id,
                    "title": _title_from(messages),
                    "messages": messages,
                }
        break  # only the first MyActivity.html


# --- Claude Code session logs ------------------------------------------------

def _claude_code_text(message: dict) -> str:
    content = message.get("content")
    if isinstance(content, str):
        text = content
    elif isinstance(content, list):
        text = "\n".join(
            (b.get("text") or "").strip()
            for b in content
            if isinstance(b, dict) and b.get("type") == "text"
        )
    else:
        text = ""
    text = _SYSTEM_REMINDER.sub("", text).strip()
    if text.startswith("<local-command-caveat>") or text.startswith("<command-name>"):
        return ""
    return text


def _iter_claude_code(root: pathlib.Path) -> Iterator[dict]:
    for path in sorted(root.rglob("*.jsonl")):
        messages: list[dict] = []
        title = ""
        session_id = path.stem
        with path.open(encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if obj.get("type") == "summary" and not title:
                    title = (obj.get("summary") or "").strip()
                    continue
                if obj.get("type") not in ("user", "assistant"):
                    continue
                if obj.get("isSidechain") or obj.get("isMeta"):
                    continue
                text = _claude_code_text(obj.get("message") or {})
                if not text:
                    continue
                session_id = obj.get("sessionId") or session_id
                messages.append({
                    "role": obj["type"],
                    "text": text,
                    "ts": obj.get("timestamp") or "",
                })
        if messages:
            yield {
                "source": "claude_code",
                "source_conv_id": session_id,
                "title": title or _title_from(messages),
                "messages": messages,
            }


def _title_from(messages: list[dict]) -> str:
    for msg in messages:
        if msg["role"] == "user" and msg["text"]:
            first_line = msg["text"].strip().splitlines()[0]
            return first_line[:80]
    return "(untitled)"
