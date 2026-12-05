"""brain-search: the in-container FTS5 CLI over released Company Brain items.

Runs entirely against temp directories — the module is stdlib-only by design
(the container's plain `python` has no packages). Covers the rebuild/search
round trip, frontmatter parsing, query hardening against FTS5 syntax, the
missing-index exit contract, and the introspective history mode.
"""
from __future__ import annotations

import contextlib
import io
import json
import pathlib
import sqlite3
import tempfile
import unittest
from unittest import mock

import brain_search


def write_item(root: pathlib.Path, kind: str, name: str, title: str, body: str, version=3) -> None:
    directory = root / kind
    directory.mkdir(parents=True, exist_ok=True)
    (directory / name).write_text(
        "---\n"
        f"brain_item_id: 44444444-4444-4444-8444-444444444444\n"
        f"release_version: {version}\n"
        f"title: {json.dumps(title)}\n"
        f"kind: {kind}\n"
        "approved_at: 2026-08-07T04:00:00Z\n"
        'credited_to: "admin@example.com"\n'
        "---\n\n"
        f"{body}\n",
        encoding="utf-8",
    )


class RebuildAndSearchTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = pathlib.Path(self._tmp.name)
        write_item(self.root, "knowledge", "3-refund-policy.md", "Refund policy",
                   "Refunds over 48 hours escalate to the operations team.")
        write_item(self.root, "workflow", "3-corridor-cutover.md", "Corridor cutover",
                   "Pause the corridor, then notify the partner bank.")
        (self.root / "INDEX.md").write_text("# index\n", encoding="utf-8")

    def test_rebuild_counts_items_and_ignores_index(self) -> None:
        self.assertEqual(brain_search.rebuild(self.root), 2)
        self.assertTrue((self.root / "knowledge.db").exists())

    def test_search_returns_titled_versioned_hits(self) -> None:
        brain_search.rebuild(self.root)
        hits = brain_search.search(self.root, "refund escalate", None, 5)
        self.assertEqual(len(hits), 1)
        hit = hits[0]
        self.assertEqual(hit["title"], "Refund policy")
        self.assertEqual(hit["kind"], "knowledge")
        self.assertEqual(hit["release_version"], "3")
        self.assertEqual(hit["path"], "knowledge/knowledge/3-refund-policy.md")
        self.assertIn("escalate", hit["snippet"])
        self.assertLessEqual(len(hit["snippet"]), 240)
        self.assertEqual(hit["credited_to"], "admin@example.com")

    def test_porter_stemming_matches_morphology_variants(self) -> None:
        brain_search.rebuild(self.root)
        # "escalates" (query) vs "escalate" (text); "corridors" vs "corridor".
        self.assertEqual(len(brain_search.search(self.root, "refund escalates", None, 5)), 1)
        self.assertEqual(len(brain_search.search(self.root, "pausing corridors", None, 5)), 1)

    def test_kind_filter_narrows(self) -> None:
        brain_search.rebuild(self.root)
        self.assertEqual(brain_search.search(self.root, "corridor", "workflow", 5)[0]["kind"], "workflow")
        self.assertEqual(brain_search.search(self.root, "corridor", "knowledge", 5), [])

    def test_fts5_syntax_in_query_cannot_break_search(self) -> None:
        brain_search.rebuild(self.root)
        for hostile in ['refund AND (', 'NEAR/3 "', "corridor* OR -x", "()"]:
            brain_search.search(self.root, hostile, None, 5)  # must not raise

    def test_missing_index_exits_3_with_rebuild_hint(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = brain_search.main(["refund", "--knowledge-dir", str(self.root)])
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(stdout.getvalue()), {"error": "index_rebuild_required"})

    def test_main_rebuild_then_query_round_trip(self) -> None:
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            code = brain_search.main(["refund", "--rebuild", "--knowledge-dir", str(self.root)])
        self.assertEqual(code, 0)
        lines = stdout.getvalue().strip().splitlines()
        self.assertEqual(json.loads(lines[0]), {"indexed": 2})
        self.assertEqual(json.loads(lines[1])[0]["title"], "Refund policy")


class FrontMatterTests(unittest.TestCase):
    def test_quoted_titles_and_missing_frontmatter(self) -> None:
        fields, body = brain_search.parse_front_matter('---\ntitle: "A: b"\n---\n\ntext\n')
        self.assertEqual(fields["title"], "A: b")
        self.assertEqual(body, "text\n")
        fields, body = brain_search.parse_front_matter("no frontmatter")
        self.assertEqual(fields, {})
        self.assertEqual(body, "no frontmatter")


class HistoryTests(unittest.TestCase):
    def _state_db(self, path: pathlib.Path, with_fts: bool) -> None:
        db = sqlite3.connect(path)
        db.execute("create table sessions (id integer primary key)")
        if with_fts:
            db.execute("create virtual table messages_fts using fts5(text, session_id unindexed)")
            db.execute("insert into messages_fts (text, session_id) values (?, ?)",
                       ("we agreed the corridor pauses on friday", "s1"))
        db.commit()
        db.close()

    def test_history_hits_are_labelled_unapproved(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp) / "state.db"
            self._state_db(state, with_fts=True)
            with mock.patch.object(brain_search, "HISTORY_DB", str(state)):
                results = brain_search.search_history("corridor", 5)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["source"], "history")
        self.assertEqual(results[0]["note"], "history match — not reviewed knowledge")
        self.assertIn("corridor", results[0]["snippet"])

    def test_history_unavailable_without_an_fts_table(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp) / "state.db"
            self._state_db(state, with_fts=False)
            with mock.patch.object(brain_search, "HISTORY_DB", str(state)):
                self.assertIsNone(brain_search.search_history("corridor", 5))

    def test_history_missing_db_is_unavailable_not_an_error(self) -> None:
        with mock.patch.object(brain_search, "HISTORY_DB", "/nonexistent/state.db"):
            self.assertIsNone(brain_search.search_history("corridor", 5))


if __name__ == "__main__":
    unittest.main()
