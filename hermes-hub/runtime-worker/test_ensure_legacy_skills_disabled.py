"""The disabler that keeps dead-end skills out of the agent's discovery path.

Both skills it targets ship with the Hermes image and describe a setup this
deployment does not have: himalaya's binary is absent, and google-workspace's
scripts want a user-owned OAuth client (the Hub used to overwrite them with a
gateway proxy, which is gone — apps go through Composio now). An agent that
follows either one reaches a dead end, so provisioning and the reconciler both
converge every profile through this helper.
"""

from __future__ import annotations

import importlib.util
import io
import pathlib
import shutil
import tempfile
import unittest


PATH = pathlib.Path(__file__).with_name("ensure-legacy-skills-disabled.py")
SPEC = importlib.util.spec_from_file_location("ensure_legacy_skills_disabled_test", PATH)
assert SPEC and SPEC.loader
HELPER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HELPER)


class DisableUnsupportedSkillsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root, True)

    def _install(self, home: pathlib.Path, relative: pathlib.Path, body: str = "# skill\n") -> pathlib.Path:
        path = home / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")
        return path

    def _install_both(self, home: pathlib.Path) -> None:
        for relative, _label in HELPER.UNSUPPORTED_SKILLS:
            self._install(home, relative)

    def _converge(self, *, write: bool) -> tuple[int, str]:
        output = io.StringIO()
        code = HELPER.converge_unsupported_skills(self.root, write=write, output=output)
        return code, output.getvalue()

    def test_check_reports_drift_without_touching_anything(self) -> None:
        self._install_both(self.root)
        code, report = self._converge(write=False)
        self.assertEqual(code, HELPER.EXIT_DRIFT)
        self.assertIn("google-workspace", report)
        self.assertIn("himalaya", report)
        for relative, _label in HELPER.UNSUPPORTED_SKILLS:
            self.assertTrue((self.root / relative).is_file(), "check must not write")

    def test_write_renames_both_skills_out_of_the_discovery_path(self) -> None:
        self._install_both(self.root)
        code, _ = self._converge(write=True)
        self.assertEqual(code, 0)
        for relative, _label in HELPER.UNSUPPORTED_SKILLS:
            self.assertFalse((self.root / relative).exists())
            disabled = (self.root / relative).with_name(
                relative.name + HELPER.DISABLED_SUFFIX
            )
            self.assertTrue(disabled.is_file(), f"{relative} was deleted, not renamed")

    def test_content_is_preserved_so_a_restore_is_one_mv(self) -> None:
        relative, _label = HELPER.UNSUPPORTED_SKILLS[0]
        self._install(self.root, relative, "original body\n")
        self._converge(write=True)
        disabled = (self.root / relative).with_name(relative.name + HELPER.DISABLED_SUFFIX)
        self.assertEqual(disabled.read_text(encoding="utf-8"), "original body\n")

    def test_a_second_run_is_a_no_op_and_reports_converged(self) -> None:
        self._install_both(self.root)
        self._converge(write=True)
        code, report = self._converge(write=True)
        self.assertEqual(code, 0)
        self.assertIn("already disabled or absent", report)

    def test_check_on_a_converged_runtime_reports_no_drift(self) -> None:
        self._install_both(self.root)
        self._converge(write=True)
        code, report = self._converge(write=False)
        self.assertEqual(code, 0)
        self.assertIn("converged", report)

    def test_a_runtime_that_never_had_the_skills_is_already_converged(self) -> None:
        code, _ = self._converge(write=False)
        self.assertEqual(code, 0)

    def test_a_reinstalled_skill_is_disabled_again_without_clobbering_evidence(self) -> None:
        relative, _label = HELPER.UNSUPPORTED_SKILLS[0]
        self._install(self.root, relative, "first\n")
        self._converge(write=True)
        self._install(self.root, relative, "second\n")
        self._converge(write=True)
        base = (self.root / relative).with_name(relative.name + HELPER.DISABLED_SUFFIX)
        self.assertEqual(base.read_text(encoding="utf-8"), "first\n")
        self.assertEqual(base.with_name(base.name + ".2").read_text(encoding="utf-8"), "second\n")

    def test_child_profiles_are_converged_too(self) -> None:
        relative, _label = HELPER.UNSUPPORTED_SKILLS[0]
        child = self.root / "profiles" / "research"
        child.mkdir(parents=True)
        self._install(child, relative)
        code, _ = self._converge(write=False)
        self.assertEqual(code, HELPER.EXIT_DRIFT)
        self._converge(write=True)
        self.assertFalse((child / relative).exists())

    def test_the_default_profile_alias_is_not_walked_twice(self) -> None:
        (self.root / "profiles" / "default").mkdir(parents=True)
        homes = HELPER.profile_homes(self.root)
        self.assertEqual(homes, [self.root])

    def test_a_symlinked_profiles_directory_is_refused(self) -> None:
        elsewhere = self.root.parent / "elsewhere"
        elsewhere.mkdir()
        self.addCleanup(shutil.rmtree, elsewhere, True)
        (self.root / "profiles").symlink_to(elsewhere)
        with self.assertRaises(ValueError):
            HELPER.profile_homes(self.root)

    def test_a_symlinked_skill_is_refused_rather_than_followed(self) -> None:
        relative, _label = HELPER.UNSUPPORTED_SKILLS[0]
        target = self.root / "outside.md"
        target.write_text("someone else's file\n", encoding="utf-8")
        link = self.root / relative
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(target)
        with self.assertRaises(ValueError):
            HELPER.skill_drift(self.root)


if __name__ == "__main__":
    unittest.main()
