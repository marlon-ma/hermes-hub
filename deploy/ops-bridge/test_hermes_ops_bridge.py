"""Security-critical decision logic of the ops bridge, without a socket."""

from __future__ import annotations

import importlib.util
import os
import pathlib
import tempfile
import unittest
from unittest import mock


os.environ["HERMES_OPS_TOKEN"] = "test-token"
os.environ["HERMES_OPS_SOCKET"] = "/tmp/hermes-ops-test.sock"
PATH = pathlib.Path(__file__).with_name("hermes_ops_bridge.py")
SPEC = importlib.util.spec_from_file_location("hermes_ops_bridge_test", PATH)
assert SPEC and SPEC.loader
BRIDGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BRIDGE)


class ValidateArgsTests(unittest.TestCase):
    def test_shell_metacharacters_are_rejected(self) -> None:
        for evil in ("x; rm -rf /", "x | cat", "$(id)", "`id`", "x && y", "a b"):
            with self.assertRaises(BRIDGE.OpsError):
                BRIDGE.validate_args(["log", "--oneline", evil])

    def test_basic_git_args_pass(self) -> None:
        self.assertEqual(
            BRIDGE.validate_args(["log", "--oneline", "-20"]),
            ["log", "--oneline", "-20"],
        )
        self.assertEqual(
            BRIDGE.validate_args(["show", "dae6880"]),
            ["show", "dae6880"],
        )

    def test_empty_and_oversized_argv_are_rejected(self) -> None:
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.validate_args([])
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.validate_args(["x"] * 40)


class RepoPathTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tempdir.cleanup)
        self._root = pathlib.Path(self._tempdir.name).resolve()
        self._original = BRIDGE.REPO_ROOT
        BRIDGE.REPO_ROOT = self._root
        self.addCleanup(setattr, BRIDGE, "REPO_ROOT", self._original)

    def test_normal_path_resolves_inside_the_repo(self) -> None:
        target = BRIDGE.repo_abs_path("hermes-hub/app/api/route.ts")
        self.assertEqual(target, self._root / "hermes-hub" / "app" / "api" / "route.ts")

    def test_escapes_are_refused(self) -> None:
        for bad in ("../outside", "/etc/passwd", "a/../../etc/passwd", "..", ""):
            with self.assertRaises(BRIDGE.OpsError):
                BRIDGE.repo_abs_path(bad)

    def test_secret_shaped_paths_are_refused(self) -> None:
        for bad in ("hub.env", "config/token.json", "deploy/secret.txt", "keys/id_rsa"):
            with self.assertRaises(BRIDGE.OpsError):
                BRIDGE.repo_abs_path(bad)


class AllowlistTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tempdir.cleanup)
        self._root = pathlib.Path(self._tempdir.name).resolve()
        self._original = BRIDGE.REPO_ROOT
        BRIDGE.REPO_ROOT = self._root
        self.addCleanup(setattr, BRIDGE, "REPO_ROOT", self._original)
        script = self._root / "deploy" / "release.sh"
        script.parent.mkdir(parents=True)
        script.write_text("#!/usr/bin/env bash\n", encoding="utf-8")

    def test_git_read_rejects_unlisted_verbs(self) -> None:
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.repo_read({"argv": ["checkout", "main"]})
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.repo_read({"argv": ["push"]})
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.repo_read({"argv": ["reset", "--hard"]})

    def test_service_rejects_unknown_units_and_actions(self) -> None:
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.service_op({"action": "status", "unit": "anything.service"})
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.service_op({"action": "kill", "unit": "hermes-hub-test"})

    def test_release_only_accepts_staging_and_prod(self) -> None:
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.release_op({"target": "production"})
        with mock.patch.object(BRIDGE, "_start_job", return_value={"ok": True, "job_id": "x"}):
            self.assertEqual(BRIDGE.release_op({"target": "staging"})["ok"], True)
            self.assertEqual(BRIDGE.release_op({"target": "prod"})["ok"], True)

    def test_unknown_job_is_404(self) -> None:
        with self.assertRaises(BRIDGE.OpsError) as raised:
            BRIDGE.job_status("nope")
        self.assertEqual(raised.exception.status, 404)


class RepoEditTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tempdir.cleanup)
        self._root = pathlib.Path(self._tempdir.name).resolve()
        self._original = BRIDGE.REPO_ROOT
        BRIDGE.REPO_ROOT = self._root
        self.addCleanup(setattr, BRIDGE, "REPO_ROOT", self._original)
        self._original_token = BRIDGE.GITHUB_TOKEN
        BRIDGE.GITHUB_TOKEN = ""
        self.addCleanup(setattr, BRIDGE, "GITHUB_TOKEN", self._original_token)

    def test_edit_commits_and_reports_unpushed_without_a_token(self) -> None:
        with mock.patch.object(BRIDGE.subprocess, "run") as run:
            run.side_effect = [
                mock.Mock(returncode=0, stdout="", stderr=""),           # add
                mock.Mock(returncode=0, stdout="", stderr=""),           # commit
                mock.Mock(returncode=0, stdout="abc123\n", stderr=""),   # rev-parse
            ]
            result = BRIDGE.repo_edit({
                "files": [{"path": "docs/new.md", "content": "# hi"}],
                "message": "docs: add a note",
            })
        self.assertTrue(result["committed"])
        self.assertFalse(result["pushed"])
        self.assertEqual(result["commit_sha"], "abc123")
        self.assertTrue((self._root / "docs" / "new.md").is_file())

    def test_edit_refuses_secret_paths(self) -> None:
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.repo_edit({
                "files": [{"path": "hub.env", "content": "SECRET=1"}],
                "message": "add env file",
            })

    def test_edit_rejects_bad_messages_and_missing_files(self) -> None:
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.repo_edit({"files": [], "message": "x"})
        with self.assertRaises(BRIDGE.OpsError):
            BRIDGE.repo_edit({
                "files": [{"path": "a.txt", "content": "x"}],
                "message": "x",
            })


class AuditTests(unittest.TestCase):
    def test_audit_never_raises_on_write_failure(self) -> None:
        with mock.patch.object(BRIDGE.pathlib.Path, "open", side_effect=OSError):
            BRIDGE.audit("v1/repo/read", "{}", "ok", 1)  # must not raise


if __name__ == "__main__":
    unittest.main()
