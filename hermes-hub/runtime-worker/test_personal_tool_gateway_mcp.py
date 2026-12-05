"""Tests for the MCP surface of personal_tool_gateway.py — no network.

The gateway now offers the four connected-app operations as a Streamable HTTP
MCP server (`/mcp`), so the upstream agent discovers them as native tools via
config.yaml `mcp_servers.apps` instead of a CLI it has to be told about. These
tests pin the JSON-RPC contract, the tool → gateway-operation mapping, and the
rule that approvals are a normal tool outcome (status) rather than an error.
The broker is faked via the injected opener, as in the Composio tests.
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import pathlib
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock


PATH = pathlib.Path(__file__).with_name("personal_tool_gateway.py")
SPEC = importlib.util.spec_from_file_location("personal_tool_gateway_mcp_test", PATH)
assert SPEC and SPEC.loader
GATEWAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATEWAY)

BROKER_URL = "http://composio-broker:8793"
RUNTIME_TOKEN = "runtime-token-0123456789abcdef-0123456789abcdef"
GATEWAY_TOKEN = "gateway-token-0123456789abcdef-0123456789abcdef"

POLICY_CATALOG = {
    "catalogVersion": 1,
    "entries": [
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


class FakeResponse:
    def __init__(self, status: int, payload: object) -> None:
        self.status = status
        self._raw = json.dumps(payload).encode()

    def read(self, amt: int | None = None) -> bytes:
        return self._raw if amt is None else self._raw[:amt]

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *_exc: object) -> bool:
        return False


class FakeBroker:
    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []
        self.responses: list[tuple[int, object]] = []

    def script(self, status: int, payload: object) -> None:
        self.responses.append((status, payload))

    def __call__(self, request, timeout=None):
        self.requests.append({
            "url": request.full_url,
            "headers": dict(request.header_items()),
            "body": json.loads(request.data) if request.data else {},
        })
        status, payload = self.responses.pop(0) if self.responses else (200, {})
        if status >= 400:
            raise urllib.error.HTTPError(request.full_url, status, "error", None, io.BytesIO(json.dumps(payload).encode()))
        return FakeResponse(status, payload)


def rpc(method: str, params: dict | None = None, request_id: object = 1) -> dict:
    message: dict = {"jsonrpc": "2.0", "method": method}
    if request_id is not None:
        message["id"] = request_id
    if params is not None:
        message["params"] = params
    return message


class McpDispatchTests(unittest.TestCase):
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
        policy_file = self._dir / "policy-catalog.json"
        policy_file.write_text(json.dumps(POLICY_CATALOG), encoding="utf-8")
        patcher = mock.patch.dict(os.environ, {
            "HERMES_COMPOSIO_BROKER_URL": BROKER_URL,
            "HERMES_COMPOSIO_RUNTIME_TOKEN": RUNTIME_TOKEN,
            "HERMES_COMPOSIO_POLICY_FILE": str(policy_file),
        })
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_initialize_negotiates_a_supported_version_and_advertises_tools(self) -> None:
        response = GATEWAY.mcp_dispatch(rpc("initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "hermes", "version": "x"},
        }))
        assert response is not None
        self.assertEqual(response["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(response["result"]["capabilities"], {"tools": {"listChanged": False}})
        self.assertIn("search → schema → accounts → execute", response["result"]["instructions"])
        unknown = GATEWAY.mcp_dispatch(rpc("initialize", {"protocolVersion": "1999-01-01"}))
        assert unknown is not None
        self.assertEqual(unknown["result"]["protocolVersion"], GATEWAY.MCP_DEFAULT_PROTOCOL_VERSION)

    def test_notifications_get_no_response_and_unknown_methods_are_32601(self) -> None:
        self.assertIsNone(GATEWAY.mcp_dispatch(rpc("notifications/initialized", request_id=None)))
        self.assertIsNone(GATEWAY.mcp_dispatch(rpc("tools/list", request_id=None)))
        response = GATEWAY.mcp_dispatch(rpc("resources/list"))
        assert response is not None
        self.assertEqual(response["error"]["code"], -32601)
        self.assertEqual(GATEWAY.mcp_dispatch(rpc("ping"))["result"], {})  # type: ignore[index]
        bad = GATEWAY.mcp_dispatch({"jsonrpc": "1.0", "id": 4})
        assert bad is not None
        self.assertEqual(bad["error"]["code"], -32600)

    def test_tools_list_is_the_four_operations_with_json_schemas(self) -> None:
        response = GATEWAY.mcp_dispatch(rpc("tools/list"))
        assert response is not None
        tools = response["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], ["search", "schema", "accounts", "execute"])
        for tool in tools:
            self.assertEqual(tool["inputSchema"]["type"], "object")
            self.assertIn("description", tool)
        execute = next(tool for tool in tools if tool["name"] == "execute")
        self.assertEqual(
            execute["inputSchema"]["required"], ["toolkit", "tool", "version", "connected_account_id"],
        )
        self.assertIn("approval_proposal_id", execute["inputSchema"]["properties"])
        self.assertTrue(next(tool for tool in tools if tool["name"] == "search")["annotations"]["readOnlyHint"])

    def test_search_and_accounts_forward_to_the_broker_with_the_runtime_bearer(self) -> None:
        self.fake.script(200, {"tools": [{"toolkit": "gmail", "tool": "GMAIL_FETCH_EMAILS", "decision": "read"}]})
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "search", "arguments": {"query": "read my unread email"}}))
        assert response is not None
        result = response["result"]
        self.assertNotIn("isError", result)
        self.assertEqual(result["structuredContent"]["tools"][0]["tool"], "GMAIL_FETCH_EMAILS")
        self.assertEqual(json.loads(result["content"][0]["text"])["tools"][0]["toolkit"], "gmail")
        sent = self.fake.requests[0]
        self.assertEqual(sent["url"], f"{BROKER_URL}/v1/search")
        self.assertEqual(sent["body"], {"query": "read my unread email"})
        self.assertEqual(sent["headers"].get("Authorization"), f"Bearer {RUNTIME_TOKEN}")

        self.fake.script(200, {"accounts": [{"connected_account_id": "ca_alpha", "toolkit": "gmail"}]})
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "accounts", "arguments": {"toolkit": "gmail"}}))
        assert response is not None
        self.assertEqual(self.fake.requests[1]["body"], {"toolkit": "gmail"})
        self.assertEqual(response["result"]["structuredContent"]["accounts"][0]["connected_account_id"], "ca_alpha")

    def test_schema_requires_all_three_fields(self) -> None:
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "schema", "arguments": {"toolkit": "github"}}))
        assert response is not None
        self.assertTrue(response["result"]["isError"])
        self.assertEqual(json.loads(response["result"]["content"][0]["text"])["error"], "invalid_request")
        self.assertEqual(self.fake.requests, [])

    def test_execute_of_an_approval_tool_returns_status_not_error_and_writes_a_proposal(self) -> None:
        arguments = {
            "toolkit": "github", "tool": "GITHUB_CREATE_AN_ISSUE_COMMENT", "version": "v1",
            "connected_account_id": "ca_alpha",
            "arguments": {"owner": "hawala", "repo": "hermes", "issue_number": 7, "body": "SECRET comment body"},
        }
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "execute", "arguments": arguments}))
        assert response is not None
        result = response["result"]
        self.assertNotIn("isError", result)
        outcome = result["structuredContent"]
        self.assertEqual(outcome["status"], "approval_required")
        self.assertIn("approval_proposal_id=", outcome["next_step"])
        proposal_id = outcome["proposal_id"]
        # No broker call was spent: the policy file classified it locally.
        self.assertEqual(self.fake.requests, [])
        proposal = json.loads((GATEWAY.PROPOSALS_DIR / f"{proposal_id}.json").read_text())
        self.assertEqual(proposal["action"], "github.issue_comment.create")
        self.assertEqual(proposal["summary"]["arguments"]["body"], "[redacted]")

        # Still pending → status, still no broker traffic.
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {
            "name": "execute", "arguments": {**arguments, "approval_proposal_id": proposal_id},
        }))
        assert response is not None
        self.assertEqual(response["result"]["structuredContent"]["status"], "approval_pending")
        self.assertEqual(self.fake.requests, [])

        # Approved → identical call executes once, with the proposal id forwarded.
        (GATEWAY.PROPOSALS_DIR / f"{proposal_id}.decision.json").write_text(json.dumps({"status": "approved"}))
        self.fake.script(200, {"successful": True, "data": {"id": 42}, "error": None})
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {
            "name": "execute", "arguments": {**arguments, "approval_proposal_id": proposal_id},
        }))
        assert response is not None
        self.assertTrue(response["result"]["structuredContent"]["successful"])
        self.assertEqual(self.fake.requests[0]["body"]["approval_proposal_id"], proposal_id)
        self.assertTrue((GATEWAY.PROPOSALS_DIR / f"{proposal_id}.consumed.json").is_file())

        # A consumed proposal cannot be replayed: same status contract as the
        # CLI's exit 3 ("already used, ask again"), not a protocol error.
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {
            "name": "execute", "arguments": {**arguments, "approval_proposal_id": proposal_id},
        }))
        assert response is not None
        self.assertEqual(response["result"]["structuredContent"]["status"], "approval_pending")

        # Changing an argument after approval is refused: the digest the owner
        # approved no longer matches, and that is a terminal tool error.
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "execute", "arguments": arguments}))
        assert response is not None
        second_id = response["result"]["structuredContent"]["proposal_id"]
        (GATEWAY.PROPOSALS_DIR / f"{second_id}.decision.json").write_text(json.dumps({"status": "approved"}))
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {
            "name": "execute",
            "arguments": {**arguments, "arguments": {**arguments["arguments"], "body": "edited"}, "approval_proposal_id": second_id},
        }))
        assert response is not None
        self.assertTrue(response["result"]["isError"])
        self.assertEqual(json.loads(response["result"]["content"][0]["text"])["error"], "approval_mismatch")
        self.assertEqual(len(self.fake.requests), 1)

    def test_broker_refusals_and_disabled_runtime_are_tool_errors(self) -> None:
        self.fake.script(403, {"error": "blocked", "message": "Tool is blocked."})
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "execute", "arguments": {
            "toolkit": "github", "tool": "GITHUB_DELETE", "version": "v1", "connected_account_id": "ca_alpha", "arguments": {},
        }}))
        assert response is not None
        self.assertTrue(response["result"]["isError"])
        self.assertEqual(response["result"]["structuredContent"] if "structuredContent" in response["result"] else None, None)
        self.assertEqual(json.loads(response["result"]["content"][0]["text"])["error"], "blocked")

        with mock.patch.dict(os.environ, {"HERMES_COMPOSIO_BROKER_URL": "", "HERMES_COMPOSIO_RUNTIME_TOKEN": ""}):
            response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "search", "arguments": {}}))
        assert response is not None
        self.assertTrue(response["result"]["isError"])
        self.assertEqual(json.loads(response["result"]["content"][0]["text"])["error"], "composio_disabled")

    def test_unknown_tool_and_bad_arguments_are_invalid_params(self) -> None:
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "delete_everything", "arguments": {}}))
        assert response is not None
        self.assertEqual(response["error"]["code"], -32602)
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "search", "arguments": {"query": "x" * 600}}))
        assert response is not None
        self.assertEqual(response["error"]["code"], -32602)
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "search", "arguments": "nope"}))
        assert response is not None
        self.assertEqual(response["error"]["code"], -32602)

    def test_large_results_are_bounded_before_reaching_context(self) -> None:
        self.fake.script(200, {"data": "x" * (GATEWAY.MCP_RESULT_LIMIT_CHARS + 10)})
        response = GATEWAY.mcp_dispatch(rpc("tools/call", {"name": "search", "arguments": {}}))
        assert response is not None
        text = json.loads(response["result"]["content"][0]["text"])
        self.assertTrue(text["truncated"])


class McpHttpTests(unittest.TestCase):
    """The transport shape the upstream client's preflight and SDK rely on."""

    def setUp(self) -> None:
        self.fake = FakeBroker()
        self._original_opener = GATEWAY._composio_urlopen
        GATEWAY._composio_urlopen = self.fake
        self.addCleanup(setattr, GATEWAY, "_composio_urlopen", self._original_opener)
        self._original_token = GATEWAY.TOOL_GATEWAY_TOKEN
        GATEWAY.TOOL_GATEWAY_TOKEN = GATEWAY_TOKEN
        self.addCleanup(setattr, GATEWAY, "TOOL_GATEWAY_TOKEN", self._original_token)
        patcher = mock.patch.dict(os.environ, {
            "HERMES_COMPOSIO_BROKER_URL": BROKER_URL,
            "HERMES_COMPOSIO_RUNTIME_TOKEN": RUNTIME_TOKEN,
            "HERMES_COMPOSIO_POLICY_FILE": "",
        })
        patcher.start()
        self.addCleanup(patcher.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), GATEWAY.Handler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)

    def call(self, method: str, path: str, body: object | None = None, *, token: str | None = GATEWAY_TOKEN):
        headers = {"Accept": "application/json, text/event-stream"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(f"{self.base}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, dict(response.headers), response.read()
        except urllib.error.HTTPError as error:
            return error.code, dict(error.headers), error.read()

    def test_head_and_get_answer_405_with_a_json_content_type(self) -> None:
        for method in ("HEAD", "GET"):
            status, headers, _body = self.call(method, "/mcp", token=None)
            self.assertEqual(status, 405, method)
            self.assertEqual(headers.get("Allow"), "POST")
            self.assertEqual(headers.get("Content-Type"), "application/json")

    def test_post_requires_the_gateway_bearer(self) -> None:
        status, _headers, body = self.call("POST", "/mcp", rpc("ping"), token=None)
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(body)["error"], "unauthorized")
        status, _headers, body = self.call("POST", "/mcp", rpc("ping"), token="wrong-" + GATEWAY_TOKEN)
        self.assertEqual(status, 401)

    def test_post_handshake_round_trip(self) -> None:
        status, headers, body = self.call("POST", "/mcp", rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}))
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Content-Type"), "application/json")
        self.assertEqual(json.loads(body)["result"]["serverInfo"]["name"], "hermes-connected-apps")
        status, _headers, body = self.call("POST", "/mcp", rpc("notifications/initialized", request_id=None))
        self.assertEqual(status, 202)
        self.assertEqual(body, b"")
        self.fake.script(200, {"tools": []})
        status, _headers, body = self.call("POST", "/mcp", [rpc("ping", request_id=7), rpc("tools/call", {"name": "search", "arguments": {}}, request_id=8)])
        self.assertEqual(status, 200)
        responses = json.loads(body)
        self.assertEqual([item["id"] for item in responses], [7, 8])
        status, _headers, body = self.call("POST", "/mcp", None)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"]["code"], -32700)

    def test_healthz_advertises_the_mcp_path(self) -> None:
        status, _headers, body = self.call("GET", "/healthz", token=None)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["mcp"], "/mcp")


if __name__ == "__main__":
    unittest.main()
