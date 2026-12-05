"""Freshness lifecycle plumbing: review_by in release frontmatter and the
precomputed stale flag in brain-search results.

The Hub computes the same dates from the manifest (lib/hermes/brain-freshness
.ts); these tests pin the worker half of that contract.
"""
from __future__ import annotations

import json
import pathlib
import tempfile
import unittest

import brain_search
from apply_brain_release import BrainReleaseApplier, BrainReleaseError

RELEASE = {
    "id": "22222222-2222-4222-8222-222222222222",
    "version": 3,
    "approved_at": "2026-08-07T04:00:00Z",
}
CAND = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


class ReviewByTest(unittest.TestCase):
    def test_defaults_to_90_days_for_pre_feature_manifests(self) -> None:
        self.assertEqual(
            BrainReleaseApplier._review_by({}, RELEASE), "2026-11-05"
        )

    def test_explicit_cycle(self) -> None:
        self.assertEqual(
            BrainReleaseApplier._review_by({"review_after_days": 30}, RELEASE),
            "2026-09-06",
        )

    def test_null_means_evergreen(self) -> None:
        self.assertEqual(
            BrainReleaseApplier._review_by({"review_after_days": None}, RELEASE), ""
        )

    def test_confirmation_restarts_the_cycle(self) -> None:
        entry = {"review_after_days": 90, "review_confirmed_at": "2026-09-01T00:00:00Z"}
        self.assertEqual(BrainReleaseApplier._review_by(entry, RELEASE), "2026-11-30")

    def test_invalid_days_is_a_manifest_error(self) -> None:
        with self.assertRaises(BrainReleaseError):
            BrainReleaseApplier._review_by({"review_after_days": "soon"}, RELEASE)
        with self.assertRaises(BrainReleaseError):
            BrainReleaseApplier._review_by({"review_after_days": 0}, RELEASE)

    def test_no_base_date_yields_no_review_by(self) -> None:
        self.assertEqual(BrainReleaseApplier._review_by({}, {"version": 1}), "")

    def test_render_item_carries_review_by_frontmatter(self) -> None:
        item = {"id": "x", "item_kind": "knowledge", "title": "Refunds", "content": "Body"}
        rendered = BrainReleaseApplier._render_item(
            item, RELEASE, "a Hawala teammate", "an admin", "2026-11-05"
        )
        self.assertIn("review_by: 2026-11-05\n", rendered)
        evergreen = BrainReleaseApplier._render_item(
            item, RELEASE, "a Hawala teammate", "an admin", ""
        )
        self.assertIn("review_by: \n", evergreen)

    def test_manifest_paths_returns_reviews(self) -> None:
        release = dict(
            RELEASE,
            manifest={
                "items": [
                    {
                        "candidate_id": CAND,
                        "path": "knowledge/knowledge/3-refunds.md",
                        "review_after_days": 30,
                    }
                ]
            },
        )
        items = [{"candidate_id": CAND}]
        _paths, _credits, reviews = BrainReleaseApplier._manifest_paths(release, items)
        self.assertEqual(reviews[CAND], "2026-09-06")


class StaleFlagTest(unittest.TestCase):
    def test_is_stale(self) -> None:
        self.assertTrue(brain_search.is_stale("2001-01-01"))
        self.assertFalse(brain_search.is_stale("2999-01-01"))
        self.assertFalse(brain_search.is_stale(""))       # evergreen
        self.assertFalse(brain_search.is_stale("nope"))   # malformed → never stale

    def write_item(self, root: pathlib.Path, name: str, review_by: str) -> None:
        directory = root / "knowledge"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / name).write_text(
            "\n".join(
                [
                    "---",
                    "brain_item_id: itm-" + name,
                    "release_version: 3",
                    f'title: "{name}"',
                    "kind: knowledge",
                    "approved_at: 2026-08-07T04:00:00Z",
                    f"review_by: {review_by}",
                    "---",
                    "",
                    "Refund escalation guidance.",
                ]
            ),
            encoding="utf-8",
        )

    def test_search_results_carry_precomputed_stale_flag(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            self.write_item(root, "overdue.md", "2001-01-01")
            self.write_item(root, "fresh.md", "2999-01-01")
            self.write_item(root, "evergreen.md", "")
            self.assertEqual(brain_search.rebuild(root), 3)
            results = brain_search.search(root, "refund escalation", None, 10)
            by_title = {row["title"]: row for row in results}
            self.assertTrue(by_title["overdue.md"]["stale"])
            self.assertEqual(by_title["overdue.md"]["review_by"], "2001-01-01")
            self.assertFalse(by_title["fresh.md"]["stale"])
            self.assertFalse(by_title["evergreen.md"]["stale"])

    def test_cli_output_includes_stale(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            self.write_item(root, "overdue.md", "2001-01-01")
            brain_search.rebuild(root)
            import contextlib
            import io

            buffer = io.StringIO()
            with contextlib.redirect_stdout(buffer):
                code = brain_search.main(["refund", "--knowledge-dir", str(root)])
            self.assertEqual(code, 0)
            payload = json.loads(buffer.getvalue())
            self.assertTrue(payload[0]["stale"])


if __name__ == "__main__":
    unittest.main()
