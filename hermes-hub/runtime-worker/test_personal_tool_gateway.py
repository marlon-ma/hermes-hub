"""The tool gateway's provider-independent half: auth, routing, approvals.

Composio-specific behaviour (digest shape, broker forwarding, policy fallback)
lives in test_personal_tool_gateway_composio.py. What is covered here is what
holds no matter which provider sits behind the gateway: the inbound bearer
gate, the proposal contract, and refusing to start without a usable token.
"""

from __future__ import annotations

import importlib.util
import json
import pathlib
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import timedelta
from http.server import ThreadingHTTPServer


PATH = pathlib.Path(__file__).with_name("personal_tool_gateway.py")
SPEC = importlib.util.spec_from_file_location("personal_tool_gateway_test", PATH)
assert SPEC and SPEC.loader
GATEWAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATEWAY)

ARGV = ["GMAIL", "GMAIL_SEND_EMAIL"]
DIGEST = "a" * 64
SUMMARY = {"to": ["a@b.com"], "subject": "hi"}


class ApprovalLoopTests(unittest.TestCase):
    """The one-tap contract: propose, approve the exact bytes, consume once."""

    def setUp(self) -> None:
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, True)
        self.proposals = root / "proposals"
        original = GATEWAY.PROPOSALS_DIR
        GATEWAY.PROPOSALS_DIR = self.proposals
        self.addCleanup(setattr, GATEWAY, "PROPOSALS_DIR", original)

    def _decide(self, proposal_id: str, status: str) -> None:
        (self.proposals / f"{proposal_id}.decision.json").write_text(
            json.dumps({"status": status, "resolved_at": "2026-08-24T00:00:00Z"})
        )

    def _resolve(self, proposal_id: str | None, *, digest: str = DIGEST) -> None:
        GATEWAY.resolve_approval(
            ARGV, proposal_id, "default", "gmail.send", digest=digest, summary=SUMMARY,
        )

    def _proposal_id(self) -> str:
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            self._resolve(None)
        self.assertEqual(raised.exception.code, "approval_required")
        return raised.exception.extra["proposal_id"]

    def test_first_call_writes_a_proposal_and_returns_its_id(self) -> None:
        proposal_id = self._proposal_id()
        document = json.loads((self.proposals / f"{proposal_id}.json").read_text())
        self.assertEqual(document["digest"], DIGEST)
        self.assertEqual(document["summary"], SUMMARY)
        self.assertEqual(document["action"], "gmail.send")

    def test_proposal_file_is_owner_only(self) -> None:
        proposal_id = self._proposal_id()
        mode = (self.proposals / f"{proposal_id}.json").stat().st_mode & 0o777
        self.assertEqual(mode, 0o600)

    def test_proposal_without_a_decision_is_pending(self) -> None:
        proposal_id = self._proposal_id()
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            self._resolve(proposal_id)
        self.assertEqual(raised.exception.code, "approval_pending")

    def test_denied_decision_is_refused(self) -> None:
        proposal_id = self._proposal_id()
        self._decide(proposal_id, "denied")
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            self._resolve(proposal_id)
        self.assertEqual(raised.exception.code, "approval_denied")

    def test_approved_matching_digest_passes_and_consumes_the_nonce(self) -> None:
        proposal_id = self._proposal_id()
        self._decide(proposal_id, "approved")
        self._resolve(proposal_id)  # returns normally: the call may run
        self.assertFalse((self.proposals / f"{proposal_id}.json").exists())
        self.assertTrue((self.proposals / f"{proposal_id}.consumed.json").exists())
        # Single use: the same approval cannot be spent twice.
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            self._resolve(proposal_id)
        self.assertEqual(raised.exception.code, "approval_pending")

    def test_edited_call_after_approval_is_a_mismatch(self) -> None:
        proposal_id = self._proposal_id()
        self._decide(proposal_id, "approved")
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            self._resolve(proposal_id, digest="b" * 64)
        self.assertEqual(raised.exception.code, "approval_mismatch")

    def test_expired_approval_is_refused(self) -> None:
        proposal_id = self._proposal_id()
        self._decide(proposal_id, "approved")
        path = self.proposals / f"{proposal_id}.json"
        document = json.loads(path.read_text())
        document["expires_at"] = GATEWAY._iso(GATEWAY._utcnow() - timedelta(minutes=1))
        path.write_text(json.dumps(document))
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            self._resolve(proposal_id)
        self.assertEqual(raised.exception.code, "approval_expired")


class ToolGatewayBearerTests(unittest.TestCase):
    """H1: every POST is gated on the per-runtime bearer before any routing."""

    TOKEN = "t" * 48

    @classmethod
    def setUpClass(cls) -> None:
        cls._original_token = GATEWAY.TOOL_GATEWAY_TOKEN
        GATEWAY.TOOL_GATEWAY_TOKEN = cls.TOKEN
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), GATEWAY.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        GATEWAY.TOOL_GATEWAY_TOKEN = cls._original_token

    def _post(self, path: str, payload: dict, token: str | None):
        request = urllib.request.Request(
            f"{self.base}{path}", data=json.dumps(payload).encode(), method="POST",
        )
        request.add_header("Content-Type", "application/json")
        if token is not None:
            request.add_header("Authorization", f"Bearer {token}")
        return urllib.request.urlopen(request, timeout=3)

    def test_missing_bearer_is_rejected(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self._post("/v1/composio/search", {"query": "mail"}, token=None)
        self.assertEqual(raised.exception.code, 401)

    def test_wrong_bearer_is_rejected(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self._post("/v1/composio/search", {"query": "mail"}, token="wrong-token")
        self.assertEqual(raised.exception.code, 401)

    def test_unauthenticated_callers_cannot_probe_routes(self) -> None:
        # Auth runs before routing, so an unknown path answers 401, not 404.
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self._post("/v1/composio/nope", {}, token=None)
        self.assertEqual(raised.exception.code, 401)

    def test_retired_google_route_is_gone(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self._post("/v1/google/execute", {"argv": ["gmail", "search"]}, token=self.TOKEN)
        self.assertEqual(raised.exception.code, 404)

    def test_unknown_composio_endpoint_is_a_404_with_the_bearer(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as raised:
            self._post("/v1/composio/nope", {}, token=self.TOKEN)
        self.assertEqual(raised.exception.code, 404)

    def test_healthz_needs_no_bearer(self) -> None:
        with urllib.request.urlopen(f"{self.base}/healthz", timeout=3) as response:
            self.assertEqual(response.status, 200)
            payload = json.loads(response.read())
        self.assertEqual(payload["status"], "ok")
        self.assertIn("configured", payload)


class ToolGatewayStartupTests(unittest.TestCase):
    """Fail closed: an unset or short token must stop the server from binding."""

    def _main_with_token(self, token: str) -> None:
        original = GATEWAY.TOOL_GATEWAY_TOKEN
        GATEWAY.TOOL_GATEWAY_TOKEN = token
        try:
            with self.assertRaises(RuntimeError):
                GATEWAY.main()
        finally:
            GATEWAY.TOOL_GATEWAY_TOKEN = original

    def test_main_refuses_to_start_without_a_token(self) -> None:
        self._main_with_token("")

    def test_main_refuses_to_start_with_a_short_token(self) -> None:
        self._main_with_token("too-short")


class RetiredSurfaceTests(unittest.TestCase):
    """The gateway executes nothing itself any more; it only forwards.

    These names were the Google/PAT execution path. Asserting their absence
    stops a future edit from quietly reintroducing a second execution route
    that would bypass the Composio broker's policy enforcement.
    """

    def test_no_local_execution_surface_remains(self) -> None:
        for name in (
            "execute", "command_policy", "validate_argv", "validate_read_limits",
            "token_path", "account_status_map", "vendored_upstream_home",
            "python_binary", "split_proposal", "approvable_action",
            "SAFE_COMMANDS", "PROTECTED_COMMANDS", "APPROVABLE_ACTIONS",
        ):
            self.assertFalse(hasattr(GATEWAY, name), f"{name} is back")


if __name__ == "__main__":
    unittest.main()
