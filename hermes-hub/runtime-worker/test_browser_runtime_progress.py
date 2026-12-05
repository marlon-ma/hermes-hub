"""Pinned upstream progress events and budget Stop acknowledgement contracts."""
import asyncio
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
try:
    import run_agent  # Installed patched upstream is required.
except ImportError as error:
    raise unittest.SkipTest('Pinned Hermes upstream is not installed') from error

from gateway.platforms.api_server import APIServerAdapter


class RuntimeProgressTests(unittest.IsolatedAsyncioTestCase):
    def adapter(self):
        adapter = APIServerAdapter.__new__(APIServerAdapter)
        adapter._active_run_agents = {}
        adapter._update_run_status_fields = MagicMock()
        adapter._mark_run_stopping = MagicMock(return_value=('running', True))
        return adapter

    async def test_observed_model_event_only_and_real_completion(self):
        adapter = self.adapter()
        flag = threading.Event()
        adapter._active_run_agents['r'] = SimpleNamespace(_model_request_active=flag)
        events = []
        stop = threading.Event()
        done = asyncio.get_running_loop().create_future()
        self.assertTrue(hasattr(adapter, '_watch_session_execution'))
        watcher = asyncio.create_task(adapter._watch_session_execution('r', done, stop,
            lambda name, data: events.append((name, data)), model_timeout=0, turn_timeout=0, poll_interval=.005))
        await asyncio.sleep(.015)
        self.assertEqual(events, [], 'no fabricated model-start during setup')
        flag.set()
        await asyncio.sleep(.025)
        flag.clear()
        await asyncio.sleep(.015)
        done.set_result(None)
        await watcher
        self.assertEqual([e[0] for e in events], ['model.started', 'model.completed'])
        self.assertGreater(events[1][1]['duration_ms'], 10)

    async def test_budget_requests_existing_stop_and_waits_for_executor(self):
        adapter = self.adapter()
        flag = threading.Event(); flag.set()
        agent = SimpleNamespace(_model_request_active=flag)
        adapter._active_run_agents['r'] = agent
        done = asyncio.get_running_loop().create_future()
        stop = threading.Event(); events = []
        self.assertTrue(hasattr(adapter, '_watch_session_execution'))
        with patch('gateway.platforms.api_server.request_hard_interrupt') as interrupt:
            watcher = asyncio.create_task(adapter._watch_session_execution('r', done, stop,
                lambda name, data: events.append((name, data)), model_timeout=.02, turn_timeout=0, poll_interval=.005))
            await asyncio.sleep(.05)
            self.assertTrue(stop.is_set())
            interrupt.assert_called_once()
            self.assertFalse(done.done(), 'budget does not cancel executor future')
            self.assertFalse(watcher.done(), 'retain watcher until executor ack')
            done.set_result(None)
            await watcher
        self.assertEqual(sum(name=='run.budget_exceeded' for name,_ in events),1)
        self.assertFalse(any(name=='run.cancelled' for name,_ in events))

    async def test_turn_budget_without_model_also_uses_stop(self):
        adapter = self.adapter(); done=asyncio.get_running_loop().create_future(); stop=threading.Event(); events=[]
        self.assertTrue(hasattr(adapter, '_watch_session_execution'))
        watcher=asyncio.create_task(adapter._watch_session_execution('r', done, stop,
            lambda name,data:events.append((name,data)),model_timeout=0,turn_timeout=.02,poll_interval=.005))
        await asyncio.sleep(.04); self.assertTrue(stop.is_set()); done.set_result(None); await watcher
        self.assertFalse(any(name=='model.started' for name,_ in events))
        self.assertEqual(events[0][1]['reason'],'turn_budget_exceeded')

class SessionStreamProgressTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_sse_callbacks_have_ids_and_semantic_observation_failure(self):
        import json
        from aiohttp import web
        from aiohttp.test_utils import TestClient, TestServer
        from gateway.config import PlatformConfig
        class DB:
            def get_session(self, session_id):return {'id':session_id,'source':'api_server','model':None}
            def resolve_resume_session_id(self, session_id):return session_id
            def get_messages_as_conversation(self, session_id):return []
        adapter=APIServerAdapter(PlatformConfig(enabled=True));adapter._api_key='';adapter._session_db=DB()
        async def run(**kwargs):
            flag=threading.Event();agent=SimpleNamespace(_model_request_active=flag)
            adapter._active_run_agents[kwargs['run_id']]=agent
            flag.set();await asyncio.sleep(.15);flag.clear();await asyncio.sleep(.15)
            args={'action':'screenshot','session_id':'11111111-1111-4111-8111-111111111111'}
            kwargs['tool_progress_callback']('tool.started','mcp_hawala_hub_browser_execute','unused',args)
            kwargs['tool_start_callback']('call-a','mcp_hawala_hub_browser_execute',args)
            kwargs['tool_start_callback']('call-b','mcp_hawala_hub_browser_execute',args)
            kwargs['tool_complete_callback']('call-b','mcp_hawala_hub_browser_execute',args,json.dumps({'success':False,'error':'vision_unavailable','observation_validity':'unavailable','browser_action_id':'b'}))
            kwargs['tool_complete_callback']('call-a','mcp_hawala_hub_browser_execute',args,json.dumps({'success':True}))
            # The actual MCP handler wraps non-image JSON text in result;
            # a returned pending action must never become a completed action.
            for call_id, action in [('call-pending', {'id':'pending-id','action':'navigate','status':'running'}),
                                    ('call-failed', {'id':'failed-id','action':'click','status':'failed','error_code':'target_obscured'})]:
                kwargs['tool_start_callback'](call_id,'mcp_hawala_hub_browser_execute',args)
                kwargs['tool_complete_callback'](call_id,'mcp_hawala_hub_browser_execute',args,
                    json.dumps({'result':json.dumps({'ok':True,'result':action})}))
            kwargs['tool_complete_callback']('call-native','mcp_hawala_hub_browser_execute',args,
                {'_multimodal':True,'content':[{'type':'text','text':json.dumps({'browser_action_id':'native-id','observation_validity':'unverified'})}],
                 'text_summary':json.dumps({'error':'vision_unavailable','observation_validity':'unavailable'})})
            return {'session_id':'s','interrupted':True,'messages':[]},{}
        adapter._run_agent=run
        app=web.Application();app.router.add_post('/api/sessions/{session_id}/chat/stream',adapter._handle_session_chat_stream)
        async with TestClient(TestServer(app)) as client:
            response=await client.post('/api/sessions/s/chat/stream',json={'message':'test'})
            body=await response.text()
        events=[]
        for block in body.split('\n\n'):
            lines=block.splitlines();name=next((x[7:] for x in lines if x.startswith('event: ')),None);data=next((x[6:] for x in lines if x.startswith('data: ')),None)
            if name and data:events.append((name,json.loads(data)))
        self.assertEqual([name for name,_ in events if name.startswith('model.')],['model.started','model.completed'])
        self.assertEqual([data['tool_call_id'] for name,data in events if name=='tool.started'],['call-a','call-b','call-pending','call-failed'])
        self.assertEqual([data['tool_call_id'] for name,data in events if name=='tool.failed'],['call-b','call-failed'])
        self.assertTrue(any(name=='tool.progress' and data.get('phase')=='observation_failed' and data['tool_call_id']=='call-b' for name,data in events))
        phases={data['tool_call_id']:data for name,data in events if name=='tool.progress'}
        self.assertEqual(phases['call-pending']['phase'],'executing')
        self.assertEqual(phases['call-pending']['browser_action_id'],'pending-id')
        self.assertEqual(phases['call-failed']['phase'],'failed')
        self.assertEqual(phases['call-native']['phase'],'completed')
        self.assertEqual(phases['call-native']['browser_action_id'],'native-id')
        self.assertEqual([name for name,_ in events][-2:],['run.cancelled','done'])

if __name__ == '__main__':
    unittest.main()
