"""peer_message_relay: the worker delivers agent-to-agent messages the way `hermes peer dm` does."""

from __future__ import annotations

import io
import json
import subprocess
import sys
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import peer_message_relay as PMR


class FakeResponse(io.BytesIO):
    def __init__(self, status: int, payload: object) -> None:
        super().__init__(json.dumps(payload).encode())
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def opener_with(routes: dict[tuple[str, str], tuple[int, object]], seen: list):
    def opener(request, timeout):
        key = (request.get_method(), request.full_url.split("?")[0])
        seen.append((request.get_method(), request.full_url, request.data, timeout, request.get_header("Authorization")))
        status, payload = routes.get(key, (404, {"error": "no route"}))
        if status >= 400:
            raise urllib.error.HTTPError(request.full_url, status, "err", {}, io.BytesIO(json.dumps(payload).encode()))
        return FakeResponse(status, payload)
    return opener


TARGET = SimpleNamespace(runtime_id="t" * 36, base_url="http://127.0.0.1:9123", api_key="key-123", container_ref="hermes-x")


class DeliveryTests(unittest.TestCase):
    def test_profile_targets_use_the_p_prefix_and_default_does_not(self) -> None:
        self.assertEqual(PMR.peer_base_url(TARGET, "saad"), "http://127.0.0.1:9123/p/saad")
        self.assertEqual(PMR.peer_base_url(TARGET, "default"), "http://127.0.0.1:9123")
        self.assertEqual(PMR.peer_base_url(TARGET, None), "http://127.0.0.1:9123")
        with self.assertRaises(PMR.DeliveryError):
            PMR.peer_base_url(TARGET, "../x")

    def test_message_carries_the_upstream_sender_prefix(self) -> None:
        self.assertEqual(PMR.message_text("saad", "hi"), "Message from 🤖 saad (@saad): hi")
        self.assertTrue(PMR.message_text("Bad Slug!", "hi").startswith("Message from 🤖 agent (@agent)"))

    def test_reuses_an_existing_hidden_bot_chat(self) -> None:
        seen: list = []
        routes = {
            ("GET", "http://127.0.0.1:9123/p/saad/api/sessions"): (200, {"sessions": [
                {"id": "other", "title": "Bot Chat · x"}, {"id": "bc1", "title": "Bot Chat", "hidden": True},
            ]}),
            ("POST", "http://127.0.0.1:9123/p/saad/api/sessions/bc1/chat"): (200, {"message": {"role": "assistant", "content": "  pong  "}}),
        }
        http = PMR.PeerHttp(opener_with(routes, seen))
        session_id, reply = PMR.deliver(http, TARGET, "saad", "librarian", "ping")
        self.assertEqual((session_id, reply), ("bc1", "pong"))
        methods = [(m, u.split("?")[0]) for m, u, *_ in seen]
        self.assertNotIn(("POST", "http://127.0.0.1:9123/p/saad/api/sessions"), methods)
        get_url = seen[0][1]
        self.assertIn("title=Bot+Chat", get_url)
        self.assertIn("include_hidden=1", get_url)
        self.assertEqual(seen[-1][4], "Bearer " + PMR.profile_scoped_api_key("key-123", "saad"))
        self.assertTrue(json.loads(seen[-1][2])["message"].startswith("Message from 🤖 librarian (@librarian): ping"))
        self.assertEqual(seen[-1][3], PMR.CHAT_TIMEOUT_SECONDS)

    def test_creates_and_hides_bot_chat_when_missing(self) -> None:
        seen: list = []
        routes = {
            ("GET", "http://127.0.0.1:9123/api/sessions"): (200, {"sessions": []}),
            ("POST", "http://127.0.0.1:9123/api/sessions"): (201, {"object": "hermes.session", "session": {"id": "new1"}}),
            ("PATCH", "http://127.0.0.1:9123/api/sessions/new1"): (200, {"ok": True}),
            ("POST", "http://127.0.0.1:9123/api/sessions/new1/chat"): (200, {"message": {"content": [{"type": "text", "text": "hello"}]}}),
        }
        http = PMR.PeerHttp(opener_with(routes, seen))
        self.assertEqual(PMR.deliver(http, TARGET, None, "saad", "hi"), ("new1", "hello"))
        created = [s for s in seen if s[0] == "POST" and s[1].endswith("/api/sessions")][0]
        self.assertEqual(json.loads(created[2]), {"title": "Bot Chat", "source": "bot_peer_dm"})
        hidden = [s for s in seen if s[0] == "PATCH"][0]
        self.assertEqual(json.loads(hidden[2]), {"hidden": True})

    def test_a_failed_chat_raises_with_the_status(self) -> None:
        routes = {
            ("GET", "http://127.0.0.1:9123/api/sessions"): (200, {"sessions": [{"id": "bc", "title": "Bot Chat"}]}),
            ("POST", "http://127.0.0.1:9123/api/sessions/bc/chat"): (503, {"error": "down"}),
        }
        http = PMR.PeerHttp(opener_with(routes, []))
        with self.assertRaises(PMR.DeliveryError) as caught:
            PMR.deliver(http, TARGET, None, "saad", "hi")
        self.assertEqual(str(caught.exception), "chat_503")


class FakeBridge:
    def __init__(self, rows: list[dict]) -> None:
        self.rows = rows
        self.user_id = "worker-user"
        self.patches: list[tuple[list, dict]] = []

    def rest(self, table, *, method="GET", query=None, payload=None, prefer=None):
        assert table == "agent_peer_messages"
        if method == "GET":
            return list(self.rows)
        self.patches.append((query, payload))
        if prefer == "return=representation":
            return [dict(self.rows[0], **payload)] if self.rows else []
        return None


class RelayTests(unittest.TestCase):
    def _runtime(self):
        return SimpleNamespace(runtime_ids=("t" * 36,), targets={"t" * 36: TARGET})

    def test_claims_delivers_and_records_the_reply(self) -> None:
        # No container handle → the HTTP path, /p/<profile> included (a multiplexed gateway).
        remote = SimpleNamespace(runtime_id="t" * 36, base_url="http://127.0.0.1:9123", api_key="key-123", container_ref=None)
        bridge = FakeBridge([{"id": "m1", "target_runtime_id": "t" * 36, "target_profile": "saad", "sender_slug": "librarian", "body": "ping"}])
        routes = {
            ("GET", "http://127.0.0.1:9123/p/saad/api/sessions"): (200, {"sessions": [{"id": "bc", "title": "Bot Chat"}]}),
            ("POST", "http://127.0.0.1:9123/p/saad/api/sessions/bc/chat"): (200, {"message": {"content": "pong"}}),
        }
        clock = lambda: datetime(2026, 9, 4, 12, 0, tzinfo=timezone.utc)  # noqa: E731
        runtime = SimpleNamespace(runtime_ids=("t" * 36,), targets={"t" * 36: remote})
        relay = PMR.PeerMessageRelay(runtime, bridge, http=PMR.PeerHttp(opener_with(routes, [])), clock=clock)
        self.assertTrue(relay.process_one())
        claim_query, claim_payload = bridge.patches[0]
        self.assertIn(("status", "eq.queued"), claim_query)
        self.assertIn(("claimed_by", "is.null"), claim_query)
        self.assertEqual(claim_payload["status"], "running")
        self.assertEqual(claim_payload["lease_expires_at"], "2026-09-04T12:12:00Z")
        _, done = bridge.patches[-1]
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["reply"], "pong")
        self.assertEqual(done["session_id"], "bc")

    def test_a_delivery_failure_is_recorded_not_raised(self) -> None:
        bridge = FakeBridge([{"id": "m2", "target_runtime_id": "t" * 36, "target_profile": None, "sender_slug": "saad", "body": "x"}])
        routes = {("GET", "http://127.0.0.1:9123/api/sessions"): (500, {"error": "boom"})}
        relay = PMR.PeerMessageRelay(self._runtime(), bridge, http=PMR.PeerHttp(opener_with(routes, [])))
        self.assertTrue(relay.process_one())
        _, done = bridge.patches[-1]
        self.assertEqual(done["status"], "failed")
        self.assertIn("session_list_500", done["error_message"])

    def test_an_unknown_target_runtime_fails_fast(self) -> None:
        bridge = FakeBridge([{"id": "m3", "target_runtime_id": "z" * 36, "target_profile": None, "sender_slug": "saad", "body": "x"}])
        relay = PMR.PeerMessageRelay(self._runtime(), bridge, http=PMR.PeerHttp(opener_with({}, [])))
        self.assertTrue(relay.process_one())
        self.assertEqual(bridge.patches[-1][1]["error_message"], "target_runtime_unavailable")

    def test_nothing_queued_means_no_writes(self) -> None:
        bridge = FakeBridge([])
        relay = PMR.PeerMessageRelay(self._runtime(), bridge, http=PMR.PeerHttp(opener_with({}, [])))
        self.assertFalse(relay.process_one())
        self.assertEqual(bridge.patches, [])


if __name__ == "__main__":
    unittest.main()


class LocalDeliveryTests(unittest.TestCase):
    def test_named_profiles_go_through_hermes_chat_inside_the_container(self) -> None:
        calls: list = []

        def runner(argv, **kwargs):
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, 0, "⚠ tirith security scanner enabled but not available\n  I handle market research.  \n", "")

        bridge = FakeBridge([{"id": "m9", "target_runtime_id": "t" * 36, "target_profile": "researcher", "sender_slug": "analyst", "body": "what do you do?"}])
        relay = PMR.PeerMessageRelay(SimpleNamespace(runtime_ids=("t" * 36,), targets={"t" * 36: TARGET}), bridge,
                                     http=PMR.PeerHttp(opener_with({}, [])), runner=runner)
        self.assertTrue(relay.process_one())
        argv, kwargs = calls[0]
        self.assertEqual(argv[:3], ["docker", "exec", "-i"])
        self.assertIn("HERMES_HOME=/opt/data", argv)
        self.assertEqual(argv[argv.index("hermes-x") + 1:], ["hermes", "-p", "researcher", "chat", "--in", "~", "-c", "Bot Chat", "--create-if-missing", "-Q", "--query-file", "-"])
        self.assertTrue(kwargs["input"].startswith("Message from 🤖 analyst (@analyst): what do you do?"))
        self.assertIn("Reply directly in this chat", kwargs["input"])
        self.assertEqual(kwargs["timeout"], PMR.CHAT_TIMEOUT_SECONDS)
        done = bridge.patches[-1][1]
        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(done["reply"], "I handle market research.")
        self.assertEqual(done["session_id"], "local:researcher:Bot Chat")

    def test_a_nonzero_exit_is_a_recorded_failure(self) -> None:
        runner = lambda argv, **kw: subprocess.CompletedProcess(argv, 2, "", "boom")  # noqa: E731
        bridge = FakeBridge([{"id": "m10", "target_runtime_id": "t" * 36, "target_profile": "researcher", "sender_slug": "analyst", "body": "x"}])
        relay = PMR.PeerMessageRelay(SimpleNamespace(runtime_ids=("t" * 36,), targets={"t" * 36: TARGET}), bridge,
                                     http=PMR.PeerHttp(opener_with({}, [])), runner=runner)
        self.assertTrue(relay.process_one())
        self.assertIn("local_chat_exit_2", bridge.patches[-1][1]["error_message"])

    def test_default_profile_still_uses_the_api_server(self) -> None:
        routes = {
            ("GET", "http://127.0.0.1:9123/api/sessions"): (200, {"sessions": [{"id": "bc", "title": "Bot Chat"}]}),
            ("POST", "http://127.0.0.1:9123/api/sessions/bc/chat"): (200, {"message": {"content": "pong"}}),
        }
        never = lambda *a, **k: (_ for _ in ()).throw(AssertionError("docker exec must not run"))  # noqa: E731
        bridge = FakeBridge([{"id": "m11", "target_runtime_id": "t" * 36, "target_profile": "default", "sender_slug": "analyst", "body": "ping"}])
        relay = PMR.PeerMessageRelay(SimpleNamespace(runtime_ids=("t" * 36,), targets={"t" * 36: TARGET}), bridge,
                                     http=PMR.PeerHttp(opener_with(routes, [])), runner=never)
        self.assertTrue(relay.process_one())
        self.assertEqual(bridge.patches[-1][1]["reply"], "pong")
