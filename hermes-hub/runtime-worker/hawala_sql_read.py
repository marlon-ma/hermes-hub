#!/usr/bin/env python3
"""Execute one bounded, read-only query against the Hawala replica.

Contract for the agent (also printed by --help):

    hawala-sql-read "<SELECT or WITH query>"

- Read-only: the connection forces default_transaction_read_only=on and a
  30 s statement timeout; the query must be a single SELECT/WITH statement.
- Row cap: every query is wrapped as `SELECT * FROM (<query>) AS q LIMIT N`
  (N = HAWALA_SQL_MAX_ROWS, default 1000), so your own LIMIT/OFFSET stay
  intact and pagination just works. When the cap hits, the JSON carries
  "truncated": true — page with OFFSET or narrow the query.
- Output: JSON {"columns": [...], "rows": [...], "row_count": n,
  "truncated": bool} on stdout. Failures print one line on stderr:
  "blocked: …" (exit 2) for a rejected query, "error: …" (exit 1) for a
  database error (syntax, unknown column, timeout) — never a traceback.
"""

from __future__ import annotations

import fcntl
import json
import os
import pathlib
import re
import sys
import time

DEFAULT_MAX_ROWS = 1000
USAGE = (
    "usage: hawala-sql-read '<SELECT or WITH query>'\n"
    "  read-only, single statement, JSON on stdout, at most "
    "$HAWALA_SQL_MAX_ROWS rows (default 1000, \"truncated\": true when capped).\n"
    "  Paginate with your own LIMIT/OFFSET; leading SQL comments are fine."
)

MUTATION = re.compile(
    r"\b(insert|update|delete|alter|drop|create|grant|revoke|truncate|copy|"
    r"refresh|merge|call|vacuum|analyze|lock|listen|notify|set|reset|do)\b",
    re.IGNORECASE,
)
# Statement-leading keywords the replica accepts. EXPLAIN is deliberately out:
# plans reveal nothing useful to the agent and are easy to misread as data.
LEADING = re.compile(r"^\(*\s*(select|with)\b", re.IGNORECASE)
LINE_COMMENT = re.compile(r"--[^\n]*")
BLOCK_COMMENT = re.compile(r"/\*.*?\*/", re.DOTALL)


def strip_comments(raw: str) -> str:
    return BLOCK_COMMENT.sub(" ", LINE_COMMENT.sub(" ", raw)).strip()


def max_rows() -> int:
    raw = (os.environ.get("HAWALA_SQL_MAX_ROWS") or "").strip()
    try:
        value = int(raw) if raw else DEFAULT_MAX_ROWS
    except ValueError:
        value = DEFAULT_MAX_ROWS
    return max(1, min(value, 50_000))


def bounded_query(raw: str, cap: int | None = None) -> str:
    """The exact SQL sent to the replica, or ValueError with the reason.

    The caller's statement is wrapped as a subquery so its own LIMIT/OFFSET
    (pagination) survive and the cap applies on top. Postgres accepts a WITH
    inside a subquery, so CTE reports wrap the same way.
    """
    query = strip_comments(raw)
    query = query.rstrip().rstrip(";").rstrip()
    if not query:
        raise ValueError("empty query")
    if not LEADING.match(query):
        raise ValueError("only SELECT/WITH queries are allowed")
    if ";" in query:
        raise ValueError("one statement per call")
    hit = MUTATION.search(query)
    if hit:
        raise ValueError(f"read-only queries only (found {hit.group(1).upper()})")
    limit = (cap if cap is not None else max_rows()) + 1  # +1 detects truncation
    return f"SELECT * FROM ({query}) AS hawala_read LIMIT {limit}"


def run_query(replica_url: str, query: str, cap: int) -> tuple[int, dict | None, str | None]:
    """(exit_code, payload, error_line). Imported lazily so the guard logic
    above stays testable on hosts without psycopg."""
    import psycopg

    lock_path = pathlib.Path("/tmp/hawala-sql-read.lock")
    with lock_path.open("a", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        last_error: Exception | None = None
        for delay in (0, 3, 7, 15, 30):
            if delay:
                time.sleep(delay)
            try:
                with psycopg.connect(
                    replica_url,
                    autocommit=True,
                    connect_timeout=8,
                    options=(
                        "-c default_transaction_read_only=on "
                        "-c statement_timeout=30000 "
                        "-c idle_session_timeout=60000"
                    ),
                ) as connection:
                    with connection.cursor() as cursor:
                        cursor.execute(query)
                        column_names = [column.name for column in cursor.description or ()]
                        rows = cursor.fetchall()
                truncated = len(rows) > cap
                rows = rows[:cap]
                return 0, {
                    "columns": column_names,
                    "rows": rows,
                    "row_count": len(rows),
                    "truncated": truncated,
                    **({"max_rows": cap} if truncated else {}),
                }, None
            except psycopg.OperationalError as exc:
                last_error = exc
                if "too many connections" not in str(exc).lower():
                    break
            except psycopg.Error as exc:
                # Syntax errors, unknown columns, statement timeouts: the
                # agent needs the one-line reason, not a stack.
                detail = " ".join(str(exc).split())
                return 1, None, f"error: {type(exc).__name__}: {detail}"
        return 1, None, f"error: {type(last_error).__name__ if last_error else 'Error'}: " + (
            " ".join(str(last_error).split()) if last_error else "replica query failed"
        )


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1 or args[0].strip() in ("", "-h", "--help", "help") or args[0].startswith("-"):
        stream = sys.stdout if args and args[0].strip() in ("-h", "--help", "help") else sys.stderr
        print(USAGE, file=stream)
        return 0 if stream is sys.stdout else 2
    replica_url = os.environ.get("HAWALA_REPLICA_URL", "")
    if not replica_url:
        print("blocked: HAWALA_REPLICA_URL is not set", file=sys.stderr)
        return 2
    cap = max_rows()
    try:
        query = bounded_query(args[0], cap)
    except ValueError as exc:
        print(f"blocked: {exc}", file=sys.stderr)
        return 2
    code, payload, error_line = run_query(replica_url, query, cap)
    if payload is not None:
        print(json.dumps(payload, ensure_ascii=False, default=str))
    if error_line:
        print(error_line, file=sys.stderr)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
