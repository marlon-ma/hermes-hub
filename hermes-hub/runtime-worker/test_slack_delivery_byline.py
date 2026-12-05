"""Slack replies post as the app's native identity — never a customized byline.

Overriding chat.postMessage `username` (chat:write.customize) demotes the
message to a plain APP-badged bot post; only native-identity posts keep Slack's
AGENT badge. The worker used to write the owner's display_name into `username`,
which made one thread show two speakers ("Marlon's Saad" APP next to "My Saad"
AGENT). These tests pin the fix: no `username`, no Hub footer link, and the
threading rules that keep one top-level DM = one session.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_byline_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

USER_ID = "50497ff9-ec83-46ad-81aa-746b9bedfb58"
JOB_ID = "44444444-4444-4444-8444-444444444444"


def deliver(*, message_ts="1786038245.803749", thread_ts=None, job=None):
    bridge = mock.Mock()
    bridge.slack_delivery.return_value = {
        "id": "d1", "user_id": USER_ID, "slack_team_id": "T1",
        "slack_channel_id": "D1", "slack_message_ts": message_ts,
        "slack_thread_ts": thread_ts, "status": "pending",
    }
    sent = {}
    # deliver also swaps reactions; capture only the chat.postMessage call.
    def capture(url, *a, **k):
        if isinstance(url, str) and url.endswith("chat.postMessage"):
            sent.update(k)
        return {"ok": True}
    with mock.patch.dict(WORKER.os.environ, {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test", "MY_SAAD_SLACK_TEAM_ID": "T1"}), \
         mock.patch.object(WORKER, "json_request", side_effect=capture):
        WORKER.deliver_personal_slack(bridge, job or {"id": JOB_ID}, "hello")
    return sent.get("payload", {}), bridge


class NativeIdentityTests(unittest.TestCase):
    def test_the_reply_never_customizes_the_byline(self) -> None:
        payload, _ = deliver()
        self.assertNotIn("username", payload)
        self.assertNotIn("icon_url", payload)
        self.assertNotIn("icon_emoji", payload)
        self.assertEqual(payload["text"], "hello")

    def test_the_reply_carries_no_hub_footer_link(self) -> None:
        payload, _ = deliver(job={"id": JOB_ID, "conversation_id": "c-123"})
        self.assertEqual(payload["text"], "hello")


class ThreadedReplyTests(unittest.TestCase):
    """One top-level DM = one topic = one runtime session.

    The session id is hash(team:user:channel:thread_ts or 'root'), so a reply
    that stays top-level puts every conversation into the same endless `root`
    session. Opening a thread on the incoming message is what splits them.
    """

    def test_a_top_level_message_gets_a_new_thread(self) -> None:
        payload, _ = deliver(message_ts="1786038245.803749", thread_ts=None)
        self.assertEqual(payload["thread_ts"], "1786038245.803749")

    def test_a_message_already_in_a_thread_stays_in_it(self) -> None:
        # Not the incoming message's own ts — that would fork a thread per reply.
        payload, _ = deliver(message_ts="1786038999.111111", thread_ts="1786038245.803749")
        self.assertEqual(payload["thread_ts"], "1786038245.803749")

    def test_a_missing_timestamp_still_delivers(self) -> None:
        payload, _ = deliver(message_ts=None, thread_ts=None)
        self.assertNotIn("thread_ts", payload)
        self.assertEqual(payload["text"], "hello")


if __name__ == "__main__":
    unittest.main()
