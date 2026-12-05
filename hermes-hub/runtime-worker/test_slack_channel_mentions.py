"""Shared-channel mentions run the speaker's own agent, de-privileged.

A channel delivery (C… public / G… private) differs from a DM in exactly two
worker-side ways: the outgoing turn is wrapped in SHARED_CHANNEL_TURN_PREAMBLE
so the reply stays channel-safe, and the native assistant status line is *not*
attempted (Slack only accepts it on assistant/DM threads). Everything else —
reactions, threaded placeholder, byline, delivery bookkeeping — must behave
identically, which these tests pin alongside the DM status-line addition.
"""
from __future__ import annotations

import importlib.util
import pathlib
import time
import unittest
from unittest import mock

WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("hermes_runtime_worker_channel_test", WORKER_PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

USER_ID = "50497ff9-ec83-46ad-81aa-746b9bedfb58"
JOB_ID = "44444444-4444-4444-8444-444444444444"
ENV = {"MY_SAAD_SLACK_BOT_TOKEN": "xoxb-test", "MY_SAAD_SLACK_TEAM_ID": "T1"}


def delivery_row(channel="C0CHANNEL1", message_ts="1786038245.803749", thread_ts=None):
    return {
        "id": "d1", "user_id": USER_ID, "slack_team_id": "T1",
        "slack_channel_id": channel, "slack_message_ts": message_ts,
        "slack_thread_ts": thread_ts, "status": "pending",
    }


class SlackRecorder:
    def __init__(self, script=None):
        self.calls = []
        self.script = script or {}

    def __call__(self, url, *args, **kwargs):
        method = url.rsplit("/", 1)[-1]
        self.calls.append({"method": method, "payload": kwargs.get("payload")})
        outcome = self.script.get(method, {"ok": True, "ts": "1786038246.000100"})
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def methods(self):
        return [call["method"] for call in self.calls]

    def statuses(self):
        return [
            call["payload"]["status"]
            for call in self.calls
            if call["method"] == "assistant.threads.setStatus"
        ]


def bridge_with(delivery):
    bridge = mock.Mock()
    bridge.slack_delivery.return_value = delivery
    return bridge


def begin(bridge, recorder=None):
    recorder = recorder or SlackRecorder()
    with mock.patch.dict(WORKER.os.environ, ENV, clear=False), \
         mock.patch.object(WORKER, "json_request", side_effect=recorder):
        turn = WORKER.begin_personal_slack_turn(bridge, {"id": JOB_ID})
    return turn, recorder


def deliver(bridge, turn, recorder=None):
    recorder = recorder or SlackRecorder()
    with mock.patch.dict(WORKER.os.environ, ENV, clear=False), \
         mock.patch.object(WORKER, "json_request", side_effect=recorder):
        WORKER.deliver_personal_slack(bridge, {"id": JOB_ID}, "answer", turn=turn)
    return recorder


class ChannelScopedMessageTests(unittest.TestCase):
    def test_a_dm_and_a_dashboard_job_stay_unwrapped(self) -> None:
        self.assertIsNone(WORKER.channel_scoped_message(delivery_row(channel="D1"), "hi"))
        self.assertIsNone(WORKER.channel_scoped_message(None, "hi"))

    def test_public_and_private_channels_get_the_preamble(self) -> None:
        for channel in ("C0CHANNEL1", "G0PRIVATE1"):
            scoped = WORKER.channel_scoped_message(delivery_row(channel=channel), "audit the doc")
            self.assertIsNotNone(scoped)
            self.assertIn(channel, scoped)
            self.assertTrue(scoped.endswith("audit the doc"))
            self.assertIn("Do not include private personal data", scoped)


SLACK_SESSION = "slack_personal_0123456789abcdef"


class DispatchOriginMessageTests(unittest.TestCase):
    """The turn tells the agent its own id so a dispatched card can carry it.

    The runtime's own auto-stamp (`_current_origin_session_id`) never fires on
    the api_server path, so this preamble is the only thing that lets
    KanbanNotifier route a finished card back to its Slack thread.
    """

    def _job(self, session_id=SLACK_SESSION):
        return {"id": JOB_ID, "session_id": session_id, "message": "audit the doc"}

    def test_a_slack_turn_carries_its_session_id_verbatim(self) -> None:
        wrapped = WORKER.dispatch_origin_message(
            self._job(), delivery_row(channel="D1"), "audit the doc",
        )
        self.assertIn(f'session_id="{SLACK_SESSION}"', wrapped)
        self.assertIn(f"origin_session_id={SLACK_SESSION}", wrapped)
        self.assertTrue(wrapped.endswith("audit the doc"))

    def test_a_dashboard_turn_gets_no_preamble(self) -> None:
        # No delivery row (dashboard/cron) and no routable id: nothing to stamp.
        self.assertIsNone(WORKER.dispatch_origin_message(self._job(), None, "hi"))
        self.assertIsNone(
            WORKER.dispatch_origin_message(
                self._job(session_id="dash_abc123"), delivery_row(channel="D1"), "hi",
            )
        )


class ProcessJobEnvelopeTests(unittest.TestCase):
    def _run(self, delivery, session_id=SLACK_SESSION):
        job = {
            "id": JOB_ID, "session_id": session_id,
            "message": "audit the doc", "input_content": None,
        }
        turn = {"delivery": delivery, "status_ticker": None}
        with mock.patch.object(WORKER, "begin_personal_slack_turn", return_value=turn), \
             mock.patch.object(WORKER, "deliver_personal_slack"), \
             mock.patch.object(WORKER, "ops_notify"):
            bridge = mock.Mock()
            runtime = mock.Mock()
            runtime.create_session.side_effect = RuntimeError("stop before streaming")
            WORKER.process_job(bridge, runtime, job)
        return job

    def test_a_channel_job_carries_both_envelopes(self) -> None:
        job = self._run(delivery_row())
        content = str(job["input_content"])
        self.assertIn("audit the doc", content)
        self.assertIn("C0CHANNEL1", content)          # channel de-privileging
        self.assertIn(SLACK_SESSION, content)          # dispatch provenance
        # Origin is the outermost wrapper so the channel envelope survives.
        self.assertLess(content.index("origin_session_id"), content.index("C0CHANNEL1"))

    def test_a_dm_job_carries_only_the_origin_line(self) -> None:
        content = str(self._run(delivery_row(channel="D1"))["input_content"])
        self.assertIn(SLACK_SESSION, content)
        self.assertNotIn("Do not include private personal data", content)
        self.assertTrue(content.endswith("audit the doc"))

    def test_a_dashboard_job_streams_the_bare_message(self) -> None:
        job = self._run(delivery=None, session_id="dash_abc123")
        self.assertIsNone(job["input_content"])


class AssistantStatusTests(unittest.TestCase):
    def test_a_dm_turn_sets_then_clears_the_native_status(self) -> None:
        turn, recorder = begin(bridge_with(delivery_row(channel="D1")))
        deliver(bridge_with(delivery_row(channel="D1")), turn, recorder)
        self.assertEqual(recorder.statuses(), [WORKER.SLACK_ASSISTANT_STATUS, ""])
        status_calls = [c for c in recorder.calls if c["method"] == "assistant.threads.setStatus"]
        self.assertEqual(status_calls[0]["payload"]["channel_id"], "D1")
        self.assertEqual(status_calls[0]["payload"]["thread_ts"], "1786038245.803749")

    def test_a_channel_turn_sets_then_clears_the_native_status(self) -> None:
        turn, recorder = begin(bridge_with(delivery_row()))
        deliver(bridge_with(delivery_row()), turn, recorder)
        self.assertEqual(recorder.statuses(), [WORKER.SLACK_ASSISTANT_STATUS, ""])
        status_calls = [c for c in recorder.calls if c["method"] == "assistant.threads.setStatus"]
        self.assertEqual(status_calls[0]["payload"]["channel_id"], "C0CHANNEL1")
        self.assertEqual(status_calls[0]["payload"]["thread_ts"], "1786038245.803749")

    def test_a_failed_status_call_costs_nothing(self) -> None:
        recorder = SlackRecorder({"assistant.threads.setStatus": TimeoutError("socket")})
        turn, _ = begin(bridge_with(delivery_row(channel="D1")), recorder)
        self.assertIsNotNone(turn)
        self.assertEqual(turn["delivery"], delivery_row(channel="D1"))


class StatusTickerTests(unittest.TestCase):
    def test_ticks_carry_elapsed_seconds_and_stop_halts_them(self) -> None:
        recorder = SlackRecorder()
        with mock.patch.object(WORKER, "json_request", side_effect=recorder):
            ticker = WORKER.start_status_ticker("xoxb-test", "D1", "1.2", interval=0.01)
            self.assertIsNotNone(ticker)
            deadline = time.monotonic() + 1.0
            while not recorder.calls and time.monotonic() < deadline:
                time.sleep(0.005)
            ticker.stop()
            time.sleep(0.05)
            ticked = len(recorder.calls)
            self.assertGreaterEqual(ticked, 1)
            time.sleep(0.05)
            self.assertEqual(len(recorder.calls), ticked)
        status = recorder.calls[0]["payload"]["status"]
        self.assertIn(WORKER.SLACK_ASSISTANT_STATUS, status)
        self.assertRegex(status, r"\(\d+s\)$")

    def test_channels_get_a_ticker_and_missing_context_does_not(self) -> None:
        self.assertIsNotNone(WORKER.start_status_ticker("xoxb-test", "C0CHANNEL1", "1.2"))
        self.assertIsNone(WORKER.start_status_ticker("xoxb-test", "D1", ""))
        self.assertIsNone(WORKER.start_status_ticker("", "D1", "1.2"))

    def test_a_phase_change_pushes_the_new_label_immediately(self) -> None:
        recorder = SlackRecorder()
        with mock.patch.object(WORKER, "json_request", side_effect=recorder):
            ticker = WORKER.start_status_ticker("xoxb-test", "D1", "1.2", interval=60.0)
            ticker.update("Searching the web…")
            ticker.stop()
        self.assertEqual(len(recorder.calls), 1)
        self.assertIn("Searching the web…", recorder.calls[0]["payload"]["status"])

    def test_rapid_phase_flips_are_rate_limited_but_remembered(self) -> None:
        recorder = SlackRecorder()
        with mock.patch.object(WORKER, "json_request", side_effect=recorder):
            ticker = WORKER.start_status_ticker("xoxb-test", "D1", "1.2", interval=60.0)
            ticker.update("Searching the web…")
            ticker.update("Writing the reply…")  # within the 2s window: held back
            self.assertEqual(len(recorder.calls), 1)
            ticker._push()  # what the next tick would do
            ticker.stop()
        self.assertIn("Writing the reply…", recorder.calls[-1]["payload"]["status"])

    def test_deliver_stops_the_ticker_before_clearing_status(self) -> None:
        ticker = mock.Mock()
        turn = {
            "delivery": delivery_row(channel="D1"),
            "status_ticker": ticker,
        }
        deliver(bridge_with(delivery_row(channel="D1")), turn)
        ticker.stop.assert_called_once()


class ToolStatusLabelTests(unittest.TestCase):
    def test_known_tools_read_like_the_dashboard(self) -> None:
        self.assertEqual(WORKER.slack_tool_status({"tool_name": "web_search"}), "Searching the web…")
        self.assertEqual(WORKER.slack_tool_status({"tool_name": "kanban_move"}), "Working the task board…")

    def test_unknown_and_missing_names_stay_generic(self) -> None:
        self.assertEqual(WORKER.slack_tool_status({"tool_name": "browser_open"}), "Using browser open…")
        self.assertEqual(WORKER.slack_tool_status({}), "Using a tool…")
        self.assertEqual(WORKER.slack_tool_status(None), "Using a tool…")


class ChannelLabelTests(unittest.TestCase):
    def setUp(self) -> None:
        WORKER.SLACK_CHANNEL_NAME_CACHE.clear()

    def test_resolves_and_caches_the_channel_name(self) -> None:
        recorder = SlackRecorder({"conversations.info?channel=C0CHANNEL1": {"ok": True, "channel": {"name": "growth"}}})
        with mock.patch.object(WORKER, "json_request", side_effect=recorder):
            first = WORKER.slack_channel_label("xoxb-test", delivery_row())
            second = WORKER.slack_channel_label("xoxb-test", delivery_row())
        self.assertEqual(first, "#growth")
        self.assertEqual(second, "#growth")
        self.assertEqual(len(recorder.calls), 1)

    def test_dms_and_failures_stay_unlabelled(self) -> None:
        self.assertIsNone(WORKER.slack_channel_label("xoxb-test", delivery_row(channel="D1")))
        self.assertIsNone(WORKER.slack_channel_label("", delivery_row()))
        recorder = SlackRecorder({"conversations.info?channel=C0CHANNEL1": TimeoutError("socket")})
        with mock.patch.object(WORKER, "json_request", side_effect=recorder):
            self.assertIsNone(WORKER.slack_channel_label("xoxb-test", delivery_row()))

    def test_the_session_title_carries_the_room(self) -> None:
        job = {
            "conversation_id": "c1",
            "message": "audit the doc",
            "session_id": "slack_personal_0123456789abcdef",
            "slack_channel_label": "#growth",
        }
        title = WORKER.HermesRuntime.session_title(job)
        self.assertTrue(title.startswith("#growth audit the doc"))


class ChannelTurnLifecycleTests(unittest.TestCase):
    def test_a_mention_gets_eyes_and_no_placeholder(self) -> None:
        turn, recorder = begin(bridge_with(delivery_row()))
        reactions = [
            (c["method"], c["payload"]["name"])
            for c in recorder.calls if c["method"].startswith("reactions.")
        ]
        self.assertEqual(reactions, [("reactions.add", "eyes")])
        self.assertNotIn("chat.postMessage", recorder.methods())
        self.assertNotIn("placeholder_ts", turn)

    def test_the_reply_threads_onto_the_mention_as_the_native_identity(self) -> None:
        turn, recorder = begin(bridge_with(delivery_row()))
        recorder = deliver(bridge_with(delivery_row()), turn, recorder)
        posts = [c for c in recorder.calls if c["method"] == "chat.postMessage"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["payload"]["channel"], "C0CHANNEL1")
        self.assertEqual(posts[0]["payload"]["thread_ts"], "1786038245.803749")
        self.assertNotIn("username", posts[0]["payload"])

    def test_a_threaded_mention_keeps_replying_in_its_thread(self) -> None:
        row = delivery_row(thread_ts="1786038240.000001")
        turn, recorder = begin(bridge_with(row))
        recorder = deliver(bridge_with(row), turn, recorder)
        posts = [c for c in recorder.calls if c["method"] == "chat.postMessage"]
        self.assertEqual(posts[0]["payload"]["thread_ts"], "1786038240.000001")

    def test_the_channel_delivery_finishes_like_a_dm(self) -> None:
        bridge = bridge_with(delivery_row())
        turn, _ = begin(bridge)
        recorder = deliver(bridge, turn)
        self.assertIn("chat.postMessage", recorder.methods())
        bridge.finish_slack_delivery.assert_called_once_with("d1")


class SlackStreamWriterTests(unittest.TestCase):
    def test_deliver_with_a_placeholder_ts_updates_instead_of_posting(self) -> None:
        recorder = SlackRecorder()
        with mock.patch.dict(WORKER.os.environ, ENV, clear=False), \
             mock.patch.object(WORKER, "json_request", side_effect=recorder):
            WORKER.deliver_personal_slack(
                bridge_with(delivery_row()),
                {"id": JOB_ID},
                "the final answer",
                message_ts="1786038246.000200",
            )
        writes = [c for c in recorder.calls if c["method"] in ("chat.postMessage", "chat.update")]
        self.assertEqual([c["method"] for c in writes], ["chat.update"])
        self.assertEqual(writes[0]["payload"]["ts"], "1786038246.000200")
        self.assertNotIn("thread_ts", writes[0]["payload"])

    def test_writer_posts_placeholder_then_updates_throttled(self) -> None:
        recorder = SlackRecorder()
        with mock.patch.dict(WORKER.os.environ, ENV, clear=False), \
             mock.patch.object(WORKER, "json_request", side_effect=recorder):
            writer = WORKER.SlackStreamWriter("xoxb-test", "C0CHANNEL1", "1786038245.803749")
            self.assertEqual(writer.message_ts, "1786038246.000100")
            writer.append("Hel")
            writer.append("lo")
            writer.append(" world")
        methods = recorder.methods()
        self.assertEqual(methods[0], "chat.postMessage")
        # Three immediate appends: the first pushes, the next two are inside
        # the throttle window and only bump the buffer.
        self.assertEqual(methods.count("chat.update"), 1)
        self.assertIn("Hel", methods[0] and recorder.calls[1]["payload"]["text"])


if __name__ == "__main__":
    unittest.main()
