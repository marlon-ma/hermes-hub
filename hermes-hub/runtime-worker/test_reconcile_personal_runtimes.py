from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("reconcile-personal-runtimes.py")
SPEC = importlib.util.spec_from_file_location("reconcile_personal_runtimes_test", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)


def completed(stdout: str = "", returncode: int = 0, stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], returncode, stdout=stdout, stderr=stderr)


class BrowserPayloadReconcileTests(unittest.TestCase):
    def test_browser_only_cli_wires_bootstrap_without_other_reconcilers(self):
        import io,json
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp)
            for name in MODULE.BROWSER_PAYLOADS: (root/name).write_text('# reviewed\n')
            targets=root/'targets.json'
            targets.write_text(json.dumps({'11111111-1111-4111-8111-111111111111':{'workspace_mode':'personal','container_ref':'runtime-one'}}));targets.chmod(0o600)
            with mock.patch.object(MODULE,'__file__',str(root/'reconcile.py')), \
                 mock.patch.object(sys,'argv',['reconcile.py','--browser-only','--write','--targets',str(targets),'--runtime-root',str(root/'runtime')]), \
                 mock.patch('browser_context.bootstrap_signing_keys') as bootstrap, \
                 mock.patch.object(MODULE,'reconcile_browser_payloads',return_value=['prepared']) as install, \
                 mock.patch.object(MODULE,'reconcile') as other, \
                 mock.patch('sys.stdout',new_callable=io.StringIO) as output:
                self.assertEqual(MODULE.main(),0)
                bootstrap.assert_called_once_with(targets,root/'runtime')
                install.assert_called_once_with('docker','runtime-one',root.resolve(),True)
                other.assert_not_called()
                self.assertIn('without restarting',output.getvalue())

    def test_installer_is_idempotent_and_does_not_restart(self):
        self.assertTrue(hasattr(MODULE,"reconcile_browser_payloads"))
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp)
            for name in ("agent_registry_mcp.py","browser_context.py"): (root/name).write_text("# reviewed\n")
            calls=[]; installed=[False]
            def fake(_binary,*args,**kwargs):
                calls.append(args)
                if "mktemp" in args: return completed("/tmp/hawala-browser-payload.A1b2C3")
                if "-c" in args:
                    stage=args[-3]
                    if stage: installed[0]=True
                    return completed(__import__("json").dumps({"changed":[] if installed[0] else ["agent_registry_mcp.py"],"directory_drift":False}))
                return completed()
            with mock.patch.object(MODULE,"docker",side_effect=fake):
                self.assertTrue(MODULE.reconcile_browser_payloads("docker","runtime",root,True))
                self.assertEqual(MODULE.reconcile_browser_payloads("docker","runtime",root,True),[])
            self.assertEqual(sum(args[0]=="cp" for args in calls),2)
            self.assertFalse(any("restart" in args for args in calls))

    def test_actual_atomic_payload_script_preserves_other_helpers(self):
        self.assertTrue(hasattr(MODULE,"_BROWSER_PAYLOAD_SCRIPT"))
        import hashlib,json,os
        with tempfile.TemporaryDirectory() as tmp:
            root=pathlib.Path(tmp);stage=root/"stage";target=root/"hub";stage.mkdir();target.mkdir()
            (target/"other-helper.py").write_text("unchanged")
            payload={}
            for name in ("agent_registry_mcp.py","browser_context.py"):
                (stage/name).write_text("# reviewed\n");payload[name]=hashlib.sha256((stage/name).read_bytes()).hexdigest()
            def run(): return subprocess.run([sys.executable,"-c",MODULE._BROWSER_PAYLOAD_SCRIPT,str(target),str(stage),str(os.getuid()),json.dumps(payload)],capture_output=True,text=True)
            first=run(); self.assertEqual(first.returncode,0,first.stderr)
            self.assertEqual(len(json.loads(first.stdout)["changed"]),2)
            second=run(); self.assertEqual(second.returncode,0,second.stderr)
            self.assertEqual(json.loads(second.stdout)["changed"],[])
            self.assertEqual((target/"other-helper.py").read_text(),"unchanged")
            self.assertEqual((target/"agent_registry_mcp.py").stat().st_mode&0o777,0o500)
            self.assertEqual(target.stat().st_mode&0o777,0o755)


class AgentReachFleetReconcileTest(unittest.TestCase):
    def make_sources(self, root: pathlib.Path) -> None:
        for helper in MODULE.HELPERS:
            (root / helper).write_text("# helper\n", encoding="utf-8")
        skill = root / MODULE.AGENT_REACH_SOURCE
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\nname: hawala-agent-reach\n---\n", encoding="utf-8")

    def test_missing_jev_plugin_source_is_reported_not_fatal(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            here = pathlib.Path(directory) / "worker"
            here.mkdir()
            self.make_sources(here)
            def fake_docker(_binary: str, *args: str, check: bool = True):
                del check
                if "mktemp" in args:
                    return completed("/tmp/hawala-agent-reach.A1b2C3\n")
                return completed("dry-run: nothing would change\n")

            with mock.patch.object(MODULE, "docker", side_effect=fake_docker):
                changes = MODULE.reconcile("docker", "runtime-1", here, write=False)
        self.assertTrue(any(change.startswith("Jev plugin: SKIPPED") for change in changes))

    def test_jev_plugin_is_staged_and_converged_from_the_installed_root(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            here = pathlib.Path(directory) / "worker"
            here.mkdir()
            self.make_sources(here)
            plugin = pathlib.Path(directory) / "agent-plugins" / "hawala-jev"
            (plugin / "hermes_plugin").mkdir(parents=True)
            (plugin / "plugin.yaml").write_text("name: hawala-jev\n", encoding="utf-8")
            calls: list[tuple[str, ...]] = []

            def fake_docker(_binary: str, *args: str, check: bool = True):
                del check
                calls.append(args)
                if "mktemp" in args:
                    return completed("/tmp/hawala-agent-reach.A1b2C3\n" if "/tmp/hawala-agent-reach.XXXXXX" in args else "/tmp/hawala-jev.Q1w2E3\n")
                if "/tmp/align-runtime-config.py" in args:
                    return completed("already aligned, nothing to do\n")
                if "/tmp/ensure-agent-reach.py" in args:
                    return completed("dry-run: nothing would change\n")
                if "/tmp/ensure-hawala-jev.py" in args:
                    return completed('{"mode": "write", "files_changed": ["plugins/hawala-jev/__init__.py"], "config_changed": true}\n')
                return completed()

            with mock.patch.object(MODULE, "docker", side_effect=fake_docker):
                changes = MODULE.reconcile("docker", "runtime-1", here, write=True)

        flattened = [" ".join(call) for call in calls]
        self.assertTrue(any(call.endswith("agent-plugins/hawala-jev/. runtime-1:/tmp/hawala-jev.Q1w2E3/") for call in flattened))
        ensure_call = next(call for call in calls if "/tmp/ensure-hawala-jev.py" in call)
        self.assertIn("--write", ensure_call)
        self.assertIn("--source", ensure_call)
        self.assertEqual(ensure_call[ensure_call.index("--source") + 1], "/tmp/hawala-jev.Q1w2E3")
        self.assertTrue(any("rm -rf /tmp/hawala-jev.Q1w2E3" in call for call in flattened))
        self.assertTrue(any(change.startswith("Jev plugin: ") and "config_changed" in change for change in changes))

    def test_dry_run_stages_complete_skill_and_checks_every_profile(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            here = pathlib.Path(directory)
            self.make_sources(here)

            calls: list[tuple[str, ...]] = []

            def fake_docker(_binary: str, *args: str, check: bool = True):
                del check
                calls.append(args)
                if "mktemp" in args:
                    return completed("/tmp/hawala-agent-reach.A1b2C3\n")
                if "/tmp/align-runtime-config.py" in args:
                    return completed("already aligned, nothing to do\n")
                if "/tmp/ensure-agent-reach.py" in args:
                    return completed("dry-run: nothing would change\n")
                return completed()

            with mock.patch.object(MODULE, "docker", side_effect=fake_docker):
                changes = MODULE.reconcile("docker", "runtime-1", here, write=False)

        flattened = [" ".join(call) for call in calls]
        self.assertTrue(
            any("skills/hawala/agent-reach/. runtime-1:/tmp/hawala-agent-reach.A1b2C3/" in call for call in flattened)
        )
        agent_call = next(call for call in calls if "/tmp/ensure-agent-reach.py" in call)
        self.assertIn("--all-profiles", agent_call)
        self.assertIn("--dry-run", agent_call)
        self.assertFalse(any(change.startswith("Agent Reach:") for change in changes))

    def test_write_uses_agent_reach_write_mode(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            here = pathlib.Path(directory)
            self.make_sources(here)

            calls: list[tuple[str, ...]] = []

            def fake_docker(_binary: str, *args: str, check: bool = True):
                del check
                calls.append(args)
                if "mktemp" in args:
                    return completed("/tmp/hawala-agent-reach.Z9y8X7\n")
                if "/tmp/align-runtime-config.py" in args:
                    return completed("already aligned, nothing to do\n")
                if "/tmp/ensure-agent-reach.py" in args:
                    return completed("write: converged 2 unit(s)\n")
                return completed()

            with mock.patch.object(MODULE, "docker", side_effect=fake_docker):
                changes = MODULE.reconcile("docker", "runtime-1", here, write=True)

        agent_call = next(call for call in calls if "/tmp/ensure-agent-reach.py" in call)
        self.assertIn("--write", agent_call)
        self.assertTrue(
            any(
                call[-1] == "/opt/data/.hub/ensure-agent-reach.py"
                and "install" in call
                and "0555" in call
                for call in calls
            )
        )
        self.assertTrue(any(change.startswith("Agent Reach:") for change in changes))


if __name__ == "__main__":
    unittest.main()
