"""bot_identity_sync: Hub agent identity lands in the runtime profile as a bot."""

from __future__ import annotations

import ast
import hashlib
import json
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bot_identity_sync as BIS


def _bridge(rows):
    def rest(path, **kwargs):
        if path == "rpc/ack_runtime_description_projection": return True
        return [{**row,"installation_id":"installation","description_revision":1,"description_hash":hashlib.sha256(row.get("description","").encode()).hexdigest()} for row in rows]
    return SimpleNamespace(rest=rest)

def _confirmed(script, changed=True):
    line=next(line for line in script.splitlines() if line.startswith("payload = json.loads("))
    payload=json.loads(ast.literal_eval(line[len("payload = json.loads("):-1]))
    return json.dumps({"changed":changed,"projection_status":"synced","revision":1,"description_hash":hashlib.sha256(payload["description"].encode()).hexdigest()})


class HashParityTests(unittest.TestCase):
    def test_matches_the_hub_avatar_hash(self) -> None:
        # Fixtures computed with the Hub's fnv1a in components/agent-avatar.tsx.
        self.assertEqual(BIS.fnv1a32("saad"), 2887164836)
        self.assertEqual(BIS.fnv1a32("job-hunt"), 1352018518)
        self.assertEqual(BIS.fnv1a32("librarian"), 3805599879)
        self.assertEqual(BIS.avatar_hue("saad"), 116)
        self.assertEqual(BIS.avatar_hue("job-hunt"), 358)
        self.assertEqual(BIS.avatar_hue("  Librarian "), 279)

    def test_color_is_a_hex_triplet(self) -> None:
        self.assertRegex(BIS.avatar_color("saad"), r"^#[0-9a-f]{6}$")
        self.assertNotEqual(BIS.avatar_color("saad"), BIS.avatar_color("job-hunt"))


class PayloadTests(unittest.TestCase):
    def test_default_and_malformed_profiles_are_skipped(self) -> None:
        self.assertIsNone(BIS.identity_payload({"profile": "default", "display_name": "X", "slug": "x"}))
        self.assertIsNone(BIS.identity_payload({"profile": "../etc", "display_name": "X", "slug": "x"}))
        self.assertIsNone(BIS.identity_payload({"profile": "ok", "display_name": "   ", "slug": "ok"}))

    def test_payload_is_bounded_and_coloured_by_slug(self) -> None:
        payload = BIS.identity_payload({
            "profile": "saad", "display_name": " Saad ", "slug": "saad",
            "description": "x" * 700,
        })
        assert payload is not None
        self.assertEqual(payload["title"], "Saad")
        self.assertEqual(len(payload["description"]), 600)
        self.assertEqual(payload["color"], BIS.avatar_color("saad"))

    def test_container_script_embeds_the_payload_as_a_json_literal(self) -> None:
        script = BIS.container_script({"profile": "saad", "title": "Sa\"ad", "description": "", "color": "#000000"})
        self.assertIn("json.loads(", script)
        self.assertIn(json.dumps(json.dumps({"profile": "saad", "title": "Sa\"ad", "description": "", "color": "#000000"})), script)
        compile(script, "<container>", "exec")   # it must at least parse


class SweepTests(unittest.TestCase):
    def _runner(self, calls: list, stdout: str = '{"changed": true}', returncode: int = 0):
        def run(argv, **kwargs):
            calls.append((argv, kwargs))
            return subprocess.CompletedProcess(argv, returncode, _confirmed(kwargs["input"], json.loads(stdout).get("changed",False)) if returncode == 0 else stdout, "")
        return run

    def test_execs_as_the_runtime_user_into_the_profile_home(self) -> None:
        calls: list = []
        sync = BIS.BotIdentitySync(clock=lambda: 0.0, runner=self._runner(calls))
        bridge = _bridge([
            {"profile": "saad", "display_name": "Saad", "slug": "saad", "description": "CEO", "status": "active"},
            {"profile": "default", "display_name": "Legacy", "slug": "legacy", "description": "", "status": "active"},
        ])
        target = SimpleNamespace(runtime_id="658d1522-0000-0000-0000-000000000000", container_ref="hermes-x")
        self.assertEqual(sync.run(bridge, [target]), 1)
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertEqual(argv[:3], ["docker", "exec", "-i"])
        self.assertIn("10000:10000", argv)
        self.assertIn("HERMES_HOME=/opt/data/profiles/saad", argv)
        self.assertEqual(argv[-3:], ["hermes-x", BIS.RUNTIME_PYTHON, "-"])
        self.assertIn('"title": "Saad"', kwargs["input"].replace("\\", ""))
        self.assertEqual(kwargs["timeout"], BIS.EXEC_TIMEOUT_SECONDS)

    def test_a_failing_profile_does_not_stop_the_sweep(self) -> None:
        calls: list = []
        outcomes = iter([("", 1), ('{"changed": true}', 0)])

        def run(argv, **kwargs):
            calls.append(argv)
            stdout, code = next(outcomes)
            return subprocess.CompletedProcess(argv, code, _confirmed(kwargs["input"]) if code == 0 else stdout, "boom")

        sync = BIS.BotIdentitySync(clock=lambda: 0.0, runner=run)
        bridge = _bridge([
            {"profile": "a1", "display_name": "A", "slug": "a1"},
            {"profile": "b2", "display_name": "B", "slug": "b2"},
        ])
        target = SimpleNamespace(runtime_id="66351c04-0000-0000-0000-000000000000", container_ref="c")
        self.assertEqual(sync.run(bridge, [target]), 1)
        self.assertEqual(len(calls), 2)

    def test_runtimes_without_a_container_and_an_unchanged_profile_are_no_ops(self) -> None:
        calls: list = []
        sync = BIS.BotIdentitySync(clock=lambda: 0.0, runner=self._runner(calls, stdout='{"changed": false}'))
        bridge = _bridge([{"profile": "saad", "display_name": "Saad", "slug": "saad"}])
        self.assertEqual(sync.run(bridge, [
            SimpleNamespace(runtime_id="a" * 36, container_ref=None),
            SimpleNamespace(runtime_id="b" * 36, container_ref="c"),
        ]), 0)
        self.assertEqual(len(calls), 1)

    def test_due_follows_the_interval(self) -> None:
        now = [0.0]
        sync = BIS.BotIdentitySync(clock=lambda: now[0], runner=self._runner([]))
        self.assertTrue(sync.due())
        sync.run(_bridge([]), [])
        self.assertFalse(sync.due())
        now[0] = sync.interval + 1
        self.assertTrue(sync.due())


if __name__ == "__main__":
    unittest.main()


class ProjectionReadbackTests(unittest.TestCase):
    def test_revision_conflict_preserves_native_file_and_custom_metadata(self):
        import os
        import tempfile
        import yaml
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary).resolve();home=root/"profile";home.mkdir()
            path=home/"profile.yaml"
            path.write_text(yaml.safe_dump({"description":"Native edit","ui_meta":{"hermes-bots":{"custom":True,"color":"#123456"},"other":{"keep":True}},"_ui_meta_revisions":{"hermes-bots":4,"other":8}}))
            (root/"utils.py").write_text("import yaml\ndef atomic_yaml_write(path,value):\n path.write_text(yaml.safe_dump(value))\n")
            payload={"profile":"research","title":"Research","description":"Hub text","color":"#ffffff","native_revision":3}
            env={**os.environ,"HERMES_HOME":str(home),"PYTHONPATH":str(root)}
            result=subprocess.run([sys.executable,"-c",BIS.container_script(payload)],env=env,text=True,capture_output=True,check=True)
            self.assertEqual(json.loads(result.stdout)["projection_status"],"conflict")
            self.assertEqual(yaml.safe_load(path.read_text())["description"],"Native edit")
            payload["native_revision"]=-1
            again=subprocess.run([sys.executable,"-c",BIS.container_script(payload)],env=env,text=True,capture_output=True,check=True)
            self.assertEqual(json.loads(again.stdout)["projection_status"],"conflict")
            self.assertEqual(yaml.safe_load(path.read_text())["description"],"Native edit")
            payload["native_revision"]=4
            result=subprocess.run([sys.executable,"-c",BIS.container_script(payload)],env=env,text=True,capture_output=True,check=True)
            readback=json.loads(result.stdout);self.assertEqual(readback["projection_status"],"synced")
            self.assertEqual(readback["description_hash"],hashlib.sha256(b"Hub text").hexdigest())
            saved=yaml.safe_load(path.read_text());self.assertEqual(saved["ui_meta"]["hermes-bots"]["color"],"#123456")
            self.assertEqual(saved["_ui_meta_revisions"],{"hermes-bots":5,"other":8})
            (root/"utils.py").write_text("import yaml\ndef atomic_yaml_write(path,value):\n value['description']='Concurrent edit'\n path.write_text(yaml.safe_dump(value))\n")
            payload["native_revision"]=5;payload["description"]="New Hub text"
            result=subprocess.run([sys.executable,"-c",BIS.container_script(payload)],env=env,text=True,capture_output=True,check=True)
            self.assertEqual(json.loads(result.stdout)["projection_status"],"conflict")

    def test_unverified_success_never_acknowledges(self):
        calls=[]
        def rest(path,**kwargs):
            calls.append(path)
            return [{"installation_id":"id","profile":"research","display_name":"Research","description":"Text","description_revision":1,"description_hash":hashlib.sha256(b"Text").hexdigest()}]
        sync=BIS.BotIdentitySync(runner=lambda *a,**k: subprocess.CompletedProcess([],0,'{"changed":true}',""))
        self.assertEqual(sync.run(SimpleNamespace(rest=rest),[SimpleNamespace(runtime_id="runtime",container_ref="container")]),0)
        self.assertEqual(calls,["rpc/list_runtime_description_projections"])


class ExactProjectionTests(unittest.TestCase):
    def test_normalized_text_is_not_written_or_acknowledged_as_exact(self):
        calls=[]
        sync=BIS.BotIdentitySync(runner=lambda *a,**k:calls.append(a))
        rows=[{"profile":"research","display_name":"Research","description":" Text ","description_hash":hashlib.sha256(b" Text ").hexdigest()}]
        sync.run(_bridge(rows),[SimpleNamespace(runtime_id="runtime",container_ref="container")])
        self.assertEqual(calls,[])
