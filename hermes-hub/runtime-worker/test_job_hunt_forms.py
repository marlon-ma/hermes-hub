"""Form planning: what gets typed, and what refuses to be typed."""

from __future__ import annotations

import json
import unittest

from job_hunt import answers


class StubEngine:
    def __init__(self, reply):
        self.reply = reply
        self.user = None

    def complete(self, system, user, max_tokens=8192):
        self.user = user
        return self.reply


PROFILE = {
    "full_name": "Marlon Reyes",
    "contact_email": "marlon@example.com",
    "contact_phone": "+1 555 0100",
    "answer_bank": {"work_authorization": "Yes", "requires_sponsorship": "No", "blank": "  "},
}


class ApplicantTest(unittest.TestCase):
    def test_splits_a_full_name(self):
        details = answers.applicant_details(PROFILE)
        self.assertEqual(details["first_name"], "Marlon")
        self.assertEqual(details["last_name"], "Reyes")

    def test_omits_what_is_not_set(self):
        self.assertNotIn("phone", answers.applicant_details({"full_name": "Ada"}))


class PlanTest(unittest.TestCase):
    def plan(self, payload):
        engine = StubEngine(json.dumps(payload))
        return answers.plan_form(engine, "<form><input id=x></form>", "greenhouse", PROFILE), engine

    def test_a_normal_plan_survives_intact(self):
        plan, _ = self.plan({
            "steps": [
                {"action": "type", "selector": "#email", "text": "marlon@example.com", "label": "Email"},
                {"action": "upload", "selector": "#resume", "file": "resume", "label": "Resume"},
            ],
            "submit_selector": "#submit_app",
            "unanswered": [],
        })
        self.assertEqual(len(plan["steps"]), 2)
        self.assertEqual(plan["submit_selector"], "#submit_app")

    def test_an_unknown_action_is_dropped(self):
        plan, _ = self.plan({
            "steps": [{"action": "navigate", "selector": "#x", "label": "nope"},
                      {"action": "click", "selector": "#ok", "label": "yes"}],
            "submit_selector": "#s",
        })
        self.assertEqual([step["action"] for step in plan["steps"]], ["click"])

    def test_a_type_step_with_no_text_is_dropped(self):
        plan, _ = self.plan({"steps": [{"action": "type", "selector": "#a"}], "submit_selector": "#s"})
        self.assertEqual(plan["steps"], [])

    def test_an_upload_of_something_unexpected_is_dropped(self):
        plan, _ = self.plan({
            "steps": [{"action": "upload", "selector": "#f", "file": "/etc/passwd"}],
            "submit_selector": "#s",
        })
        self.assertEqual(plan["steps"], [])

    def test_an_absurd_selector_is_dropped(self):
        plan, _ = self.plan({
            "steps": [{"action": "click", "selector": "x" * 900}], "submit_selector": "#s",
        })
        self.assertEqual(plan["steps"], [])

    def test_a_missing_submit_selector_is_none_not_a_guess(self):
        plan, _ = self.plan({"steps": [], "submit_selector": "   "})
        self.assertIsNone(plan["submit_selector"])

    def test_blank_answers_never_reach_the_model(self):
        _, engine = self.plan({"steps": [], "submit_selector": "#s"})
        self.assertIn("work_authorization", engine.user)
        self.assertNotIn('"blank"', engine.user)

    def test_the_vendor_hint_is_included(self):
        _, engine = self.plan({"steps": [], "submit_selector": "#s"})
        self.assertIn("#submit_app", engine.user)

    def test_a_reply_that_is_not_json_is_an_error(self):
        with self.assertRaises(answers.FormError):
            answers.plan_form(StubEngine("sorry, I cannot"), "<form>", "lever", PROFILE)

    def test_a_reply_with_no_steps_is_an_error(self):
        with self.assertRaises(answers.FormError):
            answers.plan_form(StubEngine('{"submit_selector": "#s"}'), "<form>", "lever", PROFILE)


class BlockingTest(unittest.TestCase):
    def test_a_required_unanswered_question_blocks(self):
        blocking = answers.blocking_questions({"unanswered": [
            {"label": "Portfolio URL", "required": True},
            {"label": "Referral", "required": False},
        ]})
        self.assertEqual(blocking, ["Portfolio URL"])

    def test_optional_questions_do_not_block(self):
        self.assertEqual(
            answers.blocking_questions({"unanswered": [{"label": "Referral", "required": False}]}),
            [],
        )


class CondenseTest(unittest.TestCase):
    def test_scripts_and_styles_are_removed(self):
        condensed = answers._condense(
            "<form><script>var a=1</script><style>.x{}</style><input id=email></form>")
        self.assertNotIn("var a", condensed)
        self.assertNotIn(".x{}", condensed)
        self.assertIn("id=email", condensed)

    def test_field_identity_survives_but_presentation_does_not(self):
        condensed = answers._condense('<input id="email" name="email" class="a b c">')
        self.assertIn('name="email"', condensed)
        self.assertNotIn("a b c", condensed)


if __name__ == "__main__":
    unittest.main()
