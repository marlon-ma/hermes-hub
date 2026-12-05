from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import unittest
from unittest import mock


PATH = pathlib.Path(__file__).with_name("hermes_runtime_worker.py")
SPEC = importlib.util.spec_from_file_location("runtime_lifecycle_worker", PATH)
assert SPEC and SPEC.loader
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

RUNTIME_ID = "11111111-2222-4333-8444-555555555555"
INSTALLATION_ID = "a1111111-2222-4333-8444-555555555555"


def target() -> object:
    return WORKER.RuntimeTarget(RUNTIME_ID, {
        "api_key": "test-key",
        "base_url": "http://127.0.0.1:9201",
        "container_ref": "hermes-personal",
        "profile": "default",
        "workspace_mode": "personal",
    })


def runtime() -> object:
    instance = object.__new__(WORKER.HermesRuntime)
    instance.targets = {RUNTIME_ID: target()}
    return instance


class LifecycleControlTests(unittest.TestCase):
    def test_pause_pauses_each_enabled_profile_cron_without_a_shell(self) -> None:
        calls: list[tuple[list[str], dict[str, object]]] = []

        def run(command: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            calls.append((command, kwargs))
            if command[-3:] == ["cron", "list", "--json"]:
                return subprocess.CompletedProcess(command, 0, json.dumps([
                    {"id": "daily-digest", "enabled": True},
                    {"id": "already-paused", "enabled": False},
                ]), "")
            return subprocess.CompletedProcess(command, 0, "", "")

        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            result = runtime().run_lifecycle_control({
                "action": "pause",
                "installation_id": INSTALLATION_ID,
                "profile": "fintech-digest",
                "runtime_id": RUNTIME_ID,
            })

        prefix = [
            "docker", "exec", "-i", "--user", "10000:10000",
            "--env", "HERMES_HOME=/opt/data/profiles/fintech-digest",
            "hermes-personal", "hermes",
        ]
        self.assertEqual(result, {"status": "paused", "scheduled_work_blocked": True})
        self.assertEqual(calls, [
            (prefix + ["cron", "list", "--json"], {
                "capture_output": True, "check": False, "text": True, "timeout": 30,
            }),
            (prefix + ["cron", "pause", "daily-digest"], {
                "capture_output": True, "check": False, "text": True, "timeout": 30,
            }),
        ])

    def test_archive_archives_only_the_profile_kanban_tasks(self) -> None:
        calls: list[list[str]] = []

        def run(command: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            calls.append(command)
            if command[-3:] == ["cron", "list", "--json"]:
                return subprocess.CompletedProcess(command, 0, "[]", "")
            if command[-3:] == ["kanban", "list", "--json"]:
                return subprocess.CompletedProcess(command, 0, json.dumps([
                    {"id": "t_digest", "assignee": "fintech-digest"},
                    {"id": "t_other", "assignee": "another-profile"},
                ]), "")
            return subprocess.CompletedProcess(command, 0, "", "")

        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            result = runtime().run_lifecycle_control({
                "action": "archive",
                "installation_id": INSTALLATION_ID,
                "profile": "fintech-digest",
                "runtime_id": RUNTIME_ID,
            })

        prefix = [
            "docker", "exec", "-i", "--user", "10000:10000",
            "--env", "HERMES_HOME=/opt/data/profiles/fintech-digest",
            "hermes-personal", "hermes",
        ]
        self.assertEqual(result, {"status": "archived", "scheduled_work_blocked": True})
        self.assertEqual(calls, [
            prefix + ["cron", "list", "--json"],
            prefix + ["kanban", "list", "--json"],
            prefix + ["kanban", "archive", "t_digest"],
        ])

    def test_delete_archives_live_cards_then_removes_the_profile_as_default(self) -> None:
        calls: list[tuple[list[str], int]] = []

        def run(command: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
            calls.append((command, int(kwargs.get("timeout", 0))))
            if command[-3:] == ["kanban", "list", "--json"]:
                return subprocess.CompletedProcess(command, 0, json.dumps([
                    {"id": "t_live", "assignee": "fintech-digest", "status": "todo"},
                    {"id": "t_done", "assignee": "fintech-digest", "status": "archived"},
                    {"id": "t_other", "assignee": "another-profile", "status": "todo"},
                ]), "")
            return subprocess.CompletedProcess(command, 0, "", "")

        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            result = runtime().run_lifecycle_control({
                "action": "delete",
                "installation_id": INSTALLATION_ID,
                "profile": "fintech-digest",
                "runtime_id": RUNTIME_ID,
            })

        profile_prefix = [
            "docker", "exec", "-i", "--user", "10000:10000",
            "--env", "HERMES_HOME=/opt/data/profiles/fintech-digest",
            "hermes-personal", "hermes",
        ]
        default_prefix = [
            "docker", "exec", "-i", "--user", "10000:10000",
            "--env", "HERMES_HOME=/opt/data",
            "hermes-personal", "hermes",
        ]
        self.assertEqual(result, {"status": "deleted", "scheduled_work_blocked": True, "profile_removed": True})
        self.assertEqual([command for command, _ in calls], [
            profile_prefix + ["kanban", "list", "--json"],
            profile_prefix + ["kanban", "archive", "t_live"],
            default_prefix + ["profile", "delete", "fintech-digest", "--yes"],
        ])
        # The profile delete stops backends and walks the tree; it gets longer.
        self.assertEqual(calls[-1][1], 120)

    def test_delete_tolerates_a_profile_that_is_already_gone(self) -> None:
        def run(command: list[str], **_kwargs: object) -> subprocess.CompletedProcess[str]:
            if command[-3:] == ["kanban", "list", "--json"]:
                return subprocess.CompletedProcess(command, 0, "[]", "")
            if command[-4:-1] == ["profile", "delete", "fintech-digest"]:
                return subprocess.CompletedProcess(command, 1, "", "Error: Profile 'fintech-digest' does not exist.")
            return subprocess.CompletedProcess(command, 0, "", "")

        with mock.patch.object(WORKER.subprocess, "run", side_effect=run):
            result = runtime().run_lifecycle_control({
                "action": "delete",
                "installation_id": INSTALLATION_ID,
                "profile": "fintech-digest",
                "runtime_id": RUNTIME_ID,
            })
        self.assertEqual(result, {"status": "deleted", "scheduled_work_blocked": True, "profile_removed": False})

    def test_delete_never_touches_the_default_profile(self) -> None:
        with mock.patch.object(WORKER.subprocess, "run") as run:
            with self.assertRaises(RuntimeError):
                runtime().run_lifecycle_control({
                    "action": "delete",
                    "installation_id": INSTALLATION_ID,
                    "profile": "default",
                    "runtime_id": RUNTIME_ID,
                })
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
