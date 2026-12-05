import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import yaml
from browser_context import context_key_path, ensure_signing_key, verify_context_token

SPEC = importlib.util.find_spec('renew_browser_context')
RENEW = __import__('renew_browser_context') if SPEC else None
RUNTIME = '5ca1ab1e-0000-4000-8000-000000000658'
CONTAINER = 'hermes-personal-approved-personal-1'


class RenewalTests(unittest.TestCase):
    def setup_fixture(self, root):
        self.assertIsNotNone(RENEW, 'Scoped persistent browser renewal must be installed')
        targets = root / 'targets.json'
        targets.write_text(json.dumps({RUNTIME: {'container_ref': CONTAINER, 'workspace_mode': 'personal'}}))
        key = ensure_signing_key(context_key_path(RUNTIME, root))
        home = root / 'data'
        home.mkdir()
        settings = RENEW.Settings(RUNTIME, CONTAINER, targets, root)
        return settings, key, home

    def test_renews_only_browser_fields_and_preserves_explicit_configs(self):
        for vision in (None, {'provider': 'auto', 'model': 'auto'},
                       {'provider': 'custom', 'model': 'owner-model', 'base_url': 'https://owner.example/v1'}):
            with self.subTest(vision=vision), tempfile.TemporaryDirectory() as tmp:
                settings, key, home = self.setup_fixture(Path(tmp))
                config = {'model': {'default': 'deepseek-v4-flash', 'base_url': 'http://model-gateway:8787/v1'},
                          'platforms': {'api_server': {'enabled': True}}, 'security': {'tirith_enabled': True},
                          'mcp_servers': {'other': {'url': 'http://unchanged'}, 'hawala-hub': {'headers': {'Owner-Header': 'keep'}}}}
                if vision is not None:
                    config['auxiliary'] = {'vision': vision, 'other': {'model': 'keep'}}
                (home / 'config.yaml').write_text(yaml.safe_dump(config))
                original_env = 'OPENAI_API_KEY=owner-value\nUNRELATED=keep\n'
                (home / '.env').write_text(original_env)
                calls = []
                def runner(args, **kwargs):
                    calls.append((args, kwargs))
                    if len(calls) == 1:
                        return subprocess.CompletedProcess(args, 0, '["default"]\n', '')
                    return subprocess.run([sys.executable, '-c', kwargs['input']],
                                          env={**os.environ, 'HERMES_HOME': str(home)}, capture_output=True, text=True)
                result = RENEW.renew_target(settings, runner=runner, now=1788900000)
                self.assertEqual(result['status'], 'renewed')
                updated = yaml.safe_load((home / 'config.yaml').read_text())
                for field in ('model', 'platforms', 'security'):
                    self.assertEqual(updated[field], config[field])
                self.assertEqual(updated['mcp_servers']['other'], config['mcp_servers']['other'])
                self.assertEqual(updated['mcp_servers']['hawala-hub']['headers']['Owner-Header'], 'keep')
                self.assertTrue((home / '.env').read_text().startswith(original_env))
                token = updated['mcp_servers']['hawala-hub']['headers']['X-Hermes-Browser-Context']
                self.assertEqual(verify_context_token(token, key, RUNTIME, now=1788900000), 'default')
                if vision and vision.get('model') == 'owner-model':
                    self.assertEqual(updated['auxiliary'], config['auxiliary'])
                else:
                    self.assertEqual(updated['auxiliary']['vision']['model'], 'openai-codex/gpt-5.6-terra')
                self.assertEqual([call[1]['timeout'] for call in calls], [30, 60])
                self.assertTrue(all(CONTAINER in call[0] for call in calls))
                # The installed legacy worker uses this unchanged first-stage
                # script; later shared-key/platform sweeps must retain renewal.
                from profile_multiplex_sync import container_script
                # The host test environment does not contain Hermes' utils.
                # Supply only the file-writing boundary used by this script.
                fixture_utils = (
                    "import sys, types, yaml\n"
                    "utils = types.ModuleType('utils')\n"
                    "utils.atomic_yaml_write = lambda path, value: path.write_text(yaml.safe_dump(value))\n"
                    "sys.modules['utils'] = utils\n"
                )
                legacy = subprocess.run([sys.executable, '-c', fixture_utils + container_script()],
                                        env={**os.environ, 'HERMES_HOME': str(home),
                                             'API_SERVER_KEY': 'test-runtime-key', 'OPENAI_API_KEY': 'test-provider-key'},
                                        capture_output=True, text=True)
                self.assertEqual(legacy.returncode, 0, legacy.stderr)
                after_sweep = yaml.safe_load((home / 'config.yaml').read_text())
                self.assertEqual(after_sweep['mcp_servers'], updated['mcp_servers'])
                self.assertEqual(after_sweep['auxiliary'], updated['auxiliary'])
                self.assertIn('HERMES_BROWSER_CONTEXT_TOKEN=' + token, (home / '.env').read_text())

    def test_target_mismatch_fails_before_docker_or_profile_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings, _, _ = self.setup_fixture(Path(tmp))
            settings.targets.write_text(json.dumps({RUNTIME: {'container_ref': 'another-runtime', 'workspace_mode': 'personal'}}))
            def runner(*args, **kwargs):
                self.fail('Docker must not run after target mismatch')
            with self.assertRaisesRegex(RuntimeError, 'identity changed'):
                RENEW.renew_target(settings, runner=runner)

    def test_timeout_stops_without_second_command(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings, _, _ = self.setup_fixture(Path(tmp))
            calls = []
            def runner(args, **kwargs):
                calls.append(kwargs['timeout'])
                raise subprocess.TimeoutExpired(args, kwargs['timeout'])
            with self.assertRaises(subprocess.TimeoutExpired):
                RENEW.renew_target(settings, runner=runner)
            self.assertEqual(calls, [30])

    def test_failed_profile_write_is_failure_without_private_stderr(self):
        with tempfile.TemporaryDirectory() as tmp:
            settings, _, _ = self.setup_fixture(Path(tmp))
            calls = []
            def runner(args, **kwargs):
                calls.append(args)
                return subprocess.CompletedProcess(args, 0 if len(calls) == 1 else 1,
                                                   '["default"]' if len(calls) == 1 else '', 'private-value')
            with self.assertRaisesRegex(RuntimeError, '^Scoped browser credential command failed$'):
                RENEW.renew_target(settings, runner=runner)


if __name__ == '__main__':
    unittest.main()
