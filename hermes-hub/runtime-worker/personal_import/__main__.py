"""CLI entry: python3 -m personal_import <archive|distill|stats|search> ..."""

from __future__ import annotations

import argparse
import json
import pathlib
import sys

from . import ARCHIVE_DB, MEMORY_DB, archive


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: personal_import <archive|distill|stats|search> ...", file=sys.stderr)
        return 2
    command, rest = argv[0], argv[1:]
    if command == "archive":
        from .pipeline import main_archive
        return main_archive(rest)
    if command == "distill":
        from .distill import main_distill
        return main_distill(rest)
    if command == "supersede":
        from .supersede import main_supersede
        return main_supersede(rest)
    if command == "backfill-observed-at":
        from .memorydb import backfill_observed_at
        from .memorydb import connect as memory_connect
        from .archive import connect as archive_connect

        parser = argparse.ArgumentParser(prog="personal_import backfill-observed-at")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        args = parser.parse_args(rest)
        mem = memory_connect(args.data_dir / MEMORY_DB)
        arch = archive_connect(args.data_dir / ARCHIVE_DB)
        json.dump(backfill_observed_at(mem, arch), sys.stdout,
                  ensure_ascii=False, indent=2)
        print()
        return 0
    if command == "merge-usage-stats":
        import sqlite3

        from .memorydb import merge_usage_stats
        from .memorydb import connect as memory_connect

        parser = argparse.ArgumentParser(prog="personal_import merge-usage-stats")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        parser.add_argument("--from-db", type=pathlib.Path, required=True)
        args = parser.parse_args(rest)
        mem = memory_connect(args.data_dir / MEMORY_DB)
        # The legacy plugin store is read-only for the agent uid; open it in
        # read-only URI mode so no schema/DDL write is attempted.
        source = sqlite3.connect(f"file:{args.from_db}?mode=ro", uri=True)
        source.row_factory = sqlite3.Row
        json.dump(merge_usage_stats(mem, source), sys.stdout,
                  ensure_ascii=False, indent=2)
        print()
        source.close()
        return 0
    if command == "memories":
        from .memorydb import connect as memory_connect
        from .memorydb import list_memories

        parser = argparse.ArgumentParser(prog="personal_import memories")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        parser.add_argument("--job-id", default=None)
        args = parser.parse_args(rest)
        conn = memory_connect(args.data_dir / MEMORY_DB)
        json.dump(list_memories(conn, job_id=args.job_id), sys.stdout,
                  ensure_ascii=False, indent=2)
        print()
        return 0
    if command == "graph":
        from .memorydb import connect as memory_connect
        from .memorydb import graph_snapshot

        parser = argparse.ArgumentParser(prog="personal_import graph")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        args = parser.parse_args(rest)
        conn = memory_connect(args.data_dir / MEMORY_DB)
        json.dump(graph_snapshot(conn), sys.stdout, ensure_ascii=False, indent=2)
        print()
        return 0
    if command in ("update-memory", "delete-memory"):
        from .memorydb import connect as memory_connect
        from .memorydb import delete_memory, update_memory

        parser = argparse.ArgumentParser(prog=f"personal_import {command}")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        parser.add_argument("--id", required=True)
        if command == "update-memory":
            parser.add_argument("--content", default=None)
            parser.add_argument("--kind", default=None)
            parser.add_argument("--importance", type=int, default=None)
            parser.add_argument("--status", default=None)
        args = parser.parse_args(rest)
        conn = memory_connect(args.data_dir / MEMORY_DB)
        if command == "update-memory":
            result = update_memory(
                conn,
                args.id,
                content=args.content,
                kind=args.kind,
                importance=args.importance,
                status=args.status,
            )
        else:
            result = delete_memory(conn, args.id)
        if result is None:
            json.dump({"error": "memory not found"}, sys.stdout)
            print()
            return 1
        json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
        print()
        return 0
    if command == "sync-memory":
        from .memorydb import connect as memory_connect
        from .memorydb import memory_index, render_memory_index

        parser = argparse.ArgumentParser(prog="personal_import sync-memory")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        parser.add_argument("--index-file", type=pathlib.Path, default=None)
        args = parser.parse_args(rest)
        conn = memory_connect(args.data_dir / MEMORY_DB)
        index = memory_index(conn)
        if args.index_file is not None:
            args.index_file.parent.mkdir(parents=True, exist_ok=True)
            from datetime import UTC, datetime
            args.index_file.write_text(
                render_memory_index(index, generated_at=datetime.now(UTC).isoformat()),
                encoding="utf-8",
            )
        json.dump({"indexed": index["total"], "stats": index["stats"]}, sys.stdout, ensure_ascii=False, indent=2)
        print()
        return 0
    if command == "conversation":
        from .archive import get_conversation

        parser = argparse.ArgumentParser(prog="personal_import conversation")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        parser.add_argument("conv_id")
        args = parser.parse_args(rest)
        conn = archive.connect(args.data_dir / ARCHIVE_DB)
        conv = get_conversation(conn, args.conv_id)
        if conv is None:
            json.dump({"error": "conversation not found"}, sys.stdout)
            print()
            return 1
        json.dump(conv, sys.stdout, ensure_ascii=False, indent=2)
        print()
        return 0
    if command in ("stats", "search"):
        parser = argparse.ArgumentParser(prog=f"personal_import {command}")
        parser.add_argument("--data-dir", type=pathlib.Path, required=True)
        if command == "search":
            parser.add_argument("query")
            parser.add_argument("--limit", type=int, default=20)
        args = parser.parse_args(rest)
        conn = archive.connect(args.data_dir / ARCHIVE_DB)
        if command == "stats":
            json.dump(archive.stats(conn), sys.stdout, ensure_ascii=False, indent=2)
        else:
            json.dump(archive.search(conn, args.query, args.limit),
                      sys.stdout, ensure_ascii=False, indent=2)
        print()
        return 0
    print(f"unknown command: {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
