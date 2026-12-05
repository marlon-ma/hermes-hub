"""The pre-model filter, and the URL identity that dedupe rests on."""

from __future__ import annotations

import unittest
from dataclasses import dataclass

from job_hunt import matching


@dataclass
class Posting:
    title: str = "Senior Backend Engineer, Payments"
    company: str = "Northwind"
    location: str | None = "San Francisco, CA"
    compensation: str | None = None
    jd_text: str | None = "Build payment systems on Postgres. 6+ years experience."


def criteria(**overrides) -> matching.Criteria:
    base = {
        "titles": [], "locations": [], "seniority": [], "keywords": [],
        "exclude_companies": [], "remote": "any", "min_base_comp": None,
    }
    base.update(overrides)
    return matching.Criteria.from_row(base)


class UrlTest(unittest.TestCase):
    def test_tracking_parameters_do_not_change_identity(self):
        first = matching.url_hash("https://boards.greenhouse.io/acme/jobs/1?utm_source=x")
        second = matching.url_hash("https://BOARDS.greenhouse.io/acme/jobs/1/#app")
        self.assertEqual(first, second)

    def test_a_different_job_is_a_different_hash(self):
        self.assertNotEqual(
            matching.url_hash("https://boards.greenhouse.io/acme/jobs/1"),
            matching.url_hash("https://boards.greenhouse.io/acme/jobs/2"),
        )

    def test_meaningful_query_is_kept(self):
        self.assertNotEqual(
            matching.url_hash("https://acme.com/jobs?gh_jid=1"),
            matching.url_hash("https://acme.com/jobs?gh_jid=2"),
        )


class ScreenTest(unittest.TestCase):
    def test_nothing_configured_lets_everything_through(self):
        self.assertIsNone(matching.screen(Posting(), criteria()))

    def test_excluded_company_is_named_in_the_reason(self):
        reason = matching.screen(Posting(), criteria(exclude_companies=["northwind"]))
        self.assertIn("Northwind", reason)

    def test_title_match_tolerates_extra_words(self):
        self.assertIsNone(matching.screen(Posting(), criteria(titles=["Backend Engineer"])))

    def test_title_match_is_not_substring_matching(self):
        reason = matching.screen(
            Posting(title="Engineering Manager"), criteria(titles=["Backend Engineer"]))
        self.assertIsNotNone(reason)

    def test_seniority_may_live_in_the_body(self):
        posting = Posting(title="Backend Engineer", jd_text="This is a staff level role.")
        self.assertIsNone(matching.screen(posting, criteria(seniority=["staff"])))

    def test_keyword_must_be_a_whole_word(self):
        posting = Posting(title="Engineer", jd_text="We use the category system.", location=None)
        self.assertIsNotNone(matching.screen(posting, criteria(keywords=["go"])))

    def test_remote_only_rejects_an_office_role(self):
        reason = matching.screen(Posting(location="New York, NY"), criteria(remote="remote"))
        self.assertIn("remote", reason)

    def test_remote_only_accepts_a_remote_role(self):
        self.assertIsNone(matching.screen(Posting(location="Remote (US)"), criteria(remote="remote")))

    def test_location_filter_does_not_reject_remote_roles(self):
        posting = Posting(location="Remote (US)")
        self.assertIsNone(matching.screen(posting, criteria(locations=["Berlin"])))

    def test_pay_below_the_floor_is_rejected(self):
        posting = Posting(jd_text="The range is $120,000 to $140,000.")
        reason = matching.screen(posting, criteria(min_base_comp=180000))
        self.assertIn("below your floor", reason)

    def test_a_range_is_judged_on_its_top(self):
        posting = Posting(jd_text="The range is $150,000 to $200,000.")
        self.assertIsNone(matching.screen(posting, criteria(min_base_comp=180000)))

    def test_unstated_pay_is_not_a_rejection(self):
        # Most postings say nothing; dropping them would throw away the market.
        self.assertIsNone(matching.screen(Posting(), criteria(min_base_comp=180000)))


class CompTest(unittest.TestCase):
    def test_reads_thousands_shorthand(self):
        self.assertEqual(matching.stated_base_comp("Base of $180k"), 180000)

    def test_ignores_an_hourly_rate(self):
        self.assertIsNone(matching.stated_base_comp("$85 per hour"))

    def test_ignores_text_with_no_money(self):
        self.assertIsNone(matching.stated_base_comp("Founded in 2019 with 200 people."))


if __name__ == "__main__":
    unittest.main()
