from __future__ import annotations

import importlib.util
import pathlib
import unittest
from unittest import mock


WORKER_PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
WORKER_SPEC = importlib.util.spec_from_file_location(
    "hermes_runtime_worker_stream_deadline_test", WORKER_PATH
)
assert WORKER_SPEC and WORKER_SPEC.loader
WORKER = importlib.util.module_from_spec(WORKER_SPEC)
WORKER_SPEC.loader.exec_module(WORKER)


def _job() -> dict[str, object]:
    return {
        "conversation_id": "conv-1",
        "id": "44444444-4444-4444-8444-444444444444",
        "input_content": None,
        "message": "hello",
        "organization_id": "55555555-5555-4555-8555-555555555555",
        "runtime_id": "11111111-1111-4111-8111-111111111111",
        "runtime_profile": "default",
        "session_id": "hub_personal_abc_conv-1",
        "user_id": "66666666-6666-4666-8666-666666666666",
        "workspace_mode": "personal",
    }


class _FakeStream:
    """Two assistant.delta frames, as an SSE body the worker can iterate."""

    def __init__(self, frames: int = 2) -> None:
        self.lines: list[bytes] = []
        for index in range(frames):
            self.lines.append(b"event: assistant.delta\n")
            self.lines.append(b'data: {"delta": "chunk%d"}\n' % index)
            self.lines.append(b"\n")
        self.closed = False

    def __enter__(self) -> "_FakeStream":
        return self

    def __exit__(self, *_: object) -> None:
        self.closed = True

    def __iter__(self):
        return iter(self.lines)


class StreamIdleConfigTests(unittest.TestCase):
    def test_default_idle_window(self) -> None:
        with mock.patch.dict(WORKER.os.environ, {}, clear=True):
            self.assertEqual(WORKER.runtime_stream_idle(), 300.0)

    def test_operator_override_is_honoured(self) -> None:
        with mock.patch.dict(
            WORKER.os.environ, {"HERMES_RUNTIME_STREAM_IDLE_SECONDS": "90"}, clear=True
        ):
            self.assertEqual(WORKER.runtime_stream_idle(), 90.0)

    def test_pre_rework_env_name_still_works(self) -> None:
        # Operators who set HERMES_RUNTIME_STREAM_DEADLINE_SECONDS before the
        # activity-based rework keep a working knob, just with idle semantics.
        with mock.patch.dict(
            WORKER.os.environ, {"HERMES_RUNTIME_STREAM_DEADLINE_SECONDS": "120"}, clear=True
        ):
            self.assertEqual(WORKER.runtime_stream_idle(), 120.0)

    def test_override_cannot_be_absurd(self) -> None:
        with mock.patch.dict(
            WORKER.os.environ, {"HERMES_RUNTIME_STREAM_IDLE_SECONDS": "9000"}, clear=True
        ):
            self.assertEqual(WORKER.runtime_stream_idle(), 3600.0)

    def test_unparseable_override_falls_back_instead_of_crashing(self) -> None:
        # A bad env value must not take the whole worker down on startup.
        with mock.patch.dict(
            WORKER.os.environ, {"HERMES_RUNTIME_STREAM_IDLE_SECONDS": "soon"}, clear=True
        ):
            self.assertEqual(WORKER.runtime_stream_idle(), 300.0)


class _KeepAliveStream:
    """A stream that never stops talking and never says anything.

    SSE comment lines are the shape a keepalive takes. Each one rearms
    `urlopen`'s per-read timeout, and none of them completes a frame — so a
    worker that only checks its deadline against delivered frames checks it
    never. This is what a personal runtime did on 2026-08-06.
    """

    def __init__(self, lines: int = 2000) -> None:
        self.lines = [b": keepalive\n"] * lines
        self.closed = False

    def __enter__(self) -> "_KeepAliveStream":
        return self

    def __exit__(self, *_: object) -> None:
        self.closed = True

    def __iter__(self):
        return iter(self.lines)


class _Clock:
    """monotonic() that advances a fixed step per call, without a call budget."""

    def __init__(self, step: float = 1.0) -> None:
        self.now = 0.0
        self.step = step

    def __call__(self) -> float:
        value = self.now
        self.now += self.step
        return value


class StreamIdleEnforcementTests(unittest.TestCase):
    """One stuck turn used to block Slack delivery for every user."""

    def _runtime(self, stream: object) -> mock.Mock:
        runtime = mock.Mock()
        runtime.create_session = mock.Mock()
        runtime.stream = mock.Mock(return_value=stream)
        return runtime

    def test_keepalive_only_stream_is_abandoned_after_the_idle_window(self) -> None:
        # The regression that mattered: frames never arrive, so a frame-level
        # check never runs, and every line rearms the socket timeout. Comments
        # and partial lines are NOT progress — the spin must still die.
        job = _job()
        bridge = mock.Mock()
        stream = _KeepAliveStream()
        runtime = self._runtime(stream)
        clock = _Clock(step=1.0)

        with mock.patch.object(WORKER.time, "monotonic", clock):
            with mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
                WORKER.process_job(bridge, runtime, job)

        message = bridge.finish.call_args.kwargs["error"]
        self.assertIn("too long", message)
        deliver.assert_called_once()
        self.assertTrue(stream.closed, "the socket must be released, not just abandoned")
        # Bounded by the idle window, not by the stream running out of lines:
        # one tick per line, so stopping near 300 is the idle check doing the
        # work while ~1700 keepalives were still waiting to be read.
        self.assertLess(clock.now, WORKER.runtime_stream_idle() + 10)

    def test_talkative_stream_runs_past_the_old_wall_clock_deadline(self) -> None:
        # A turn that keeps delivering completed frames is active, not stuck:
        # it must run as long as it needs. The clock advances on every read,
        # so with a 50s step each frame takes ~200s of simulated time; twenty
        # of them are far past the old 240s/600s wall-clock caps, and the turn
        # still completes cleanly.
        job = _job()
        bridge = mock.Mock()
        stream = _FakeStream(frames=20)
        runtime = self._runtime(stream)
        clock = _Clock(step=50.0)

        with mock.patch.object(WORKER.time, "monotonic", clock):
            with mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
                WORKER.process_job(bridge, runtime, job)

        bridge.finish.assert_called_once_with(job["id"], error=None)
        deliver.assert_called_once()
        self.assertGreater(clock.now, 600.0, "an active stream must outlive the old deadline")
        self.assertTrue(stream.closed)

    def test_active_stream_renews_its_lease(self) -> None:
        # A long talkative turn extends the claim lease under it, so the row is
        # never reapable mid-stream and a restart can't record worker_timeout
        # on work that was progressing.
        job = _job()
        bridge = mock.Mock()
        stream = _FakeStream(frames=20)
        runtime = self._runtime(stream)
        clock = _Clock(step=50.0)

        with mock.patch.object(WORKER.time, "monotonic", clock):
            with mock.patch.object(WORKER, "deliver_personal_slack"):
                WORKER.process_job(bridge, runtime, job)

        self.assertGreaterEqual(
            bridge.renew_lease.call_count,
            2,
            "an active stream that outruns the 15-minute lease must renew it",
        )
        bridge.finish.assert_called_once_with(job["id"], error=None)

    def test_healthy_stream_still_completes(self) -> None:
        job = _job()
        bridge = mock.Mock()
        stream = _FakeStream()
        runtime = self._runtime(stream)

        with mock.patch.object(WORKER.time, "monotonic", return_value=0.0):
            with mock.patch.object(WORKER, "deliver_personal_slack") as deliver:
                WORKER.process_job(bridge, runtime, job)

        bridge.finish.assert_called_once_with(job["id"], error=None)
        deliver.assert_called_once()
        self.assertEqual(deliver.call_args.args[2], "chunk0chunk1")

    def test_socket_timeout_reads_as_took_too_long(self) -> None:
        # A stream that goes silent trips urlopen's timeout instead of the
        # wall-clock deadline; the requester should not see the difference.
        self.assertEqual(
            WORKER.safe_failure(TimeoutError()),
            WORKER.safe_failure(WORKER.StreamDeadlineExceeded("x")),
        )
        self.assertIn("too long", WORKER.safe_failure(TimeoutError()))

    def test_stream_socket_timeout_matches_the_deadline(self) -> None:
        # Without this a fully silent stream could outlive the idle window the
        # keepalive-spam case is bounded by.
        runtime = object.__new__(WORKER.HermesRuntime)
        target = mock.Mock(api_key="k", base_url="http://127.0.0.1:9200", profile="default")
        runtime.target = mock.Mock(return_value=target)

        with mock.patch.object(WORKER.urllib.request, "urlopen") as urlopen:
            runtime.stream(_job())

        self.assertEqual(urlopen.call_args.kwargs["timeout"], WORKER.runtime_stream_idle())


if __name__ == "__main__":
    unittest.main()
