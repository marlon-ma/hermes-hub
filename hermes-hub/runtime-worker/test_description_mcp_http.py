"""Description tools through the actual MCP HTTP dispatcher, with fake DB I/O."""
from __future__ import annotations

import asyncio
import importlib.util
import json
import unittest

try:
    import httpx
except ImportError:
    httpx = None

from test_agent_registry_mcp import REGISTRY, RUNTIME_ID, make_registry


@unittest.skipUnless(httpx is not None and importlib.util.find_spec("mcp"), "Install requirements-browser-tests.txt for MCP HTTP tests")
class DescriptionMcpHttpTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        registry, self.db = make_registry()
        server = REGISTRY.build_server(registry, host="127.0.0.1", port=8791)
        self.app = REGISTRY.create_registry_app(server, RUNTIME_ID,
            key_provider=lambda: "a" * 64, require_bearer=False,
            stateless_http=True, json_response=True)
        self.ready, self.stop = asyncio.Event(), asyncio.Event()
        async def lifespan():
            async with self.app.router.lifespan_context(self.app):
                self.ready.set()
                await self.stop.wait()
        self.task = asyncio.create_task(lifespan())
        await self.ready.wait()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),
            base_url="http://127.0.0.1:8791",
            headers={"Accept": "application/json, text/event-stream"})

    async def asyncTearDown(self):
        await self.client.aclose()
        self.stop.set()
        await self.task

    async def rpc(self, method, params):
        response = await self.client.post("/mcp", json={
            "jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn("error", response.json(), response.text)
        return response.json()["result"]

    async def call(self, name, arguments):
        result = await self.rpc("tools/call", {"name": name, "arguments": arguments})
        self.assertFalse(result.get("isError"), result)
        return json.loads(result["content"][0]["text"])

    async def test_tools_are_discoverable_without_caller_selected_runtime(self):
        tools = {tool["name"]: tool for tool in (await self.rpc("tools/list", {}))["tools"]}
        for name in ("update_agent_description", "list_routines", "update_routine_description"):
            self.assertIn(name, tools)
            self.assertNotIn("target_runtime_id", tools[name]["inputSchema"]["properties"])
        self.assertIn("update_agent_description", tools["update_agent"]["description"])

    async def test_metadata_idempotency_is_scoped_to_tool_object_and_value(self):
        agent_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        for name, rpc, key, identity, text in [
            ("update_agent_description", "set_runtime_agent_description", "agent_id", agent_id, "First"),
            ("update_routine_description", "set_runtime_routine_description", "routine_id", "digest", "First"),
            ("update_routine_description", "set_runtime_routine_description", "routine_id", "other", "First"),
            ("update_routine_description", "set_runtime_routine_description", "routine_id", "other", "Second"),
        ]:
            self.db.responses[rpc] = {key: identity, "description": text}
            arguments = {key: identity, "description": text, "request_id": "same-key"}
            first = await self.call(name, arguments)
            self.assertTrue(first["ok"], first)
            self.assertEqual(first["result"]["description"], text)
            self.assertEqual(await self.call(name, arguments), first)
        self.assertEqual(len(self.db.calls), 4)
        self.assertTrue(all(payload["target_runtime_id"] == RUNTIME_ID for _, payload in self.db.calls))
        self.assertNotIn("register_runtime_agent_definition", [name for name, _ in self.db.calls])

    async def test_repeated_list_request_id_observes_chat_or_page_edits(self):
        for tool, rpc, key in [("list_agents", "list_runtime_agent_definitions", "agent_id"),
                               ("list_routines", "list_runtime_routines", "routine_id")]:
            for description in ("Before", "After"):
                self.db.responses[rpc] = [{key: "digest", "description": description}]
                result = await self.call(tool, {"request_id": "repeat-read"})
                self.assertTrue(result["ok"], result)
                self.assertEqual(result["result"][0]["description"], description)
        self.assertEqual(len(self.db.calls), 4)


if __name__ == "__main__":
    unittest.main()
