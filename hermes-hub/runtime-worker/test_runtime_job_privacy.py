"""The queue is a courier, not an archive.

DEPLOYMENT_HANDOFF §2 draws the trust boundary: dashboard message bodies, Hermes
replies, and session history must not be written to Supabase. Two leaks were
found on the live project on 2026-08-06 — 33 completed jobs still holding their
plaintext `message`, and 3256 `runtime_job_events` rows holding every assistant
token — so these tests pin the fixed behaviour down.
"""
from __future__ import annotations

import contextlib
import importlib.util
import pathlib
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_privacy_test", WORKER_PATH)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)

JOB_ID = "44444444-4444-4444-8444-444444444444"


def _job() -> dict[str, object]:
    return {
        "conversation_id": "conv-1",
        "id": JOB_ID,
        "message": "the plaintext a person typed",
        "runtime_id": "11111111-1111-4111-8111-111111111111",
        "session_id": "sess-1",
        "workspace_mode": "personal",
    }


class RecordingBridge:
    """Captures every REST call the worker makes, without any network."""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.user_id = "33333333-3333-4333-8333-333333333333"
        self.delivered: list[str] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        self.calls.append({"table": table, "method": method, "payload": payload})
        return []

    def finish(self, job_id, *, error=None):
        # Delegate to the real implementation so its payload is what gets recorded.
        return WORKER.SupabaseBridge.finish(self, job_id, error=error)

    def tables_written(self) -> set[str]:
        return {c["table"] for c in self.calls if c["method"] in {"POST", "PATCH"}}


class FinishClearsPlaintextTests(unittest.TestCase):
    def _finish_payload(self, error=None):
        bridge = RecordingBridge()
        WORKER.SupabaseBridge.finish(bridge, JOB_ID, error=error)
        patches = [c for c in bridge.calls if c["method"] == "PATCH"]
        self.assertEqual(len(patches), 1)
        return patches[0]["payload"]

    def test_finish_never_names_the_message_column(self) -> None:
        # Learned the hard way on 2026-08-06: `authenticated` holds UPDATE on
        # eight columns and `message` is not one of them — it is insert-only.
        # Naming it makes PostgREST reject the entire PATCH with 403, so the
        # worker cannot even claim a job and the service crash-loops. The column
        # is cleared by the clear_completed_runtime_job_message trigger instead.
        self.assertNotIn("message", self._finish_payload())
        self.assertNotIn("message", self._finish_payload(error="boom"))

    def test_finish_only_touches_columns_authenticated_may_update(self) -> None:
        grantable = {
            "claimed_at", "claimed_by", "completed_at", "error",
            "input_content", "lease_expires_at", "status", "updated_at",
        }
        self.assertLessEqual(set(self._finish_payload()), grantable)

    def test_finish_clears_multimodal_input(self) -> None:
        self.assertIsNone(self._finish_payload()["input_content"])

    def test_a_failed_job_also_has_its_attachments_cleared(self) -> None:
        payload = self._finish_payload(error="boom")
        self.assertIsNone(payload["input_content"])
        self.assertEqual(payload["status"], "failed")

    def test_the_error_itself_is_still_recorded(self) -> None:
        # Clearing the body must not cost us the reason it failed.
        self.assertEqual(self._finish_payload(error="boom")["error"], "boom")


class NoEventMirroringTests(unittest.TestCase):
    def test_the_bridge_can_no_longer_append_events(self) -> None:
        # Its removal is the fix; a re-added method would silently restore the leak.
        self.assertFalse(hasattr(WORKER.SupabaseBridge, "append_event"))

    def test_processing_a_job_never_writes_to_runtime_job_events(self) -> None:
        bridge = RecordingBridge()
        frames = [
            ("message.started", {}),
            ("assistant.delta", {"delta": "hel"}),
            ("assistant.delta", {"delta": "lo"}),
            ("assistant.completed", {"content": "hello"}),
            ("done", {}),
        ]
        runtime = mock.Mock()
        runtime.stream.return_value = contextlib.nullcontext(object())

        with mock.patch.object(WORKER, "frames", return_value=frames), \
             mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
            WORKER.process_job(bridge, runtime, _job())

        self.assertNotIn("runtime_job_events", bridge.tables_written())
        # The reply still has to reach the person; it just is not persisted.
        self.assertEqual(deliver.call_args.args[2], "hello")

    def test_a_failing_job_never_writes_to_runtime_job_events(self) -> None:
        bridge = RecordingBridge()
        runtime = mock.Mock()
        runtime.create_session.side_effect = RuntimeError("runtime is down")

        with mock.patch.object(WORKER, "deliver_personal_slack"):
            WORKER.process_job(bridge, runtime, _job())

        self.assertNotIn("runtime_job_events", bridge.tables_written())
        self.assertEqual(bridge.tables_written(), {"runtime_jobs"})


if __name__ == "__main__":
    unittest.main()
