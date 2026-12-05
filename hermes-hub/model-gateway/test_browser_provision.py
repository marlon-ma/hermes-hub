import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


class BrowserProvisionTest(unittest.TestCase):
    def test_preserves_worker_env_and_creates_private_company_service_route(self):
        with tempfile.TemporaryDirectory() as d:
            env=Path(d)/'worker.env'; routes=Path(d)/'routes.json'
            env.write_text('SUPABASE_SECRET_KEY=existing-test-value\n')
            command=[sys.executable,str(Path(__file__).with_name('provision-browser-service.py')),
                     '--worker-env',str(env),'--routes',str(routes),
                     '--runtime-id','11111111-1111-4111-8111-111111111111', '--text-model','openai/gpt-4.1-mini']
            result=subprocess.run(command,capture_output=True,text=True)
            self.assertEqual(result.returncode,0,result.stderr)
            values=dict(line.split('=',1) for line in env.read_text().splitlines() if '=' in line)
            self.assertEqual(values['SUPABASE_SECRET_KEY'],'existing-test-value')
            token=values['MODEL_GATEWAY_TOKEN']
            self.assertNotIn(token,result.stdout+result.stderr)
            route=json.loads(routes.read_text())['token_hashes'][hashlib.sha256(token.encode()).hexdigest()]
            self.assertIs(route['browser_service'],True)
            self.assertEqual(route['model_source'],'company')
            self.assertEqual(env.stat().st_mode&0o777,0o600)
            self.assertEqual(routes.stat().st_mode&0o777,0o600)
            subprocess.run(command,check=True,capture_output=True)
            self.assertIn(token,env.read_text())
