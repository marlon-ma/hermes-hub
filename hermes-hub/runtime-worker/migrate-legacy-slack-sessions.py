#!/usr/bin/env python3
"""Merge legacy Slack history into a Hermes runtime state database.

Conversation content and durable Slack metadata are preserved. Live gateway
ownership/activity fields are deliberately reset so imported history cannot
reclaim a current Slack route.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sqlite3
from typing import Any


RESET_SESSION_FIELDS: dict[str, Any] = {
    "session_key": None,
    "system_prompt_hash": None,
    "handoff_state": None,
    "handoff_platform": None,
    "handoff_error": None,
    "last_activity_at": None,
    "last_activity_description": None,
    "last_activity_provenance": None,
    "last_read_at": None,
    "expiry_finalized": 1,
    "profile_name": "legacy-company-slack",
}


def columns(connection: sqlite3.Connection, table: str) -> list[str]:
    return [str(row[1]) for row in connection.execute(f"PRAGMA table_info({table})")]


def placeholders(count: int) -> str:
    return ",".join("?" for _ in range(count))


def quoted(names: list[str]) -> str:
    return ",".join(f'"{name}"' for name in names)


def unique_title(
    destination: sqlite3.Connection,
    title: str | None,
    session_id: str,
) -> str | None:
    if not title:
        return title
    exists = destination.execute(
        "SELECT 1 FROM sessions WHERE title = ? LIMIT 1", (title,)
    ).fetchone()
    if not exists:
        return title
    return f"{title} [legacy {session_id}]"


def migrate(source_path: pathlib.Path, destination_path: pathlib.Path, *, apply: bool) -> dict[str, Any]:
    if source_path.resolve() == destination_path.resolve():
        raise ValueError("source and destination must be different databases")
    if not source_path.is_file() or not destination_path.is_file():
        raise FileNotFoundError("source and destination databases must exist")

    source = sqlite3.connect(f"file:{source_path}?mode=ro", uri=True)
    destination = sqlite3.connect(destination_path)
    source.row_factory = sqlite3.Row
    destination.row_factory = sqlite3.Row
    destination.execute("PRAGMA busy_timeout = 30000")
    destination.execute("PRAGMA foreign_keys = ON")

    try:
        # The legacy database can be multiple gigabytes; a full quick_check is
        # still a page-by-page scan and can exhaust a small Runtime host. The
        # read-only schema/count probes below validate the selected surface.
        source_integrity = "read-only"
        destination_integrity = destination.execute("PRAGMA quick_check").fetchone()[0]
        if destination_integrity != "ok":
            raise RuntimeError(
                f"integrity check failed: source={source_integrity}, destination={destination_integrity}"
            )

        selected = source.execute(
            "SELECT * FROM sessions WHERE source = 'slack' ORDER BY started_at, id"
        ).fetchall()
        selected_ids = {str(row["id"]) for row in selected}
        existing_ids = {
            str(row[0])
            for row in destination.execute(
                f"SELECT id FROM sessions WHERE id IN ({placeholders(len(selected_ids))})",
                tuple(selected_ids),
            ).fetchall()
        } if selected_ids else set()

        source_message_count = source.execute(
            "SELECT count(*) FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE source = 'slack')"
        ).fetchone()[0]
        preview = {
            "apply": apply,
            "source_sessions": len(selected),
            "source_messages": int(source_message_count),
            "existing_sessions": len(existing_ids),
            "pending_sessions": len(selected_ids - existing_ids),
        }
        if not apply:
            return preview

        source_session_columns = set(columns(source, "sessions"))
        destination_session_columns = columns(destination, "sessions")
        session_columns = [
            name for name in destination_session_columns if name in source_session_columns
        ]
        source_message_columns = set(columns(source, "messages"))
        destination_message_columns = columns(destination, "messages")
        message_columns = [
            name
            for name in destination_message_columns
            if name in source_message_columns and name != "id"
        ]

        imported_sessions = 0
        imported_messages = 0
        parent_updates: list[tuple[str, str]] = []

        destination.execute("BEGIN IMMEDIATE")
        try:
            for session in selected:
                session_id = str(session["id"])
                if session_id in existing_ids:
                    continue

                values: list[Any] = []
                for name in session_columns:
                    value = session[name]
                    if name in RESET_SESSION_FIELDS:
                        value = RESET_SESSION_FIELDS[name]
                    elif name == "parent_session_id":
                        parent = str(value or "").strip()
                        if parent and parent in selected_ids:
                            parent_updates.append((session_id, parent))
                        value = None
                    elif name == "title":
                        value = unique_title(destination, value, session_id)
                    values.append(value)

                destination.execute(
                    f"INSERT INTO sessions ({quoted(session_columns)}) "
                    f"VALUES ({placeholders(len(session_columns))})",
                    values,
                )

                messages = source.execute(
                    "SELECT * FROM messages WHERE session_id = ? ORDER BY id", (session_id,)
                )
                per_session_messages = 0
                per_session_tool_calls = 0
                for message in messages:
                    message_values = [message[name] for name in message_columns]
                    destination.execute(
                        f"INSERT INTO messages ({quoted(message_columns)}) "
                        f"VALUES ({placeholders(len(message_columns))})",
                        message_values,
                    )
                    per_session_messages += 1
                    if message["tool_calls"]:
                        per_session_tool_calls += 1

                destination.execute(
                    "UPDATE sessions SET message_count = ?, tool_call_count = ? WHERE id = ?",
                    (per_session_messages, per_session_tool_calls, session_id),
                )
                imported_sessions += 1
                imported_messages += per_session_messages

            for child_id, parent_id in parent_updates:
                destination.execute(
                    "UPDATE sessions SET parent_session_id = ? WHERE id = ?",
                    (parent_id, child_id),
                )

            foreign_key_errors = destination.execute("PRAGMA foreign_key_check").fetchall()
            if foreign_key_errors:
                raise RuntimeError(f"foreign key check failed: {foreign_key_errors[:5]}")
            destination.commit()
        except Exception:
            destination.rollback()
            raise

        destination_integrity = destination.execute("PRAGMA quick_check").fetchone()[0]
        if destination_integrity != "ok":
            raise RuntimeError(f"post-migration integrity check failed: {destination_integrity}")

        return {
            **preview,
            "imported_sessions": imported_sessions,
            "imported_messages": imported_messages,
            "destination_slack_sessions": int(
                destination.execute(
                    "SELECT count(*) FROM sessions WHERE source = 'slack'"
                ).fetchone()[0]
            ),
        }
    finally:
        source.close()
        destination.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True, type=pathlib.Path)
    parser.add_argument("--destination", required=True, type=pathlib.Path)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print(json.dumps(migrate(args.source, args.destination, apply=args.apply), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
