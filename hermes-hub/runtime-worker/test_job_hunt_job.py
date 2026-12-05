"""The run handler: claiming, discovery bookkeeping, and the browser driver."""

from __future__ import annotations

import unittest
from unittest import mock

import job_hunt_job
from job_hunt import browser as browser_module
from job_hunt import sources


class FakeBridge:
    """Records every REST call and answers from a canned table."""

    def __init__(self, tables=None, user_id="worker-1", runtime_ids=("rt-1",)):
        self.tables = tables or {}
        self.user_id = user_id
        self.runtime_ids = list(runtime_ids)
        self.calls = []
        self.inserted = {}

    def rest(self, table, method="GET", query=None, payload=None, prefer=None):
        self.calls.append({"table": table, "method": method,
                           "query": query or [], "payload": payload})
        if method == "POST" and not table.startswith("rpc/"):
            self.inserted.setdefault(table, []).append(payload)
            return [{**(payload or {}), "id": f"{table}-{len(self.inserted[table])}"}]
        value = self.tables.get(table)
        if callable(value):
            return value(method, query, payload)
        return value if value is not None else []


class ClaimTest(unittest.TestCase):
    def setUp(self):
        self.handler = job_hunt_job.JobHuntRunHandler()

    def test_claiming_takes_the_row_and_marks_it_running(self):
        row = {"id": "run-1", "organization_id": "org", "user_id": "u", "runtime_id": "rt-1",
               "dry_run": False, "trigger": "manual"}
        bridge = FakeBridge({"job_hunt_runs": lambda method, query, payload:
                             [row] if method == "GET" else [{**row, **(payload or {})}]})
        claimed = self.handler.claim(bridge)
        self.assertEqual(claimed["status"], "running")
        self.assertEqual(claimed["claimed_by"], "worker-1")

    def test_the_claim_is_a_compare_and_swap(self):
        row = {"id": "run-1", "runtime_id": "rt-1"}
        bridge = FakeBridge({"job_hunt_runs": lambda method, query, payload:
                             [row] if method == "GET" else []})
        self.handler.claim(bridge)
        patch = [call for call in bridge.calls if call["method"] == "PATCH"][-1]
        # Another worker that got there first leaves no row to update.
        self.assertIn(("status", "eq.queued"), patch["query"])
        self.assertIn(("claimed_by", "is.null"), patch["query"])

    def test_losing_the_race_claims_nothing(self):
        bridge = FakeBridge({"job_hunt_runs": lambda method, query, payload:
                             [{"id": "run-1", "runtime_id": "rt-1"}] if method == "GET" else []})
        self.assertIsNone(self.handler.claim(bridge))

    def test_an_empty_queue_is_not_an_error(self):
        self.assertIsNone(self.handler.claim(FakeBridge({"job_hunt_runs": []})))

    def test_a_missing_table_does_not_raise(self):
        class Missing(FakeBridge):
            def rest(self, table, **kwargs):
                if table == "job_hunt_runs" and kwargs.get("method", "GET") == "GET":
                    error = RuntimeError("no such table")
                    error.status = 404
                    raise error
                return super().rest(table, **kwargs)

        self.assertIsNone(self.handler.claim(Missing()))


class ScheduleTest(unittest.TestCase):
    def setUp(self):
        self.handler = job_hunt_job.JobHuntRunHandler()
        self.profile = {"user_id": "u", "organization_id": "org", "runtime_id": "rt-1"}

    def test_one_scheduled_run_is_queued_per_day(self):
        bridge = FakeBridge({"job_hunt_profiles": [self.profile], "job_hunt_runs": []})
        self.handler.ensure_daily_runs(bridge)
        queued = bridge.inserted.get("job_hunt_runs") or []
        self.assertEqual(len(queued), 1)
        self.assertEqual(queued[0]["trigger"], "scheduled")

    def test_a_second_pass_on_the_same_day_queues_nothing(self):
        bridge = FakeBridge({"job_hunt_profiles": [self.profile],
                             "job_hunt_runs": [{"id": "already"}]})
        self.handler.ensure_daily_runs(bridge)
        self.assertNotIn("job_hunt_runs", bridge.inserted)


class DiscoverTest(unittest.TestCase):
    def setUp(self):
        self.handler = job_hunt_job.JobHuntRunHandler()
        self.row = {"id": "run-1", "organization_id": "org", "user_id": "u", "runtime_id": "rt-1"}
        self.board = {"id": "src-1", "ats_vendor": "greenhouse", "board_slug": "acme",
                      "company_name": "Acme", "enabled": True}

    def posting(self, title="Backend Engineer", url="https://acme.com/jobs/1"):
        return sources.Posting(
            ats_vendor="greenhouse", external_id="1", url=url, company="Acme",
            title=title, apply_url=url + "/apply", location="Remote (US)",
            jd_text="Build payment systems.",
        )

    def run_discover(self, bridge, postings, criteria=None):
        with mock.patch.object(sources, "fetch", return_value=postings):
            counts = {}
            self.handler.discover(bridge, self.row, {"criteria": criteria or {}}, counts)
            return counts

    def test_a_new_posting_becomes_a_posting_and_an_application(self):
        bridge = FakeBridge({"job_hunt_sources": [self.board], "job_hunt_postings": []})
        counts = self.run_discover(bridge, [self.posting()])
        self.assertEqual(counts["discovered"], 1)
        self.assertEqual(len(bridge.inserted["job_hunt_postings"]), 1)
        self.assertEqual(bridge.inserted["job_hunt_applications"][0]["status"], "discovered")

    def test_a_posting_already_seen_is_not_recorded_again(self):
        from job_hunt import matching
        known = matching.url_hash("https://acme.com/jobs/1")
        bridge = FakeBridge({"job_hunt_sources": [self.board],
                             "job_hunt_postings": [{"url_hash": known}]})
        counts = self.run_discover(bridge, [self.posting()])
        self.assertEqual(counts, {})
        self.assertNotIn("job_hunt_applications", bridge.inserted)

    def test_the_same_posting_twice_in_one_pass_is_recorded_once(self):
        bridge = FakeBridge({"job_hunt_sources": [self.board], "job_hunt_postings": []})
        counts = self.run_discover(bridge, [self.posting(), self.posting()])
        self.assertEqual(counts["discovered"], 1)

    def test_a_screened_out_posting_is_stored_skipped_with_its_reason(self):
        bridge = FakeBridge({"job_hunt_sources": [self.board], "job_hunt_postings": []})
        counts = self.run_discover(bridge, [self.posting(title="Engineering Manager")],
                                   criteria={"titles": ["Backend Engineer"]})
        self.assertEqual(counts["skipped"], 1)
        application = bridge.inserted["job_hunt_applications"][0]
        self.assertEqual(application["status"], "skipped")
        self.assertIn("does not match", application["skip_reason"])

    def test_a_broken_board_is_recorded_on_the_board_not_thrown(self):
        bridge = FakeBridge({"job_hunt_sources": [self.board], "job_hunt_postings": []})
        with mock.patch.object(sources, "fetch", side_effect=sources.SourceError("gone")):
            self.handler.discover(bridge, self.row, {"criteria": {}}, {})
        patch = [call for call in bridge.calls
                 if call["table"] == "job_hunt_sources" and call["method"] == "PATCH"][0]
        self.assertEqual(patch["payload"]["last_error"], "gone")

    def test_a_successful_board_clears_its_previous_error(self):
        bridge = FakeBridge({"job_hunt_sources": [self.board], "job_hunt_postings": []})
        self.run_discover(bridge, [self.posting()])
        patch = [call for call in bridge.calls
                 if call["table"] == "job_hunt_sources" and call["method"] == "PATCH"][0]
        self.assertIsNone(patch["payload"]["last_error"])


class BrowserRunnerTest(unittest.TestCase):
    def setUp(self):
        self.calls = []

    def runner(self, responses):
        bridge = FakeBridge(responses)
        self.bridge = bridge
        return browser_module.BrowserRunner(bridge, "rt-1", "inst-1", sleep=lambda _: None)

    def test_a_session_that_reaches_running_is_returned(self):
        runner = self.runner({
            "rpc/request_browser_session_for_runtime": "sess-1",
            "browser_sessions": [{"status": "running"}],
        })
        session = runner.open("https://boards.greenhouse.io/acme/jobs/1", "Apply")
        self.assertEqual(session.id, "sess-1")
        self.assertEqual(session.domain, "boards.greenhouse.io")

    def test_a_failed_session_reports_its_own_message(self):
        runner = self.runner({
            "rpc/request_browser_session_for_runtime": "sess-1",
            "browser_sessions": [{"status": "failed", "error_message": "the browser died"}],
        })
        with self.assertRaises(browser_module.BrowserError) as caught:
            runner.open("https://jobs.lever.co/acme/1", "Apply")
        self.assertIn("the browser died", str(caught.exception))

    def test_a_session_awaiting_approval_stops_rather_than_waiting_forever(self):
        runner = self.runner({
            "rpc/request_browser_session_for_runtime": "sess-1",
            "browser_sessions": [{"status": "awaiting_approval"}],
        })
        with self.assertRaises(browser_module.BrowserError) as caught:
            runner.open("https://jobs.lever.co/acme/1", "Apply")
        self.assertIn("approval", str(caught.exception))

    def test_a_failed_action_raises_with_its_message(self):
        runner = self.runner({
            "rpc/request_browser_action": "act-1",
            "browser_actions": [{"status": "failed", "error_message": "no such selector"}],
        })
        with self.assertRaises(browser_module.BrowserError) as caught:
            runner.act(browser_module.Session("sess-1", "x"), "click", {"selector": "#a"})
        self.assertIn("no such selector", str(caught.exception))

    def test_running_a_plan_uploads_the_attachment_inline(self):
        runner = self.runner({
            "rpc/request_browser_action": "act-1",
            "browser_actions": [{"status": "succeeded", "result": {"ok": True}}],
        })
        session = browser_module.Session("sess-1", "boards.greenhouse.io")
        filled = runner.run_plan(
            session,
            [{"action": "type", "selector": "#email", "text": "a@b.c", "label": "Email"},
             {"action": "upload", "selector": "#resume", "file": "resume", "label": "Resume"}],
            {"resume": {"filename": "marlon.pdf", "content_base64": "QUJD"}},
        )
        self.assertEqual(filled, ["Email", "Resume"])
        upload = [call["payload"] for call in self.bridge.calls
                  if call["table"] == "rpc/request_browser_action"
                  and call["payload"]["target_action"] == "upload"][0]
        self.assertEqual(upload["target_args"]["filename"], "marlon.pdf")
        self.assertEqual(upload["target_args"]["content_base64"], "QUJD")

    def test_a_missing_cover_letter_is_skipped_not_fatal(self):
        runner = self.runner({
            "rpc/request_browser_action": "act-1",
            "browser_actions": [{"status": "succeeded", "result": {}}],
        })
        filled = runner.run_plan(
            browser_module.Session("sess-1", "x"),
            [{"action": "upload", "selector": "#cl", "file": "cover_letter", "label": "Letter"}],
            {},
        )
        # Nothing was filled, so nothing is claimed to have been filled.
        self.assertEqual(filled, [])
        self.assertFalse([call for call in self.bridge.calls
                          if call["table"] == "rpc/request_browser_action"])

    def test_the_ats_allowlist_covers_every_supported_vendor(self):
        for host in ("boards.greenhouse.io", "jobs.lever.co", "jobs.ashbyhq.com",
                     "jobs.smartrecruiters.com", "apply.workable.com"):
            self.assertIn(host, browser_module.ATS_DOMAINS, host)


class FilenameTest(unittest.TestCase):
    def test_the_file_is_named_for_the_person_and_the_company(self):
        name = job_hunt_job._resume_filename({"full_name": "Marlon Reyes"}, {"company": "Acme Inc"})
        self.assertEqual(name, "Marlon-Reyes-Acme-Inc.pdf")

    def test_punctuation_never_reaches_the_file_name(self):
        name = job_hunt_job._resume_filename({"full_name": "Ada/Lovelace"}, {"company": "A..B"})
        self.assertNotIn("/", name)
        self.assertTrue(name.endswith(".pdf"))

    def test_an_unnamed_owner_still_gets_a_file(self):
        self.assertEqual(job_hunt_job._resume_filename({}, {}), "resume.pdf")


if __name__ == "__main__":
    unittest.main()
