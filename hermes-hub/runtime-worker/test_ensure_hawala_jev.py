from __future__ import annotations

import importlib.util
import io
import json
import pathlib
import tempfile
import unittest
from contextlib import redirect_stdout

import yaml

MODULE_PATH = pathlib.Path(__file__).with_name("ensure-hawala-jev.py")
SPEC = importlib.util.spec_from_file_location("ensure_hawala_jev", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

PLUGIN_SOURCE = pathlib.Path(__file__).resolve().parent.parent / "agent-plugins" / "hawala-jev"


class EnsureHawalaJevTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.data_dir = pathlib.Path(self.temp.name) / "data"
        self.data_dir.mkdir(mode=0o700)
        self.config = self.data_dir / "config.yaml"
        self.config.write_text(
            "model:\n  default: x\nplugins:\n  enabled:\n  - hawala-memory\n  entries:\n    hawala-memory:\n      allow_tool_override: false\n",
            encoding="utf-8",
        )
        self.config.chmod(0o600)

    def run_main(self, *extra: str) -> dict:
        out = io.StringIO()
        with redirect_stdout(out):
            code = MODULE.main([
                "--config", str(self.config), "--data-dir", str(self.data_dir),
                "--source", str(PLUGIN_SOURCE), *extra,
            ])
        self.assertEqual(code, 0, out.getvalue())
        return json.loads(out.getvalue())

    def test_dry_run_reports_without_writing(self) -> None:
        report = self.run_main("--dry-run")
        self.assertTrue(report["config_changed"])
        self.assertIn("plugins/hawala-jev/__init__.py", report["files_changed"])
        self.assertIn("skills/hawala/jev/SKILL.md", report["files_changed"])
        self.assertFalse((self.data_dir / "plugins").exists())
        self.assertNotIn("hawala-jev", self.config.read_text(encoding="utf-8"))

    def test_write_converges_then_is_a_no_op(self) -> None:
        first = self.run_main("--write")
        self.assertTrue(first["restart_required"])
        config = yaml.safe_load(self.config.read_text(encoding="utf-8"))
        self.assertEqual(config["plugins"]["enabled"], ["hawala-memory", "hawala-jev"])
        # Untouched neighbours and file mode survive the rewrite.
        self.assertEqual(config["plugins"]["entries"], {"hawala-memory": {"allow_tool_override": False}})
        self.assertEqual(config["model"], {"default": "x"})
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        plugin = self.data_dir / "plugins" / "hawala-jev"
        self.assertEqual((plugin / "jev_decisions" / "client.py").stat().st_mode & 0o777, 0o444)
        self.assertEqual(plugin.stat().st_mode & 0o777, 0o555)

        second = self.run_main("--write")
        self.assertEqual(second["files_changed"], [])
        self.assertFalse(second["config_changed"])
        self.assertEqual(second["summary"], "already converged, nothing to do")

    def test_root_rewrite_preserves_runtime_config_owner(self) -> None:
        from unittest import mock
        from types import SimpleNamespace
        original_stat = pathlib.Path.stat
        def stat(path, *args, **kwargs):
            if path == self.config:
                return SimpleNamespace(st_mode=0o100600, st_uid=1001, st_gid=1002)
            return original_stat(path, *args, **kwargs)
        with mock.patch.object(pathlib.Path, "stat", stat), \
             mock.patch.object(MODULE.os, "geteuid", return_value=0), \
             mock.patch.object(MODULE.os, "chown") as chown:
            self.assertTrue(MODULE.ensure_enabled(self.config, write=True))
        chown.assert_called_once()
        self.assertEqual(chown.call_args.args[1:], (1001, 1002))
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)

    def test_drifted_file_is_repaired(self) -> None:
        self.run_main("--write")
        target = self.data_dir / "plugins" / "hawala-jev" / "plugin.yaml"
        target.chmod(0o644)
        target.write_text("name: tampered\n", encoding="utf-8")
        report = self.run_main("--write")
        self.assertEqual(report["files_changed"], ["plugins/hawala-jev/plugin.yaml"])
        self.assertIn("name: hawala-jev", target.read_text(encoding="utf-8"))

    def test_incomplete_source_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            err = io.StringIO()
            import contextlib
            with contextlib.redirect_stderr(err):
                code = MODULE.main(["--config", str(self.config), "--data-dir", str(self.data_dir), "--source", directory, "--write"])
        self.assertEqual(code, 1)
        self.assertIn("incomplete", err.getvalue())


if __name__ == "__main__":
    unittest.main()
