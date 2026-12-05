"""ApprovalSync bridges in-container write proposals to the Hub's approvals table.

The gateway drops signed proposal files; this host-side sync registers each as a
pending approval and writes the owner's decision back into the container. These
cover the file classification, the register/decision flow, and the crash-safety
that keeps one runtime's hiccup from stalling the worker loop.
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import threading
from types import SimpleNamespace
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_approval_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-1111-4111-8111-111111111111"
PID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"


def _target(container_ref: str | None = "hermes-marlon-personal"):
    return WORKER.RuntimeTarget(
        RUNTIME_ID,
        {"api_key": "k", "base_url": "http://127.0.0.1:9201", "container_ref": container_ref, "profile": "default"},
    )


def _proposal(**over):
    doc = {
        "id": PID, "action": "gmail.send", "digest": "a" * 64,
        "summary": {"to": ["x@y.com"], "subject": "Hi"},
        "expires_at": "2026-08-07T01:00:00Z", "argv": ["gmail", "send"], "account_id": "default",
    }
    doc.update(over)
    return doc


class BaseProposalClassificationTests(unittest.TestCase):
    def test_only_bare_uuid_json_files_are_base_proposals(self) -> None:
        names = {
            f"{PID}.json", f"{PID}.registered.json", f"{PID}.decision.json",
            f"{PID}.consumed.json", "not-a-uuid.json", "README",
        }
        self.assertEqual(WORKER.ApprovalSync._base_proposals(names), [PID])


class ApprovalSyncFlowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.sync = WORKER.ApprovalSync()
        self.bridge = mock.Mock()

    def _run(self, listing, proposal, resolved, register_return="12121212-3434-4545-8656-767878789090"):
        writes = []

        def fake_exec(target, args, stdin=None, timeout=30):
            if args[0] == "sh" and args[1] == "-c" and args[2].startswith("ls "):
                return mock.Mock(returncode=0, stdout="\n".join(listing))
            if args[0] == "python3" and stdin is None and not args[-2].endswith(("registered.json", "decision.json")):
                return mock.Mock(returncode=0, stdout=json.dumps(proposal) if proposal else "")
            if args[0] == "python3" and stdin is not None:
                writes.append((args[-1], json.loads(stdin)))
                return mock.Mock(returncode=0, stdout="")
            return mock.Mock(returncode=0, stdout="")

        def fake_rest(path, **kw):
            if path == "rpc/register_runtime_approval":
                return register_return
            if path == "approvals":
                return resolved
            return None

        self.bridge.rest.side_effect = fake_rest
        with mock.patch.object(WORKER.ApprovalSync, "_exec", side_effect=fake_exec):
            count = self.sync.sync_all(self.bridge, [_target()])
        return count, writes

    def test_new_proposal_is_registered_and_marked(self) -> None:
        _, writes = self._run([f"{PID}.json"], _proposal(), [])
        paths = [p for p, _ in writes]
        self.assertTrue(any(p.endswith(f"{PID}.registered.json") for p in paths))
        marker = next(doc for p, doc in writes if p.endswith("registered.json"))
        self.assertEqual(marker["approval_id"], "12121212-3434-4545-8656-767878789090")
        # The RPC got the digest + action from the proposal file.
        payload = next(c.kwargs["payload"] for c in self.bridge.rest.call_args_list
                       if c.args[0] == "rpc/register_runtime_approval")
        self.assertEqual(payload["target_action"], "gmail.send")
        self.assertEqual(payload["target_payload_digest"], "a" * 64)

    def test_already_registered_proposal_is_not_re_registered(self) -> None:
        _, writes = self._run([f"{PID}.json", f"{PID}.registered.json"], _proposal(), [])
        registered_calls = [c for c in self.bridge.rest.call_args_list
                            if c.args[0] == "rpc/register_runtime_approval"]
        self.assertEqual(registered_calls, [])

    def test_resolved_decision_is_written_back(self) -> None:
        listing = [f"{PID}.json", f"{PID}.registered.json"]
        resolved = [{"id": "ap-1", "proposal_ref": PID, "status": "approved", "resolved_at": "2026-08-07T00:30:00Z"}]
        _, writes = self._run(listing, _proposal(), resolved)
        decision = next((doc for p, doc in writes if p.endswith(f"{PID}.decision.json")), None)
        self.assertIsNotNone(decision)
        self.assertEqual(decision["status"], "approved")

    def test_email_edit_is_delivered_with_the_saved_decision(self):
        edit = {"to": ["a@example.test"], "cc": [], "bcc": [], "subject": "Hi", "body": "Edited text"}
        _, writes = self._run([f"{PID}.json", f"{PID}.registered.json"], _proposal(), [{"proposal_ref": PID, "status": "approved", "email_edit": edit}])
        decision = next(doc for path, doc in writes if path.endswith("decision.json"))
        self.assertEqual(decision["email_edit"], edit)

    def test_decision_not_rewritten_if_already_present(self) -> None:
        listing = [f"{PID}.json", f"{PID}.registered.json", f"{PID}.decision.json"]
        resolved = [{"id": "ap-1", "proposal_ref": PID, "status": "denied", "resolved_at": "x"}]
        _, writes = self._run(listing, _proposal(), resolved)
        self.assertFalse(any(p.endswith("decision.json") for p, _ in writes))

    def test_decision_skipped_when_we_never_registered_it(self) -> None:
        # A resolved approval whose proposal we didn't register (no marker) must
        # not have a decision forged for it.
        resolved = [{"id": "ap-1", "proposal_ref": PID, "status": "approved", "resolved_at": "x"}]
        _, writes = self._run([f"{PID}.json"], _proposal(), resolved)
        self.assertFalse(any(p.endswith("decision.json") for p, _ in writes))

    def test_a_runtime_without_a_container_is_skipped(self) -> None:
        with mock.patch.object(WORKER.ApprovalSync, "_exec") as ex:
            self.assertEqual(self.sync.sync_all(self.bridge, [_target(container_ref=None)]), 0)
            ex.assert_not_called()

    def test_one_bad_runtime_does_not_raise(self) -> None:
        with mock.patch.object(WORKER.ApprovalSync, "_list", side_effect=RuntimeError("docker died")):
            # Must swallow and return, never propagate into the main loop.
            self.assertEqual(self.sync.sync_all(self.bridge, [_target()]), 0)

    def test_fast_sync_does_not_wait_for_notification_delivery(self):
        with mock.patch.object(self.sync, "_notify", side_effect=RuntimeError("notification blocked")) as notify, \
             mock.patch.object(self.sync, "_list", return_value={f"{PID}.json"}), \
             mock.patch.object(self.sync, "_read", return_value=_proposal()), \
             mock.patch.object(self.sync, "_register", return_value=RUNTIME_ID), \
             mock.patch.object(self.sync, "_write", return_value=True) as write, \
             mock.patch.object(self.sync, "_resolved", return_value=[]):
            self.sync.sync_all(self.bridge, [_target()], notify=False)
        notify.assert_not_called()
        write.assert_called_once()


class ApprovalGuardianTests(unittest.TestCase):
    def test_slow_runtime_does_not_block_another_or_the_main_job_loop(self):
        slow = _target()
        fast = WORKER.RuntimeTarget("22222222-2222-4222-8222-222222222222", {
            "container_ref": "fast", "api_key": "k", "base_url": "http://127.0.0.1:9202", "profile": "default",
        })
        reference = WORKER._RuntimeRef(SimpleNamespace(targets={slow.runtime_id: slow, fast.runtime_id: fast}))
        bridge = SimpleNamespace(runtime_ids=(slow.runtime_id, fast.runtime_id))
        blocked, reached, stop, release = (threading.Event() for _ in range(4))
        clients = []
        def new_bridge(ids):
            own = SimpleNamespace(runtime_ids=ids)
            clients.append(own)
            return own
        def sync(own, targets, *, notify):
            self.assertFalse(notify)
            self.assertIsNot(own, bridge)
            if targets[0].runtime_id == slow.runtime_id:
                blocked.set()
                release.wait(3)
            else:
                reached.set()
        with mock.patch.object(WORKER, "SupabaseBridge", side_effect=new_bridge), \
             mock.patch.object(WORKER.ApprovalSync, "sync_all", side_effect=sync):
            thread = threading.Thread(target=WORKER.approval_guardian_loop, args=(bridge, reference, stop))
            thread.start()
            try:
                self.assertTrue(blocked.wait(1))
                self.assertTrue(reached.wait(1), "healthy runtime waited behind blocked runtime")
                self.assertEqual(len(clients), 2)
                self.assertIsNot(clients[0], clients[1])
            finally:
                stop.set()
                release.set()
                thread.join(3)
            self.assertFalse(thread.is_alive())

    def test_runtime_loop_follows_replacement_and_stops_after_retirement(self):
        target = _target()
        replacement = _target("replacement")
        reference = WORKER._RuntimeRef(SimpleNamespace(targets={RUNTIME_ID: target}))
        own, bridge = mock.Mock(), SimpleNamespace(runtime_ids=(RUNTIME_ID,))
        stop = mock.Mock()
        stop.is_set.return_value = False
        def wait(_seconds):
            self.assertLessEqual(_seconds, 2)
            if reference.runtime.targets[RUNTIME_ID] is target:
                reference.runtime = SimpleNamespace(targets={RUNTIME_ID: replacement})
            else:
                reference.runtime = SimpleNamespace(targets={})
            return False
        stop.wait.side_effect = wait
        with mock.patch.object(WORKER, "SupabaseBridge", return_value=own), \
             mock.patch.object(WORKER.ApprovalSync, "sync_all") as sync:
            WORKER.approval_runtime_loop(bridge, reference, RUNTIME_ID, stop)
        self.assertEqual([call.args[1] for call in sync.call_args_list], [[target], [replacement]])
        self.assertTrue(all(call.kwargs == {"notify": False} for call in sync.call_args_list))


class RegisterReturnValidationTests(unittest.TestCase):
    def test_register_rejects_a_non_uuid_rpc_result(self) -> None:
        sync = WORKER.ApprovalSync()
        bridge = mock.Mock()
        bridge.rest.return_value = "not-a-uuid"
        self.assertIsNone(sync._register(bridge, RUNTIME_ID, _proposal()))

    def test_register_skips_a_proposal_with_a_bad_id(self) -> None:
        sync = WORKER.ApprovalSync()
        bridge = mock.Mock()
        self.assertIsNone(sync._register(bridge, RUNTIME_ID, _proposal(id="nope")))
        bridge.rest.assert_not_called()


class SlackNotificationTests(unittest.TestCase):
    """One-tap cards: claim-then-post, restart-safe, unlinked owners silent."""

    APPROVAL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

    def _sync(self) -> "WORKER.ApprovalSync":
        with mock.patch.dict(WORKER.os.environ, {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test"}):
            return WORKER.ApprovalSync()

    def _bridge(self, claim_result):
        bridge = mock.Mock()

        def rest(table, *, method="GET", query=None, payload=None, prefer=None):
            if table == "approvals":
                return [{"id": self.APPROVAL}]
            if table == "rpc/claim_approval_notification":
                return claim_result
            raise AssertionError(table)

        bridge.rest = mock.Mock(side_effect=rest)
        return bridge

    def test_notification_posts_block_kit_card_to_opened_dm(self) -> None:
        sync = self._sync()
        claim = [{
            "slack_team_id": "T123", "slack_user_id": "U123", "action": "gmail.send",
            "payload_summary": {"to": ["x@y.com"], "subject": "Q3 numbers"},
            "expires_at": "2026-08-07T19:42:00Z",
        }]
        posted = {}

        def fake_json_request(url, *, method="GET", headers=None, payload=None, timeout=None):
            self.assertIn("conversations.open", url)
            return {"ok": True, "channel": {"id": "D999"}}

        def fake_post(token, message_payload, **_kwargs):
            posted.update(message_payload)
            return (True, None)

        with mock.patch.object(WORKER, "json_request", fake_json_request), \
             mock.patch.object(WORKER, "post_slack_message", fake_post):
            self.assertEqual(sync._notify(self._bridge(claim), RUNTIME_ID), 1)

        self.assertEqual(posted["channel"], "D999")
        self.assertIn("x@y.com", posted["text"])
        self.assertIn("Q3 numbers", posted["text"])
        actions = posted["blocks"][2]["elements"]
        self.assertEqual(
            [element["action_id"] for element in actions if "action_id" in element],
            ["approval_approve", "approval_deny"],
        )
        self.assertTrue(all(
            element.get("value", self.APPROVAL) == self.APPROVAL for element in actions
        ))
        # Trust boundary: the body preview must never reach Slack.
        self.assertNotIn("body_preview", str(posted["blocks"]))

    def test_rule_disabled_owner_is_stamped_but_not_posted(self) -> None:
        # S5 (20260807 integration review): approval_pending is a real toggle
        # now — claim_approval_notification reports notify_enabled=False when
        # the owner turned it off, and _notify must honor that instead of
        # DMing unconditionally.
        sync = self._sync()
        claim = [{
            "slack_team_id": "T123", "slack_user_id": "U123", "action": "gmail.send",
            "payload_summary": {"to": ["x@y.com"], "subject": "Q3 numbers"},
            "expires_at": "2026-08-07T19:42:00Z",
            "notify_enabled": False,
        }]
        with mock.patch.object(WORKER, "json_request") as opened, \
             mock.patch.object(WORKER, "post_slack_message") as post:
            self.assertEqual(sync._notify(self._bridge(claim), RUNTIME_ID), 0)
        opened.assert_not_called()
        post.assert_not_called()

    def test_unlinked_owner_is_stamped_but_not_posted(self) -> None:
        sync = self._sync()
        with mock.patch.object(WORKER, "json_request") as opened, \
             mock.patch.object(WORKER, "post_slack_message") as post:
            self.assertEqual(sync._notify(self._bridge([]), RUNTIME_ID), 0)
        opened.assert_not_called()
        post.assert_not_called()

    def test_without_bot_token_notification_is_a_noop(self) -> None:
        with mock.patch.dict(WORKER.os.environ, {"MY_SAAD_SLACK_BOT_TOKEN": ""}):
            sync = WORKER.ApprovalSync()
        bridge = mock.Mock()
        self.assertEqual(sync._notify(bridge, RUNTIME_ID), 0)
        bridge.rest.assert_not_called()

    def test_calendar_summary_line_never_includes_attendee_details(self) -> None:
        line = WORKER.ApprovalSync._summary_line(
            "calendar.create", {"title": "Board sync", "start": "2026-08-08T09:00", "attendees_count": 4},
        )
        self.assertIn("Board sync", line)
        self.assertNotIn("attendee", line.lower())


if __name__ == "__main__":
    unittest.main()
