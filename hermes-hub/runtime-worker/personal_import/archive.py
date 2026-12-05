"""archive.db: the raw-conversation layer (SQLite + FTS5), idempotent by uuid5.

Re-importing an overlapping export is a no-op for unchanged conversations;
changed ones (new turns since last export) are replaced and become eligible
for incremental re-distillation (content_hash != distilled_hash).
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import sqlite3
import uuid
from typing import Iterable

_NS = uuid.NAMESPACE_URL

_SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    source_conv_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL DEFAULT '',
    ended_at TEXT NOT NULL DEFAULT '',
    message_count INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL DEFAULT '',
    distilled_hash TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '[]',
    redactions TEXT NOT NULL DEFAULT '[]',
    imported_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conv_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    ts TEXT NOT NULL DEFAULT '',
    UNIQUE(conv_id, idx)
);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text, content='messages', content_rowid='rowid', tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TABLE IF NOT EXISTS import_checkpoints (
    job_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    status TEXT NOT NULL,
    counts TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (job_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS idx_conversations_source ON conversations(source, started_at);
"""


def connect(db_path: pathlib.Path, *, check_same_thread: bool = True) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), check_same_thread=check_same_thread)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.executescript(_SCHEMA)
    return conn


def conv_key(source: str, source_conv_id: str) -> str:
    return str(uuid.uuid5(_NS, f"hermes-archive:{source}:{source_conv_id}"))


def content_hash(messages: list[dict]) -> str:
    digest = hashlib.sha256()
    for msg in messages:
        digest.update(msg["role"].encode())
        digest.update(msg["text"].encode())
    return digest.hexdigest()


def upsert_conversation(conn: sqlite3.Connection, conv: dict, redactions: Iterable[str]) -> str:
    """Insert or refresh one normalized conversation. Returns 'new'|'updated'|'unchanged'."""
    cid = conv_key(conv["source"], conv["source_conv_id"])
    digest = content_hash(conv["messages"])
    row = conn.execute("SELECT content_hash FROM conversations WHERE id = ?", (cid,)).fetchone()
    if row and row["content_hash"] == digest:
        return "unchanged"
    timestamps = [m["ts"] for m in conv["messages"] if m["ts"]]
    conn.execute(
        """
        INSERT INTO conversations (id, source, source_conv_id, title, started_at, ended_at,
                                   message_count, content_hash, redactions)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            title = excluded.title, started_at = excluded.started_at,
            ended_at = excluded.ended_at, message_count = excluded.message_count,
            content_hash = excluded.content_hash, redactions = excluded.redactions
        """,
        (cid, conv["source"], conv["source_conv_id"], conv["title"],
         min(timestamps) if timestamps else "", max(timestamps) if timestamps else "",
         len(conv["messages"]), digest, json.dumps(sorted(set(redactions)))),
    )
    conn.execute("DELETE FROM messages WHERE conv_id = ?", (cid,))
    conn.executemany(
        "INSERT INTO messages (id, conv_id, idx, role, text, ts) VALUES (?, ?, ?, ?, ?, ?)",
        [
            (str(uuid.uuid5(_NS, f"{cid}:{i}:{hashlib.sha1(m['text'].encode()).hexdigest()}")),
             cid, i, m["role"], m["text"], m["ts"])
            for i, m in enumerate(conv["messages"])
        ],
    )
    return "updated" if row else "new"


def pending_conversations(conn: sqlite3.Connection, source: str | None = None) -> list[sqlite3.Row]:
    """Conversations whose content changed since they were last distilled."""
    query = "SELECT * FROM conversations WHERE content_hash != distilled_hash"
    params: tuple = ()
    if source:
        query += " AND source = ?"
        params = (source,)
    return conn.execute(query + " ORDER BY started_at", params).fetchall()


def mark_distilled(conn: sqlite3.Connection, conv_ids: list[str]) -> None:
    conn.executemany(
        "UPDATE conversations SET distilled_hash = content_hash WHERE id = ?",
        [(cid,) for cid in conv_ids],
    )


def set_tags(conn: sqlite3.Connection, conv_id: str, tags: list[str]) -> None:
    conn.execute("UPDATE conversations SET tags = ? WHERE id = ?",
                 (json.dumps(sorted(set(tags))), conv_id))


def messages_for(conn: sqlite3.Connection, conv_id: str) -> list[sqlite3.Row]:
    return conn.execute(
        "SELECT idx, role, text, ts FROM messages WHERE conv_id = ? ORDER BY idx", (conv_id,)
    ).fetchall()


def fts_escape(query: str) -> str:
    """Treat user input as plain terms, not FTS5 syntax ('I-9' would otherwise parse)."""
    terms = [t.replace('"', '""') for t in query.split()]
    return " ".join(f'"{t}"' for t in terms) or '""'


def search(conn: sqlite3.Connection, query: str, limit: int = 20) -> list[dict]:
    rows = conn.execute(
        """
        SELECT c.id AS conv_id, c.source, c.title, m.role, m.ts,
               snippet(messages_fts, 0, '[', ']', ' … ', 24) AS snippet
        FROM messages_fts
        JOIN messages m ON m.rowid = messages_fts.rowid
        JOIN conversations c ON c.id = m.conv_id
        WHERE messages_fts MATCH ?
        ORDER BY bm25(messages_fts)
        LIMIT ?
        """,
        (fts_escape(query), limit),
    ).fetchall()
    return [dict(r) for r in rows]


def stats(conn: sqlite3.Connection) -> dict:
    per_source = {
        r["source"]: {"conversations": r["convs"], "messages": r["msgs"],
                      "chars": r["chars"], "from": r["lo"], "to": r["hi"]}
        for r in conn.execute(
            """
            SELECT c.source, COUNT(DISTINCT c.id) AS convs, COUNT(m.id) AS msgs,
                   COALESCE(SUM(LENGTH(m.text)), 0) AS chars,
                   MIN(c.started_at) AS lo, MAX(c.ended_at) AS hi
            FROM conversations c LEFT JOIN messages m ON m.conv_id = c.id
            GROUP BY c.source
            """
        )
    }
    total_chars = sum(s["chars"] for s in per_source.values())
    return {"sources": per_source, "total_chars": total_chars,
            "approx_tokens": total_chars // 3}


def get_conversation(conn: sqlite3.Connection, conv_id: str) -> dict | None:
    """One archived conversation with its ordered messages (source view)."""
    conv = conn.execute(
        "SELECT id, source, source_conv_id, title, started_at, ended_at, tags "
        "FROM conversations WHERE id = ?",
        (conv_id,),
    ).fetchone()
    if conv is None:
        return None
    return {
        **dict(conv),
        "messages": [dict(row) for row in messages_for(conn, conv_id)],
    }
