"""A thread's title should be the thing the person said, not its id.

Every Slack DM used to arrive in the Hub sidebar as `Saad 6dd24b1e` — a slice
of the conversation id, identical in shape for every thread, so a column of
them was unreadable. The title is written once, when the session is created,
which makes it the opening message and keeps it stable as the thread grows.

The runtime holds a unique index on session titles, so the suffix is not
decoration: two DMs that both open with "hi" would otherwise collide and the
second session would fail to create. The Hub strips it back off for display
(`withoutTitleSuffix` in lib/hermes/runtime-client.ts).
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_title_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

SESSION_ID = "slack_personal_5221ae8046f3c9b1d2e4a7c05f61b8d3e9a2c4f6"
CONVERSATION_ID = "9f2c1a77-4b3e-4c0a-8d51-0000006dd24b1e"


def job(message: str | None) -> dict[str, object]:
    return {
        "conversation_id": CONVERSATION_ID,
        "message": message,
        "session_id": SESSION_ID,
    }


class SessionTitleTests(unittest.TestCase):
    def test_the_opening_message_becomes_the_title(self) -> None:
        title = WORKER.HermesRuntime.session_title(job("Summarize my unread email"))
        self.assertTrue(title.startswith("Summarize my unread email · "))

    def test_the_suffix_is_the_session_id_tail(self) -> None:
        title = WORKER.HermesRuntime.session_title(job("在吗"))
        self.assertEqual(title, f"在吗 · {SESSION_ID[-12:]}")

    def test_two_threads_opening_the_same_way_get_different_titles(self) -> None:
        first = WORKER.HermesRuntime.session_title(job("hi"))
        second = dict(job("hi"), session_id="slack_personal_" + "b" * 40)
        self.assertNotEqual(first, WORKER.HermesRuntime.session_title(second))

    def test_long_and_multiline_messages_are_collapsed_and_truncated(self) -> None:
        title = WORKER.HermesRuntime.session_title(job("first line\n\n  second line " + "x" * 200))
        self.assertLessEqual(len(title), 72)
        self.assertIn("first line second line", title)

    def test_a_message_that_is_gone_falls_back_to_the_old_shape(self) -> None:
        # The queue trigger clears plaintext once a job completes; a retry that
        # reads the row afterwards must still produce a creatable title.
        for empty in (None, "", "   \n "):
            with self.subTest(empty=empty):
                title = WORKER.HermesRuntime.session_title(job(empty))
                self.assertEqual(title, f"Saad 6dd24b1e · {SESSION_ID[-12:]}")


if __name__ == "__main__":
    unittest.main()
