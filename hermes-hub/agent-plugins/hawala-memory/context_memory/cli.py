"""CLI for explicit, reviewable local-memory operations."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from .engine import ContextMemoryStore, MemoryRecord, MemoryScope, MemoryStatus, SourceType


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="hawala-context-memory")
    parser.add_argument("--db", type=Path, default=Path("/opt/data/context-memory/memory.db"))
    sub = parser.add_subparsers(dest="command", required=True)

    add = sub.add_parser("add", help="Create an explicit candidate or approved memory")
    add.add_argument("--content", required=True)
    add.add_argument("--scope", required=True, choices=[item.value for item in MemoryScope])
    add.add_argument("--source", required=True, choices=[item.value for item in SourceType])
    add.add_argument("--actor-id")
    add.add_argument("--project-id")
    add.add_argument("--thread-id")
    add.add_argument("--source-anchor")
    add.add_argument("--authority", type=int, default=1, choices=range(4))
    add.add_argument("--importance", type=int, default=1, choices=range(4))
    add.add_argument("--approve", action="store_true")

    search = sub.add_parser("search", help="Run a scoped, read-only query")
    search.add_argument("query")
    search.add_argument("--actor-id", required=True)
    search.add_argument("--project-id")
    search.add_argument("--thread-id")
    search.add_argument("--limit", type=int, default=5)

    sub.add_parser("stats", help="Show content-free local index counts")
    return parser


def _validate(record: MemoryRecord, approved: bool) -> None:
    if record.scope is MemoryScope.COMPANY and approved:
        if record.source_type is not SourceType.APPROVED_KNOWLEDGE or not record.source_anchor:
            raise ValueError("approved company memory requires approved_knowledge and source_anchor")
    if record.scope is MemoryScope.PROJECT and not record.project_id:
        raise ValueError("project-scoped memory requires project_id")
    if record.scope is MemoryScope.THREAD and not record.thread_id:
        raise ValueError("thread-scoped memory requires thread_id")


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    store = ContextMemoryStore(args.db)
    try:
        if args.command == "add":
            status = MemoryStatus.APPROVED if args.approve else MemoryStatus.CANDIDATE
            record = MemoryRecord.new(
                content=args.content, scope=MemoryScope(args.scope),
                source_type=SourceType(args.source), actor_id=args.actor_id,
                project_id=args.project_id, thread_id=args.thread_id,
                source_anchor=args.source_anchor, authority=args.authority,
                importance=args.importance, status=status,
            )
            _validate(record, args.approve)
            store.upsert(record)
            print(json.dumps({"id": record.id, "status": record.status.value, "local_only": True}))
            return 0
        if args.command == "search":
            rows = store.search(
                args.query, actor_id=args.actor_id, project_id=args.project_id,
                thread_id=args.thread_id, limit=args.limit,
            )
            print(json.dumps([{
                "id": row.id, "scope": row.scope.value, "source": row.source_type.value,
                "anchor": row.source_anchor, "content": row.content,
            } for row in rows], ensure_ascii=False))
            return 0
        if args.command == "stats":
            rows = store._conn.execute("SELECT scope, status, COUNT(*) count FROM memories GROUP BY scope, status").fetchall()
            print(json.dumps([dict(row) for row in rows]))
            return 0
        raise AssertionError("unreachable")
    finally:
        store.close()


if __name__ == "__main__":
    raise SystemExit(main())
