import unittest
from benchmark_model_agents import decode_action
from jev_decision import DecisionError

class DecodeTests(unittest.TestCase):
    def setUp(self):
        self.targets={'TYPE_TEXT':{'r1':{'ref':'r1','control':{'name':'query'}}},'SELECT':{'r2:1':{'ref':'r2','value':'books','control':{'name':'category'}}}}
    def test_rejects_unoffered_target(self):
        with self.assertRaises(DecisionError):decode_action({'operation':'TYPE_TEXT','target':'invented','text':'hello'},self.targets)
    def test_rejects_missing_text(self):
        with self.assertRaises(DecisionError):decode_action({'operation':'TYPE_TEXT','target':'r1'},self.targets)
    def test_select_uses_observed_value(self):
        self.assertEqual(decode_action({'operation':'SELECT','target':'r2:1','value':'invented'},self.targets)['value'],'books')
    def test_text_is_supplied(self):
        self.assertEqual(decode_action({'operation':'TYPE_TEXT','target':'r1','text':'天文学'},self.targets)['text'],'天文学')
    def test_unsupported_operation(self):
        with self.assertRaises(DecisionError):decode_action({'operation':'EVAL'},self.targets)
if __name__=='__main__':unittest.main()

class ChatTransportTests(unittest.TestCase):
    def test_transient_http_retries_and_prompt_uses_inline_text(self):
        import io,json
        from unittest.mock import Mock,patch
        from urllib.error import HTTPError
        from benchmark_model_agents import ChatDecider
        meter=Mock()
        meter.open.side_effect=[HTTPError('https://example.test',503,'temporary',{},None),io.BytesIO(json.dumps({'choices':[{'message':{'content':'{"operation":"DONE"}'}}],'usage':{}}).encode())]
        with patch.dict('os.environ',{'MODEL_GATEWAY_BASE_URL':'https://example.test','MODEL_GATEWAY_TOKEN':'test'}),patch('benchmark_model_agents.time.sleep'):
            decision=ChatDecider(meter,'test-model').decide({'controls':[{'ref':'r1','role':'textbox','name':'query'}]},'goal',[])
        self.assertEqual(decision['operation'],'DONE');self.assertEqual(meter.open.call_count,2)
        self.assertNotIn('A separate small model supplies',meter.open.call_args.args[0].data.decode())

    def test_auth_error_is_not_retried(self):
        from unittest.mock import Mock,patch
        from urllib.error import HTTPError
        from benchmark_model_agents import ChatDecider
        meter=Mock();meter.open.side_effect=HTTPError('https://example.test',401,'unauthorized',{},None)
        with patch.dict('os.environ',{'MODEL_GATEWAY_BASE_URL':'https://example.test','MODEL_GATEWAY_TOKEN':'test'}),self.assertRaises(HTTPError):
            ChatDecider(meter,'test-model').decide({},'goal',[])
        self.assertEqual(meter.open.call_count,1)
