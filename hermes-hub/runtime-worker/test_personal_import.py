"""Tests for the personal_import package (Know Yourself importer)."""

from __future__ import annotations

import json
import pathlib
import tempfile
import unittest
from unittest import mock

from personal_import import ARCHIVE_DB, MEMORY_DB
from personal_import import archive, gate, memorydb, normalize
from personal_import.distill import run_distill
from personal_import.pipeline import stage_archive
from personal_import.secretfilter import scrub
from personal_import.supersede import _load_pairs, run_supersede

GEMINI_HTML = """<html><body>
<div class="outer-cell mdl-cell"><div class="mdl-grid">
<div class="header-cell mdl-cell"><p class="mdl-typography--title">Gemini Apps<br></p></div>
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Prompted how do I renew my EAD<br>Aug 6, 2026, 1:13:38 PM EDT<br><p>You should file <strong>Form I-765</strong>.</p><br></div>
<div class="content-cell mdl-cell mdl-typography--text-right"><br></div>
<div class="content-cell mdl-cell mdl-typography--caption"><b>Details:</b><br><a href="https://gemini.google.com/app/aabbcc112233">https://gemini.google.com/app/aabbcc112233</a></div>
</div></div>
<div class="outer-cell mdl-cell"><div class="mdl-grid">
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Prompted thanks<br>Attached 1 file.<br>-  <a href="image_1.png">image_1.png</a><br>Aug 6, 2026, 1:20:00 PM EDT<br><p>Anytime!</p><br></div>
<div class="content-cell mdl-cell mdl-typography--caption"><a href="https://gemini.google.com/app/aabbcc112233">link</a></div>
</div></div>
<div class="outer-cell mdl-cell"><div class="mdl-grid">
<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Created Gemini Canvas titled Untitled<br>Aug 5, 2026, 9:00:00 AM EDT<br></div>
</div></div>
</body></html>"""


def _write_gemini(root: pathlib.Path) -> None:
    target = root / "Takeout" / "My Activity" / "Gemini Apps"
    target.mkdir(parents=True)
    (target / "MyActivity.html").write_text(GEMINI_HTML, encoding="utf-8")


def _write_claude(root: pathlib.Path) -> None:
    conversations = [{
        "uuid": "c-1", "name": "EAD renewal chat", "created_at": "2026-08-01T00:00:00Z",
        "chat_messages": [
            {"sender": "human", "text": "remind me my passport number", "content": [],
             "created_at": "2026-08-01T00:00:01Z", "attachments": [], "files": []},
            {"sender": "assistant", "text": "I cannot store that.", "content": [],
             "created_at": "2026-08-01T00:00:02Z", "attachments": [], "files": []},
        ],
    }]
    (root / "conversations.json").write_text(json.dumps(conversations), encoding="utf-8")


def _write_claude_code(root: pathlib.Path) -> None:
    lines = [
        {"type": "summary", "summary": "Fix flaky test"},
        {"type": "user", "sessionId": "s-1", "timestamp": "2026-08-02T10:00:00Z",
         "message": {"role": "user", "content": "please fix the flaky test"}},
        {"type": "assistant", "sessionId": "s-1", "timestamp": "2026-08-02T10:00:05Z",
         "message": {"role": "assistant", "content": [
             {"type": "text", "text": "Looking at it now."},
             {"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}},
         ]}},
        {"type": "user", "isMeta": True,
         "message": {"role": "user", "content": "meta noise"}},
        {"type": "assistant", "isSidechain": True,
         "message": {"role": "assistant", "content": "sidechain noise"}},
    ]
    (root / "s-1.jsonl").write_text(
        "\n".join(json.dumps(line) for line in lines), encoding="utf-8")


class SecretFilterTest(unittest.TestCase):
    def test_scrubs_credentials(self):
        text, found = scrub("my key is sk-ant-abc123def456ghi789jkl012 ok")
        self.assertIn("[REDACTED:anthropic-key]", text)
        self.assertEqual(found, ["anthropic-key"])

    def test_scrubs_pem_block(self):
        pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----"
        text, found = scrub(f"here {pem} done")
        self.assertNotIn("MIIE", text)
        self.assertIn("private-key-block", found)

    def test_leaves_normal_text(self):
        text, found = scrub("passport number is A12345678")
        self.assertEqual(found, [])
        self.assertIn("A12345678", text)


class NormalizeTest(unittest.TestCase):
    def _root(self, writer) -> pathlib.Path:
        tmp = tempfile.mkdtemp()
        root = pathlib.Path(tmp)
        writer(root)
        return root

    def test_gemini(self):
        root = self._root(_write_gemini)
        self.assertEqual(normalize.sniff(root), "gemini")
        convs = list(normalize.iter_conversations(root, "gemini"))
        self.assertEqual(len(convs), 1)  # Canvas event without app URL is dropped
        conv = convs[0]
        self.assertEqual(conv["source_conv_id"], "aabbcc112233")
        self.assertEqual(len(conv["messages"]), 4)
        self.assertEqual(conv["messages"][0]["role"], "user")
        self.assertEqual(conv["messages"][0]["text"], "how do I renew my EAD")
        self.assertEqual(conv["messages"][0]["ts"], "2026-08-06T13:13:38-04:00")
        self.assertIn("**Form I-765**", conv["messages"][1]["text"])
        self.assertIn("[Attachments: image_1.png]", conv["messages"][2]["text"])

    def test_claude(self):
        root = self._root(_write_claude)
        self.assertEqual(normalize.sniff(root), "claude")
        convs = list(normalize.iter_conversations(root, "claude"))
        self.assertEqual(len(convs), 1)
        self.assertEqual(convs[0]["title"], "EAD renewal chat")
        self.assertEqual([m["role"] for m in convs[0]["messages"]], ["user", "assistant"])

    def test_claude_renamed_json_still_detected(self):
        def writer(root: pathlib.Path) -> None:
            _write_claude(root)
            (root / "conversations.json").rename(root / "my_backup_chat.json")

        root = self._root(writer)
        self.assertEqual(normalize.sniff(root), "claude")
        convs = list(normalize.iter_conversations(root, "claude"))
        self.assertEqual(len(convs), 1)

    def test_claude_code(self):
        root = self._root(_write_claude_code)
        self.assertEqual(normalize.sniff(root), "claude_code")
        convs = list(normalize.iter_conversations(root, "claude_code"))
        self.assertEqual(len(convs), 1)
        conv = convs[0]
        self.assertEqual(conv["title"], "Fix flaky test")
        self.assertEqual(len(conv["messages"]), 2)  # meta, sidechain, tool_use dropped
        self.assertEqual(conv["messages"][1]["text"], "Looking at it now.")

    def test_unrecognized_export_has_actionable_message(self):
        root = self._root(lambda r: (r / "random.txt").write_text("hi"))
        with self.assertRaises(ValueError) as ctx:
            normalize.sniff(root)
        self.assertIn("Unrecognized export", str(ctx.exception))
        self.assertIn("MyActivity.html", str(ctx.exception))
        self.assertIn("conversations.json", str(ctx.exception))


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.root = self.tmp / "export"
        self.root.mkdir()
        _write_gemini(self.root)

    def test_idempotent_and_incremental(self):
        first = stage_archive([self.root], self.tmp)
        self.assertEqual(first["counts"]["new"], 1)
        second = stage_archive([self.root], self.tmp)
        self.assertEqual(second["counts"]["unchanged"], 1)
        conn = archive.connect(self.tmp / ARCHIVE_DB)
        self.assertEqual(len(archive.pending_conversations(conn)), 1)
        archive.mark_distilled(conn, [r["id"] for r in archive.pending_conversations(conn)])
        self.assertEqual(len(archive.pending_conversations(conn)), 0)

    def test_search_escapes_fts_syntax(self):
        stage_archive([self.root], self.tmp)
        conn = archive.connect(self.tmp / ARCHIVE_DB)
        hits = archive.search(conn, "I-765")  # would be a syntax error unescaped
        self.assertTrue(hits)
        self.assertEqual(hits[0]["source"], "gemini")


class GateTest(unittest.TestCase):
    def _cand(self, content, confidence=0.9, durability=0.9):
        return {"content": content, "confidence": confidence, "durability": durability}

    def test_credential_always_rejected(self):
        verdict = gate.evaluate(self._cand("token sk-ant-abc123def456ghi789jkl012"),
                                policy="personal", actor_id="u1")
        self.assertEqual(verdict["status"], "rejected")

    def test_sensitive_strict_rejected_personal_flagged(self):
        cand = self._cand("Marlon's passport expires in March 2027.")
        strict = gate.evaluate(cand, policy="strict", actor_id="u1")
        self.assertEqual(strict["status"], "rejected")
        personal = gate.evaluate(cand, policy="personal", actor_id="u1")
        self.assertEqual(personal["status"], "approved")
        self.assertEqual(personal["sensitivity"], "high")

    def test_threshold_floor(self):
        low = gate.evaluate(self._cand("Prefers dark mode.", confidence=0.7),
                            policy="strict", actor_id="u1")
        self.assertEqual(low["status"], "candidate")
        self.assertEqual(
            gate.evaluate(self._cand("Prefers dark mode."), policy="strict", actor_id="u1")["status"],
            "approved")

    def test_requires_actor(self):
        verdict = gate.evaluate(self._cand("fact"), policy="strict", actor_id="")
        self.assertEqual(verdict["status"], "rejected")


class DistillTest(unittest.TestCase):
    def test_mock_distill_writes_and_resumes(self):
        tmp = pathlib.Path(tempfile.mkdtemp())
        root = tmp / "export"
        root.mkdir()
        _write_gemini(root)
        stage_archive([root], tmp)
        totals = run_distill(tmp, policy="personal", actor_id="u1",
                             engine_name="mock", job_id="j1")
        self.assertEqual(totals["facts_retained"], 1)
        mem = memorydb.connect(tmp / MEMORY_DB)
        rows = mem.execute("SELECT * FROM memories").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["scope"], "actor")
        self.assertEqual(rows[0]["source_type"], "imported_archive")
        self.assertTrue(rows[0]["source_anchor"].startswith("archive://"))
        # The distilled memory carries the real conversation timestamp and the
        # curator's durability score (the unified-store time-weighting inputs).
        self.assertEqual(rows[0]["observed_at"], "2026-08-06T13:13:38-04:00")
        meta = json.loads(rows[0]["metadata"])
        self.assertIn("durability", meta)
        self.assertEqual(meta["durability"], 0.8)
        events = mem.execute("SELECT COUNT(*) AS n FROM curation_events").fetchone()["n"]
        self.assertEqual(events, 1)
        # nothing pending after distill -> rerun is a no-op, no duplicates
        rerun = run_distill(tmp, policy="personal", actor_id="u1",
                            engine_name="mock", job_id="j2")
        self.assertEqual(rerun["facts_retained"], 0)
        self.assertEqual(
            mem.execute("SELECT COUNT(*) AS n FROM memories").fetchone()["n"], 1)


class UnifiedMemoryStoreTest(unittest.TestCase):
    def test_connect_migrates_legacy_schema_in_place(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        db = tmp / MEMORY_DB
        legacy = """
        CREATE TABLE memories (
            id TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            scope TEXT NOT NULL,
            actor_id TEXT,
            project_id TEXT,
            thread_id TEXT,
            source_type TEXT NOT NULL DEFAULT '',
            source_anchor TEXT NOT NULL DEFAULT '',
            authority INTEGER NOT NULL DEFAULT 0,
            importance INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'candidate',
            observed_at TEXT NOT NULL DEFAULT '',
            valid_from TEXT,
            valid_to TEXT,
            retrieval_count INTEGER NOT NULL DEFAULT 0,
            sensitivity TEXT NOT NULL DEFAULT 'none',
            metadata TEXT NOT NULL DEFAULT '{}'
        );
        """
        raw = __import__("sqlite3").connect(str(db))
        raw.executescript(legacy)
        raw.commit()
        raw.close()

        conn = memorydb.connect(db)
        columns = {
            str(row["name"])
            for row in conn.execute("PRAGMA table_info(memories)").fetchall()
        }
        self.assertIn("created_at", columns)
        self.assertIn("updated_at", columns)
        self.assertIn("last_retrieved_at", columns)
        # Re-opening is a no-op.
        conn.close()
        conn = memorydb.connect(db)
        conn.close()

    def test_upsert_stamps_created_updated_and_observed_at(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = memorydb.connect(tmp / MEMORY_DB)
        written = memorydb.upsert_memory(conn, {
            "content": "User prefers Chinese for architecture discussions.",
            "scope": "actor", "actor_id": "u1",
            "source_type": "imported_archive",
            "source_anchor": "archive://c1#chunk0",
            "observed_at": "2026-07-01T10:00:00Z",
            "importance": 2, "status": "approved",
            "sensitivity": "none", "metadata": {"kind": "preference", "durability": 0.9},
        })
        self.assertTrue(written)
        row = conn.execute(
            "SELECT observed_at, created_at, updated_at FROM memories"
        ).fetchone()
        self.assertEqual(row["observed_at"], "2026-07-01T10:00:00Z")
        self.assertIsNotNone(row["created_at"])
        self.assertIsNotNone(row["updated_at"])

    def test_backfill_observed_at_recovers_conversation_time(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        arch = archive.connect(tmp / ARCHIVE_DB)
        arch.execute(
            "INSERT INTO conversations (id, source, source_conv_id, title, "
            "started_at, ended_at, message_count, content_hash) "
            "VALUES ('c1', 'claude', 'x1', 'EAD chat', "
            "'2026-05-02T09:00:00Z', '2026-05-02T09:30:00Z', 2, 'h')"
        )
        arch.commit()
        mem = memorydb.connect(tmp / MEMORY_DB)
        memorydb.upsert_memory(mem, {
            "content": "User's EAD card was pending.",
            "scope": "actor", "actor_id": "u1",
            "source_type": "imported_archive",
            "source_anchor": "archive://c1#chunk0",
            "observed_at": "", "importance": 2, "status": "approved",
            "sensitivity": "none", "metadata": {"kind": "fact", "durability": 0.4},
        })
        result = memorydb.backfill_observed_at(mem, arch)
        self.assertEqual(result["updated"], 1)
        row = mem.execute("SELECT observed_at FROM memories").fetchone()
        self.assertEqual(row["observed_at"], "2026-05-02T09:00:00Z")

    def test_supersede_marks_old_fact_and_hides_it_from_owner_view(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        conn = memorydb.connect(tmp / MEMORY_DB)
        old_id = memorydb.memory_id("archive://c1#0", "User works at Hawala as a contractor.")
        new_id = memorydb.memory_id("archive://c2#0", "User works at Hawala full-time.")
        for mid, content, anchor, stamp in (
            (old_id, "User works at Hawala as a contractor.", "archive://c1#0", "2026-06-01T00:00:00Z"),
            (new_id, "User works at Hawala full-time.", "archive://c2#0", "2026-08-01T00:00:00Z"),
        ):
            memorydb.upsert_memory(conn, {
                "content": content, "scope": "actor", "actor_id": "u1",
                "source_type": "imported_archive", "source_anchor": anchor,
                "observed_at": stamp, "importance": 3, "status": "approved",
                "sensitivity": "none",
                "metadata": {"kind": "fact", "durability": 0.3, "job_id": "j1" if mid == new_id else "j0"},
            })
            memorydb.record_memory_graph(
                conn, mid, entities=[{"name": "Hawala", "type": "organization"}],
                relations=[], refs=["Hawala"],
            )
        conn.commit()

        pairs = _load_pairs(conn, job_id="j1", max_pairs=10)
        self.assertEqual(len(pairs), 1)
        self.assertEqual((pairs[0]["new_id"], pairs[0]["old_id"]), (new_id, old_id))

        fake = mock.Mock()
        fake.complete.return_value = json.dumps({
            "decisions": [{"pair_id": 0, "action": "supersede",
                           "reason": "newer employment status replaces old"}],
        })
        with mock.patch("personal_import.supersede.make_engine", return_value=fake):
            summary = run_supersede(
                tmp, engine_name="mock", model=None, job_id="j1", max_pairs=10
            )
        self.assertEqual(summary["superseded"], 1)
        row = conn.execute(
            "SELECT status, valid_to FROM memories WHERE id = ?", (old_id,)
        ).fetchone()
        self.assertEqual(row["status"], "superseded")
        self.assertEqual(row["valid_to"], "2026-08-01T00:00:00Z")
        listed = memorydb.list_memories(conn)
        self.assertEqual([item["id"] for item in listed], [new_id])
        # The recall engine's own lifecycle filter agrees.
        all_rows = conn.execute(
            "SELECT id FROM memories WHERE status = 'approved'"
        ).fetchall()
        self.assertEqual([row["id"] for row in all_rows], [new_id])

    def test_merge_usage_stats_folds_legacy_plugin_counters(self) -> None:
        tmp = pathlib.Path(tempfile.mkdtemp())
        unified = memorydb.connect(tmp / MEMORY_DB)
        legacy = memorydb.connect(tmp / "legacy.db")
        for conn, count in ((unified, 0), (legacy, 42)):
            memorydb.upsert_memory(conn, {
                "content": "User tracks the Fintech Pulse digest.",
                "scope": "actor", "actor_id": "u1",
                "source_type": "imported_archive",
                "source_anchor": "archive://c1#0",
                "observed_at": "2026-07-01T00:00:00Z",
                "importance": 2, "status": "approved",
                "sensitivity": "none", "metadata": {"kind": "project"},
            })
            if count:
                conn.execute(
                    "UPDATE memories SET retrieval_count = ?, "
                    "last_retrieved_at = ? WHERE content LIKE 'User tracks%'",
                    (count, "2026-08-08T12:00:00Z"),
                )
                conn.commit()
        unified.commit()
        result = memorydb.merge_usage_stats(unified, legacy)
        self.assertEqual(result["merged"], 1)
        row = unified.execute("SELECT retrieval_count, last_retrieved_at FROM memories").fetchone()
        self.assertEqual(row["retrieval_count"], 42)
        self.assertEqual(row["last_retrieved_at"], "2026-08-08T12:00:00Z")


if __name__ == "__main__":
    unittest.main()
