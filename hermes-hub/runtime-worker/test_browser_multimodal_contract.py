"""Pixel transport + observation validity; SDK integration uses pinned upstream."""
import base64, io, json, tempfile, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
try:
    import browser_multimodal as bridge
except ImportError:
    bridge = None
SID='33333333-3333-4333-8333-000000000003'
AID='33333335-3333-4333-8333-000000000005'
def pixels():
    from PIL import Image
    out=io.BytesIO();Image.new('RGB',(80,60),'#2a9d8f').save(out,format='PNG');return out.getvalue()
def fixture(raw=None):
    raw=pixels() if raw is None else raw
    return SimpleNamespace(content=[SimpleNamespace(type='text',text=json.dumps({'ok':True,'result':{'id':AID,'action':'screenshot','status':'succeeded','result':{'format':'png','bytes':len(raw)}}})),SimpleNamespace(type='image',data=base64.b64encode(raw).decode(),mimeType='image/png')])
class BrowserMultimodalTests(unittest.IsolatedAsyncioTestCase):
    async def adapt(self,result=None,**overrides):
        self.assertIsNotNone(bridge,'browser screenshot bridge must be installed')
        with tempfile.TemporaryDirectory() as home:
            opts=dict(server_name='hawala-hub',tool_name='browser_execute',arguments={'session_id':SID,'action':'screenshot'},home=Path(home),native_vision=True,call_vision=AsyncMock())
            opts.update(overrides)
            value=await bridge.adapt_browser_result(result or fixture(),**opts)
            self.assertEqual(list(Path(home).rglob('*.png')),[],'temporary image is cleaned')
            return value
    async def test_native_pixels_reach_content_not_text_spillover(self):
        r=await self.adapt();self.assertTrue(r['_multimodal']);uri=r['content'][1]['image_url']['url']
        self.assertEqual(base64.b64decode(uri.split(',',1)[1]),pixels());self.assertLess(len(r['content'][0]['text']),2048)
        self.assertNotIn('base64',r['content'][0]['text']);self.assertEqual(json.loads(r['content'][0]['text'])['observation_validity'],'unverified')
    async def test_native_drop_summary_reports_unavailable(self):
        r=await self.adapt();self.assertEqual(json.loads(r['text_summary'])['error'],'vision_unavailable')
    async def test_screenshot_scope_reaches_native_and_auxiliary_observation(self):
        source=fixture();payload=json.loads(source.content[0].text)
        scope={'screenshot_scope':'viewport','full_page':False,'requested_full_page':True,'downgrade_reason':'image_size_budget'}
        payload['result']['result'].update(scope);source.content[0].text=json.dumps(payload)
        native=await self.adapt(source)
        self.assertEqual({key:json.loads(native['content'][0]['text']).get(key) for key in scope},scope)
        self.assertEqual(json.loads(native['text_summary'])['screenshot_scope'],'viewport')
        async def vision(messages,artifact_path):
            self.assertIn('viewport',messages[0]['content'][0]['text'])
            self.assertIn('full page was requested',messages[0]['content'][0]['text'])
            return json.dumps({'challenge':'RGBYRBYG','observation_valid':True,'analysis':'Only visible viewport.'})
        with patch.object(bridge,'_make_probe',return_value=('RGBYRBYG',pixels())):
            auxiliary=json.loads(await self.adapt(source,native_vision=False,call_vision=vision))
        self.assertEqual({key:auxiliary.get(key) for key in scope},scope)
    async def test_fallback_has_real_private_file_and_pixel_challenge(self):
        self.assertIsNotNone(bridge)
        async def vision(messages,artifact_path):
            p=Path(artifact_path);self.assertTrue(p.is_file());self.assertEqual(p.read_bytes(),pixels());self.assertEqual(p.stat().st_mode&0o777,0o600);self.assertIn(SID,str(p))
            self.assertEqual(sum(x['type']=='image_url' for x in messages[0]['content']),2);self.assertNotIn('RGBYRBYG',messages[0]['content'][0]['text'])
            return json.dumps({'challenge':'RGBYRBYG','observation_valid':True,'analysis':'A green rectangle.'})
        with patch.object(bridge,'_make_probe',return_value=('RGBYRBYG',pixels())):
            r=json.loads(await self.adapt(native_vision=False,call_vision=vision))
        self.assertTrue(r['success']);self.assertEqual(r['observation_validity'],'verified');self.assertNotIn('base64',json.dumps(r));self.assertNotIn('artifact_path',r)
    async def test_correct_eight_color_array_is_verified(self):
        expected = 'GYGRYYRY'
        call = AsyncMock(return_value=json.dumps({
            'challenge': list(expected), 'observation_valid': True,
            'analysis': 'Results for Los Angeles are visible.',
        }))
        with patch.object(bridge, '_make_probe', return_value=(expected, pixels())):
            result = json.loads(await self.adapt(native_vision=False, call_vision=call))
        self.assertTrue(result['success'], result)
        self.assertEqual(result['observation_validity'], 'verified')
        self.assertEqual(result['analysis'], 'Results for Los Angeles are visible.')

    async def test_malformed_or_wrong_color_answers_remain_unavailable(self):
        expected = 'GYGRYYRY'
        invalid = [list(expected[:-1]), list(expected + 'R'), ['GY', *expected[2:]],
                   ['g', *expected[1:]], ['green', *expected[1:]], ['', *expected[1:]],
                   ['X', *expected[1:]], [None, *expected[1:]], [True, *expected[1:]],
                   [1, *expected[1:]], [['G'], *expected[1:]], [{'color': 'G'}, *expected[1:]],
                   list('RYGRYYRY'), None, True, 12345678, {'colors': list(expected)},
                   expected[:-1], expected + 'R', ' ' + expected, expected.lower()]
        with patch.object(bridge, '_make_probe', return_value=(expected, pixels())):
            for challenge in invalid:
                with self.subTest(challenge=challenge):
                    call = AsyncMock(return_value=json.dumps({
                        'challenge': challenge, 'observation_valid': True, 'analysis': 'Visible page.',
                    }))
                    result = json.loads(await self.adapt(native_vision=False, call_vision=call))
                    self.assertFalse(result['success'])
                    self.assertEqual(result['reason'], 'pixel_probe_or_observation_failed')

    async def test_correct_array_still_requires_true_observation_and_nonempty_analysis(self):
        expected = 'GYGRYYRY'
        with patch.object(bridge, '_make_probe', return_value=(expected, pixels())):
            for valid, analysis in [(False, 'Visible'), (1, 'Visible'), ('true', 'Visible'),
                                    (None, 'Visible'), (True, ''), (True, '  '), (True, None),
                                    (True, ['Visible'])]:
                with self.subTest(valid=valid, analysis=analysis):
                    call = AsyncMock(return_value=json.dumps({
                        'challenge': list(expected), 'observation_valid': valid, 'analysis': analysis,
                    }))
                    result = json.loads(await self.adapt(native_vision=False, call_vision=call))
                    self.assertFalse(result['success'])
                    self.assertEqual(result['observation_validity'], 'unavailable')
    async def test_http_success_without_pixel_challenge_fails(self):
        call=AsyncMock(return_value=json.dumps({'success':True,'analysis':'[Unsupported Image]'}))
        r=json.loads(await self.adapt(native_vision=False,call_vision=call));self.assertFalse(r['success']);self.assertEqual(r['error'],'vision_unavailable');self.assertIn('[Unsupported Image]',r['analysis'])
    async def test_wrong_challenge_cannot_validate(self):
        call=AsyncMock(return_value=json.dumps({'challenge':'WRONG','observation_valid':True,'analysis':'invented'}))
        r=json.loads(await self.adapt(native_vision=False,call_vision=call));self.assertEqual(r['observation_validity'],'unavailable')
    async def test_correct_challenge_but_invalid_observation_fails(self):
        self.assertIsNotNone(bridge);call=AsyncMock(return_value=json.dumps({'challenge':'RGBYRBYG','observation_valid':False,'analysis':'Cannot see screenshot'}))
        with patch.object(bridge,'_make_probe',return_value=('RGBYRBYG',pixels())):
            r=json.loads(await self.adapt(native_vision=False,call_vision=call))
        self.assertFalse(r['success'])
    async def test_unrelated_tool_preserves_existing_adapter(self):
        self.assertIsNone(await self.adapt(server_name='other'));self.assertIsNone(await self.adapt(tool_name='list_agents'))
    async def test_pending_screenshot_passes_through(self):
        r=fixture();r.content[0].text=json.dumps({'ok':True,'result':{'action':'screenshot','status':'running'}});self.assertIsNone(await self.adapt(r))
    async def test_corrupt_pixels_do_not_call_model(self):
        call=AsyncMock();r=json.loads(await self.adapt(fixture(b'bad image'),native_vision=False,call_vision=call));self.assertFalse(r['success']);call.assert_not_awaited()
    async def test_missing_image_is_failure(self):
        r=fixture();r.content=r.content[:1];r=json.loads(await self.adapt(r));self.assertEqual(r['error'],'vision_unavailable')
    async def test_path_traversal_rejected(self):
        r=json.loads(await self.adapt(arguments={'session_id':'../../other'}));self.assertFalse(r['success'])
    async def test_symlink_cache_rejected(self):
        self.assertIsNotNone(bridge)
        with tempfile.TemporaryDirectory() as root:
            home=Path(root)/'home';home.mkdir();other=Path(root)/'other';other.mkdir();(home/'cache').symlink_to(other,target_is_directory=True)
            r=await bridge.adapt_browser_result(fixture(),server_name='hawala-hub',tool_name='browser_execute',arguments={'session_id':SID},home=home,native_vision=True,call_vision=AsyncMock())
            self.assertEqual(json.loads(r)['error'],'vision_unavailable');self.assertEqual(list(other.iterdir()),[])

class BrowserCredentialHookTests(unittest.IsolatedAsyncioTestCase):
    async def test_shared_connection_handshake_has_no_browser_identity(self):
        import httpx
        with tempfile.TemporaryDirectory() as root:
            home=Path(root);(home/'.env').write_text('HERMES_BROWSER_CONTEXT_TOKEN=signed-first-profile\n');(home/'.env').chmod(0o600)
            hook=bridge.make_profile_header_hook('hawala-hub',{'X-Hermes-Browser-Context':'stale'},home,'http://broker/mcp')
            request=httpx.Request('POST','http://broker/mcp',json={'jsonrpc':'2.0','id':1,'method':'initialize'})
            await hook(request)
            self.assertNotIn('X-Hermes-Browser-Context',request.headers)

    async def test_unscoped_browser_rpc_cannot_use_connection_identity(self):
        import httpx
        with tempfile.TemporaryDirectory() as root:
            home=Path(root);(home/'.env').write_text('HERMES_BROWSER_CONTEXT_TOKEN=signed-first-profile\n');(home/'.env').chmod(0o600)
            hook=bridge.make_profile_header_hook('hawala-hub',{'X-Hermes-Browser-Context':'stale'},home,'http://broker/mcp')
            request=httpx.Request('POST','http://broker/mcp',json={'jsonrpc':'2.0','id':2,'method':'tools/call','params':{'name':'browser_request_session','arguments':{}}})
            with self.assertRaisesRegex(ValueError,'caller context'):
                await hook(request)
            self.assertNotIn('X-Hermes-Browser-Context',request.headers)

    async def test_caller_profile_and_rotation_on_existing_client(self):
        self.assertTrue(hasattr(bridge, 'make_profile_header_hook'))
        import httpx
        with tempfile.TemporaryDirectory() as root:
            homes=[Path(root)/'a',Path(root)/'b']
            for home,token in zip(homes,['signed-a','signed-b']):
                home.mkdir();(home/'.env').write_text('HERMES_BROWSER_CONTEXT_TOKEN='+token+'\n');(home/'.env').chmod(0o600)
            hook=bridge.make_profile_header_hook('hawala-hub',{'X-Hermes-Browser-Context':'old'},homes[0],'http://broker/mcp')
            for index,expected in [(0,'signed-a'),(1,'signed-b'),(0,'rotated-a'),(1,'signed-b')]:
                if expected=='rotated-a':
                    (homes[0]/'.env').write_text('HERMES_BROWSER_CONTEXT_TOKEN=rotated-a\n')
                request=httpx.Request('POST','http://broker/mcp',json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'browser_status','arguments':{}}})
                # This unit test also runs on hosts without the upstream image.
                # Provide the caller-home boundary without importing Hermes.
                import sys
                from types import SimpleNamespace
                constants = SimpleNamespace(
                    get_hermes_home=lambda: homes[index],
                    get_hermes_home_override=lambda: homes[index],
                )
                modules = {
                    'hermes_constants': constants,
                    'agent.secret_scope': SimpleNamespace(is_multiplex_active=lambda: True),
                }
                with patch.dict(sys.modules, modules),bridge.browser_call_scope('hawala-hub','browser_status'):
                    await hook(request)
                self.assertEqual(request.headers['X-Hermes-Browser-Context'],expected)
    async def test_cross_origin_redirect_never_receives_scoped_token(self):
        self.assertTrue(hasattr(bridge, 'make_profile_header_hook'))
        import httpx
        with tempfile.TemporaryDirectory() as home:
            hook=bridge.make_profile_header_hook('hawala-hub',{'X-Hermes-Browser-Context':'old'},Path(home),'http://broker/mcp')
            request=httpx.Request('POST','https://other.example/mcp',headers={'X-Hermes-Browser-Context':'old'})
            with self.assertRaises(ValueError):await hook(request)
            self.assertNotIn('X-Hermes-Browser-Context',request.headers)
    async def test_other_server_or_no_header_has_no_hook(self):
        self.assertTrue(hasattr(bridge, 'make_profile_header_hook'))
        self.assertIsNone(bridge.make_profile_header_hook('other',{'X-Hermes-Browser-Context':'old'},Path('/tmp'),'http://broker/mcp'))
        self.assertIsNone(bridge.make_profile_header_hook('hawala-hub',{},Path('/tmp'),'http://broker/mcp'))

if __name__ == '__main__':
    unittest.main()
