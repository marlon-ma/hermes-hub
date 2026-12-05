"""error_reporter must be an env-gated, un-crashable, content-free reporter."""

import json
import unittest
from unittest import mock

import error_reporter


def make_error() -> BaseException:
    try:
        raise ValueError("secret token abc\x00\x01 plus a very " + "long tail " * 60)
    except ValueError as error:
        return error


class DsnParsingTests(unittest.TestCase):
    def test_valid_dsn(self):
        dsn = error_reporter.parse_dsn("https://abc123@o55555.ingest.sentry.io/424242")
        self.assertEqual(dsn["store_url"], "https://o55555.ingest.sentry.io/api/424242/store/")
        self.assertEqual(dsn["public_key"], "abc123")

    def test_rejects_garbage(self):
        for raw in (None, "", "not a url", "https://sentry.io/1", "https://key@host/"):
            self.assertIsNone(error_reporter.parse_dsn(raw), raw)


class EventTests(unittest.TestCase):
    def test_event_has_class_message_and_frames_without_locals(self):
        event = error_reporter.build_event(make_error(), context={"code": "slack_delivery_failed"})
        value = event["exception"]["values"][0]
        self.assertEqual(value["type"], "ValueError")
        self.assertLessEqual(len(value["value"]), error_reporter.MAX_VALUE_LENGTH)
        self.assertNotIn("\x00", value["value"])
        self.assertTrue(value["stacktrace"]["frames"])
        for frame in value["stacktrace"]["frames"]:
            self.assertEqual(set(frame), {"filename", "function", "lineno"})
            self.assertNotIn("/", frame["filename"])  # basename only, no host paths
        self.assertEqual(event["tags"], {"code": "slack_delivery_failed"})

    def test_event_is_json_serializable(self):
        json.dumps(error_reporter.build_event(make_error()))


class CaptureTests(unittest.TestCase):
    def test_noop_without_dsn(self):
        with mock.patch.dict("os.environ", {}, clear=True):
            with mock.patch.object(error_reporter.urllib.request, "urlopen") as urlopen:
                self.assertFalse(error_reporter.capture_exception(make_error()))
        urlopen.assert_not_called()

    def test_posts_scrubbed_event_when_configured(self):
        env = {"SENTRY_DSN_WORKER": "https://key@sentry.example/9", "HERMES_RELEASE": "20260807T000000Z-abc1234"}
        with mock.patch.dict("os.environ", env, clear=True):
            with mock.patch.object(error_reporter.urllib.request, "urlopen") as urlopen:
                urlopen.return_value.__enter__ = mock.Mock(return_value=None)
                urlopen.return_value.__exit__ = mock.Mock(return_value=False)
                self.assertTrue(error_reporter.capture_exception(make_error(), context={"code": "x"}))
        request = urlopen.call_args[0][0]
        self.assertEqual(request.full_url, "https://sentry.example/api/9/store/")
        self.assertIn("sentry_key=key", request.headers["X-sentry-auth"])
        body = json.loads(request.data)
        self.assertEqual(body["release"], "20260807T000000Z-abc1234")
        # The whole payload must stay content-free: caps hold everywhere.
        for value in body["exception"]["values"]:
            self.assertLessEqual(len(value["value"]), error_reporter.MAX_VALUE_LENGTH)

    def test_never_raises_even_when_transport_explodes(self):
        env = {"SENTRY_DSN_WORKER": "https://key@sentry.example/9"}
        with mock.patch.dict("os.environ", env, clear=True):
            with mock.patch.object(
                error_reporter.urllib.request, "urlopen", side_effect=OSError("network down")
            ):
                self.assertFalse(error_reporter.capture_exception(make_error()))


if __name__ == "__main__":
    unittest.main()
