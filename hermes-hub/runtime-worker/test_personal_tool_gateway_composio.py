"""Tests for the Composio path of personal_tool_gateway.py — no network.

The broker is faked via the injected opener (`GATEWAY._composio_urlopen`), so
these tests exercise the gateway's real forwarding, approval, and error code
paths against scripted broker responses. The approval matrix reuses the same
proposal-file contract the Google tests pin, with the Composio canonical
digest binding toolkit/tool/version/account/arguments.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import pathlib
import shutil
import tempfile
import unittest
import urllib.error
from unittest import mock


PATH = pathlib.Path(__file__).with_name("personal_tool_gateway.py")
SPEC = importlib.util.spec_from_file_location("personal_tool_gateway_composio_test", PATH)
assert SPEC and SPEC.loader
GATEWAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATEWAY)


BROKER_URL = "http://composio-broker:8793"
RUNTIME_TOKEN = "runtime-token-0123456789abcdef-0123456789abcdef"

POLICY_CATALOG = {
    "catalogVersion": 1,
    "entries": [
        {
            "toolkit": "github",
            "tool": "GITHUB_GET_AN_ISSUE",
            "version": "v1",
            "decision": "read",
            "maxOutputBytes": 65536,
            "argumentRules": {"allow": ["owner", "repo", "issue_number"]},
        },
        {
            "toolkit": "github",
            "tool": "GITHUB_CREATE_AN_ISSUE_COMMENT",
            "version": "v1",
            "decision": "approval",
            "approvalAction": "github.issue_comment.create",
            "maxOutputBytes": 16384,
            "argumentRules": {"allow": ["owner", "repo", "issue_number", "body"]},
            "redactSummaryFields": ["body"],
        },
    ],
}

READ_BODY = {
    "toolkit": "github",
    "tool": "GITHUB_GET_AN_ISSUE",
    "version": "v1",
    "connected_account_id": "ca_alpha",
    "arguments": {"owner": "hawala", "repo": "hermes", "issue_number": 7},
}

WRITE_BODY = {
    "toolkit": "github",
    "tool": "GITHUB_CREATE_AN_ISSUE_COMMENT",
    "version": "v1",
    "connected_account_id": "ca_alpha",
    "arguments": {"owner": "hawala", "repo": "hermes", "issue_number": 7, "body": "SECRET comment body"},
}


class FakeResponse:
    def __init__(self, status: int, payload: object) -> None:
        self.status = status
        self._raw = json.dumps(payload).encode()
        self.read_limits: list[object] = []

    def read(self, amt: int | None = None) -> bytes:
        self.read_limits.append(amt)
        return self._raw if amt is None else self._raw[:amt]

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *_exc: object) -> bool:
        return False


class FakeBroker:
    """The injected opener standing in for the composio-broker container."""

    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []
        self.responses: list[tuple[int, object]] = []
        self.last_response: FakeResponse | None = None

    def script(self, status: int, payload: object) -> None:
        self.responses.append((status, payload))

    def __call__(self, request, timeout=None):
        self.requests.append(
            {
                "url": request.full_url,
                "headers": dict(request.header_items()),
                "body": json.loads(request.data) if request.data else {},
                "timeout": timeout,
            }
        )
        status, payload = self.responses.pop(0) if self.responses else (200, {})
        if status >= 400:
            raise urllib.error.HTTPError(
                request.full_url, status, "error", None, io.BytesIO(json.dumps(payload).encode())
            )
        response = FakeResponse(status, payload)
        self.last_response = response
        return response


class ComposioGatewayTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(self._dir, ignore_errors=True))
        self._original_proposals = GATEWAY.PROPOSALS_DIR
        GATEWAY.PROPOSALS_DIR = self._dir / "proposals"
        self.addCleanup(setattr, GATEWAY, "PROPOSALS_DIR", self._original_proposals)
        self.fake = FakeBroker()
        self._original_opener = GATEWAY._composio_urlopen
        GATEWAY._composio_urlopen = self.fake
        self.addCleanup(setattr, GATEWAY, "_composio_urlopen", self._original_opener)

    def enable(self, *, policy: bool) -> None:
        policy_path = ""
        if policy:
            policy_file = self._dir / "policy-catalog.json"
            policy_file.write_text(json.dumps(POLICY_CATALOG), encoding="utf-8")
            policy_path = str(policy_file)
        patcher = mock.patch.dict(
            os.environ,
            {
                "HERMES_COMPOSIO_BROKER_URL": BROKER_URL,
                "HERMES_COMPOSIO_RUNTIME_TOKEN": RUNTIME_TOKEN,
                "HERMES_COMPOSIO_POLICY_FILE": policy_path,
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def disable(self) -> None:
        patcher = mock.patch.dict(
            os.environ,
            {
                "HERMES_COMPOSIO_BROKER_URL": "",
                "HERMES_COMPOSIO_RUNTIME_TOKEN": "",
                "HERMES_COMPOSIO_POLICY_FILE": "",
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def decide(self, proposal_id: str, status: str) -> None:
        (GATEWAY.PROPOSALS_DIR / f"{proposal_id}.decision.json").write_text(
            json.dumps({"status": status, "resolved_at": "2026-08-24T00:00:00Z"})
        )

    def proposal_files_text(self) -> str:
        if not GATEWAY.PROPOSALS_DIR.is_dir():
            return ""
        return "".join(
            path.read_text(encoding="utf-8")
            for path in sorted(GATEWAY.PROPOSALS_DIR.iterdir())
            if path.is_file()
        )


class DisabledTests(ComposioGatewayTestCase):
    def test_execute_without_env_is_composio_disabled_503(self) -> None:
        self.disable()
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_execute(dict(READ_BODY))
        self.assertEqual(raised.exception.code, "composio_disabled")
        self.assertEqual(raised.exception.status, 503)
        self.assertEqual(self.fake.requests, [])

    def test_search_without_env_is_composio_disabled_503(self) -> None:
        self.disable()
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_broker_request("/v1/search", {})
        self.assertEqual(raised.exception.code, "composio_disabled")
        self.assertEqual(raised.exception.status, 503)


class ForwardingTests(ComposioGatewayTestCase):
    def test_search_forwards_with_bearer_and_returns_payload(self) -> None:
        self.enable(policy=False)
        self.fake.script(200, {"tools": [{"toolkit": "github", "tool": "GITHUB_GET_AN_ISSUE"}]})
        status, payload = GATEWAY.composio_broker_request("/v1/search", {"query": "issue"})
        self.assertEqual(status, 200)
        self.assertEqual(payload["tools"][0]["tool"], "GITHUB_GET_AN_ISSUE")
        sent = self.fake.requests[0]
        self.assertEqual(sent["url"], f"{BROKER_URL}/v1/search")
        self.assertEqual(sent["headers"].get("Authorization"), f"Bearer {RUNTIME_TOKEN}")
        self.assertEqual(sent["body"], {"query": "issue"})
        self.assertEqual(sent["timeout"], GATEWAY.COMPOSIO_BROKER_TIMEOUT)

    def test_accounts_forwards_with_bearer(self) -> None:
        self.enable(policy=False)
        self.fake.script(200, {"accounts": [{"connected_account_id": "ca_alpha", "toolkit": "github"}]})
        status, payload = GATEWAY.composio_broker_request("/v1/accounts", {"toolkit": "github"})
        self.assertEqual(status, 200)
        self.assertEqual(payload["accounts"][0]["connected_account_id"], "ca_alpha")
        self.assertEqual(self.fake.requests[0]["headers"].get("Authorization"), f"Bearer {RUNTIME_TOKEN}")

    def test_execute_read_forwards_and_bounds_the_response_read(self) -> None:
        self.enable(policy=True)
        self.fake.script(200, {"successful": True, "data": {"issue": 7}, "error": None})
        status, payload = GATEWAY.composio_execute(dict(READ_BODY))
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])
        sent = self.fake.requests[0]
        self.assertEqual(sent["url"], f"{BROKER_URL}/v1/execute")
        self.assertNotIn("approval_proposal_id", sent["body"])
        # The gateway never reads an unbounded broker response.
        assert self.fake.last_response is not None
        self.assertEqual(self.fake.last_response.read_limits, [GATEWAY.MAX_OUTPUT_BYTES])

    def test_broker_refusals_pass_through_as_status_and_body(self) -> None:
        self.enable(policy=True)
        self.fake.script(403, {"error": "account_ownership_mismatch"})
        status, payload = GATEWAY.composio_execute(dict(READ_BODY))
        self.assertEqual(status, 403)
        self.assertEqual(payload, {"error": "account_ownership_mismatch"})

    def test_unreachable_broker_maps_to_composio_unavailable(self) -> None:
        self.enable(policy=False)

        def refuse(request, timeout=None):
            raise urllib.error.URLError(OSError("connection refused"))

        GATEWAY._composio_urlopen = refuse
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_broker_request("/v1/search", {})
        self.assertEqual(raised.exception.code, "composio_unavailable")
        self.assertEqual(raised.exception.status, 502)

    def test_broker_timeout_maps_to_composio_timeout(self) -> None:
        self.enable(policy=False)

        def stall(request, timeout=None):
            raise TimeoutError("timed out")

        GATEWAY._composio_urlopen = stall
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_broker_request("/v1/search", {})
        self.assertEqual(raised.exception.code, "composio_timeout")
        self.assertEqual(raised.exception.status, 504)


class PreviewSummaryTests(unittest.TestCase):
    def test_many_unicode_arguments_fit_database_byte_limit_and_expose_omissions(self) -> None:
        arguments = {f"field_{index:02}": "字😀" * 150 for index in range(50)}
        arguments["z" * 201] = "Long keys cannot become invalid database previews"
        summary = GATEWAY.build_composio_summary("github", "GITHUB_CREATE_AN_ISSUE_COMMENT", "v1", "ca_alpha", arguments, None)
        # PostgreSQL jsonb::text uses spaces after commas and colons, and emits
        # UTF-8 characters rather than Python's optional ASCII escape format.
        self.assertLessEqual(len(json.dumps(summary, ensure_ascii=False).encode("utf-8")), 4096)
        self.assertTrue(summary["preview_truncated"])
        self.assertEqual(summary["omitted_argument_count"], len(arguments) - len(summary["arguments"]))
        self.assertTrue(all(len(key) <= 200 and len(value) <= 200 for key, value in summary["arguments"].items()))
        changed = {**arguments, "field_49": "Changed beyond the visible preview"}
        self.assertNotEqual(
            GATEWAY.compute_composio_digest("github", "GITHUB_CREATE_AN_ISSUE_COMMENT", "v1", "ca_alpha", arguments),
            GATEWAY.compute_composio_digest("github", "GITHUB_CREATE_AN_ISSUE_COMMENT", "v1", "ca_alpha", changed),
        )

    def test_value_truncation_is_explicit_and_small_previews_stay_complete(self) -> None:
        summary = GATEWAY.build_composio_summary("asana", "ASANA_CREATE_TASK", "v1", "ca_alpha", {"name": "x" * 300}, None)
        self.assertTrue(summary["preview_truncated"])
        self.assertTrue(summary["arguments"]["name"].endswith("…"))
        self.assertNotIn("omitted_argument_count", summary)
        complete = GATEWAY.build_composio_summary("asana", "ASANA_CREATE_TASK", "v1", "ca_alpha", {"name": "Small task"}, None)
        self.assertNotIn("preview_truncated", complete)
        self.assertEqual(complete["arguments"], {"name": "Small task"})


class ApprovalMatrixTests(ComposioGatewayTestCase):
    """The one-tap approval contract for approval-class Composio tools."""

    def digest(self, body: dict) -> str:
        return GATEWAY.compute_composio_digest(
            body["toolkit"], body["tool"], body["version"],
            body["connected_account_id"], body["arguments"],
        )

    def propose(self) -> str:
        """First call without a proposal: must 409 with a proposal id."""
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_execute(dict(WRITE_BODY))
        self.assertEqual(raised.exception.code, "approval_required")
        self.assertEqual(raised.exception.status, 409)
        return raised.exception.extra["proposal_id"]

    def test_no_proposal_writes_proposal_with_action_and_digest(self) -> None:
        self.enable(policy=True)
        proposal_id = self.propose()
        # The broker is never called for a locally classified approval tool.
        self.assertEqual(self.fake.requests, [])
        document = GATEWAY.load_proposal(proposal_id)
        self.assertEqual(document["action"], "github.issue_comment.create")
        self.assertEqual(document["digest"], self.digest(WRITE_BODY))
        self.assertEqual(document["account_id"], "ca_alpha")
        summary = document["summary"]
        self.assertEqual(summary["toolkit"], "github")
        self.assertEqual(summary["tool"], "GITHUB_CREATE_AN_ISSUE_COMMENT")
        self.assertEqual(summary["connected_account_id"], "ca_alpha")
        # redactSummaryFields: the body never lands in the proposal file.
        self.assertEqual(summary["arguments"]["body"], "[redacted]")
        self.assertNotIn("SECRET comment body", self.proposal_files_text())

    def test_decision_arriving_during_execution_never_sends_original(self):
        self.enable(policy=True)
        ref = self.propose()
        approved = {"status": "approved", "email_edit": {"body": "Owner replacement"}}
        with mock.patch.object(GATEWAY, "read_decision", side_effect=[None, approved]) as read:
            with self.assertRaises(GATEWAY.GatewayError) as pending:
                GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": ref})
            self.assertEqual(pending.exception.code, "approval_pending")
            self.assertEqual(read.call_count, 1)
        self.assertEqual(self.fake.requests, [])
        self.assertIsNotNone(GATEWAY.load_proposal(ref))

    def test_reply_edit_preserves_thread_and_rejects_non_email_or_extra_fields(self):
        edit = {"to": ["new@example.test"], "cc": [], "bcc": [], "subject": "Ignored for replies", "body": "Exact reply"}
        original = {"thread_id": "original-thread", "message_body": "Original", "is_html": True}
        updated = GATEWAY.apply_email_edit("gmail", "GMAIL_REPLY_TO_THREAD", original, edit)
        self.assertEqual(updated["thread_id"], "original-thread")
        self.assertEqual(updated["message_body"], "Exact reply")
        self.assertNotIn("subject", updated)
        self.assertFalse(updated["is_html"])
        self.assertEqual(original["message_body"], "Original")
        for toolkit, tool, value in [("github", "GITHUB_CREATE_AN_ISSUE_COMMENT", edit), ("gmail", "GMAIL_SEND_EMAIL", {**edit, "thread_id": "other"}), ("gmail", "GMAIL_SEND_EMAIL", {**edit, "to": []})]:
            with self.assertRaises(GATEWAY.GatewayError):
                GATEWAY.apply_email_edit(toolkit, tool, original, value)

    def test_email_user_edit_overrides_original_only_after_exact_approval(self):
        self.enable(policy=False)
        body = {"toolkit": "gmail", "tool": "GMAIL_SEND_EMAIL", "version": "v1", "connected_account_id": "ca_alpha", "arguments": {"recipient_email": "old@example.test", "body": "Original", "subject": "Old", "is_html": False}}
        self.fake.script(403, {"error": "approval_required"})
        with self.assertRaises(GATEWAY.GatewayError) as pending:
            GATEWAY.composio_execute(body)
        ref = pending.exception.extra["proposal_id"]
        edit = {"to": ["new@example.test", "second@example.test"], "cc": [], "bcc": [], "subject": "New", "body": "Exact user text\n谢谢"}
        (GATEWAY.PROPOSALS_DIR / f"{ref}.decision.json").write_text(json.dumps({"status": "approved", "email_edit": edit}))
        self.fake.script(200, {"successful": True})
        GATEWAY.composio_execute({**body, "proposal_id": ref})
        args = self.fake.requests[-1]["body"]["arguments"]
        self.assertEqual(args["body"], edit["body"])
        self.assertEqual(args["recipient_email"], edit["to"][0])
        self.assertEqual(args["extra_recipients"], edit["to"][1:])
        self.assertEqual(args["subject"], "New")
        with self.assertRaises(GATEWAY.GatewayError):
            GATEWAY.composio_execute({**body, "proposal_id": ref})
        self.assertEqual(len(self.fake.requests), 2)

    def test_pending_and_denied(self) -> None:
        self.enable(policy=True)
        proposal_id = self.propose()
        with self.assertRaises(GATEWAY.GatewayError) as pending:
            GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": proposal_id})
        self.assertEqual(pending.exception.code, "approval_pending")
        self.decide(proposal_id, "denied")
        with self.assertRaises(GATEWAY.GatewayError) as denied:
            GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": proposal_id})
        self.assertEqual(denied.exception.code, "approval_denied")
        self.assertEqual(self.fake.requests, [])

    def test_approved_forwards_with_proposal_id_and_consumes_once(self) -> None:
        self.enable(policy=True)
        proposal_id = self.propose()
        self.decide(proposal_id, "approved")
        self.fake.script(200, {"successful": True, "data": {"id": 1}, "error": None})
        status, payload = GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": proposal_id})
        self.assertEqual(status, 200)
        self.assertTrue(payload["successful"])
        sent = self.fake.requests[0]
        self.assertEqual(sent["body"]["approval_proposal_id"], proposal_id)
        self.assertEqual(sent["body"]["arguments"], WRITE_BODY["arguments"])
        # Single use: the nonce was consumed before execution.
        self.assertFalse((GATEWAY.PROPOSALS_DIR / f"{proposal_id}.json").exists())
        self.assertTrue((GATEWAY.PROPOSALS_DIR / f"{proposal_id}.consumed.json").exists())
        # A replay finds no proposal — refused, and the broker is not called again.
        with self.assertRaises(GATEWAY.GatewayError) as replay:
            GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": proposal_id})
        self.assertEqual(replay.exception.code, "approval_pending")
        self.assertEqual(len(self.fake.requests), 1)

    def test_mutated_arguments_after_approval_are_a_mismatch(self) -> None:
        self.enable(policy=True)
        proposal_id = self.propose()
        self.decide(proposal_id, "approved")
        tampered = {
            **WRITE_BODY,
            "arguments": {**WRITE_BODY["arguments"], "body": "SILENTLY CHANGED"},
            "proposal_id": proposal_id,
        }
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_execute(tampered)
        self.assertEqual(raised.exception.code, "approval_mismatch")
        # A rejected mismatch must NOT consume the proposal or reach the broker.
        self.assertTrue((GATEWAY.PROPOSALS_DIR / f"{proposal_id}.json").exists())
        self.assertEqual(self.fake.requests, [])

    def test_expired_approval_is_refused(self) -> None:
        self.enable(policy=True)
        GATEWAY.PROPOSALS_DIR.mkdir(parents=True, exist_ok=True)
        proposal_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        document = {
            "id": proposal_id,
            "argv": ["composio", "github", "GITHUB_CREATE_AN_ISSUE_COMMENT", "v1"],
            "account_id": "ca_alpha",
            "digest": self.digest(WRITE_BODY),
            "action": "github.issue_comment.create",
            "summary": {},
            "created_at": "2026-08-06T00:00:00Z",
            "expires_at": "2026-08-06T00:30:00Z",
        }
        (GATEWAY.PROPOSALS_DIR / f"{proposal_id}.json").write_text(json.dumps(document))
        self.decide(proposal_id, "approved")
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": proposal_id})
        self.assertEqual(raised.exception.code, "approval_expired")
        self.assertEqual(self.fake.requests, [])

    def test_broker_403_without_policy_file_becomes_the_409_contract(self) -> None:
        # No policy file mounted: the broker is the authority. Its
        # approval_required refusal is turned into a proposal + 409.
        self.enable(policy=False)
        self.fake.script(403, {"error": "approval_required"})
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_execute(dict(WRITE_BODY))
        self.assertEqual(raised.exception.code, "approval_required")
        self.assertEqual(raised.exception.status, 409)
        proposal_id = raised.exception.extra["proposal_id"]
        document = GATEWAY.load_proposal(proposal_id)
        # Fallback action name — the Hub renders it with the generic preview.
        self.assertEqual(document["action"], "composio.github.github_create_an_issue_comment")
        self.assertEqual(document["digest"], self.digest(WRITE_BODY))

    def test_runtime_token_never_in_responses_or_proposal_files(self) -> None:
        self.enable(policy=True)
        with self.assertRaises(GATEWAY.GatewayError) as raised:
            GATEWAY.composio_execute(dict(WRITE_BODY))
        proposal_id = raised.exception.extra["proposal_id"]
        error_body = json.dumps({"error": raised.exception.code, **raised.exception.extra})
        self.assertNotIn(RUNTIME_TOKEN, error_body)
        self.decide(proposal_id, "approved")
        self.fake.script(200, {"successful": True, "data": {"ok": 1}, "error": None})
        _status, payload = GATEWAY.composio_execute({**WRITE_BODY, "proposal_id": proposal_id})
        self.assertNotIn(RUNTIME_TOKEN, json.dumps(payload))
        self.assertNotIn(RUNTIME_TOKEN, self.proposal_files_text())


class HttpSurfaceTests(ComposioGatewayTestCase):
    """The endpoint routing as wired, against a real HTTP server."""

    def http(self, path: str, body: dict, *, send_token: bool = True) -> tuple[int, dict]:
        import threading
        import urllib.request as _request

        # The gateway now requires the inbound per-runtime bearer on every POST,
        # composio endpoints included (H1). The Agent-side app_tools CLI sends it;
        # mirror that here so these surface tests exercise the real routing rather
        # than bouncing off the 401. send_token=False checks the gate itself.
        token = "composio-http-surface-token-at-least-32-bytes"
        original_token = GATEWAY.TOOL_GATEWAY_TOKEN
        GATEWAY.TOOL_GATEWAY_TOKEN = token
        headers = {"Content-Type": "application/json"}
        if send_token:
            headers["Authorization"] = f"Bearer {token}"

        server = GATEWAY.ThreadingHTTPServer(("127.0.0.1", 0), GATEWAY.Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            request = _request.Request(
                f"http://127.0.0.1:{port}{path}",
                data=json.dumps(body).encode(),
                headers=headers,
                method="POST",
            )
            try:
                with _request.urlopen(request, timeout=10) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as error:
                with error:
                    raw = error.read()
                return error.code, json.loads(raw) if raw else {}
        finally:
            server.shutdown()
            server.server_close()
            GATEWAY.TOOL_GATEWAY_TOKEN = original_token

    def test_disabled_endpoint_returns_503_composio_disabled(self) -> None:
        self.disable()
        status, payload = self.http("/v1/composio/search", {})
        self.assertEqual(status, 503)
        self.assertEqual(payload["error"], "composio_disabled")

    def test_search_endpoint_forwards_and_unknown_endpoint_404s(self) -> None:
        self.enable(policy=False)
        self.fake.script(200, {"tools": []})
        status, payload = self.http("/v1/composio/search", {"query": "x"})
        self.assertEqual((status, payload), (200, {"tools": []}))
        status, payload = self.http("/v1/composio/proxy", {})
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"], "not_found")

    def test_execute_endpoint_never_echoes_the_runtime_token(self) -> None:
        self.enable(policy=True)
        self.fake.script(200, {"successful": True, "data": {"issue": 7}, "error": None})
        status, payload = self.http("/v1/composio/execute", dict(READ_BODY))
        self.assertEqual(status, 200)
        self.assertNotIn(RUNTIME_TOKEN, json.dumps(payload))

    def test_composio_endpoint_requires_the_inbound_bearer(self) -> None:
        """H1: composio execute must not bypass the gateway's inbound bearer."""
        self.enable(policy=True)
        self.fake.script(200, {"successful": True, "data": {}, "error": None})
        status, payload = self.http("/v1/composio/execute", dict(READ_BODY), send_token=False)
        self.assertEqual(status, 401)
        self.assertEqual(payload.get("error"), "unauthorized")


if __name__ == "__main__":
    unittest.main()
