import json
import pathlib
import tempfile
import unittest

from jev_decisions.client import JevClient, JevError, Transport
from jev_decisions.gate import ToolGate, compact_arguments
from jev_decisions.receipts import ReceiptLog
from jev_decisions.tools import DecisionTools


class FakeClient:
    """Stands in for JevClient: returns canned answers, records requests."""

    def __init__(self, answers=None, error=None):
        self.transport = Transport("gateway", "http://model-gateway:8787/v1/systemone", "rt")
        self.answers = answers or {}
        self.error = error
        self.requests = []

    def evaluate(self, state, questions, *, model=None):
        self.requests.append((state, questions, model))
        if self.error:
            raise self.error
        answers = {}
        for name, question in questions.items():
            canned = self.answers.get(name)
            if canned is None:
                canned = {"noul": 0.5} if question["type"] == "noul" else (
                    {"choice": next(iter(question["criteria"])), "confidence": 0.9}
                    if question["type"] == "choice" else {"score": 0.0, "confidence": 0.9}
                )
            answers[name] = {"type": question["type"], **canned}
        return {"model": "jev-1", "request_model": "jev-latest", "answers": answers,
                "usage": {"input_tokens": 1, "output_tokens": 1}, "latency_ms": 12, "transport": "gateway"}


class ToolsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.receipts = ReceiptLog(pathlib.Path(self.temp.name) / "receipts.jsonl")

    def tools(self, client) -> DecisionTools:
        return DecisionTools(lambda: client, review_threshold=0.6, receipts=self.receipts)

    def receipt_lines(self) -> list[dict]:
        return [json.loads(line) for line in self.receipts.path.read_text(encoding="utf-8").splitlines()]

    def test_decide_returns_advisory_envelope_and_review_flags(self) -> None:
        client = FakeClient({"urgent": {"noul": 0.52}, "owner": {"choice": "billing", "confidence": 0.4}})
        envelope = json.loads(self.tools(client).decide({
            "state": {"ticket": "refund pending"},
            "questions": {
                "urgent": {"type": "noul", "instructions": "Urgent?"},
                "owner": {"type": "choice", "instructions": "Owner?", "criteria": {"billing": "Refunds", "platform": "Outage"}},
            },
        }))
        self.assertTrue(envelope["ok"])
        self.assertTrue(envelope["advisory_only"])
        self.assertFalse(envelope["execution_authorized"])
        self.assertTrue(envelope["answers"]["urgent"]["needs_review"])
        self.assertTrue(envelope["answers"]["owner"]["needs_review"])
        self.assertEqual(envelope["model"], "jev-1")
        receipt = self.receipt_lines()[0]
        self.assertEqual(receipt["kind"], "decide")
        self.assertNotIn("state", receipt)
        self.assertEqual(receipt["answers"]["owner"]["value"], "billing")

    def test_decide_without_configuration_is_a_clear_error(self) -> None:
        envelope = json.loads(self.tools(None).decide({"state": "x", "questions": {"q": {"type": "noul", "instructions": "?"}}}))
        self.assertFalse(envelope["ok"])
        self.assertEqual(envelope["error"], "not_configured")

    def test_decide_surfaces_client_errors_without_bodies(self) -> None:
        client = FakeClient(error=JevError("unauthorized", "credential rejected", status=401))
        envelope = json.loads(self.tools(client).decide({"state": "x", "questions": {"q": {"type": "noul", "instructions": "?"}}}))
        self.assertEqual(envelope["error"], "unauthorized")
        self.assertEqual(self.receipt_lines()[0]["error"], "unauthorized")

    def test_route_asks_one_choice_over_candidates(self) -> None:
        client = FakeClient({"owner": {"choice": "payments-ops", "confidence": 0.83,
                                       "probabilities": {"payments-ops": 0.83, "growth": 0.17}}})
        envelope = json.loads(self.tools(client).route({
            "task": "Payouts to Nigeria fail",
            "candidates": [
                {"id": "payments-ops", "description": "Payout rails"},
                {"id": "growth", "description": "Campaigns"},
            ],
            "min_confidence": 0.7,
        }))
        self.assertEqual(envelope["selected"], "payments-ops")
        self.assertEqual(envelope["probability"], 0.83)
        self.assertFalse(envelope["needs_review"])
        state, questions, _model = client.requests[0]
        self.assertEqual(state, {"task": "Payouts to Nigeria fail"})
        self.assertEqual(questions["owner"]["criteria"], {"payments-ops": "Payout rails", "growth": "Campaigns"})

    def test_route_flags_low_confidence_and_validates_candidates(self) -> None:
        client = FakeClient({"owner": {"choice": "a", "confidence": 0.5}})
        candidates = [{"id": "a", "description": "A"}, {"id": "b", "description": "B"}]
        envelope = json.loads(self.tools(client).route({"task": "t", "candidates": candidates}))
        self.assertTrue(envelope["needs_review"])
        bad = json.loads(self.tools(client).route({"task": "t", "candidates": [{"id": "a", "description": "A"}]}))
        self.assertEqual(bad["error"], "invalid_arguments")
        dup = json.loads(self.tools(client).route({"task": "t", "candidates": candidates + [{"id": "a", "description": "again"}]}))
        self.assertEqual(dup["error"], "invalid_arguments")


class GateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.receipts = ReceiptLog(pathlib.Path(self.temp.name) / "receipts.jsonl")

    def gate(self, client, **kwargs) -> ToolGate:
        return ToolGate(lambda: client, receipts=self.receipts, **kwargs)

    def test_off_and_unlisted_tools_never_call_jev(self) -> None:
        client = FakeClient({"consequential": {"noul": 0.99}})
        self.assertIsNone(self.gate(client, mode="off")(tool_name="terminal", args={"command": "rm -rf /"}))
        self.assertIsNone(self.gate(client, mode="approval")(tool_name="read_file", args={"path": "x"}))
        self.assertEqual(client.requests, [])

    def test_approval_mode_escalates_consequential_calls_only(self) -> None:
        risky = FakeClient({"consequential": {"noul": 0.93}})
        directive = self.gate(risky, mode="approval", threshold=0.8)(tool_name="terminal", args={"command": "curl -X POST"}, session_id="s1")
        self.assertEqual(directive["action"], "approve")
        self.assertEqual(directive["rule_key"], "hawala-jev:terminal")
        self.assertIn("93%", directive["message"])
        state, _questions, _model = risky.requests[0]
        self.assertEqual(state["tool"], "terminal")
        self.assertIn("curl -X POST", state["arguments"])

        safe = FakeClient({"consequential": {"noul": 0.1}})
        self.assertIsNone(self.gate(safe, mode="approval")(tool_name="terminal", args={"command": "ls"}))

    def test_advisory_mode_records_but_never_escalates(self) -> None:
        risky = FakeClient({"consequential": {"noul": 0.99}})
        self.assertIsNone(self.gate(risky, mode="advisory")(tool_name="terminal", args={"command": "rm"}))
        receipt = json.loads(self.receipts.path.read_text(encoding="utf-8").splitlines()[0])
        self.assertEqual(receipt["kind"], "gate")
        self.assertFalse(receipt["escalated"])
        self.assertNotIn("arguments", receipt)

    def test_errors_and_missing_client_fail_open(self) -> None:
        failing = FakeClient(error=JevError("network", "unreachable"))
        self.assertIsNone(self.gate(failing, mode="approval")(tool_name="terminal", args={"command": "rm"}))
        self.assertIsNone(self.gate(None, mode="approval")(tool_name="terminal", args={"command": "rm"}))

    def test_never_blocks_and_rejects_unknown_mode(self) -> None:
        with self.assertRaises(ValueError):
            self.gate(FakeClient(), mode="enforce")
        self.assertNotIn("block", ToolGate.__call__.__code__.co_consts)

    def test_arguments_are_compacted(self) -> None:
        text = compact_arguments({"command": "x" * 5000})
        self.assertLess(len(text), 4100)
        self.assertIn("[truncated", text)


class ReceiptRotationTests(unittest.TestCase):
    def test_rotates_when_large(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "receipts.jsonl"
            log = ReceiptLog(path)
            log.record("decide", ok=True)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            import jev_decisions.receipts as receipts_module
            original = receipts_module.MAX_BYTES
            receipts_module.MAX_BYTES = 1
            try:
                log.record("decide", ok=True)
            finally:
                receipts_module.MAX_BYTES = original
            self.assertTrue(path.with_suffix(".jsonl.1").exists())


if __name__ == "__main__":
    unittest.main()
