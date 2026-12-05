"""Round-trip contract between the two writers of the unified memory store.

personal_import.memorydb (the Know Yourself importer) and the hawala-memory
plugin's context_memory.engine open the same memory.db. Twice already a schema
drift between them shipped while the unit tests stayed green, because each
side's tests only exercised its own writer against its own DDL. These tests
run the REAL importer and the REAL engine against one file, in both creation
orders, so any future drift fails here instead of in a deployed container.
"""

import pathlib
import sqlite3
import sys
import tempfile
import unittest

_PLUGIN_ROOT = (
    pathlib.Path(__file__).resolve().parent.parent / "agent-plugins" / "hawala-memory"
)
if str(_PLUGIN_ROOT) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_ROOT))

from context_memory.engine import (  # noqa: E402
    ContextMemoryStore,
    MemoryRecord,
    MemoryScope,
    MemoryStatus,
    SourceType,
)

from personal_import import memorydb  # noqa: E402


def _importer_record(**overrides) -> dict:
    record = {
        "content": "The user renewed their EAD work authorization in August 2026.",
        "scope": "actor",
        "actor_id": "U-OWNER",
        "source_type": "imported_archive",
        "source_anchor": "archive://conv-1#chunk0",
        "authority": 1,
        "importance": 3,
        "status": "approved",
        "observed_at": "2026-06-01T12:00:00Z",
        "metadata": {"kind": "fact", "durability": 0.9, "job_id": "job-1"},
    }
    record.update(overrides)
    return record


class ImporterCreatesEngineReadsTests(unittest.TestCase):
    """The deployed-container order: personal_import owns the DB first."""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = pathlib.Path(self.temp.name) / "memory.db"
        conn = memorydb.connect(self.db_path)
        self.assertTrue(memorydb.upsert_memory(conn, _importer_record()))
        conn.commit()
        conn.close()

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_engine_searches_and_renders_importer_rows(self) -> None:
        store = ContextMemoryStore(self.db_path)
        try:
            results = store.search(
                "EAD work authorization renewal", actor_id="U-OWNER"
            )
            self.assertEqual(len(results), 1)
            self.assertIs(results[0].source_type, SourceType.IMPORTED_ARCHIVE)
            # ISO-8601 text from the importer must parse to epoch seconds.
            self.assertAlmostEqual(results[0].observed_at, 1780315200.0, delta=1)
            selection = store.select_for_context(
                "EAD work authorization", actor_id="U-OWNER"
            )
            self.assertIn("[actor/imported_archive]", selection.rendered)
        finally:
            store.close()

    def test_engine_usage_writes_stay_readable_by_importer(self) -> None:
        store = ContextMemoryStore(self.db_path)
        try:
            store.search("EAD work authorization", actor_id="U-OWNER")
            store.upsert(MemoryRecord.new(
                content="User prefers short reports.",
                scope=MemoryScope.ACTOR,
                actor_id="U-OWNER",
                source_type=SourceType.SESSION_SUMMARY,
                source_anchor="state://s1",
                importance=2,
                status=MemoryStatus.APPROVED,
            ))
        finally:
            store.close()

        conn = memorydb.connect(self.db_path)
        try:
            rows = memorydb.list_memories(conn)
            self.assertEqual(len(rows), 2)
            counts = {row["content"]: row["retrieval_count"] for row in rows}
            self.assertEqual(
                counts["The user renewed their EAD work authorization in August 2026."],
                1,
            )
            self.assertEqual(memorydb.memory_index(conn)["total"], 2)
        finally:
            conn.close()


class EngineCreatesImporterWritesTests(unittest.TestCase):
    """The legacy order: the plugin created the DB, the importer joins later.

    Every importer function that inserts curation_events runs here, because the
    engine's curation_events.created_at is NOT NULL with no DDL default — the
    exact seam that broke when the importer relied on its own default.
    """

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = pathlib.Path(self.temp.name) / "memory.db"
        store = ContextMemoryStore(self.db_path)
        store.upsert(MemoryRecord.new(
            content="Approved refunds require source verification.",
            scope=MemoryScope.COMPANY,
            source_type=SourceType.APPROVED_KNOWLEDGE,
            authority=3,
            importance=3,
        ))
        store.close()
        self.conn = memorydb.connect(self.db_path)

    def tearDown(self) -> None:
        self.conn.close()
        self.temp.cleanup()

    def _curation_actions(self) -> list[str]:
        return [
            str(row["action"])
            for row in self.conn.execute(
                "SELECT action FROM curation_events ORDER BY id"
            )
        ]

    def test_full_importer_lifecycle_in_engine_created_store(self) -> None:
        record = _importer_record(
            content="Marlon's company processes remittances.",
            source_anchor="archive://c9",
        )
        self.assertTrue(memorydb.upsert_memory(self.conn, record))
        mid = memorydb.memory_id(record["source_anchor"], record["content"])

        updated = memorydb.update_memory(
            self.conn, mid, kind="decision", importance=2
        )
        self.assertIsNotNone(updated)

        self.assertEqual(
            memorydb.mark_superseded(
                self.conn,
                mid,
                valid_to="2026-08-24T00:00:00Z",
                superseded_by="m-new",
                reason="newer fact",
            ),
            {"id": mid, "status": "superseded", "valid_to": "2026-08-24T00:00:00Z"},
        )

        second = _importer_record(
            content="User's primary market is cross-border payments.",
            source_anchor="archive://c10",
        )
        self.assertTrue(memorydb.upsert_memory(self.conn, second))
        second_id = memorydb.memory_id(second["source_anchor"], second["content"])
        memorydb.mark_memories_synced(self.conn, [second_id])
        self.assertIsNotNone(memorydb.delete_memory(self.conn, second_id))
        self.conn.commit()

        self.assertEqual(
            self._curation_actions(),
            ["approved", "edited", "superseded", "approved", "synced_to_memory", "rejected"],
        )
        # Every event carries an explicit created_at (engine schema: NOT NULL).
        missing = self.conn.execute(
            "SELECT COUNT(*) FROM curation_events "
            "WHERE created_at IS NULL OR created_at = ''"
        ).fetchone()[0]
        self.assertEqual(missing, 0)

    def test_engine_reads_importer_row_with_empty_observed_at(self) -> None:
        record = _importer_record(
            content="Marlon's company processes remittances.",
            source_anchor="archive://c9",
            observed_at="",
        )
        self.assertTrue(memorydb.upsert_memory(self.conn, record))
        self.conn.commit()

        store = ContextMemoryStore(self.db_path)
        try:
            results = store.search("remittances company", actor_id="U-OWNER")
            self.assertEqual(len(results), 1)
            self.assertIsNone(results[0].observed_at)
        finally:
            store.close()


class SchemaParityTests(unittest.TestCase):
    """Both writers must expose the same memories columns after connect."""

    def test_memories_columns_match_between_writers(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            importer_db = pathlib.Path(temp) / "importer.db"
            memorydb.connect(importer_db).close()
            engine_db = pathlib.Path(temp) / "engine.db"
            ContextMemoryStore(engine_db).close()

            def columns(path: pathlib.Path, table: str) -> set[str]:
                conn = sqlite3.connect(path)
                try:
                    return {
                        row[1]
                        for row in conn.execute(f"PRAGMA table_info({table})")
                    }
                finally:
                    conn.close()

            for table in ("memories", "curation_events", "session_summaries"):
                self.assertEqual(
                    columns(importer_db, table),
                    columns(engine_db, table),
                    f"{table} columns diverged between importer and engine",
                )


if __name__ == "__main__":
    unittest.main()
