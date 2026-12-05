"""Exercise browser identity through one pooled MCP connection, without a model.

The registry and MCP HTTP transport are real; only the Supabase RPCs are fake.
Run with the patched pinned upstream on PYTHONPATH and its MCP 2.0 environment.
"""
import asyncio
import json
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    from tools import mcp_tool
except ImportError as error:
    raise unittest.SkipTest("Pinned Hermes upstream is not installed") from error

import uvicorn
from hermes_constants import set_hermes_home_override, reset_hermes_home_override
from browser_context import CONTEXT_HEADER, issue_context_token
from test_agent_registry_mcp import REGISTRY, FakeSession, RUNTIME_ID, SESSION_ID

INSTALLATIONS = {
    "job-hunt": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    "support-triage": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee",
}


class ProfileSession(FakeSession):
    def rpc(self, name, payload):
        self.calls.append((name, payload))
        if name == "browser_installation_for_profile":
            return INSTALLATIONS[payload["target_profile"]]
        if name == "request_browser_session_for_runtime":
            return SESSION_ID
        return {"status": "running"}


class BrowserCallScopeTests(unittest.TestCase):
    def test_multiplex_call_without_profile_override_cannot_fall_back_to_process_home(self):
        from tools.browser_multimodal import browser_call_scope

        with patch("agent.secret_scope.is_multiplex_active", return_value=True), \
             patch("hermes_constants.get_hermes_home_override", return_value=None):
            with self.assertRaisesRegex(ValueError, "caller context"):
                with browser_call_scope("hawala-hub", "browser_status"):
                    pass


class PooledBrowserDispatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.homes = {}
        for profile in INSTALLATIONS:
            home = Path(self.directory.name) / profile
            home.mkdir()
            self.homes[profile] = home
            env = home / ".env"
            env.write_text("HERMES_BROWSER_CONTEXT_TOKEN=" + issue_context_token(
                "a" * 64, RUNTIME_ID, profile) + "\n")
            env.chmod(0o600)
        self.fake = ProfileSession()
        registry = REGISTRY.build_server(REGISTRY.AgentRegistry(self.fake, RUNTIME_ID),
                                         host="127.0.0.1", port=0)
        app = REGISTRY.create_registry_app(registry, RUNTIME_ID,
            key_provider=lambda: "a" * 64, require_bearer=False,
            stateless_http=False, json_response=True)
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        self.web = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="on"))
        self.serving = asyncio.create_task(self.web.serve(sockets=[sock]))
        for _ in range(200):
            if self.web.started:
                break
            await asyncio.sleep(.01)
        self.assertTrue(self.web.started)
        self.server = mcp_tool.MCPServerTask("hawala-hub")
        token = set_hermes_home_override(str(self.homes["job-hunt"]))
        try:
            self.connection = asyncio.create_task(self.server._run_http({
                "url": f"http://127.0.0.1:{port}/mcp",
                "headers": {CONTEXT_HEADER: "must-be-refreshed"}, "connect_timeout": 5,
            }))
        finally:
            reset_hermes_home_override(token)
        for _ in range(400):
            if self.server.session is not None or self.connection.done():
                break
            await asyncio.sleep(.01)
        if self.connection.done():
            await self.connection
        self.assertIsNotNone(self.server.session)
        self.pool_patch = patch.dict(mcp_tool._servers, {"hawala-hub": self.server})
        self.pool_patch.start()
        mcp_tool._reset_server_error("hawala-hub")
        self.loop = asyncio.get_running_loop()
        self.scheduler = patch.object(mcp_tool, "_run_on_mcp_loop", side_effect=
            lambda factory, timeout: asyncio.run_coroutine_threadsafe(factory(), self.loop).result(timeout))
        self.scheduler.start()
        self.child_watcher = patch.object(mcp_tool.MCPServerTask, "_watch_stdio_children", None)
        self.child_watcher.start()
        self.handler = mcp_tool._make_tool_handler("hawala-hub", "browser_request_session", 10)

    async def asyncTearDown(self):
        self.child_watcher.stop()
        self.scheduler.stop()
        self.pool_patch.stop()
        self.connection.cancel()
        await asyncio.gather(self.connection, return_exceptions=True)
        self.web.should_exit = True
        await self.serving
        self.directory.cleanup()

    def call_as(self, profile):
        token = set_hermes_home_override(str(self.homes[profile]))
        try:
            return self.handler({"domain": f"{profile}.example", "action": "Inspect form"})
        finally:
            reset_hermes_home_override(token)

    def assert_request_identity(self):
        requests = [payload for name, payload in self.fake.calls
                    if name == "request_browser_session_for_runtime"]
        for payload in requests:
            profile = payload["target_domain"].removesuffix(".example")
            self.assertEqual(payload["target_installation_id"], INSTALLATIONS[profile])
        return requests

    async def test_shared_connection_uses_each_call_profile_without_identity_arguments(self):
        for profile in ("support-triage", "job-hunt", "support-triage"):
            response = await asyncio.to_thread(self.call_as, profile)
            self.assertTrue(json.loads(response)["result"], response)
        profiles = [payload["target_profile"] for name, payload in self.fake.calls
                    if name == "browser_installation_for_profile"]
        self.assertEqual(profiles, ["support-triage", "job-hunt", "support-triage"])
        self.assertEqual(len(self.assert_request_identity()), 3)

    async def test_concurrent_callers_keep_their_own_profile_on_shared_connection(self):
        await asyncio.gather(*(asyncio.to_thread(self.call_as, profile)
                               for profile in ("support-triage", "job-hunt")))
        profiles = [payload["target_profile"] for name, payload in self.fake.calls
                    if name == "browser_installation_for_profile"]
        self.assertCountEqual(profiles, ["support-triage", "job-hunt"])
        self.assertEqual(len(self.assert_request_identity()), 2)

    async def test_deferred_tool_call_preserves_profile_through_registry_dispatch(self):
        import model_tools
        from tools.registry import registry

        await asyncio.wait_for(self.server._ready.wait(), 3)
        tool = next(tool for tool in self.server._tools if tool.name == "browser_request_session")
        schema = mcp_tool._convert_mcp_schema("hawala-hub", tool)
        name = schema["name"]
        previous = registry.snapshot_registration(name)
        registry.register(name=name, toolset="mcp-hawala-hub", schema=schema,
                          handler=self.handler, check_fn=lambda: True, override=True)
        current = registry.snapshot_registration(name)

        def deferred_call():
            token = set_hermes_home_override(str(self.homes["support-triage"]))
            try:
                return model_tools.handle_function_call("tool_call", {
                    "name": name, "arguments": {"domain": "support-triage.example", "action": "Inspect form"},
                }, enabled_toolsets=["mcp-hawala-hub"])
            finally:
                reset_hermes_home_override(token)

        try:
            response = await asyncio.to_thread(deferred_call)
            profiles = [payload["target_profile"] for rpc, payload in self.fake.calls
                        if rpc == "browser_installation_for_profile"]
            self.assertEqual(profiles, ["support-triage"], response)
            self.assertEqual(len(self.assert_request_identity()), 1)
        finally:
            registry.restore_registration(name, current, previous)

    async def test_unbound_sdk_call_cannot_reuse_connection_creator_identity(self):
        try:
            response = await asyncio.wait_for(self.server.session.call_tool(
                "browser_request_session", arguments={"domain": "example.com", "action": "Inspect"}), 2)
        except Exception:
            pass  # A transport rejection is also a valid fail-closed outcome.
        else:
            self.assertFalse(json.loads(response.content[0].text).get("ok"), response)
        self.assertEqual(self.fake.calls, [])

    async def test_cancelled_queued_post_never_borrows_next_call_identity(self):
        import anyio
        from mcp.client.streamable_http import StreamableHTTPTransport

        entered = {profile: asyncio.Event() for profile in INSTALLATIONS}
        release = {profile: asyncio.Event() for profile in INSTALLATIONS}
        sent = {profile: asyncio.Event() for profile in INSTALLATIONS}
        original = StreamableHTTPTransport._handle_post_request
        futures = []

        async def delayed_post(transport, context):
            message = context.session_message.message.model_dump(by_alias=True)
            args = (message.get("params") or {}).get("arguments") or {}
            profile = args.get("domain", "").removesuffix(".example")
            if message.get("method") != "tools/call" or profile not in entered:
                return await original(transport, context)
            # Model a POST already queued in the SDK whose send cannot be
            # withdrawn. The first caller is cancelled while the second owns
            # the shared RPC lock; the delayed first request must retain its
            # immutable sender identity, never the server's current caller.
            with anyio.CancelScope(shield=True):
                entered[profile].set()
                await release[profile].wait()
                try:
                    return await original(transport, context)
                finally:
                    sent[profile].set()

        def schedule(factory, timeout):
            future = asyncio.run_coroutine_threadsafe(factory(), self.loop)
            futures.append(future)
            return future.result(timeout)

        mcp_tool._run_on_mcp_loop.side_effect = schedule
        tasks = []
        with patch.object(StreamableHTTPTransport, "_handle_post_request", delayed_post):
            try:
                tasks.append(asyncio.create_task(asyncio.to_thread(self.call_as, "support-triage")))
                await asyncio.wait_for(entered["support-triage"].wait(), 3)
                futures[0].cancel()
                await asyncio.wait_for(tasks[0], 3)
                tasks.append(asyncio.create_task(asyncio.to_thread(self.call_as, "job-hunt")))
                await asyncio.wait_for(entered["job-hunt"].wait(), 3)
                release["support-triage"].set()
                await asyncio.wait_for(sent["support-triage"].wait(), 3)
                release["job-hunt"].set()
                await asyncio.wait_for(tasks[1], 3)
            finally:
                for event in release.values():
                    event.set()
                await asyncio.gather(*tasks, return_exceptions=True)
        self.assertEqual(len(self.assert_request_identity()), 2)


if __name__ == "__main__":
    unittest.main()
