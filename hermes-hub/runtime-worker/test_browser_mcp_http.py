"""Real FastMCP HTTP dispatch: request identity cannot stick to another call."""
from __future__ import annotations

import json
import base64
import asyncio
import unittest
import importlib.util
try:
    import httpx
except ImportError:
    httpx = None

from browser_context import CONTEXT_HEADER, issue_context_token
from test_agent_registry_mcp import REGISTRY, FakeSession, RUNTIME_ID, SESSION_ID, ACTION_ID

SECRET = "a" * 64
INSTALLATION = "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"


@unittest.skipUnless(httpx is not None and importlib.util.find_spec("mcp"), "Install requirements-browser-tests.txt for real MCP HTTP tests")
class BrowserHttpContextTests(unittest.IsolatedAsyncioTestCase):
    stateless = True
    async def asyncSetUp(self):
        self.assertTrue(hasattr(REGISTRY, "create_registry_app"), "Registry HTTP transport must validate execution contexts")
        self.session = FakeSession({"browser_installation_for_profile": INSTALLATION, "request_browser_session_for_runtime": SESSION_ID})
        self.server = REGISTRY.build_server(REGISTRY.AgentRegistry(self.session, RUNTIME_ID), host="127.0.0.1", port=8791)
        self.app = REGISTRY.create_registry_app(self.server, RUNTIME_ID, key_provider=lambda: SECRET, require_bearer=False, stateless_http=self.stateless, json_response=True)
        self.ready, self.stop = asyncio.Event(), asyncio.Event()
        async def lifespan():
            async with self.app.router.lifespan_context(self.app):
                self.ready.set()
                await self.stop.wait()
        self.lifespan_task = asyncio.create_task(lifespan())
        await self.ready.wait()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://127.0.0.1:8791", headers={"Accept":"application/json, text/event-stream"})
        if not self.stateless:
            response = await self.client.post("/mcp",json={"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"hermes-contract","version":"1"}}})
            self.assertEqual(response.status_code,200,response.text)
            self.client.headers["Mcp-Session-Id"] = response.headers["Mcp-Session-Id"]
            self.client.headers["Mcp-Protocol-Version"] = response.json()["result"]["protocolVersion"]
            await self.client.post("/mcp",json={"jsonrpc":"2.0","method":"notifications/initialized"})

    async def asyncTearDown(self):
        if hasattr(self, "client"):
            await self.client.aclose()
            self.stop.set()
            await self.lifespan_task

    async def call(self, headers):
        return await self.client.post("/mcp", headers={"Accept": "application/json, text/event-stream", **headers}, json={
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
                "name": "browser_request_session", "arguments": {
                    "domain": "example.com", "action": "search", "request_id": "same-id",
                }}})

    async def test_http_uses_verified_profile_and_namespaces_idempotency(self):
        for profile in ("research", "support"):
            response = await self.call({CONTEXT_HEADER: issue_context_token(SECRET, RUNTIME_ID, profile)})
            self.assertEqual(response.status_code, 200, response.text)
            envelope = json.loads(response.json()["result"]["content"][0]["text"])
            self.assertTrue(envelope["ok"], envelope)
        resolutions = [payload["target_profile"] for name, payload in self.session.calls if name == "browser_installation_for_profile"]
        self.assertEqual(resolutions, ["research", "support"])

    async def test_missing_context_and_naked_profile_header_do_not_authorize(self):
        response = await self.call({"X-Agent-Profile": "research"})
        self.assertEqual(response.status_code, 200, response.text)
        envelope = json.loads(response.json()["result"]["content"][0]["text"])
        self.assertEqual(envelope["error"], "missing_agent_context")
        self.assertEqual(self.session.calls, [])

    async def test_invalid_signature_is_rejected_before_tool_dispatch(self):
        response = await self.call({CONTEXT_HEADER: issue_context_token("b" * 64, RUNTIME_ID, "research")})
        self.assertEqual(response.status_code, 401)
        self.assertEqual(self.session.calls, [])

    async def test_screenshot_and_recovery_are_native_image_over_real_http(self):
        encoded=base64.b64encode(b"\xff\xd8\xff"+b"x"*5000).decode()
        scope={"screenshot_scope":"viewport","full_page":False,"requested_full_page":True,"downgrade_reason":"image_size_budget"}
        self.session.responses["browser_action_result_for_profile"]={"id":ACTION_ID,"status":"succeeded","action":"screenshot","result":{"screenshot_base64":encoded,"format":"jpeg","bytes":5003,"page_id":"page-1",**scope}}
        response=await self.client.post("/mcp",headers={CONTEXT_HEADER:issue_context_token(SECRET,RUNTIME_ID,"support")},json={"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_action_result","arguments":{"session_id":SESSION_ID,"action_id":ACTION_ID,"request_id":"same-id"}}})
        self.assertEqual(response.status_code,200,response.text)
        result=response.json()["result"]
        self.assertEqual([item["type"] for item in result["content"]],["text","image"])
        self.assertEqual(result["content"][1]["data"],encoded)
        self.assertNotIn(encoded,result["content"][0]["text"])
        metadata=json.loads(result["content"][0]["text"])["result"]["result"]
        self.assertEqual({key:metadata.get(key) for key in scope},scope)
        self.assertIsNone(result.get("structuredContent"))
        self.assertNotIn("request_browser_action",[name for name,_ in self.session.calls])

    async def test_result_poll_with_same_request_id_reads_current_state(self):
        for status in ("running","succeeded"):
            self.session.responses["browser_action_result_for_profile"]={"id":ACTION_ID,"status":status,"result":{"text":"Received!"}}
            response=await self.client.post("/mcp",headers={CONTEXT_HEADER:issue_context_token(SECRET,RUNTIME_ID,"support")},json={"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_action_result","arguments":{"session_id":SESSION_ID,"action_id":ACTION_ID,"request_id":"same-id"}}})
            self.assertEqual(response.status_code,200,response.text)
            result=json.loads(response.json()["result"]["content"][0]["text"])
            self.assertEqual(result["result"]["status"],status)
        self.assertEqual(len(self.session.calls),2)


class StatefulBrowserHttpContextTests(BrowserHttpContextTests):
    """Reuse one MCP session while changing request identities; none may stick."""
    stateless = False


if __name__ == "__main__":
    unittest.main()
