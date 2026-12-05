"""Reading replies and pacing nudges."""

from __future__ import annotations

import unittest
from datetime import UTC, datetime, timedelta

from job_hunt import followup


class ClassifyTest(unittest.TestCase):
    def test_a_rejection_is_recognized(self):
        self.assertEqual(
            followup.classify("Your application", "we are not moving forward at this time"),
            "rejected",
        )

    def test_a_rejection_wins_over_the_process_it_describes(self):
        # Rejection letters routinely describe the interview process they end.
        self.assertEqual(
            followup.classify(
                "Update",
                "Thank you for applying. Unfortunately we have decided to move forward with "
                "other candidates for the interview stage.",
            ),
            "rejected",
        )

    def test_an_invitation_is_an_interview(self):
        self.assertEqual(
            followup.classify("Next steps", "Would you be available for a call next week?"),
            "interview",
        )

    def test_a_robot_acknowledgement_is_not_an_interview(self):
        self.assertEqual(
            followup.classify(
                "We received your application",
                "Thank you for applying. Our interview process has five stages.",
            ),
            "acknowledged",
        )

    def test_an_offer_is_recognized(self):
        self.assertEqual(followup.classify("Good news", "We are pleased to offer you the role."), "offer")

    def test_unrelated_mail_says_nothing(self):
        self.assertIsNone(followup.classify("Newsletter", "Read our engineering blog."))

    def test_empty_mail_says_nothing(self):
        self.assertIsNone(followup.classify(None, None))


class ScheduleTest(unittest.TestCase):
    def setUp(self):
        self.applied = (datetime.now(UTC) - timedelta(days=1)).isoformat()

    def test_the_first_nudge_lands_after_the_configured_wait(self):
        when = followup.next_follow_up(
            applied_at=self.applied, follow_up_count=0, after_days=7, max_follow_ups=2)
        gap = datetime.fromisoformat(when) - datetime.fromisoformat(self.applied)
        self.assertEqual(gap.days, 7)

    def test_each_nudge_waits_longer_than_the_last(self):
        when = followup.next_follow_up(
            applied_at=self.applied, follow_up_count=1, after_days=7, max_follow_ups=2)
        gap = datetime.fromisoformat(when) - datetime.fromisoformat(self.applied)
        self.assertEqual(gap.days, 14)

    def test_nudging_stops_at_the_maximum(self):
        self.assertIsNone(followup.next_follow_up(
            applied_at=self.applied, follow_up_count=2, after_days=7, max_follow_ups=2))

    def test_any_reply_ends_the_nudging(self):
        self.assertIsNone(followup.next_follow_up(
            applied_at=self.applied, follow_up_count=0, after_days=7, max_follow_ups=2,
            last_reply_at=datetime.now(UTC).isoformat()))

    def test_an_unsent_application_has_nothing_to_follow_up(self):
        self.assertIsNone(followup.next_follow_up(
            applied_at=None, follow_up_count=0, after_days=7, max_follow_ups=2))


class DueTest(unittest.TestCase):
    def test_a_past_time_is_due(self):
        self.assertTrue(followup.due((datetime.now(UTC) - timedelta(hours=1)).isoformat()))

    def test_a_future_time_is_not(self):
        self.assertFalse(followup.due((datetime.now(UTC) + timedelta(days=1)).isoformat()))

    def test_nothing_scheduled_is_not_due(self):
        self.assertFalse(followup.due(None))

    def test_a_junk_timestamp_is_not_due(self):
        self.assertFalse(followup.due("soon"))


class NudgeTest(unittest.TestCase):
    def test_the_first_and_last_nudges_read_differently(self):
        posting = {"title": "SRE", "company": "Acme"}
        first = followup.nudge_body(posting, {"full_name": "Marlon"}, 1)
        last = followup.nudge_body(posting, {"full_name": "Marlon"}, 2)
        self.assertIn("Following up", first)
        self.assertIn("One last note", last)
        self.assertIn("Acme", first)


if __name__ == "__main__":
    unittest.main()
