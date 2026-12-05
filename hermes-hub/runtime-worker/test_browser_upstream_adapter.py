"""Run with the patched, pinned Hermes upstream on PYTHONPATH.

Uses real MCP 2.0 content models, MCPServerTask and _make_tool_handler, then the
actual AIAgent model-message conversion. Only transport/model calls are stubbed;
the provider pixel probe is a separate canary, never inferred from these tests.
"""
import asyncio
import base64
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

try:
    import run_agent  # Installed patched upstream is required.
except ImportError as error:
    raise unittest.SkipTest('Pinned Hermes upstream is not installed') from error

from mcp import types
from PIL import Image
from tools import mcp_tool
from run_agent import AIAgent

SID = '33333333-3333-4333-8333-000000000003'
AID = '33333335-3333-4333-8333-000000000005'


def result():
    out = io.BytesIO()
    Image.new('RGB', (80, 60), 'green').save(out, 'PNG')
    return types.CallToolResult(content=[
        types.TextContent(type='text', text=json.dumps({'ok': True, 'result': {
            'id': AID, 'action': 'screenshot', 'status': 'succeeded', 'result': {'format': 'png'}}})),
        types.ImageContent(type='image', data=base64.b64encode(out.getvalue()).decode(), mime_type='image/png')])


class AdapterTests(unittest.TestCase):
    def test_dom_and_pending_browser_results_skip_vision_setup(self):
        from tools.browser_multimodal import adapt_hermes_browser_result

        for action, status in (("snapshot", "succeeded"), ("click", "succeeded"),
                               ("screenshot", "running")):
            with self.subTest(action=action, status=status):
                response = types.CallToolResult(content=[types.TextContent(
                    type="text", text=json.dumps({"ok": True, "result": {
                        "id": AID, "action": action, "status": status, "result": {}}}))])
                with patch("hermes_cli.config.load_config", return_value={}) as config, \
                     patch("agent.auxiliary_client._read_main_provider", return_value="openai"), \
                     patch("agent.auxiliary_client._read_main_model", return_value="test-vision"), \
                     patch("agent.image_routing._lookup_supports_vision", return_value=False) as capability:
                    adapted = asyncio.run(adapt_hermes_browser_result(
                        response, "hawala-hub", "browser_execute", {"session_id": SID, "action": action}))
                self.assertIsNone(adapted)
                capability.assert_not_called()
                config.assert_not_called()

    def call(self, native, reset_errors=True):
        server = mcp_tool.MCPServerTask('hawala-hub')
        server.session = MagicMock(call_tool=AsyncMock(return_value=result()))
        mcp_tool._servers['hawala-hub'] = server
        if reset_errors:
            mcp_tool._reset_server_error('hawala-hub')
        try:
            with tempfile.TemporaryDirectory() as home, \
                 patch.object(mcp_tool.MCPServerTask, '_watch_stdio_children', None), \
                 patch('hermes_constants.get_hermes_home', return_value=Path(home)), \
                 patch('agent.auxiliary_client._read_main_provider', return_value='openai'), \
                 patch('agent.auxiliary_client._read_main_model', return_value='test-vision'), \
                 patch('agent.image_routing._lookup_supports_vision', return_value=native), \
                 patch('tools.vision_tools._should_use_native_vision_fast_path', return_value=native), \
                 patch('agent.auxiliary_client.async_call_llm', new=AsyncMock(return_value=SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content='[Unsupported Image]'))]))), \
                 patch.object(mcp_tool, '_run_on_mcp_loop', side_effect=lambda coro, timeout: asyncio.run(coro())):
                return mcp_tool._make_tool_handler('hawala-hub', 'browser_execute', 120)(
                    {'session_id': SID, 'action': 'screenshot'})
        finally:
            mcp_tool._servers.pop('hawala-hub', None)

    def test_native_image_survives_actual_adapter_and_model_message(self):
        value = self.call(True)
        self.assertIsInstance(value, dict, 'MCP adapter must return Hermes multimodal envelope')
        agent = AIAgent.__new__(AIAgent)
        agent._model_supports_vision = lambda: True
        agent._provider_supports_vision_tool_messages = lambda: True
        agent.provider, agent.model = 'openai', 'test-vision'
        content = agent._tool_result_content_for_active_model('mcp_hawala_hub_browser_execute', value)
        self.assertEqual(content[1]['type'], 'image_url')
        self.assertTrue(content[1]['image_url']['url'].startswith('data:image/png;base64,'))
        self.assertNotIn('MEDIA:', str(value))

    def test_unsupported_vision_is_semantic_failure_through_real_adapter(self):
        value = json.loads(self.call(False))
        self.assertEqual(value['error'], 'vision_unavailable')
        self.assertFalse(value['success'])
        self.assertIn('[Unsupported Image]', value['analysis'])

    def test_semantic_vision_failure_keeps_transport_healthy(self):
        for index in range(6):
            value=json.loads(self.call(False, reset_errors=(index==0)))
            self.assertEqual(value['error'], 'vision_unavailable')
        self.assertEqual(mcp_tool._server_error_counts.get('hawala-hub', 0), 0)

    def test_unknown_capability_is_not_native_success(self):
        value = json.loads(self.call(None))
        self.assertEqual(value['observation_validity'], 'unavailable')


class HttpAdapterTests(unittest.IsolatedAsyncioTestCase):
    async def test_native_registry_http_through_real_mcp_adapter(self):
        import socket
        import uvicorn
        from browser_context import CONTEXT_HEADER, issue_context_token
        from test_agent_registry_mcp import REGISTRY, FakeSession, RUNTIME_ID, SESSION_ID, ACTION_ID
        fake = FakeSession({})
        native = result()
        jpeg = io.BytesIO()
        Image.open(io.BytesIO(base64.b64decode(native.content[1].data))).convert('RGB').save(jpeg, 'JPEG')
        raw = jpeg.getvalue()
        fake.responses['browser_action_result_for_profile'] = {
            'id': ACTION_ID, 'status': 'succeeded', 'action': 'screenshot',
            'result': {'screenshot_base64': base64.b64encode(raw).decode(), 'format': 'jpeg', 'bytes': len(raw),
                       'screenshot_scope':'viewport','full_page':False,'requested_full_page':True,'downgrade_reason':'image_size_budget'}}
        registry = REGISTRY.build_server(REGISTRY.AgentRegistry(fake, RUNTIME_ID), host='127.0.0.1', port=0)
        app = REGISTRY.create_registry_app(registry, RUNTIME_ID, key_provider=lambda: 'a'*64,
                                          require_bearer=False, stateless_http=False, json_response=True)
        sock = socket.socket(); sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
        web = uvicorn.Server(uvicorn.Config(app, log_level='error', lifespan='on'))
        serving = asyncio.create_task(web.serve(sockets=[sock]))
        connection = None
        srv = mcp_tool.MCPServerTask('hawala-hub')
        loop = asyncio.get_running_loop()
        try:
            for _ in range(200):
                if web.started: break
                await asyncio.sleep(.01)
            self.assertTrue(web.started)
            with tempfile.TemporaryDirectory() as home:
                credential = Path(home)/'.env'
                credential.write_text('HERMES_BROWSER_CONTEXT_TOKEN='+issue_context_token('a'*64, RUNTIME_ID, 'support')+'\n')
                credential.chmod(0o600)
                with patch('hermes_constants.get_hermes_home', return_value=Path(home)), \
                     patch('agent.auxiliary_client._read_main_provider', return_value='openai'), \
                     patch('agent.auxiliary_client._read_main_model', return_value='test-vision'), \
                     patch('agent.image_routing._lookup_supports_vision', return_value=True), \
                     patch('tools.vision_tools._should_use_native_vision_fast_path', return_value=True), \
                     patch.object(mcp_tool.MCPServerTask, '_watch_stdio_children', None), \
                     patch.object(mcp_tool, '_run_on_mcp_loop', side_effect=lambda factory, timeout: asyncio.run_coroutine_threadsafe(factory(), loop).result(timeout)):
                    config = {'url':f'http://127.0.0.1:{port}/mcp', 'headers':{CONTEXT_HEADER:'must-be-refreshed'}, 'connect_timeout':5}
                    connection=asyncio.create_task(srv._run_http(config))
                    for _ in range(400):
                        if srv.session is not None or connection.done(): break
                        await asyncio.sleep(.01)
                    if connection.done(): await connection
                    self.assertIsNotNone(srv.session)
                    mcp_tool._servers['hawala-hub']=srv
                    mcp_tool._reset_server_error('hawala-hub')
                    handler=mcp_tool._make_tool_handler('hawala-hub','browser_action_result',15)
                    value=await asyncio.to_thread(handler,{'session_id':SESSION_ID,'action_id':ACTION_ID,'request_id':'pixel-http'})
                    self.assertIsInstance(value,dict, str(value)[:200])
                    self.assertTrue(value['_multimodal'])
                    self.assertEqual(base64.b64decode(value['content'][1]['image_url']['url'].split(',',1)[1]),raw)
                    self.assertEqual([payload['target_profile'] for name,payload in fake.calls if name=='browser_action_result_for_profile'],['support'])
                    agent=AIAgent.__new__(AIAgent)
                    agent._model_supports_vision=lambda:True
                    agent._provider_supports_vision_tool_messages=lambda:True
                    agent.provider,agent.model='openai','test-vision'
                    content=agent._tool_result_content_for_active_model('mcp_hawala_hub_browser_action_result',value)
                    self.assertEqual(content[1]['type'],'image_url')
                    metadata=json.loads(content[0]['text'])
                    self.assertEqual(metadata['screenshot_scope'],'viewport')
                    self.assertFalse(metadata['full_page'])
                    self.assertTrue(metadata['requested_full_page'])
                    self.assertEqual(metadata['downgrade_reason'],'image_size_budget')
                    connection.cancel()
                    await asyncio.gather(connection,return_exceptions=True)
                    connection = None
        finally:
            mcp_tool._servers.pop('hawala-hub',None)
            if connection is not None:
                connection.cancel()
                await asyncio.gather(connection,return_exceptions=True)
            web.should_exit=True
            await serving

    async def test_real_http_connections_keep_profile_scope_during_rotation(self):
        import socket, time
        import uvicorn
        from browser_context import CONTEXT_HEADER, issue_context_token
        from test_agent_registry_mcp import REGISTRY, FakeSession, RUNTIME_ID, SESSION_ID
        from hermes_constants import set_hermes_home_override, reset_hermes_home_override
        fake=FakeSession({'browser_installation_for_profile':'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee',
                          'request_browser_session_for_runtime':SESSION_ID})
        registry=REGISTRY.build_server(REGISTRY.AgentRegistry(fake,RUNTIME_ID),host='127.0.0.1',port=0)
        app=REGISTRY.create_registry_app(registry,RUNTIME_ID,key_provider=lambda:'a'*64,
                                         require_bearer=False,stateless_http=False,json_response=True)
        sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
        web=uvicorn.Server(uvicorn.Config(app,log_level='error',lifespan='on'))
        serving=asyncio.create_task(web.serve(sockets=[sock]));connections=[];servers=[]
        try:
            for _ in range(200):
                if web.started:break
                await asyncio.sleep(.01)
            self.assertTrue(web.started)
            with tempfile.TemporaryDirectory() as root:
                homes=[]
                for profile in ('research','support'):
                    home=Path(root)/profile;home.mkdir();homes.append(home)
                    env=home/'.env';env.write_text('HERMES_BROWSER_CONTEXT_TOKEN='+issue_context_token('a'*64,RUNTIME_ID,profile)+'\n');env.chmod(0o600)
                    server=mcp_tool.MCPServerTask('hawala-hub');servers.append(server)
                    token=set_hermes_home_override(str(home))
                    try:
                        connections.append(asyncio.create_task(server._run_http({'url':f'http://127.0.0.1:{port}/mcp',
                            'headers':{CONTEXT_HEADER:'stale'},'connect_timeout':5})))
                    finally:reset_hermes_home_override(token)
                for _ in range(400):
                    if all(server.session is not None for server in servers):break
                    for connection in connections:
                        if connection.done():await connection
                    await asyncio.sleep(.01)
                for index in (0,1,0):
                    if index==0 and fake.calls:
                        # Same profile, different signed token, no reconnect.
                        (homes[0]/'.env').write_text('HERMES_BROWSER_CONTEXT_TOKEN='+issue_context_token('a'*64,RUNTIME_ID,'research',now=int(time.time())-1)+'\n')
                    from tools.browser_multimodal import call_with_browser_context
                    token=set_hermes_home_override(str(homes[index]))
                    try:
                        response=await call_with_browser_context(servers[index].session,'hawala-hub','browser_request_session',{
                            'domain':'example.com','action':'search','request_id':f'profile-{len(fake.calls)}'})
                    finally:reset_hermes_home_override(token)
                    self.assertTrue(json.loads(response.content[0].text)['ok'])
                profiles=[payload['target_profile'] for name,payload in fake.calls if name=='browser_installation_for_profile']
                self.assertEqual(profiles,['research','support','research'])
                for connection in connections:connection.cancel()
                await asyncio.gather(*connections,return_exceptions=True);connections=[]
        finally:
            for connection in connections:connection.cancel()
            await asyncio.gather(*connections,return_exceptions=True)
            web.should_exit=True;await serving

if __name__ == '__main__':
    unittest.main()
