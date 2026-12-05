"""BrainBootstrapMiner delegates corpus mining to the company runtime via a
Kanban task, then collects the drafted files into the Learning Inbox through
the cap-enforcing definer RPC.

Container I/O is faked at the `_exec` seam; the miner's contract under test is
(a) it only ever completes/fails the job honestly, (b) draft insertion goes
through insert_bootstrap_learning_candidate (which pins submitted_by to the
requesting operator server-side), and (c) drafts are drained exactly once.
"""
from __future__ import annotations

import json
import unittest

from brain_bootstrap import (
    DRAFTS_DIR,
    BrainBootstrapMiner,
    mining_task_body,
    redact,
)

ORG = "00000000-0000-4000-8000-000000000001"
RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
JOB_ID = "44444444-4444-4444-8444-444444444444"


class Completed:
    def __init__(self, returncode=0, stdout="", stderr="") -> None:
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class FakeTarget:
    runtime_id = RUNTIME_ID
    container_ref = "hermes-marlon-company"
    workspace_mode = "company"


class FakeRuntime:
    def __init__(self) -> None:
        self.targets = {RUNTIME_ID: FakeTarget()}

    def target(self, job):
        return self.targets[job["runtime_id"]]


class FakeBridge:
    def __init__(self, insert_results=None) -> None:
        self.finished: list[dict] = []
        self.calls: list[tuple[str, dict]] = []
        self.insert_results = list(insert_results or [])

    def finish_company_config(self, job, *, result=None, error_code=None):
        self.finished.append({"job": job["id"], "result": result, "error_code": error_code})

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        self.calls.append((table, payload or {}))
        if table == "rpc/insert_bootstrap_learning_candidate":
            outcome = self.insert_results.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        return []


class HttpFailure(Exception):
    def __init__(self, status: int) -> None:
        super().__init__(f"({status})")
        self.status = status


def job(operation="test", request=None):
    return {
        "id": JOB_ID,
        "organization_id": ORG,
        "runtime_id": RUNTIME_ID,
        "operation": operation,
        "request": request if request is not None else {
            "schema_version": 1,
            "kind": "brain_bootstrap",
            "sources": ["slack", "intercom"],
            "topic_hint": "refunds, KYC escalation",
            "max_candidates": 10,
        },
        "status": "running",
    }


class MinerScriptMixin(unittest.TestCase):
    def miner_with(self, script) -> tuple[BrainBootstrapMiner, list]:
        """`script(args)` answers each exec; every call is recorded."""
        miner = BrainBootstrapMiner(clock=lambda: 0.0)
        calls: list[tuple[list, str]] = []

        def fake_exec(target, args, *, user="0:0", stdin=None, timeout=45):
            calls.append((args, user))
            return script(args)

        miner._exec = fake_exec  # type: ignore[method-assign]
        return miner, calls


class ProcessTest(MinerScriptMixin):
    def test_matches_only_bootstrap_requests(self) -> None:
        self.assertTrue(BrainBootstrapMiner.matches(job()))
        self.assertFalse(BrainBootstrapMiner.matches(
            {"request": {"kind": "brain_release"}}
        ))
        self.assertFalse(BrainBootstrapMiner.matches({"request": "nope"}))

    def test_delegates_via_kanban_and_completes_job(self) -> None:
        def script(args):
            if args[0] == "sh":
                return Completed()
            if args[:3] == ["hermes", "kanban", "create"]:
                return Completed(stdout=json.dumps({"id": "task-9"}))
            raise AssertionError(args)

        miner, calls = self.miner_with(script)
        bridge = FakeBridge()
        miner.process(bridge, FakeRuntime(), job())

        self.assertEqual(bridge.finished[0]["error_code"], None)
        result = bridge.finished[0]["result"]
        self.assertEqual(result["status"], "delegated")
        self.assertEqual(result["batch_id"], JOB_ID)
        self.assertEqual(result["task_id"], "task-9")
        # Kanban runs as the runtime user, and user text sits behind `--`.
        kanban = [(args, user) for args, user in calls if args[0] == "hermes"][0]
        self.assertEqual(kanban[1], "10000:10000")
        self.assertIn("--", kanban[0])
        self.assertIn("--idempotency-key", kanban[0])

    def test_kanban_failure_fails_the_job(self) -> None:
        def script(args):
            if args[0] == "sh":
                return Completed()
            return Completed(returncode=1, stderr="kanban: not available")

        miner, _calls = self.miner_with(script)
        bridge = FakeBridge()
        miner.process(bridge, FakeRuntime(), job())
        self.assertEqual(bridge.finished[0]["error_code"], "bootstrap_task_create")

    def test_wrong_operation_is_invalid(self) -> None:
        miner, _calls = self.miner_with(lambda args: Completed())
        bridge = FakeBridge()
        miner.process(bridge, FakeRuntime(), job(operation="apply"))
        self.assertEqual(bridge.finished[0]["error_code"], "bootstrap_request_invalid")

    def test_task_body_carries_cap_sources_hint_and_pii_rule(self) -> None:
        body = mining_task_body(JOB_ID, job()["request"])
        self.assertIn("AT MOST 10", body)
        self.assertIn("slack, intercom", body)
        self.assertIn("refunds, KYC escalation", body)
        self.assertIn(f"{DRAFTS_DIR}/{JOB_ID}", body)
        self.assertIn("NEVER include customer PII", body)

    def test_task_body_defaults_bad_cap_and_sources(self) -> None:
        body = mining_task_body(JOB_ID, {"sources": ["bogus"], "max_candidates": 999})
        self.assertIn("AT MOST 25", body)
        self.assertIn("slack", body)


class CollectTest(MinerScriptMixin):
    def container_script(self, drafts: dict[str, str]):
        removed: list[str] = []

        def script(args):
            command = args[-1] if args and args[0] == "sh" else ""
            if args[0] == "sh" and f"ls {DRAFTS_DIR} " in command:
                return Completed(stdout=JOB_ID)
            if args[0] == "sh" and f"ls {DRAFTS_DIR}/{JOB_ID}" in command:
                names = sorted(name for name in drafts)
                return Completed(stdout="\n".join(names))
            if args[0] == "cat":
                name = args[1].rsplit("/", 1)[1]
                if name in drafts:
                    return Completed(stdout=drafts[name])
                return Completed(returncode=1)
            if args[0] == "rm":
                removed.append(args[-1])
                return Completed()
            if args[0] == "sh" and "rmdir" in command:
                return Completed()
            raise AssertionError(args)

        return script, removed

    @staticmethod
    def draft(title="Refund policy", content="Refunds over 48h escalate."):
        return json.dumps({"title": title, "summary": "why", "content": content})

    def test_collects_inserts_and_drains(self) -> None:
        script, removed = self.container_script({
            "1.json": self.draft(),
            "2.json": self.draft(title="Duplicate"),
            "3.json": "not json",
        })
        miner, _calls = self.miner_with(script)
        # 1 inserted, 2nd a duplicate (RPC returns null), 3rd invalid.
        bridge = FakeBridge(insert_results=["cand-1", None])
        totals = miner.collect_all(bridge, FakeRuntime())
        self.assertEqual(totals, {"inserted": 1, "skipped_duplicates": 1, "failed": 1})
        # All three files drained regardless of outcome.
        self.assertEqual(len(removed), 3)
        table, payload = bridge.calls[0]
        self.assertEqual(table, "rpc/insert_bootstrap_learning_candidate")
        self.assertEqual(payload["target_job_id"], JOB_ID)

    def test_missing_migration_leaves_drafts_in_place(self) -> None:
        script, removed = self.container_script({"1.json": self.draft()})
        miner, _calls = self.miner_with(script)
        bridge = FakeBridge(insert_results=[HttpFailure(404)])
        totals = miner.collect_all(bridge, FakeRuntime())
        self.assertEqual(totals["inserted"], 0)
        self.assertEqual(removed, [])  # nothing drained; retried after migration

    def test_backstop_redaction_before_insert(self) -> None:
        script, _removed = self.container_script({
            "1.json": self.draft(content="Email ops@example.com with token sk_live_abcdefghijkl"),
        })
        miner, _calls = self.miner_with(script)
        bridge = FakeBridge(insert_results=["cand-1"])
        miner.collect_all(bridge, FakeRuntime())
        payload = bridge.calls[0][1]
        self.assertNotIn("ops@example.com", payload["target_content"])
        self.assertNotIn("sk_live_", payload["target_content"])
        self.assertEqual(payload["target_replacements"], 2)

    def test_title_and_summary_are_redacted_and_flagged_too(self) -> None:
        # L8 regression: sensitive_data_detected is derived purely from
        # target_replacements > 0 (20260807140200_learning_candidate_source_
        # channel.sql:93) — a PII match ONLY in the title/summary must still
        # redact those fields AND flip that flag, or it lands unredacted and
        # unflagged in the company-wide Learning Inbox.
        draft = json.dumps({
            "title": "Escalate to ops@example.com",
            "summary": "Contact sk_live_abcdefghijkl for access",
            "content": "Refunds over 48h escalate.",
        })
        script, _removed = self.container_script({"1.json": draft})
        miner, _calls = self.miner_with(script)
        bridge = FakeBridge(insert_results=["cand-1"])
        miner.collect_all(bridge, FakeRuntime())
        payload = bridge.calls[0][1]
        self.assertNotIn("ops@example.com", payload["target_title"])
        self.assertNotIn("sk_live_", payload["target_summary"])
        self.assertEqual(payload["target_replacements"], 2)

    def test_redact_counts(self) -> None:
        content, replacements = redact("Bearer abc123def456ghi and admin@example.com")
        self.assertEqual(replacements, 2)
        self.assertIn("[REDACTED]", content)


if __name__ == "__main__":
    unittest.main()
