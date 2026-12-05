import importlib.util
import pathlib
import tempfile
import unittest

import yaml

from runtime_config_baseline import OPTIMIZED_BASELINE, apply_baseline, baseline_keys


MODULE_PATH = pathlib.Path(__file__).with_name("align-runtime-config.py")
SPEC = importlib.util.spec_from_file_location("align_runtime_config", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


PERSONAL_STYLE_CONFIG = {
    "model": {"default": "gpt-5.4", "provider": "openai-api"},
    "security": {"redact_secrets": True},
    "mcp_servers": {"hawala-hub": {"url": "http://agent-registry:8791/mcp", "enabled": True}},
    "platforms": {"api_server": {"enabled": True}},
    "agent": {"verify_on_stop": False},
}


class ApplyBaselineTests(unittest.TestCase):
    def test_merges_baseline_and_reports_changed_keys(self) -> None:
        merged, changed = apply_baseline(PERSONAL_STYLE_CONFIG)
        self.assertEqual(set(changed), baseline_keys())
        # Untouched sections and sibling keys pass through.
        self.assertEqual(merged["model"], PERSONAL_STYLE_CONFIG["model"])
        self.assertEqual(merged["agent"]["verify_on_stop"], False)
        self.assertEqual(merged["agent"]["max_turns"], 90)
        self.assertEqual(merged["agent"]["gateway_timeout"], 600)
        self.assertEqual(merged["session_reset"]["idle_minutes"], 240)
        # Per-model context windows land on both gateway aliases.
        gateway = merged["providers"]["model-gateway"]
        self.assertEqual(gateway["api"], "http://model-gateway:8787/v1")
        self.assertEqual(
            gateway["models"][0],
            {"id": "openai-codex/gpt-5.6-terra", "context_length": 200000},
        )
        self.assertEqual(
            gateway["models"][3],
            {"id": "deepseek-v4-flash", "context_length": 262144},
        )
        self.assertEqual(
            merged["providers"]["hermes-model-gateway"]["models"][5],
            {"id": "gpt-5.4", "context_length": 200000},
        )

    def test_is_idempotent(self) -> None:
        merged, _ = apply_baseline(PERSONAL_STYLE_CONFIG)
        again, changed = apply_baseline(merged)
        self.assertEqual(changed, [])
        self.assertEqual(again, merged)

    def test_does_not_mutate_the_input(self) -> None:
        apply_baseline(PERSONAL_STYLE_CONFIG)
        self.assertNotIn("gateway_timeout", PERSONAL_STYLE_CONFIG["agent"])


class AlignScriptTests(unittest.TestCase):
    def write_config(self, directory: str, content: dict) -> pathlib.Path:
        path = pathlib.Path(directory) / "config.yaml"
        path.write_text(yaml.safe_dump(content), encoding="utf-8")
        path.chmod(0o600)
        return path

    def test_dry_run_changes_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_config(directory, PERSONAL_STYLE_CONFIG)
            before = path.read_text(encoding="utf-8")
            self.assertEqual(MODULE.align(path, write=False), 0)
            self.assertEqual(path.read_text(encoding="utf-8"), before)
            self.assertEqual(list(pathlib.Path(directory).glob("*.pre-align-*")), [])

    def test_write_applies_baseline_with_backup_and_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_config(directory, PERSONAL_STYLE_CONFIG)
            original = path.read_text(encoding="utf-8")
            self.assertEqual(MODULE.align(path, write=True), 0)
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            for section, values in OPTIMIZED_BASELINE.items():
                if isinstance(values, dict):
                    for key, expected in values.items():
                        self.assertEqual(config[section][key], expected)
                else:
                    self.assertEqual(config[section], values)
            self.assertEqual(config["agent"]["max_turns"], 90)
            self.assertEqual(config["display"]["tool_progress"], "all")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            backups = list(pathlib.Path(directory).glob("config.yaml.pre-align-*"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_text(encoding="utf-8"), original)
            self.assertEqual(backups[0].stat().st_mode & 0o777, 0o600)

    def test_second_write_is_a_no_op(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = self.write_config(directory, PERSONAL_STYLE_CONFIG)
            self.assertEqual(MODULE.align(path, write=True), 0)
            aligned = path.read_text(encoding="utf-8")
            self.assertEqual(MODULE.align(path, write=True), 0)
            self.assertEqual(path.read_text(encoding="utf-8"), aligned)
            # No second backup for a no-op run.
            self.assertEqual(len(list(pathlib.Path(directory).glob("*.pre-align-*"))), 1)

    def test_rejects_symlinks_and_non_mappings(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            target = self.write_config(directory, PERSONAL_STYLE_CONFIG)
            link = pathlib.Path(directory) / "link.yaml"
            link.symlink_to(target)
            self.assertEqual(MODULE.align(link, write=True), 2)
            scalar = pathlib.Path(directory) / "scalar.yaml"
            scalar.write_text("just a string\n", encoding="utf-8")
            self.assertEqual(MODULE.align(scalar, write=True), 2)


if __name__ == "__main__":
    unittest.main()
