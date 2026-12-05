"""Tests for the in-container persona/skills helper."""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

import yaml

MODULE_PATH = pathlib.Path(__file__).resolve().parent / "personal_ops_helper.py"
spec = importlib.util.spec_from_file_location("personal_ops_helper", MODULE_PATH)
helper = importlib.util.module_from_spec(spec)
sys.modules["personal_ops_helper"] = helper
spec.loader.exec_module(helper)


class HelperHomeCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        patcher = mock.patch.object(helper, "HERMES_HOME", self.home)
        patcher.start()
        self.addCleanup(patcher.stop)

    def write_config(self, config: dict) -> None:
        (self.home / "config.yaml").write_text(
            yaml.safe_dump(config, sort_keys=False), encoding="utf-8"
        )

    def read_config(self) -> dict:
        return yaml.safe_load((self.home / "config.yaml").read_text(encoding="utf-8"))


class SoulTest(HelperHomeCase):
    def test_write_backs_up_and_reads_back(self) -> None:
        (self.home / "SOUL.md").write_text("# Old soul\n", encoding="utf-8")
        helper.op_soul_write({"content": "# New soul"})
        self.assertEqual((self.home / "SOUL.md").read_text(encoding="utf-8"), "# New soul\n")
        backups = list(self.home.glob("SOUL.md.bak-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(encoding="utf-8"), "# Old soul\n")
        read = helper.op_soul_read({})
        self.assertEqual(read["content"], "# New soul\n")

    def test_rejects_empty_and_oversized(self) -> None:
        with self.assertRaises(helper.HelperError):
            helper.op_soul_write({"content": "   "})
        with self.assertRaises(helper.HelperError):
            helper.op_soul_write({"content": "x" * (helper.SOUL_MAX_CHARS + 1)})


class SkillsTest(HelperHomeCase):
    def _make_skill(self, root: pathlib.Path, category: str, name: str, description: str) -> None:
        directory = root / category / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: {description}\n---\n# {name}\n",
            encoding="utf-8",
        )

    def test_lists_builtin_and_local_with_enabled_state(self) -> None:
        builtin = self.home / "vendored-skills"
        self._make_skill(builtin, "github", "github-issues", "Work with GitHub issues")
        self._make_skill(self.home / "skills", "agents", "fintech-pulse", "Owner agent")
        self.write_config({"skills": {"disabled": ["github-issues"]}})
        with mock.patch.object(helper, "BUILTIN_SKILLS_DIR", builtin):
            result = helper.op_skills_list({})
        by_name = {entry["name"]: entry for entry in result["skills"]}
        self.assertEqual(by_name["github-issues"]["source"], "builtin")
        self.assertFalse(by_name["github-issues"]["enabled"])
        self.assertEqual(by_name["fintech-pulse"]["source"], "local")
        self.assertTrue(by_name["fintech-pulse"]["enabled"])

    def test_toggle_round_trips_disabled_list(self) -> None:
        self.write_config({"skills": {"disabled": []}})
        helper.op_skill_toggle({"name": "rss-digest", "enabled": False})
        self.assertEqual(self.read_config()["skills"]["disabled"], ["rss-digest"])
        helper.op_skill_toggle({"name": "rss-digest", "enabled": True})
        self.assertEqual(self.read_config()["skills"]["disabled"], [])

    def test_toggle_rejects_bad_names(self) -> None:
        self.write_config({})
        for bad in ("", "-lead-dash", "Has Space", "../escape"):
            with self.assertRaises(helper.HelperError):
                helper.op_skill_toggle({"name": bad, "enabled": True})


class WebhookEnableTest(HelperHomeCase):
    def test_enables_webhook_platform_without_clobbering_other_platforms(self) -> None:
        self.write_config({"platforms": {"api_server": {"enabled": True}}})
        first = helper.op_webhook_enable({})
        self.assertTrue(first["changed"])
        second = helper.op_webhook_enable({})
        self.assertFalse(second["changed"])
        config = self.read_config()
        self.assertTrue(config["platforms"]["webhook"]["enabled"])
        self.assertTrue(config["platforms"]["api_server"]["enabled"])
        # Only the first enable writes a backup.
        self.assertEqual(len(list(self.home.glob("config.yaml.pre-platforms-*"))), 1)


if __name__ == "__main__":
    unittest.main()
