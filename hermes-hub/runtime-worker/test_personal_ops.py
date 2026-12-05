"""Tests for the host-side personal ops / mirror / trigger-relay module."""

from __future__ import annotations

import json
import unittest
from unittest import mock

import personal_ops
from personal_ops import (
    ContainerHelper,
    PersonalMirror,
    PersonalOpError,
    PersonalOps,
    TriggerFireRelay,
)


class FakeHttpFailure(RuntimeError):
    def __init__(self, status: int) -> None:
        super().__init__(f"http {status}")
        self.status = status


class FakeBridge:
    def __init__(self, responses: dict | None = None) -> None:
        self.user_id = "worker-user"
        self.runtime_ids = ("11111111-1111-1111-1111-111111111111",)
        self.calls: list[tuple] = []
        self.responses = responses or {}

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        self.calls.append((table, method, query, payload))
        handler = self.responses.get((table, method))
        if callable(handler):
            return handler(query, payload)
        return handler if handler is not None else []


class FakeTarget:
    def __init__(self) -> None:
        self.runtime_id = "11111111-1111-1111-1111-111111111111"
        self.container_ref = "container-1"
        self.workspace_mode = "personal"


class FakeRuntime:
    def __init__(self) -> None:
        self._target = FakeTarget()
        self.targets = {self._target.runtime_id: self._target}

    def target(self, _job):
        return self._target


class FakeHelper:
    """Records helper calls; never touches docker."""

    def __init__(self) -> None:
        self.calls: list[tuple] = []
        self.hermes_calls: list[list[str]] = []
        self.restarts: list[str] = []
        self.hermes_returncode = 0
        self.hermes_stdout = ""
        self.call_results: dict[str, dict] = {}

    def call(self, container, op, request=None, timeout=60):
        self.calls.append((container, op, request))
        return self.call_results.get(op, {"ok": True})

    def hermes(self, container, args, timeout=60):
        self.hermes_calls.append(list(args))
        completed = mock.Mock()
        completed.returncode = self.hermes_returncode
        completed.stdout = self.hermes_stdout
        completed.stderr = ""
        return completed

    def restart_gateway(self, container):
        self.restarts.append(container)


def make_op(kind: str, platform: str | None = None, request: dict | None = None) -> dict:
    return {
        "id": "22222222-2222-2222-2222-222222222222",
        "runtime_id": "11111111-1111-1111-1111-111111111111",
        "op_kind": kind,
        "platform": platform,
        "request": request or {},
    }


class ContainerHelperTest(unittest.TestCase):
    def test_call_parses_last_json_line_and_raises_on_error(self) -> None:
        helper = ContainerHelper()
        helper.ensure_staged = mock.Mock()
        ok = mock.Mock(returncode=0, stdout='noise\n{"ok": true, "content": "x"}\n', stderr="")
        with mock.patch.object(personal_ops.subprocess, "run", return_value=ok):
            payload = helper.call("c", "soul_read")
        self.assertEqual(payload["content"], "x")

        bad = mock.Mock(returncode=1, stdout='{"ok": false, "error": "invalid_request"}', stderr="")
        with mock.patch.object(personal_ops.subprocess, "run", return_value=bad):
            with self.assertRaises(PersonalOpError) as caught:
                helper.call("c", "webhook_enable")
        self.assertEqual(caught.exception.code, "invalid_request")

    def test_secret_travels_on_stdin_not_argv(self) -> None:
        helper = ContainerHelper()
        helper.ensure_staged = mock.Mock()
        ok = mock.Mock(returncode=0, stdout='{"ok": true}', stderr="")
        content = "soul: keep my secrets private"
        with mock.patch.object(personal_ops.subprocess, "run", return_value=ok) as run:
            helper.call("c", "soul_write", {"content": content})
        argv = run.call_args.args[0]
        self.assertNotIn(content, " ".join(argv))
        self.assertIn(content, run.call_args.kwargs["input"])


class SoulSkillOpTest(unittest.TestCase):
    def setUp(self) -> None:
        self.helper = FakeHelper()
        self.ops = PersonalOps(helper=self.helper)
        self.bridge = FakeBridge()
        self.runtime = FakeRuntime()

    def finished(self) -> dict:
        finishes = [call for call in self.bridge.calls if call[0] == "personal_runtime_ops" and call[1] == "PATCH"]
        self.assertTrue(finishes)
        return finishes[-1][3]

    def test_soul_write_calls_helper_and_completes(self) -> None:
        op = make_op("soul_write", request={"content": "# New soul"})
        self.ops.process(self.bridge, self.runtime, op)
        self.assertEqual(self.helper.calls[0][1], "soul_write")
        self.assertEqual(self.helper.calls[0][2], {"content": "# New soul"})
        self.assertEqual(self.finished()["status"], "completed")

    def test_skill_toggle_calls_helper(self) -> None:
        op = make_op("skill_toggle", request={"name": "rss-digest", "enabled": False})
        self.ops.process(self.bridge, self.runtime, op)
        self.assertEqual(self.helper.calls[0][1], "skill_toggle")
        self.assertEqual(self.finished()["status"], "completed")

    def test_skill_install_runs_cli(self) -> None:
        op = make_op("skill_install", request={"skill_id": "hub/rss-digest"})
        self.ops.process(self.bridge, self.runtime, op)
        self.assertEqual(self.helper.hermes_calls, [["skills", "install", "hub/rss-digest"]])
        self.assertEqual(self.finished()["status"], "completed")


class TriggerOpTest(unittest.TestCase):
    TRIGGER_ID = "33333333-3333-3333-3333-333333333333"

    def setUp(self) -> None:
        self.helper = FakeHelper()
        self.ops = PersonalOps(helper=self.helper)
        self.bridge = FakeBridge()
        self.runtime = FakeRuntime()

    def reports(self) -> list:
        return [call for call in self.bridge.calls if call[0] == "rpc/report_personal_trigger_status"]

    def test_create_subscribes_and_reports_active(self) -> None:
        self.helper.call_results["webhook_enable"] = {"ok": True, "changed": True}
        op = make_op("trigger_create", "webhook", {
            "trigger_id": self.TRIGGER_ID,
            "name": "pr-summaries",
            "events": "push,pull_request",
            "instruction": "Summarize the payload to me.",
        })
        self.ops.process(self.bridge, self.runtime, op)
        subscribe = self.helper.hermes_calls[0]
        self.assertEqual(subscribe[:3], ["webhook", "subscribe", "pr-summaries"])
        self.assertIn("--events", subscribe)
        # First trigger flipped the platform on → one gateway restart.
        self.assertEqual(self.helper.restarts, ["container-1"])
        report = self.reports()[0][3]
        self.assertEqual(report["target_status"], "active")

    def test_create_failure_reports_error(self) -> None:
        self.helper.hermes_returncode = 1
        op = make_op("trigger_create", "webhook", {
            "trigger_id": self.TRIGGER_ID,
            "name": "pr-summaries",
            "events": "",
            "instruction": "Do it.",
        })
        self.ops.process(self.bridge, self.runtime, op)
        report = self.reports()[0][3]
        self.assertEqual(report["target_status"], "error")
        self.assertEqual(report["target_error_code"], "trigger_subscribe_failed")

    def test_create_rejects_bad_name(self) -> None:
        op = make_op("trigger_create", "webhook", {
            "trigger_id": self.TRIGGER_ID,
            "name": "Bad Name!",
            "events": "",
            "instruction": "Do it.",
        })
        self.ops.process(self.bridge, self.runtime, op)
        self.assertEqual(self.helper.hermes_calls, [])


class ClaimTest(unittest.TestCase):
    def test_claim_swallows_missing_table(self) -> None:
        ops = PersonalOps(helper=FakeHelper())
        bridge = FakeBridge()
        bridge.rest = mock.Mock(side_effect=FakeHttpFailure(404))
        self.assertIsNone(ops.claim(bridge))

    def test_claim_swallows_other_http_failures(self) -> None:
        ops = PersonalOps(helper=FakeHelper())
        bridge = FakeBridge()
        bridge.rest = mock.Mock(side_effect=FakeHttpFailure(500))
        self.assertIsNone(ops.claim(bridge))

    def test_expiry_sweep_runs_on_first_claim_then_waits_60s(self) -> None:
        moment = [0.0]
        ops = PersonalOps(helper=FakeHelper(), clock=lambda: moment[0])
        bridge = FakeBridge()

        def sweeps() -> list:
            return [
                c for c in bridge.calls
                if c[0] == "personal_runtime_ops" and c[1] == "PATCH"
                and c[2] and ("status", "eq.running") in c[2]
            ]

        ops.claim(bridge)
        self.assertEqual(len(sweeps()), 1)
        moment[0] = personal_ops.OPS_CLAIM_INTERVAL_SECONDS + 1
        ops.claim(bridge)
        self.assertEqual(len(sweeps()), 1)  # still within the 60s sweep cadence
        moment[0] = personal_ops.EXPIRY_SWEEP_INTERVAL_SECONDS + 1
        ops.claim(bridge)
        self.assertEqual(len(sweeps()), 2)


class TriggerFireRelayClaimTest(unittest.TestCase):
    def test_expiry_sweep_runs_on_first_claim_then_waits_60s(self) -> None:
        moment = [0.0]
        relay = TriggerFireRelay(helper=FakeHelper(), clock=lambda: moment[0])
        bridge = FakeBridge()

        def sweeps() -> list:
            return [
                c for c in bridge.calls
                if c[0] == "personal_trigger_fires" and c[1] == "PATCH"
                and c[2] and ("status", "eq.running") in c[2]
            ]

        relay.claim(bridge)
        self.assertEqual(len(sweeps()), 1)
        moment[0] = personal_ops.FIRE_CLAIM_INTERVAL_SECONDS + 1
        relay.claim(bridge)
        self.assertEqual(len(sweeps()), 1)
        moment[0] = personal_ops.EXPIRY_SWEEP_INTERVAL_SECONDS + 1
        relay.claim(bridge)
        self.assertEqual(len(sweeps()), 2)


class MirrorTest(unittest.TestCase):
    def setUp(self) -> None:
        self.helper = FakeHelper()
        self.mirror = PersonalMirror(helper=self.helper, clock=lambda: 0.0)
        self.bridge = FakeBridge()
        self.target = FakeTarget()

    def test_skills_mirror_sends_inventory(self) -> None:
        self.helper.call_results["skills_list"] = {"ok": True, "skills": [
            {"name": "rss-digest", "source": "builtin", "enabled": True},
        ]}
        self.mirror.mirror_skills(self.bridge, self.target)
        rpc = self.bridge.calls[-1]
        self.assertEqual(rpc[0], "rpc/sync_personal_skills")
        self.assertEqual(rpc[3]["target_skills"][0]["name"], "rss-digest")

    def test_soul_mirror_sends_content(self) -> None:
        self.helper.call_results["soul_read"] = {"ok": True, "content": "# Soul", "updated_at": "x"}
        self.mirror.mirror_soul(self.bridge, self.target)
        rpc = self.bridge.calls[-1]
        self.assertEqual(rpc[0], "rpc/sync_personal_persona")
        self.assertEqual(rpc[3]["target_soul"], "# Soul")

    def test_run_swallows_per_duty_failures(self) -> None:
        broken = FakeHelper()

        def boom(*_args, **_kwargs):
            raise FakeHttpFailure(500)

        broken.call = boom
        mirror = PersonalMirror(helper=broken, clock=lambda: 0.0)
        runtime = FakeRuntime()
        mirror.run(self.bridge, runtime)  # must not raise

    def test_unchanged_skills_payload_is_not_resent(self) -> None:
        self.helper.call_results["skills_list"] = {"ok": True, "skills": [
            {"name": "rss-digest", "source": "builtin", "enabled": True},
        ]}
        self.mirror.mirror_skills(self.bridge, self.target)
        self.mirror.mirror_skills(self.bridge, self.target)
        rpc_calls = [c for c in self.bridge.calls if c[0] == "rpc/sync_personal_skills"]
        self.assertEqual(len(rpc_calls), 1)

    def test_changed_skills_payload_is_resent(self) -> None:
        self.helper.call_results["skills_list"] = {"ok": True, "skills": [
            {"name": "rss-digest", "source": "builtin", "enabled": True},
        ]}
        self.mirror.mirror_skills(self.bridge, self.target)
        self.helper.call_results["skills_list"] = {"ok": True, "skills": [
            {"name": "rss-digest", "source": "builtin", "enabled": False},
        ]}
        self.mirror.mirror_skills(self.bridge, self.target)
        rpc_calls = [c for c in self.bridge.calls if c[0] == "rpc/sync_personal_skills"]
        self.assertEqual(len(rpc_calls), 2)

    def test_a_failed_send_is_retried_not_marked_delivered(self) -> None:
        self.helper.call_results["skills_list"] = {"ok": True, "skills": [
            {"name": "rss-digest", "source": "builtin", "enabled": True},
        ]}
        failing_bridge = FakeBridge()
        failing_bridge.rest = mock.Mock(side_effect=FakeHttpFailure(500))
        with self.assertRaises(FakeHttpFailure):
            self.mirror.mirror_skills(failing_bridge, self.target)
        # The failed send left no hash recorded, so a retry actually calls out.
        self.mirror.mirror_skills(self.bridge, self.target)
        rpc_calls = [c for c in self.bridge.calls if c[0] == "rpc/sync_personal_skills"]
        self.assertEqual(len(rpc_calls), 1)


class TriggerFireRelayTest(unittest.TestCase):
    TRIGGER_ID = "33333333-3333-3333-3333-333333333333"

    def setUp(self) -> None:
        self.helper = FakeHelper()
        self.relay = TriggerFireRelay(helper=self.helper)
        self.runtime = FakeRuntime()

    def make_fire(self, payload: dict | None = None) -> dict:
        return {
            "id": "44444444-4444-4444-4444-444444444444",
            "trigger_id": self.TRIGGER_ID,
            "runtime_id": "11111111-1111-1111-1111-111111111111",
            "payload": payload or {"action": "opened"},
        }

    def test_delivers_payload_via_webhook_test(self) -> None:
        bridge = FakeBridge({
            ("personal_triggers", "GET"): [
                {"id": self.TRIGGER_ID, "name": "pr-summaries", "status": "active"},
            ],
        })
        self.relay.process(bridge, self.runtime, self.make_fire())
        argv = self.helper.hermes_calls[0]
        self.assertEqual(argv[:3], ["webhook", "test", "pr-summaries"])
        self.assertEqual(json.loads(argv[argv.index("--payload") + 1]), {"action": "opened"})
        finish = [c for c in bridge.calls if c[0] == "personal_trigger_fires" and c[1] == "PATCH"][-1]
        self.assertEqual(finish[3]["status"], "delivered")
        # Delivered payloads are cleared from the queue row.
        self.assertEqual(finish[3]["payload"], {})

    def test_inactive_trigger_fails_fast(self) -> None:
        bridge = FakeBridge({
            ("personal_triggers", "GET"): [
                {"id": self.TRIGGER_ID, "name": "pr-summaries", "status": "disabled"},
            ],
        })
        self.relay.process(bridge, self.runtime, self.make_fire())
        self.assertEqual(self.helper.hermes_calls, [])
        finish = [c for c in bridge.calls if c[0] == "personal_trigger_fires" and c[1] == "PATCH"][-1]
        self.assertEqual(finish[3]["error_code"], "trigger_not_active")

    def test_claim_swallows_missing_table(self) -> None:
        bridge = FakeBridge()
        bridge.rest = mock.Mock(side_effect=FakeHttpFailure(404))
        self.assertIsNone(self.relay.claim(bridge))


if __name__ == "__main__":
    unittest.main()
