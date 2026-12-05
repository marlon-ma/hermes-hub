"""Discovery: each vendor's envelope, and what a broken board does."""

from __future__ import annotations

import io
import json
import unittest
import urllib.error

from job_hunt import sources


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()
        return False


def opener_for(payload, status: int | None = None):
    def opener(request, timeout=None):
        if status is not None:
            raise urllib.error.HTTPError(request.full_url, status, "boom", {}, None)
        return FakeResponse(json.dumps(payload).encode())
    return opener


class GreenhouseTest(unittest.TestCase):
    def test_normalizes_a_posting(self):
        postings = sources.fetch_greenhouse("acme", opener_for({"jobs": [{
            "id": 42,
            "title": "Staff Engineer",
            "absolute_url": "https://acme.com/jobs?gh_jid=42",
            "company_name": "Acme",
            "location": {"name": "Remote (US)"},
            "content": "&lt;p&gt;Build things&lt;/p&gt;",
            "first_published": "2026-08-01T00:00:00Z",
        }]}))
        self.assertEqual(len(postings), 1)
        posting = postings[0]
        self.assertEqual(posting.company, "Acme")
        self.assertEqual(posting.title, "Staff Engineer")
        self.assertEqual(posting.location, "Remote (US)")
        # Greenhouse double-escapes its HTML; both passes have to unwind.
        self.assertEqual(posting.jd_text, "Build things")
        self.assertEqual(posting.apply_url, "https://boards.greenhouse.io/acme/jobs/42#app")

    def test_skips_a_posting_with_no_url(self):
        postings = sources.fetch_greenhouse("acme", opener_for({"jobs": [{"id": 1, "title": "X"}]}))
        self.assertEqual(postings, [])

    def test_missing_board_says_so(self):
        with self.assertRaises(sources.SourceError) as caught:
            sources.fetch_greenhouse("nope", opener_for(None, status=404))
        self.assertIn("does not exist", str(caught.exception))

    def test_server_error_is_reported_not_swallowed(self):
        with self.assertRaises(sources.SourceError) as caught:
            sources.fetch_greenhouse("acme", opener_for(None, status=503))
        self.assertIn("503", str(caught.exception))


class LeverTest(unittest.TestCase):
    def test_joins_the_description_parts(self):
        postings = sources.fetch_lever("acme", opener_for([{
            "id": "abc",
            "text": "Backend Engineer",
            "hostedUrl": "https://jobs.lever.co/acme/abc",
            "applyUrl": "https://jobs.lever.co/acme/abc/apply",
            "categories": {"location": "Berlin", "commitment": "Full-time"},
            "descriptionPlain": "The role.",
            "additionalPlain": "Extras.",
            "lists": [{"text": "Requirements", "content": "<li>Postgres</li>"}],
            "createdAt": 1754006400000,
        }]))
        posting = postings[0]
        self.assertIn("The role.", posting.jd_text)
        self.assertIn("Extras.", posting.jd_text)
        self.assertIn("Postgres", posting.jd_text)
        self.assertEqual(posting.location, "Berlin")
        self.assertTrue(posting.posted_at.startswith("2025-"))

    def test_lever_error_envelope_is_a_missing_board(self):
        with self.assertRaises(sources.SourceError):
            sources.fetch_lever("nope", opener_for({"ok": False, "error": "Document not found"}))


class AshbyTest(unittest.TestCase):
    def test_unlisted_jobs_are_dropped(self):
        postings = sources.fetch_ashby("acme", opener_for({"jobs": [
            {"id": "1", "title": "Listed", "jobUrl": "https://jobs.ashbyhq.com/acme/1",
             "descriptionPlain": "Yes", "isListed": True},
            {"id": "2", "title": "Hidden", "jobUrl": "https://jobs.ashbyhq.com/acme/2",
             "descriptionPlain": "No", "isListed": False},
        ]}))
        self.assertEqual([posting.title for posting in postings], ["Listed"])

    def test_compensation_summary_is_carried(self):
        postings = sources.fetch_ashby("acme", opener_for({"jobs": [{
            "id": "1", "title": "Engineer", "jobUrl": "https://jobs.ashbyhq.com/acme/1",
            "descriptionPlain": "Work", "compensation": {"compensationTierSummary": "$180K - $220K"},
        }]}))
        self.assertEqual(postings[0].compensation, "$180K - $220K")


class WorkableTest(unittest.TestCase):
    def test_builds_a_location_from_parts(self):
        postings = sources.fetch_workable("acme", opener_for({
            "name": "Acme GmbH",
            "jobs": [{
                "shortcode": "AB12",
                "url": "https://apply.workable.com/acme/j/AB12",
                "title": "SRE",
                "location": {"city": "Lisbon", "country": "Portugal"},
                "description": "<p>Keep it up</p>",
            }],
        }))
        self.assertEqual(postings[0].company, "Acme GmbH")
        self.assertEqual(postings[0].location, "Lisbon, Portugal")
        self.assertEqual(postings[0].jd_text, "Keep it up")


class HtmlTest(unittest.TestCase):
    def test_block_ends_become_newlines(self):
        self.assertEqual(sources.html_to_text("<p>one</p><p>two</p>"), "one\ntwo")

    def test_breaks_become_newlines(self):
        self.assertEqual(sources.html_to_text("a<br>b"), "a\nb")

    def test_empty_input_is_empty_output(self):
        self.assertEqual(sources.html_to_text(None), "")


class VendorTest(unittest.TestCase):
    def test_unknown_vendor_is_refused(self):
        with self.assertRaises(sources.SourceError):
            sources.fetch("monster", "acme")

    def test_every_declared_vendor_has_a_fetcher(self):
        for vendor in sources.VENDORS:
            self.assertIn(vendor, sources._FETCHERS, vendor)


if __name__ == "__main__":
    unittest.main()
