"""ensure-composio-skill.py: the manual installer shares one SKILL.md with the
provisioner/reconciler, is idempotent, and always leaves the file read-only —
including inside a rootless user namespace where chown fails with EINVAL."""

from __future__ import annotations

import importlib.util
import pathlib
import tempfile
import unittest
from unittest import mock

PATH = pathlib.Path(__file__).with_name("ensure-composio-skill.py")
SPEC = importlib.util.spec_from_file_location("ensure_composio_skill_test", PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class EnsureComposioSkillTests(unittest.TestCase):
    def test_source_is_the_shipped_skill_and_carries_the_marker(self) -> None:
        self.assertEqual(MODULE.SKILL_SOURCE, PATH.with_name("skills") / "productivity" / "apps" / "SKILL.md")
        self.assertIn(MODULE.MARKER, MODULE.skill_content())
        self.assertIn("mcp__apps__search", MODULE.skill_content())

    def test_install_is_idempotent_and_read_only_even_when_chown_fails(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory)
            with mock.patch.object(MODULE.os, "chown", side_effect=OSError(22, "Invalid argument")):
                self.assertEqual(MODULE.install_skill(data_dir), "installed")
                target = data_dir / MODULE.SKILL_RELATIVE
                self.assertEqual(target.stat().st_mode & 0o777, 0o444)
                self.assertEqual(target.read_text(encoding="utf-8"), MODULE.skill_content())
                self.assertEqual(MODULE.install_skill(data_dir), "already present")
                target.chmod(0o666)
                self.assertEqual(MODULE.install_skill(data_dir), "already present (mode corrected)")
                self.assertEqual(target.stat().st_mode & 0o777, 0o444)


if __name__ == "__main__":
    unittest.main()
