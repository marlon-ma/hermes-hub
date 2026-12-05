from __future__ import annotations
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import yaml
import profile_multiplex_sync as PMS
from browser_context import CONTEXT_ENV, CONTEXT_HEADER, context_key_path, load_signing_key, verify_context_token

RUNTIME='11111111-1111-4111-8111-111111111111'

class BrowserContextSyncTests(unittest.TestCase):
    def test_registry_entrypoint_and_private_keys_are_outside_agent_volume(self):
        compose=yaml.safe_load((Path(__file__).parent.parent/"infra/runtime/compose.personal.yaml").read_text())
        registry=compose["services"]["personal-agent-registry"]
        self.assertEqual(registry["command"],["/opt/registry/agent_registry_mcp.py"])
        for filename in ("agent_registry_mcp.py","browser_context.py"):
            mounts=[item for item in registry["volumes"] if f":/opt/registry/{filename}:ro" in item]
            self.assertEqual(len(mounts),1)
            self.assertIn("HERMES_WORKER_ROOT",mounts[0])
        personal_mounts=compose["services"]["personal"]["volumes"]
        self.assertFalse(any("browser-context" in value or "HERMES_WORKER_ROOT" in value for value in personal_mounts))

    def test_sync_issues_scoped_tokens_without_exposing_signing_key(self):
        calls=[]
        def runner(argv, **kwargs):
            calls.append((argv,kwargs))
            return subprocess.CompletedProcess(argv,0,json.dumps({'changed': [], 'profiles':['default','support']} if len(calls)==1 else {'changed':['support/browser-context']}),'')
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, {'HERMES_RUNTIME_ROOT':root}):
            result=PMS.ProfileMultiplexSync(runner=runner).sync_target(SimpleNamespace(runtime_id=RUNTIME,container_ref='test-runtime'))
            self.assertEqual(len(calls),2,'Context must actually be written into each runtime profile')
            secret=load_signing_key(context_key_path(RUNTIME,Path(root)))
            script=calls[1][1]['input']
            self.assertNotIn(secret,script)
            self.assertIn(CONTEXT_ENV,script)
            self.assertIn(CONTEXT_HEADER,script)
            self.assertIn('support/browser-context',result['changed'])

    def test_actual_profile_script_preserves_config_and_env_and_is_idempotent(self):
        self.assertTrue(hasattr(PMS,'browser_context_script'))
        from browser_context import issue_context_token
        tokens={name:issue_context_token('a'*64,RUNTIME,name) for name in ('default','support')}
        with tempfile.TemporaryDirectory() as tmp:
            home=Path(tmp); profile=home/'profiles'/'support'; profile.mkdir(parents=True)
            (home/'.env').write_text('EXISTING=keep\n')
            (profile/'config.yaml').write_text('model:\n  default: existing-model\nmcp_servers:\n  another:\n    url: http://existing\n  hawala-hub:\n    headers:\n      Existing-Header: keep\n')
            script=PMS.browser_context_script(tokens)
            run=lambda: subprocess.run([sys.executable,'-c',script],env={**os.environ,'HERMES_HOME':tmp},text=True,capture_output=True)
            first=run(); self.assertEqual(first.returncode,0,first.stderr)
            self.assertTrue(json.loads(first.stdout)['changed'])
            second=run(); self.assertEqual(second.returncode,0,second.stderr)
            self.assertEqual(json.loads(second.stdout)['changed'],[])
            cfg=yaml.safe_load((profile/'config.yaml').read_text())
            self.assertEqual(cfg['model']['default'],'existing-model')
            headers=cfg['mcp_servers']['hawala-hub']['headers']
            self.assertEqual(headers['Existing-Header'],'keep')
            self.assertEqual(verify_context_token(headers[CONTEXT_HEADER],'a'*64,RUNTIME),'support')
            self.assertIn('EXISTING=keep',(home/'.env').read_text())
            self.assertEqual((profile/'.env').stat().st_mode&0o777,0o600)

    def test_null_mcp_mappings_and_later_profile_are_updated(self):
        from browser_context import issue_context_token
        configs=({'mcp_servers':None},{'mcp_servers':{'hawala-hub':None}},
                 {'mcp_servers':{'hawala-hub':{'headers':None}}})
        tokens={name:issue_context_token('a'*64,RUNTIME,name) for name in ('default','support')}
        for config in configs:
            with self.subTest(config=config),tempfile.TemporaryDirectory() as tmp:
                home=Path(tmp);later=home/'profiles'/'support';later.mkdir(parents=True)
                (home/'config.yaml').write_text(yaml.safe_dump(config))
                result=subprocess.run([sys.executable,'-c',PMS.browser_context_script(tokens)],env={**os.environ,'HERMES_HOME':tmp},text=True,capture_output=True)
                self.assertEqual(result.returncode,0,result.stderr)
                for name,path in (('default',home),('support',later)):
                    updated=yaml.safe_load((path/'config.yaml').read_text())
                    self.assertEqual(updated['mcp_servers']['hawala-hub']['headers'][CONTEXT_HEADER],tokens[name])
                    self.assertIn(tokens[name],(path/'.env').read_text())

    def test_invalid_mapping_does_not_write_its_token_or_block_later_profiles(self):
        cases=(('mcp_servers',{'mcp_servers':['private-invalid-value']}),
               ('mcp_servers.hawala-hub',{'mcp_servers':{'hawala-hub':['private-invalid-value']}}),
               ('mcp_servers.hawala-hub.headers',{'mcp_servers':{'hawala-hub':{'headers':'private-invalid-value'}}}))
        for field,config in cases:
            with self.subTest(field=field),tempfile.TemporaryDirectory() as tmp:
                home=Path(tmp);later=home/'profiles'/'support';later.mkdir(parents=True)
                (home/'config.yaml').write_text(yaml.safe_dump(config));(home/'.env').write_text('EXISTING=keep\n')
                result=subprocess.run([sys.executable,'-c',PMS.browser_context_script({'default':'private-token-1','support':'private-token-2'})],env={**os.environ,'HERMES_HOME':tmp},text=True,capture_output=True)
                self.assertNotEqual(result.returncode,0)
                outcome=json.loads(result.stdout)
                self.assertEqual(outcome['errors'],[{'profile':'default','code':'invalid_mapping','field':field}])
                self.assertIn('support/browser-context',outcome['changed'])
                self.assertEqual((home/'.env').read_text(),'EXISTING=keep\n')
                self.assertEqual(yaml.safe_load((home/'config.yaml').read_text()),config)
                self.assertIn('private-token-2',(later/'.env').read_text())
                self.assertNotIn('private-invalid-value',result.stdout+result.stderr)
                self.assertNotIn('private-token',result.stdout+result.stderr)

    def test_host_reports_only_safe_profile_schema_errors(self):
        import io
        calls=[]
        def runner(argv,**kwargs):
            calls.append(argv)
            payload={'changed':[],'profiles':['default','support']} if len(calls)==1 else {
                'changed':['support/browser-context'],
                'errors':[{'profile':'default','code':'invalid_mapping','field':'mcp_servers.hawala-hub.headers'}]}
            return subprocess.CompletedProcess(argv,0 if len(calls)==1 else 1,json.dumps(payload),'private-config-value')
        with tempfile.TemporaryDirectory() as root,patch('sys.stdout',new_callable=io.StringIO) as output:
            with self.assertRaisesRegex(RuntimeError,'Browser context sync exited 1'):
                PMS.ProfileMultiplexSync(runner=runner,runtime_root=Path(root)).sync_target(SimpleNamespace(runtime_id=RUNTIME,container_ref='test-runtime'))
            self.assertIn('profile=default code=invalid_mapping field=mcp_servers.hawala-hub.headers',output.getvalue())
            self.assertNotIn('private-config-value',output.getvalue())

    def test_only_automatic_vision_uses_verified_company_route(self):
        from browser_context import issue_context_token
        token=issue_context_token("a"*64,RUNTIME,"default")
        for prior in (None, {"provider":"auto","model":"auto"}, {"provider":"custom","model":"owner-vision","base_url":"https://owner.example/v1"}):
            with self.subTest(prior=prior),tempfile.TemporaryDirectory() as tmp:
                home=Path(tmp)
                cfg={"model":{"default":"deepseek-v4-flash","base_url":"http://hermes-model-gateway:8787/v1"}}
                if prior is not None: cfg["auxiliary"]={"vision":prior}
                (home/"config.yaml").write_text(yaml.safe_dump(cfg))
                result=subprocess.run([sys.executable,"-c",PMS.browser_context_script({"default":token})],env={**os.environ,"HERMES_HOME":tmp},text=True,capture_output=True)
                self.assertEqual(result.returncode,0,result.stderr)
                updated=yaml.safe_load((home/"config.yaml").read_text())
                self.assertEqual(updated["model"]["default"],"deepseek-v4-flash")
                vision=updated.get("auxiliary",{}).get("vision",{})
                if prior and prior.get("model")=="owner-vision":
                    self.assertEqual(vision,prior)
                else:
                    self.assertEqual(vision,{"provider":"custom","model":"openai-codex/gpt-5.6-terra","base_url":"http://hermes-model-gateway:8787/v1","key_env":"OPENAI_API_KEY","api_mode":"codex_responses"})

    def test_direct_provider_is_not_repurposed_as_company_vision_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            home=Path(tmp);(home/"config.yaml").write_text(yaml.safe_dump({"model":{"base_url":"https://api.example.com/v1"}}))
            result=subprocess.run([sys.executable,"-c",PMS.browser_context_script({"default":"token"})],env={**os.environ,"HERMES_HOME":tmp},text=True,capture_output=True)
            self.assertEqual(result.returncode,0,result.stderr)
            self.assertNotIn("auxiliary",yaml.safe_load((home/"config.yaml").read_text()))

    def test_script_rejects_profile_directory_and_config_symlinks(self):
        self.assertTrue(hasattr(PMS,'browser_context_script'))
        with tempfile.TemporaryDirectory() as tmp:
            home=Path(tmp); outside=home/'outside'; outside.mkdir(); (home/'profiles').mkdir()
            (home/'profiles'/'support').symlink_to(outside,target_is_directory=True)
            result=subprocess.run([sys.executable,'-c',PMS.browser_context_script({'support':'token'})],env={**os.environ,'HERMES_HOME':tmp},text=True,capture_output=True)
            self.assertNotEqual(result.returncode,0)
            self.assertEqual(list(outside.iterdir()),[])

if __name__=='__main__': unittest.main()
