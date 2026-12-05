"""The DM shows a live turn lifecycle: 👀 running → ✅/⚠️ done.

Matches the company Saad's look (owner call 2026-08-07): the incoming message
keeps its 👀 for the whole run — no ⏳ swap, no placeholder message. The only
other in-flight signal is the native grey status line (assistant.threads.
setStatus), which begin_personal_slack_turn seeds and the phase ticker keeps
fresh. deliver_personal_slack posts the reply as a fresh threaded message and
swaps 👀 for the outcome.

Everything here is cosmetic and best-effort: a failed reaction or status call
must never cost the turn or the reply itself — several tests pin that down.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_running_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

USER_ID = "50497ff9-ec83-46ad-81aa-746b9bedfb58"
JOB_ID = "44444444-4444-4444-8444-444444444444"
ENV = {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test", "MY_SAAD_SLACK_TEAM_ID": "T1"}


def delivery_row(message_ts="1786038245.803749", thread_ts=None):
    return {
        "id": "d1", "user_id": USER_ID, "slack_team_id": "T1",
        "slack_channel_id": "D1", "slack_message_ts": message_ts,
        "slack_thread_ts": thread_ts, "status": "pending",
    }


class SlackRecorder:
    """Scripted json_request that records every Slack API call in order."""

    def __init__(self, script=None):
        self.calls = []
        self.script = script or {}

    def __call__(self, url, *args, **kwargs):
        method = url.rsplit("/", 1)[-1]
        self.calls.append({"method": method, "payload": kwargs.get("payload")})
        outcome = self.script.get(method, {"ok": True, "ts": "1786038246.000100"})
        if callable(outcome):
            outcome = outcome(self.calls)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def methods(self):
        return [call["method"] for call in self.calls]

    def reactions(self):
        return [
            (call["method"], call["payload"]["name"])
            for call in self.calls
            if call["method"].startswith("reactions.")
        ]


def begin(bridge, recorder=None, env=ENV):
    recorder = recorder or SlackRecorder()
    with mock.patch.dict(WORKER.os.environ, env, clear=False), \
         mock.patch.object(WORKER, "json_request", side_effect=recorder):
        turn = WORKER.begin_personal_slack_turn(bridge, {"id": JOB_ID})
    return turn, recorder


class BeginTurnTests(unittest.TestCase):
    def _bridge(self, delivery=None):
        bridge = mock.Mock()
        bridge.slack_delivery.return_value = delivery
        return bridge

    def test_the_incoming_message_keeps_eyes_for_the_whole_run(self) -> None:
        _, recorder = begin(self._bridge(delivery_row()))
        # Idempotent re-add only — never a swap to an hourglass.
        self.assertEqual(recorder.reactions(), [("reactions.add", "eyes")])

    def test_no_placeholder_message_is_posted(self) -> None:
        turn, recorder = begin(self._bridge(delivery_row()))
        self.assertNotIn("chat.postMessage", recorder.methods())
        self.assertNotIn("placeholder_ts", turn)

    def test_the_native_status_line_is_seeded(self) -> None:
        _, recorder = begin(self._bridge(delivery_row()))
        statuses = [c for c in recorder.calls if c["method"] == "assistant.threads.setStatus"]
        self.assertEqual(len(statuses), 1)
        self.assertEqual(statuses[0]["payload"]["status"], WORKER.SLACK_ASSISTANT_STATUS)
        self.assertEqual(statuses[0]["payload"]["thread_ts"], "1786038245.803749")

    def test_a_dashboard_job_makes_no_slack_calls(self) -> None:
        turn, recorder = begin(self._bridge(delivery=None))
        self.assertEqual(recorder.calls, [])
        self.assertIsNone(turn["delivery"])

    def test_a_failed_delivery_lookup_returns_none_so_deliver_refetches(self) -> None:
        bridge = self._bridge()
        bridge.slack_delivery.side_effect = WORKER.HttpFailure(500)
        turn, recorder = begin(bridge)
        self.assertIsNone(turn)
        self.assertEqual(recorder.calls, [])

    def test_a_failed_reaction_still_returns_the_turn(self) -> None:
        recorder = SlackRecorder({"reactions.add": TimeoutError("socket")})
        turn, _ = begin(self._bridge(delivery_row()), recorder)
        self.assertIsNotNone(turn)
        self.assertEqual(turn["delivery"], delivery_row())

    def test_a_missing_token_stays_silent(self) -> None:
        turn, recorder = begin(
            self._bridge(delivery_row()),
            env={"MY_SAAD_SLACK_BOT_TOKEN": "", "MY_SAAD_SLACK_TEAM_ID": ""},
        )
        self.assertEqual(recorder.calls, [])
        self.assertIsNotNone(turn)


def deliver(bridge, message="hello", turn=None, recorder=None):
    recorder = recorder or SlackRecorder()
    with mock.patch.dict(WORKER.os.environ, ENV, clear=False), \
         mock.patch.object(WORKER, "json_request", side_effect=recorder):
        WORKER.deliver_personal_slack(bridge, {"id": JOB_ID}, message, turn=turn)
    return recorder


class DeliverTests(unittest.TestCase):
    def _turn(self):
        return {"delivery": delivery_row(), "status_ticker": None}

    def _bridge(self):
        bridge = mock.Mock()
        bridge.slack_delivery.return_value = delivery_row()
        return bridge

    def test_the_reply_is_a_fresh_threaded_post_never_an_edit(self) -> None:
        bridge = self._bridge()
        recorder = deliver(bridge, turn=self._turn())
        self.assertNotIn("chat.update", recorder.methods())
        posts = [c for c in recorder.calls if c["method"] == "chat.postMessage"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["payload"]["text"], "hello")
        self.assertEqual(posts[0]["payload"]["thread_ts"], "1786038245.803749")
        # Native app identity only — a `username` override would swap Slack's
        # AGENT badge for an APP badge and split the thread into two speakers.
        self.assertNotIn("username", posts[0]["payload"])
        bridge.finish_slack_delivery.assert_called_once_with("d1")

    def test_the_turns_delivery_row_is_reused_without_a_refetch(self) -> None:
        bridge = self._bridge()
        deliver(bridge, turn=self._turn())
        bridge.slack_delivery.assert_not_called()

    def test_the_outcome_replaces_the_running_eyes(self) -> None:
        recorder = deliver(self._bridge(), turn=self._turn())
        self.assertEqual(
            recorder.reactions(),
            [
                ("reactions.remove", "eyes"),
                ("reactions.add", "white_check_mark"),
            ],
        )

    def test_the_native_status_line_is_cleared_before_the_reply(self) -> None:
        recorder = deliver(self._bridge(), turn=self._turn())
        statuses = [c for c in recorder.calls if c["method"] == "assistant.threads.setStatus"]
        self.assertEqual(len(statuses), 1)
        self.assertEqual(statuses[0]["payload"]["status"], "")
        self.assertLess(
            recorder.methods().index("assistant.threads.setStatus"),
            recorder.methods().index("chat.postMessage"),
        )

    def test_a_failed_delivery_warns_instead_of_checking(self) -> None:
        bridge = self._bridge()
        recorder = SlackRecorder({
            "chat.postMessage": {"ok": False, "error": "channel_not_found"},
        })
        deliver(bridge, turn=self._turn(), recorder=recorder)
        self.assertIn(("reactions.add", "warning"), recorder.reactions())
        bridge.finish_slack_delivery.assert_called_once_with("d1", error_code="channel_not_found")

    def test_an_empty_reply_becomes_the_apology_with_a_warning_emoji(self) -> None:
        recorder = deliver(self._bridge(), message="   ", turn=self._turn())
        posts = [c for c in recorder.calls if c["method"] == "chat.postMessage"]
        self.assertEqual(posts[0]["payload"]["text"], "⚠️ My Saad could not complete that request.")


if __name__ == "__main__":
    unittest.main()
