import importlib.machinery
import importlib.util
import pathlib
import tempfile
import unittest
from unittest import mock

import yaml


MODULE_PATH = pathlib.Path(__file__).with_name("sync-skills-visibility.py")
SPEC = importlib.util.spec_from_loader(
    "sync_skills_visibility",
    importlib.machinery.SourceFileLoader("sync_skills_visibility", str(MODULE_PATH)),
)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MODULE)


RUNTIME_CONFIG = {
    "model": {"default": "gpt-5.4"},
    "platforms": {"slack": {"enabled": True}},
    "skills": {
        "disabled": ["legacy-workflow"],
        "platform_disabled": {"slack": ["comfyui", "manim", "smart-home"]},
    },
}


def run_cli(argv: list[str]) -> int:
    with mock.patch("sys.argv", ["sync-skills-visibility.py", *argv]):
        return MODULE.main()


class SkillsSectionTests(unittest.TestCase):
    def test_normalizes_sorts_and_deduplicates(self) -> None:
        section = MODULE.skills_section({
            "skills": {
                "disabled": "solo-skill",
                "platform_disabled": {"slack": ["b-skill", "a-skill", "b-skill", " "]},
            }
        })
        self.assertEqual(section["disabled"], ["solo-skill"])
        self.assertEqual(section["platform_disabled"], {"slack": ["a-skill", "b-skill"]})

    def test_missing_section_means_nothing_hidden(self) -> None:
        section = MODULE.skills_section({})
        self.assertEqual(section, {"disabled": [], "platform_disabled": {}})

    def test_rejects_invalid_skill_and_platform_names(self) -> None:
        with self.assertRaisesRegex(ValueError, "invalid skill name"):
            MODULE.skills_section({"skills": {"disabled": ["bad name!"]}})
        with self.assertRaisesRegex(ValueError, "invalid platform name"):
            MODULE.skills_section({"skills": {"platform_disabled": {"Slack Prod": []}}})


class DriftTests(unittest.TestCase):
    def test_no_drift_between_identical_sections(self) -> None:
        section = MODULE.skills_section(RUNTIME_CONFIG)
        self.assertEqual(MODULE.diff_lines(section, section), [])

    def test_reports_both_directions_of_drift(self) -> None:
        manifest = MODULE.skills_section(RUNTIME_CONFIG)
        runtime = MODULE.skills_section({
            "skills": {
                "disabled": ["legacy-workflow"],
                "platform_disabled": {"slack": ["comfyui", "extra-hidden"]},
            }
        })
        lines = MODULE.diff_lines(manifest, runtime)
        self.assertTrue(any("manim should be disabled but is exposed" in line for line in lines))
        self.assertTrue(any("extra-hidden is disabled but the manifest does not say so" in line for line in lines))


class CliTests(unittest.TestCase):
    def setup_files(self, directory: str, manifest_skills: dict | None) -> tuple[pathlib.Path, pathlib.Path]:
        config = pathlib.Path(directory) / "config.yaml"
        config.write_text(yaml.safe_dump(RUNTIME_CONFIG), encoding="utf-8")
        config.chmod(0o600)
        manifest = pathlib.Path(directory) / "skills-visibility.yaml"
        manifest.write_text(
            yaml.safe_dump({"schema_version": 1, "skills": manifest_skills or {}}),
            encoding="utf-8",
        )
        return config, manifest

    def test_export_prints_the_runtime_state_as_manifest(self) -> None:
        import io

        with tempfile.TemporaryDirectory() as directory:
            config, _ = self.setup_files(directory, None)
            stdout = io.StringIO()
            with mock.patch("sys.stdout", stdout):
                code = run_cli(["--config", str(config), "--export"])
            self.assertEqual(code, 0)
            exported = yaml.safe_load(stdout.getvalue())
            self.assertEqual(exported["schema_version"], 1)
            self.assertEqual(exported["skills"]["platform_disabled"]["slack"], ["comfyui", "manim", "smart-home"])

    def test_empty_manifest_enforces_nothing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config, manifest = self.setup_files(directory, {"disabled": [], "platform_disabled": {"slack": []}})
            self.assertEqual(run_cli(["--config", str(config), "--manifest", str(manifest), "--check"]), 0)
            before = config.read_text(encoding="utf-8")
            self.assertEqual(run_cli(["--config", str(config), "--manifest", str(manifest), "--write"]), 0)
            self.assertEqual(config.read_text(encoding="utf-8"), before)

    def test_check_passes_in_sync_and_flags_drift(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config, manifest = self.setup_files(directory, RUNTIME_CONFIG["skills"])
            self.assertEqual(run_cli(["--config", str(config), "--manifest", str(manifest), "--check"]), 0)
            drifted = dict(RUNTIME_CONFIG)
            drifted["skills"] = {"disabled": [], "platform_disabled": {"slack": ["comfyui"]}}
            config.write_text(yaml.safe_dump(drifted), encoding="utf-8")
            self.assertEqual(run_cli(["--config", str(config), "--manifest", str(manifest), "--check"]), 3)

    def test_write_enforces_manifest_with_backup_and_preserves_the_rest(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config, manifest = self.setup_files(directory, RUNTIME_CONFIG["skills"])
            stripped = {"model": RUNTIME_CONFIG["model"], "platforms": RUNTIME_CONFIG["platforms"]}
            config.write_text(yaml.safe_dump(stripped), encoding="utf-8")
            config.chmod(0o600)
            self.assertEqual(run_cli(["--config", str(config), "--manifest", str(manifest), "--write"]), 0)
            merged = yaml.safe_load(config.read_text(encoding="utf-8"))
            self.assertEqual(merged["skills"]["platform_disabled"]["slack"], ["comfyui", "manim", "smart-home"])
            self.assertEqual(merged["model"], RUNTIME_CONFIG["model"])
            self.assertEqual(merged["platforms"], RUNTIME_CONFIG["platforms"])
            self.assertEqual(config.stat().st_mode & 0o777, 0o600)
            backups = list(pathlib.Path(directory).glob("config.yaml.pre-skills-sync-*"))
            self.assertEqual(len(backups), 1)
            self.assertEqual(yaml.safe_load(backups[0].read_text(encoding="utf-8")), stripped)
            # Second write is a no-op: no change, no extra backup.
            self.assertEqual(run_cli(["--config", str(config), "--manifest", str(manifest), "--write"]), 0)
            self.assertEqual(len(list(pathlib.Path(directory).glob("config.yaml.pre-skills-sync-*"))), 1)

    def test_repo_manifest_parses_and_starts_unadopted(self) -> None:
        section = MODULE.skills_section(
            yaml.safe_load(pathlib.Path(MODULE.MANIFEST_PATH).read_text(encoding="utf-8"))
        )
        self.assertTrue(MODULE.manifest_is_empty(section))


if __name__ == "__main__":
    unittest.main()
