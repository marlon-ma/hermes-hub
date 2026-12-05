"""Tests for the entity-relation graph layer of the Know Yourself memory store."""

from __future__ import annotations

import pathlib
import tempfile
import unittest

from personal_import import MEMORY_DB
from personal_import import memorydb


def _connected(tmp: pathlib.Path):
    return memorydb.connect(tmp / MEMORY_DB)


def _seed_memory(conn, content: str, anchor: str = "archive://conv-1#chunk0") -> str:
    mid = memorydb.memory_id(anchor, content)
    memorydb.upsert_memory(conn, {
        "content": content,
        "scope": "actor",
        "actor_id": "u1",
        "source_type": "imported_archive",
        "source_anchor": anchor,
        "importance": 2,
        "status": "approved",
        "sensitivity": "none",
        "metadata": {"kind": "fact", "job_id": "j1"},
    })
    return mid


class MemoryGraphSchemaTest(unittest.TestCase):
    def test_graph_tables_and_indexes_created_on_connect(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = _connected(tmp)
        tables = {
            row["name"]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        self.assertIn("entities", tables)
        self.assertIn("memory_relations", tables)
        self.assertIn("memory_entity_links", tables)
        indexes = {
            row["name"]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='index'"
            ).fetchall()
        }
        self.assertIn("entities_type_idx", indexes)
        self.assertIn("memory_relations_object_idx", indexes)
        self.assertIn("memory_entity_links_entity_idx", indexes)
        self.assertIn("memories_kind_importance_idx", indexes)

    def test_legacy_db_gets_graph_tables_on_next_connect(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        # Simulate a pre-graph container: only the flat memories schema.
        db_path = tmp / MEMORY_DB
        db_path.parent.mkdir(parents=True, exist_ok=True)
        legacy = memorydb.connect(db_path)
        legacy.execute("DROP TABLE memory_entity_links")
        legacy.execute("DROP TABLE memory_relations")
        legacy.execute("DROP TABLE entities")
        legacy.commit()
        legacy.close()
        conn = memorydb.connect(db_path)
        tables = {
            row["name"]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        self.assertIn("entities", tables)
        self.assertIn("memory_relations", tables)
        self.assertIn("memory_entity_links", tables)


class MemoryGraphWriteTest(unittest.TestCase):
    def test_record_graph_is_idempotent_and_bumps_strength(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = _connected(tmp)
        mid = _seed_memory(conn, "User works at Hawala")
        graph = {
            "entities": [{"name": "Hawala", "type": "organization"}],
            "relations": [{"subject": "User", "predicate": "works_at", "object": "Hawala"}],
            "refs": ["Hawala"],
        }
        for _ in range(2):
            memorydb.record_memory_graph(
                conn, mid, entities=graph["entities"],
                relations=graph["relations"], refs=graph["refs"],
            )
        conn.commit()
        self.assertEqual(
            conn.execute("SELECT COUNT(*) AS n FROM entities").fetchone()["n"], 2,
        )
        relation = conn.execute(
            "SELECT strength FROM memory_relations WHERE predicate='works_at'"
        ).fetchone()
        self.assertEqual(relation["strength"], 2)
        self.assertEqual(
            conn.execute(
                "SELECT COUNT(*) AS n FROM memory_entity_links WHERE memory_id=?"
            , (mid,)).fetchone()["n"], 1,
        )

    def test_entity_names_are_normalized(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = _connected(tmp)
        mid = _seed_memory(conn, "Prefers coffee")
        memorydb.record_memory_graph(
            conn, mid,
            entities=[{"name": "  Coffee  ", "type": "topic"}],
            relations=[],
            refs=["coffee"],
        )
        conn.commit()
        rows = conn.execute("SELECT name, normalized, entity_type FROM entities").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "Coffee")
        self.assertEqual(rows[0]["normalized"], "coffee")
        self.assertEqual(rows[0]["entity_type"], "topic")

    def test_relation_with_missing_entity_creates_typed_other(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = _connected(tmp)
        mid = _seed_memory(conn, "User relies on Stripe")
        memorydb.record_memory_graph(
            conn, mid,
            entities=[{"name": "User", "type": "person"}],
            relations=[{"subject": "User", "predicate": "uses", "object": "Stripe"}],
            refs=["Stripe"],
        )
        conn.commit()
        stripe = conn.execute(
            "SELECT entity_type FROM entities WHERE normalized='stripe'"
        ).fetchone()
        self.assertEqual(stripe["entity_type"], "other")

    def test_graph_snapshot_shape(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = _connected(tmp)
        mid_a = _seed_memory(conn, "User works at Hawala", "archive://conv-1#chunk0")
        mid_b = _seed_memory(conn, "Hawala builds fintech products", "archive://conv-2#chunk0")
        memorydb.record_memory_graph(
            conn, mid_a,
            entities=[{"name": "Hawala", "type": "organization"}],
            relations=[{"subject": "User", "predicate": "works_at", "object": "Hawala"}],
            refs=["Hawala"],
        )
        memorydb.record_memory_graph(
            conn, mid_b,
            entities=[{"name": "Hawala", "type": "organization"}],
            relations=[],
            refs=["Hawala"],
        )
        conn.commit()
        snapshot = memorydb.graph_snapshot(conn)
        self.assertEqual(len(snapshot["entities"]), 2)
        hawala = next(entry for entry in snapshot["entities"] if entry["name"] == "Hawala")
        self.assertEqual(hawala["memoryCount"], 2)
        self.assertEqual(hawala["degree"], 1)
        self.assertEqual(sorted(hawala["memoryIds"]), sorted([mid_a, mid_b]))
        self.assertEqual(len(snapshot["relations"]), 1)
        relation = snapshot["relations"][0]
        self.assertEqual(relation["subject"], "User")
        self.assertEqual(relation["predicate"], "works_at")
        self.assertEqual(relation["object"], "Hawala")
        self.assertEqual(len(snapshot["memories"]), 2)


if __name__ == "__main__":
    unittest.main()
