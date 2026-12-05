"""The guardrails. These are what stand between a bad run and thirty
embarrassing applications, so each one gets its own test."""

from __future__ import annotations

import unittest
from datetime import UTC, datetime, timedelta

from job_hunt import apply as guardrails


def limits(**overrides) -> guardrails.Limits:
    values = {"auto_apply": True, "score_threshold": 70, "daily_cap": 10}
    values.update(overrides)
    return guardrails.Limits(**values)


def application(**overrides) -> dict:
    row = {"match_score": 85, "tailored_resume_markdown": "# Resume"}
    row.update(overrides)
    return row


def posting(**overrides) -> dict:
    row = {"company": "Northwind", "title": "Backend Engineer",
           "apply_url": "https://boards.greenhouse.io/northwind/jobs/1"}
    row.update(overrides)
    return row


def check(**overrides) -> str | None:
    arguments = {
        "limits": limits(), "application": application(), "posting": posting(),
        "sent_today": 0, "sent_this_run_to_company": 0,
        "already_applied_titles": set(), "dry_run": False,
    }
    arguments.update(overrides)
    return guardrails.blocked_reason(**arguments)


class GuardrailTest(unittest.TestCase):
    def test_a_good_application_is_allowed(self):
        self.assertIsNone(check())

    def test_dry_run_sends_nothing(self):
        self.assertIn("Dry run", check(dry_run=True))

    def test_kill_switch_stops_everything(self):
        self.assertIn("Sending is turned off", check(limits=limits(auto_apply=False)))

    def test_below_threshold_is_named_with_both_numbers(self):
        reason = check(application=application(match_score=55))
        self.assertIn("55", reason)
        self.assertIn("70", reason)

    def test_daily_cap_stops_the_next_one(self):
        self.assertIn("cap of 10", check(sent_today=10))

    def test_a_zero_cap_stops_everything(self):
        self.assertIn("cap is zero", check(limits=limits(daily_cap=0)))

    def test_one_company_cannot_flood_a_run(self):
        reason = check(sent_this_run_to_company=guardrails.MAX_PER_COMPANY_PER_RUN)
        self.assertIn("Northwind", reason)

    def test_the_same_role_is_never_applied_to_twice(self):
        reason = check(already_applied_titles={"northwind::backend engineer"})
        self.assertIn("already applied", reason)

    def test_a_differently_cased_title_still_counts_as_the_same_role(self):
        reason = check(
            posting=posting(company="NORTHWIND", title="Backend ENGINEER"),
            already_applied_titles={"northwind::backend engineer"},
        )
        self.assertIn("already applied", reason)

    def test_nothing_to_send_stops_the_application(self):
        reason = check(application=application(tailored_resume_markdown=None))
        self.assertIn("nothing to send", reason)

    def test_an_unscored_application_is_never_sent(self):
        self.assertIn("Not scored", check(application=application(match_score=None)))

    def test_a_posting_with_no_way_in_is_reported(self):
        reason = check(posting={"company": "Northwind", "title": "Backend Engineer"})
        self.assertIn("no way to apply", reason)


class ChannelTest(unittest.TestCase):
    def test_a_form_wins_over_an_address(self):
        self.assertEqual(
            guardrails.channel({"apply_url": "https://x/apply", "apply_email": "jobs@x.com"}),
            "ats_form",
        )

    def test_an_address_is_used_when_there_is_no_form(self):
        self.assertEqual(guardrails.channel({"apply_email": "jobs@x.com"}), "email")

    def test_neither_is_none(self):
        self.assertIsNone(guardrails.channel({}))


class HistoryTest(unittest.TestCase):
    def test_counts_only_the_last_day(self):
        recent = (datetime.now(UTC) - timedelta(hours=3)).isoformat()
        old = (datetime.now(UTC) - timedelta(days=3)).isoformat()
        rows = [{"applied_at": recent}, {"applied_at": old}, {"applied_at": None}]
        self.assertEqual(guardrails.sent_since(rows), 1)

    def test_a_zulu_timestamp_is_understood(self):
        stamp = (datetime.now(UTC) - timedelta(hours=1)).isoformat().replace("+00:00", "Z")
        self.assertEqual(guardrails.sent_since([{"applied_at": stamp}]), 1)

    def test_an_unparseable_timestamp_is_ignored_not_counted(self):
        self.assertEqual(guardrails.sent_since([{"applied_at": "yesterday"}]), 0)

    def test_title_keys_come_from_the_embedded_posting(self):
        keys = guardrails.applied_title_keys([
            {"job_hunt_postings": {"company": "Acme", "title": "SRE"}},
        ])
        self.assertEqual(keys, {"acme::sre"})


class EmailTest(unittest.TestCase):
    def test_the_cover_letter_is_the_body_when_there_is_one(self):
        body = guardrails.email_body(posting(), {"full_name": "Marlon"}, "Dear team,\n\nHello.")
        self.assertEqual(body, "Dear team,\n\nHello.")

    def test_the_fallback_does_not_pretend_to_be_a_letter(self):
        body = guardrails.email_body(posting(), {"full_name": "Marlon"}, None)
        self.assertIn("Backend Engineer", body)
        self.assertIn("Northwind", body)
        self.assertIn("Marlon", body)
        self.assertLess(len(body), 400)


if __name__ == "__main__":
    unittest.main()
