#!/usr/bin/env python3
"""Company Brain retrieval CLI: SQLite FTS5 over released knowledge items.

Installed into the company runtime at /opt/data/bin/brain-search by
apply_brain_release.py on every release activation, which also rebuilds the
index. Stdlib-only on purpose: the container's plain `python` has no
third-party packages.

Contract (JSON on stdout):
  brain-search 'query' [--kind knowledge] [--limit 5]
      -> [{id, kind, title, snippet, path, release_version, approved_at,
           review_by, stale}]
      `stale` is precomputed (review_by date has passed) so the skill never
      needs date math; the citation contract says to hedge stale items.
  brain-search --history 'query'
      -> raw Slack-history matches, each labelled
         "history match — not reviewed knowledge" (UNAPPROVED corpus)
  brain-search --rebuild
      -> {"indexed": N}; exit 3 + {"error": "index_rebuild_required"} when the
         index is missing/corrupt so the skill knows to rebuild and retry.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import pathlib
import re
import sqlite3
import sys
import tempfile

KNOWLEDGE_DIR = os.environ.get("BRAIN_KNOWLEDGE_DIR", "/opt/data/knowledge")
HISTORY_DB = os.environ.get("BRAIN_HISTORY_DB", "/opt/data/state.db")
DB_NAME = "knowledge.db"
ITEM_KINDS = ("instruction", "knowledge", "workflow", "example")
SNIPPET_CHARS = 240
EXIT_REBUILD_REQUIRED = 3
EXIT_HISTORY_UNAVAILABLE = 4


def parse_front_matter(text: str) -> tuple[dict[str, str], str]:
    """Parse the simple `key: value` frontmatter the release applier writes."""
    if not text.startswith("---\n"):
        return {}, text
    end = text.find("\n---\n", 4)
    if end < 0:
        return {}, text
    fields: dict[str, str] = {}
    for line in text[4:end].splitlines():
        key, _, value = line.partition(":")
        if not _:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
            try:
                value = json.loads(value)
            except ValueError:
                pass
        fields[key.strip()] = value
    return fields, text[end + 5 :].lstrip("\n")


def iter_items(root: pathlib.Path):
    for kind in ITEM_KINDS:
        directory = root / kind
        if not directory.is_dir():
            continue
        for path in sorted(directory.glob("*.md")):
            fields, body = parse_front_matter(path.read_text(encoding="utf-8"))
            yield {
                "id": fields.get("brain_item_id", ""),
                "kind": fields.get("kind", kind),
                "title": fields.get("title", path.stem),
                "content": body,
                "path": f"knowledge/{kind}/{path.name}",
                "release_version": fields.get("release_version", ""),
                "approved_at": fields.get("approved_at", ""),
                "credited_to": fields.get("credited_to", ""),
                "review_by": fields.get("review_by", ""),
            }


def rebuild(root: pathlib.Path) -> int:
    """Build the FTS index next to the content, atomically."""
    items = list(iter_items(root))
    descriptor, temporary = tempfile.mkstemp(dir=root, prefix=f".{DB_NAME}.")
    os.close(descriptor)
    try:
        db = sqlite3.connect(temporary)
        try:
            # journal_mode=DELETE keeps the file standalone: readers open it
            # immutable, so a WAL sidecar would never be seen.
            db.execute("pragma journal_mode=delete")
            # porter stemming so "window" finds "windows" — an agent's query
            # phrasing rarely matches the approved text's morphology exactly.
            db.execute(
                "create virtual table items using fts5("
                "title, content, id unindexed, kind unindexed, path unindexed, "
                "release_version unindexed, approved_at unindexed, credited_to unindexed, "
                "review_by unindexed, "
                "tokenize='porter unicode61')"
            )
            db.executemany(
                "insert into items (title, content, id, kind, path, release_version, approved_at, credited_to, review_by)"
                " values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        item["title"],
                        item["content"],
                        item["id"],
                        item["kind"],
                        item["path"],
                        str(item["release_version"]),
                        item["approved_at"],
                        item["credited_to"],
                        item["review_by"],
                    )
                    for item in items
                ],
            )
            db.commit()
        finally:
            db.close()
        os.chmod(temporary, 0o644)
        os.replace(temporary, root / DB_NAME)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise
    return len(items)


def fts_query(query: str) -> str | None:
    """Quote every token: user text must never hit FTS5 query syntax raw."""
    tokens = re.findall(r"\w+", query, re.UNICODE)[:16]
    if not tokens:
        return None
    return " ".join(f'"{token}"' for token in tokens)


def clip(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= SNIPPET_CHARS else text[: SNIPPET_CHARS - 1] + "…"


def is_stale(review_by: str) -> bool:
    """True when the review-by date has passed. '' (evergreen or pre-feature
    frontmatter without the field) is never stale."""
    if not review_by:
        return False
    try:
        due = datetime.date.fromisoformat(review_by.strip()[:10])
    except ValueError:
        return False
    return due < datetime.datetime.now(datetime.timezone.utc).date()


def search(root: pathlib.Path, query: str, kind: str | None, limit: int) -> list[dict[str, object]]:
    match = fts_query(query)
    if match is None:
        return []
    db = sqlite3.connect(f"file:{root / DB_NAME}?mode=ro&immutable=1", uri=True)
    try:
        sql = (
            "select id, kind, title, path, release_version, approved_at, credited_to, review_by,"
            " snippet(items, 1, '', '', '…', 32) from items where items match ?"
        )
        parameters: list[str] = [match]
        if kind:
            sql += " and kind = ?"
            parameters.append(kind)
        sql += " order by rank limit ?"
        parameters.append(str(limit))
        rows = db.execute(sql, parameters).fetchall()
    finally:
        db.close()
    return [
        {
            "id": row[0],
            "kind": row[1],
            "title": row[2],
            "snippet": clip(row[8]),
            "path": row[3],
            "release_version": row[4],
            "approved_at": row[5],
            "credited_to": row[6],
            "review_by": row[7],
            "stale": is_stale(row[7]),
        }
        for row in rows
    ]


def find_history_fts(db: sqlite3.Connection) -> tuple[str, str] | None:
    """Locate an FTS table in state.db and its first indexed text column.

    Introspective on purpose: the runtime image is vendored, so the schema is
    discovered, not assumed. Returns (table, column) or None.
    """
    rows = db.execute(
        "select name, coalesce(sql, '') from sqlite_master where type = 'table'"
    ).fetchall()
    candidates = [
        name
        for name, sql in rows
        if "fts" in name.lower() and "using fts" in sql.lower().replace(" ", " ")
    ]
    candidates.sort(key=lambda name: (name != "messages_fts", name))
    for name in candidates:
        try:
            columns = [row[1] for row in db.execute(f'pragma table_info("{name}")')]
        except sqlite3.DatabaseError:
            continue
        for column in columns:
            if any(hint in column.lower() for hint in ("text", "content", "body", "message")):
                return name, column
        if columns:
            return name, columns[0]
    return None


def search_history(query: str, limit: int) -> list[dict[str, str]] | None:
    match = fts_query(query)
    if match is None:
        return []
    if not os.path.exists(HISTORY_DB):
        return None
    db = sqlite3.connect(f"file:{HISTORY_DB}?mode=ro", uri=True)
    try:
        located = find_history_fts(db)
        if located is None:
            return None
        table, column = located
        try:
            rows = db.execute(
                f'select snippet("{table}", -1, \'\', \'\', \'…\', 32)'
                f' from "{table}" where "{table}" match ? order by rank limit ?',
                [match, str(limit)],
            ).fetchall()
        except sqlite3.DatabaseError:
            return None
    finally:
        db.close()
    return [
        {
            "source": "history",
            "note": "history match — not reviewed knowledge",
            "snippet": clip(row[0]),
        }
        for row in rows
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="brain-search", description=__doc__)
    parser.add_argument("query", nargs="?", default="")
    parser.add_argument("--kind", choices=ITEM_KINDS)
    parser.add_argument("--limit", type=int, default=5)
    parser.add_argument("--history", action="store_true")
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("--knowledge-dir", default=KNOWLEDGE_DIR)
    args = parser.parse_args(argv)
    root = pathlib.Path(args.knowledge_dir)
    limit = max(1, min(args.limit, 20))

    if args.rebuild:
        print(json.dumps({"indexed": rebuild(root)}))
        if not args.query:
            return 0

    if not args.query:
        parser.error("a query is required unless --rebuild is given")

    if args.history:
        results = search_history(args.query, limit)
        if results is None:
            print(json.dumps({"error": "history_search_unavailable"}))
            return EXIT_HISTORY_UNAVAILABLE
        print(json.dumps(results, ensure_ascii=False))
        return 0

    try:
        results = search(root, args.query, args.kind, limit)
    except sqlite3.DatabaseError:
        print(json.dumps({"error": "index_rebuild_required"}))
        return EXIT_REBUILD_REQUIRED
    print(json.dumps(results, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
