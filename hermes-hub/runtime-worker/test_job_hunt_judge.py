"""Scoring and tailoring, with a stub engine — and the check that stops a
resume that grew facts it did not have."""

from __future__ import annotations

import json
import unittest

from job_hunt import judge

BASE = "# Marlon\n\nEngineer since 2019 at Hawala. Ran 3 services.\n"


class StubEngine:
    """Returns queued replies and records what it was asked."""

    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def complete(self, system, user, max_tokens=8192):
        self.calls.append((system, user, max_tokens))
        return self.replies.pop(0)


class ParseTest(unittest.TestCase):
    def test_reads_a_fenced_reply(self):
        engine = StubEngine(['```json\n{"score": 80, "rationale": "Fits."}\n```'])
        self.assertEqual(judge.score_one(engine, BASE, {}), (80, "Fits."))

    def test_reads_a_reply_wrapped_in_prose(self):
        engine = StubEngine(['Sure! {"score": 61, "rationale": "Partly."} Hope that helps.'])
        self.assertEqual(judge.score_one(engine, BASE, {}), (61, "Partly."))

    def test_a_score_out_of_range_is_clamped(self):
        engine = StubEngine(['{"score": 250, "rationale": "Great."}'])
        self.assertEqual(judge.score_one(engine, BASE, {})[0], 100)

    def test_unparseable_output_scores_zero_rather_than_crashing(self):
        engine = StubEngine(["not json at all"])
        score, rationale = judge.score_one(engine, BASE, {})
        self.assertEqual(score, 0)
        self.assertIn("no rationale", rationale)


class HonestyTest(unittest.TestCase):
    def test_an_invented_year_is_caught(self):
        self.assertIn("2014", judge.unsupported_claims(BASE, "Engineer since 2014."))

    def test_an_invented_metric_is_caught(self):
        self.assertIn("40", judge.unsupported_claims(BASE, "Ran 40 services."))

    def test_a_faithful_rewrite_passes(self):
        rewritten = "# Marlon\n\nAt Hawala since 2019, running 3 services.\n"
        self.assertEqual(judge.unsupported_claims(BASE, rewritten), [])


class JudgeTest(unittest.TestCase):
    def test_a_high_score_gets_tailored(self):
        engine = StubEngine([
            '{"score": 88, "rationale": "Strong."}',
            json.dumps({"resume_markdown": "# Marlon\n\nSince 2019 at Hawala. 3 services.",
                        "cover_letter": "Dear team"}),
        ])
        verdicts = judge.judge(engine, BASE, [{"id": "a", "title": "SRE"}], 70)
        self.assertEqual(verdicts[0].score, 88)
        self.assertIn("Hawala", verdicts[0].resume_markdown)
        self.assertEqual(verdicts[0].cover_letter, "Dear team")

    def test_a_low_score_is_never_tailored(self):
        engine = StubEngine(['{"score": 40, "rationale": "Wrong function."}'])
        verdicts = judge.judge(engine, BASE, [{"id": "a"}], 70)
        self.assertIsNone(verdicts[0].resume_markdown)
        # One call: scoring. Tailoring was not attempted at all.
        self.assertEqual(len(engine.calls), 1)

    def test_an_embellished_rewrite_is_refused_not_used(self):
        engine = StubEngine([
            '{"score": 90, "rationale": "Strong."}',
            json.dumps({"resume_markdown": "Engineer since 2011. Ran 90 services."}),
        ])
        verdicts = judge.judge(engine, BASE, [{"id": "a"}], 70)
        self.assertIsNone(verdicts[0].resume_markdown)
        self.assertIn("not in your base resume", verdicts[0].error)

    def test_one_failure_does_not_end_the_batch(self):
        class Exploding(StubEngine):
            def complete(self, system, user, max_tokens=8192):
                if not self.calls:
                    self.calls.append(1)
                    raise RuntimeError("gateway down")
                return '{"score": 75, "rationale": "Fine."}'

        engine = Exploding([])
        verdicts = judge.judge(engine, BASE, [{"id": "a"}, {"id": "b"}], 80)
        self.assertIn("scoring failed", verdicts[0].error)
        self.assertEqual(verdicts[1].score, 75)

    def test_progress_is_reported_per_candidate(self):
        engine = StubEngine(['{"score": 10, "rationale": "No."}'] * 3)
        seen = []
        judge.judge(engine, BASE, [{"id": "a"}, {"id": "b"}, {"id": "c"}], 90,
                    on_progress=lambda done, total: seen.append((done, total)))
        self.assertEqual(seen, [(1, 3), (2, 3), (3, 3)])

    def test_the_tailoring_prompt_forbids_invention(self):
        self.assertIn("may NOT", judge.TAILOR_SYSTEM)
        self.assertIn("add an employer", judge.TAILOR_SYSTEM)


if __name__ == "__main__":
    unittest.main()
