"""Tests for the runtime write-path health probe + repair in the reconciler."""

from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("runtime_reconciler.py")
SPEC = importlib.util.spec_from_file_location("runtime_reconciler_write_test", MODULE_PATH)
reconciler = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(reconciler)


def completed(returncode: int, stderr: str = "", stdout: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], returncode, stdout=stdout, stderr=stderr)


class InspectRuntimeWriteTest(unittest.TestCase):
    def test_reports_ok_when_probe_succeeds(self) -> None:
        with mock.patch.object(reconciler, "docker", return_value=completed(0)) as docker:
            ok, note = reconciler.inspect_runtime_write("container-1")
        self.assertTrue(ok)
        self.assertEqual(note, "ok")
        probe = docker.call_args.args
        self.assertIn("--user", probe)
        self.assertIn("10000:10000", probe)
        self.assertIn("write-probe", probe[-1])

    def test_reports_permission_repair_required_on_failure(self) -> None:
        with mock.patch.object(
            reconciler, "docker",
            return_value=completed(1, stderr="sh: can't create /opt/data/kanban: Permission denied"),
        ):
            ok, note = reconciler.inspect_runtime_write("container-1")
        self.assertFalse(ok)
        self.assertIn("Permission denied", note)

    def test_allowlist_never_targets_whole_data_root(self) -> None:
        self.assertNotIn("/opt/data", reconciler.WRITE_DIRECTORIES)
        self.assertNotIn("/opt/data", reconciler.WRITE_FILES)
        for path in list(reconciler.WRITE_DIRECTORIES) + list(reconciler.WRITE_FILES):
            self.assertTrue(path.startswith("/opt/data/"))


class RepairRuntimeWriteTest(unittest.TestCase):
    def test_repairs_directories_tree_and_sidecars_as_runtime_uid(self) -> None:
        exec_mock = mock.Mock(return_value=completed(0))
        with mock.patch.object(reconciler, "docker_exec", exec_mock):
            ok = reconciler.repair_runtime_write("container-1")
        self.assertTrue(ok)
        calls = [call.args for call in exec_mock.call_args_list]
        self.assertIn(
            (
                "container-1", "install", "-d", "-m", "0700",
                "-o", "10000", "-g", "10000",
                "/opt/data/cache/vision", "/opt/data/kanban",
            ),
            calls,
        )
        self.assertIn(("container-1", "chown", "-R", "10000:10000", "/opt/data/kanban"), calls)
        self.assertIn(("container-1", "chown", "10000:10000", "/opt/data/kanban.db"), calls)
        self.assertIn(("container-1", "chmod", "600", "/opt/data/kanban.db"), calls)

    def test_skips_absent_sidecars_but_keeps_installing_directories(self) -> None:
        def fake_exec(*args, **kwargs):
            command = args[1] if len(args) > 1 else ""
            if command == "test":
                return completed(1)  # nothing exists
            return completed(0)

        exec_mock = mock.Mock(side_effect=fake_exec)
        with mock.patch.object(reconciler, "docker_exec", exec_mock):
            ok = reconciler.repair_runtime_write("container-1")
        self.assertTrue(ok)
        chowns = [call.args for call in exec_mock.call_args_list if call.args[1] == "chown"]
        self.assertEqual(chowns, [])


class AgentReachReconcileTest(unittest.TestCase):
    def test_release_inventory_fails_closed_for_stopped_runtimes(self) -> None:
        live = completed(
            0,
            stdout="hermes-marlon-company\nhermes-marlon-tool-gateway\n",
        )
        all_states = completed(
            0,
            stdout=(
                "hermes-marlon-company\n"
                "hermes-marlon-personal\n"
                "hermes-marlon-tool-gateway\n"
            ),
        )
        with mock.patch.object(reconciler, "docker", side_effect=[live, all_states]) as docker:
            running = reconciler.discover_runtimes(strict=True)
            inventory = reconciler.discover_runtimes(
                include_stopped=True, strict=True
            )
        self.assertEqual(running, ["hermes-marlon-company"])
        self.assertEqual(
            reconciler.inactive_runtime_names(running, inventory),
            ["hermes-marlon-personal"],
        )
        self.assertEqual(docker.call_args_list[1].args[:2], ("ps", "-a"))

    def test_release_inventory_propagates_docker_failure(self) -> None:
        with mock.patch.object(
            reconciler,
            "docker",
            return_value=completed(1, stderr="daemon unavailable"),
        ):
            with self.assertRaisesRegex(RuntimeError, "daemon unavailable"):
                reconciler.discover_runtimes(include_stopped=True, strict=True)

    def test_pilot_personal_runtime_is_discovered_as_personal(self) -> None:
        self.assertIsNotNone(reconciler.PERSONAL_PATTERN.fullmatch("hermes-marlon-personal"))
        self.assertIsNotNone(
            reconciler.PERSONAL_PATTERN.fullmatch(
                "hermes-personal-u-0123456789abcdef-personal-1"
            )
        )
        self.assertIsNotNone(
            reconciler.PERSONAL_PATTERN.fullmatch("hermes-marlon-personal-1")
        )
        self.assertIsNotNone(
            reconciler.COMPANY_PATTERN.fullmatch("hermes-marlon-company-1")
        )

    def test_agent_builder_procedure_is_continuously_synced_from_deployed_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lib = pathlib.Path(directory)
            relative = pathlib.Path("skills/hawala/agent-builder/SKILL.md")
            source = lib / relative
            source.parent.mkdir(parents=True)
            source.write_text("Full capability creation procedure.\n")
            entries = {entry["path"]: entry for entry in reconciler.manifest(lib)["files"]}
            self.assertIn(str(relative), entries)
            entry = entries[str(relative)]
            self.assertEqual(entry["source"], str(source))
            self.assertFalse(entry["mode_only"])
            self.assertEqual(entry["sha256"], reconciler.sha256_bytes(source.read_bytes()))
            self.assertEqual((entry["mode"], entry["owner"]), (0o444, 0))

    def test_agent_reach_payload_is_common_to_company_and_personal(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lib = pathlib.Path(directory)
            (lib / "ensure-agent-reach.py").write_text("print('ok')\n", encoding="utf-8")
            skill = lib / "skills" / "hawala" / "agent-reach"
            skill.mkdir(parents=True)
            (skill / "SKILL.md").write_text("---\nname: hawala-agent-reach\n---\n", encoding="utf-8")
            entries = reconciler.manifest(lib)["files"]
        by_path = {entry["path"]: entry for entry in entries}
        self.assertTrue(by_path[".hub/ensure-agent-reach.py"]["common"])
        self.assertTrue(by_path["shared-skills/agent-reach/SKILL.md"]["common"])
        self.assertEqual(by_path[".hub/ensure-agent-reach.py"]["mode"], 0o555)
        self.assertEqual(by_path["shared-skills/agent-reach/SKILL.md"]["mode"], 0o444)

    def test_legacy_skills_helper_is_a_root_owned_common_manifest_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            lib = pathlib.Path(directory)
            helper = lib / reconciler.LEGACY_SKILLS_HELPER_RELATIVE.name
            helper.write_text("print('ok')\n", encoding="utf-8")
            entries = reconciler.manifest(lib)["files"]
        entry = next(
            item
            for item in entries
            if item["path"] == str(reconciler.LEGACY_SKILLS_HELPER_RELATIVE)
        )
        self.assertTrue(entry["common"])
        self.assertEqual(entry["mode"], 0o500)
        self.assertEqual(entry["owner"], 0)
        self.assertFalse(entry["mode_only"])

    def test_release_restart_waits_for_runtime_health(self) -> None:
        with (
            mock.patch.object(reconciler, "docker", return_value=completed(0)) as restart,
            mock.patch.object(
                reconciler,
                "inspect_health",
                side_effect=[(False, "starting"), (True, "ok")],
            ),
            mock.patch.object(reconciler.time, "sleep"),
        ):
            self.assertTrue(reconciler.restart_runtime_and_wait("runtime-1", timeout=10))
        restart.assert_called_once_with("restart", "runtime-1", timeout=10)

    def test_require_converged_rejects_failed_or_remaining_drift(self) -> None:
        self.assertFalse(reconciler.statuses_converged({}))
        self.assertTrue(
            reconciler.statuses_converged(
                {"company": "ok", "personal": "repaired 2; restarted"}
            )
        )
        self.assertFalse(
            reconciler.statuses_converged({"personal": "still_drifted: agent-reach"})
        )
        self.assertFalse(
            reconciler.statuses_converged({"company": "failed restart_after_reconcile"})
        )

    def test_agent_reach_check_covers_default_and_all_child_profiles(self) -> None:
        def fake_exec(*args, **kwargs):
            if args[1:4] == ("test", "-x", "/opt/data/.hub/ensure-agent-reach.py"):
                return completed(0)
            if "mktemp" in args:
                return completed(
                    0,
                    stdout=(
                        "/opt/data/.hub/"
                        ".hawala-agent-reach-stage.A1b2C3\n"
                    ),
                )
            return completed(0)

        with tempfile.TemporaryDirectory() as directory:
            lib = pathlib.Path(directory)
            source = lib / reconciler.AGENT_REACH_SOURCE_RELATIVE
            source.mkdir(parents=True)
            (source / "SKILL.md").write_text("---\nname: hawala-agent-reach\n---\n")
            exec_mock = mock.Mock(side_effect=fake_exec)
            docker_mock = mock.Mock(return_value=completed(0))
            with (
                mock.patch.object(reconciler, "docker_exec", exec_mock),
                mock.patch.object(reconciler, "docker", docker_mock),
            ):
                ok, note = reconciler.inspect_agent_reach("runtime-1", lib)
        self.assertTrue(ok)
        self.assertEqual(note, "ok")
        command = next(
            call.args
            for call in exec_mock.call_args_list
            if "/opt/data/.hub/ensure-agent-reach.py" in call.args
            and "/opt/hermes/.venv/bin/python" in call.args
        )
        self.assertIn("--all-profiles", command)
        self.assertIn("--check", command)
        self.assertIn("--skill-source", command)
        copy_call = next(
            call.args
            for call in docker_mock.call_args_list
            if call.args and call.args[0] == "cp"
        )
        self.assertEqual(
            copy_call[-1],
            "runtime-1:/opt/data/.hub/.hawala-agent-reach-stage.A1b2C3/",
        )

    def test_agent_reach_repair_is_an_explicit_write(self) -> None:
        def fake_exec(*args, **kwargs):
            if "mktemp" in args:
                return completed(
                    0,
                    stdout=(
                        "/opt/data/.hub/"
                        ".hawala-agent-reach-stage.Z9y8X7\n"
                    ),
                )
            return completed(0)

        with tempfile.TemporaryDirectory() as directory:
            lib = pathlib.Path(directory)
            source = lib / reconciler.AGENT_REACH_SOURCE_RELATIVE
            source.mkdir(parents=True)
            (source / "SKILL.md").write_text("---\nname: hawala-agent-reach\n---\n")
            exec_mock = mock.Mock(side_effect=fake_exec)
            with (
                mock.patch.object(reconciler, "docker_exec", exec_mock),
                mock.patch.object(reconciler, "docker", return_value=completed(0)),
            ):
                self.assertTrue(reconciler.repair_agent_reach("runtime-1", lib))
        command = next(
            call.args
            for call in exec_mock.call_args_list
            if "/opt/data/.hub/ensure-agent-reach.py" in call.args
        )
        self.assertIn("--all-profiles", command)
        self.assertIn("--write", command)
        self.assertIn("--skill-source", command)


class UnsupportedSkillReconcileTest(unittest.TestCase):
    def setUp(self) -> None:
        self.data = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.data, ignore_errors=True))
        self.lib = MODULE_PATH.parent

    def test_check_result_controls_reconciler_drift(self) -> None:
        with mock.patch.object(
            reconciler, "docker_exec", side_effect=[completed(3), completed(0)]
        ):
            self.assertFalse(reconciler.inspect_unsupported_skills("runtime-1", self.lib))
            self.assertTrue(reconciler.inspect_unsupported_skills("runtime-1", self.lib))

    def test_reconciler_uses_explicit_check_and_write_modes(self) -> None:
        with mock.patch.object(reconciler, "docker_exec", return_value=completed(0)) as run:
            self.assertTrue(reconciler.inspect_unsupported_skills("runtime-1", self.lib))
            self.assertTrue(
                reconciler.repair_unsupported_skills(self.data.parent, "runtime-1", self.lib)
            )
        self.assertEqual(run.call_args_list[0].args[-1], "--check")
        self.assertEqual(run.call_args_list[1].args[-1], "--write")
        for call in run.call_args_list:
            self.assertEqual(call.args[1], "python3")
            self.assertEqual(
                call.args[2],
                "/opt/data/.hub/ensure-legacy-skills-disabled.py",
            )
            self.assertEqual(call.args[3], "/opt/data")


if __name__ == "__main__":
    unittest.main()
