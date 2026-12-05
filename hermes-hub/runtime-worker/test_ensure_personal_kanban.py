from __future__ import annotations

import importlib.util
import pathlib
import subprocess
import sys
import tempfile
import unittest

import yaml

SCRIPT = pathlib.Path(__file__).with_name("ensure-personal-kanban.py")

_SPEC = importlib.util.spec_from_file_location("ensure_personal_kanban_test", SCRIPT)
assert _SPEC and _SPEC.loader
MODULE = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(MODULE)


class EnsureKanbanToolsetTests(unittest.TestCase):
    def test_missing_toolsets_gets_default_plus_kanban(self) -> None:
        config = MODULE.ensure_kanban_toolset({})
        self.assertEqual(config["toolsets"], ["hermes-cli", "kanban"])

    def test_existing_entries_are_preserved(self) -> None:
        config = MODULE.ensure_kanban_toolset({"toolsets": ["hermes-cli", "web"]})
        self.assertEqual(config["toolsets"], ["hermes-cli", "web", "kanban"])

    def test_idempotent(self) -> None:
        config = MODULE.ensure_kanban_toolset({"toolsets": ["hermes-cli", "kanban"]})
        self.assertEqual(config["toolsets"], ["hermes-cli", "kanban"])

    def test_non_list_toolsets_fails_closed(self) -> None:
        with self.assertRaises(RuntimeError):
            MODULE.ensure_kanban_toolset({"toolsets": "kanban"})


class EnsureMarkedSectionTests(unittest.TestCase):
    def _file(self, content: str) -> pathlib.Path:
        directory = pathlib.Path(tempfile.mkdtemp())
        path = directory / "AGENTS.md"
        path.write_text(content, encoding="utf-8")
        return path

    def test_appends_when_marker_is_absent(self) -> None:
        path = self._file("# Contract\n\n## Subagents\n\n- rules\n")
        changed = MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION)
        self.assertTrue(changed)
        content = path.read_text(encoding="utf-8")
        self.assertIn("## Dispatch", content)
        self.assertIn("kanban_create", content)

    def test_second_run_is_a_noop(self) -> None:
        path = self._file("# Contract\n")
        MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION)
        before = path.read_text(encoding="utf-8")
        self.assertFalse(
            MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION)
        )
        self.assertEqual(path.read_text(encoding="utf-8"), before)

    def test_refresh_rewrites_a_stale_section_and_keeps_the_rest(self) -> None:
        path = self._file(
            "# Contract\n\n## Dispatch\n\n- an older, wrong contract\n\n"
            "## Subagents\n\n- the owner's own notes\n"
        )
        self.assertTrue(
            MODULE.ensure_marked_section(
                path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION, refresh=True,
            )
        )
        content = path.read_text(encoding="utf-8")
        self.assertNotIn("an older, wrong contract", content)
        self.assertIn("origin_session_id", content)
        # Everything outside the section survives, in place.
        self.assertIn("- the owner's own notes", content)
        self.assertLess(content.index("## Dispatch"), content.index("## Subagents"))

    def test_refresh_on_current_text_reports_no_change(self) -> None:
        path = self._file("# Contract\n")
        MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION)
        self.assertFalse(
            MODULE.ensure_marked_section(
                path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION, refresh=True,
            )
        )

    def test_a_trailing_section_refreshes_without_a_following_heading(self) -> None:
        path = self._file("# Contract\n\n## Dispatch\n\n- stale\n")
        self.assertTrue(
            MODULE.ensure_marked_section(
                path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION, refresh=True,
            )
        )
        content = path.read_text(encoding="utf-8")
        self.assertNotIn("- stale", content)
        self.assertIn("origin_session_id", content)

    def test_dispatch_refresh_preserves_following_managed_capability_block(self) -> None:
        block = ("<!-- hawala-agent-capabilities:start -->\n"
                 "## General capabilities (policy v1)\n\nKeep this policy.\n"
                 "<!-- hawala-agent-capabilities:end -->\n")
        path = self._file("# Contract\n\n## Dispatch\n\n- stale\n\n" + block)
        MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION, refresh=True)
        self.assertTrue(path.read_text().endswith(block))
        self.assertFalse(MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION, refresh=True))

    def test_owner_written_section_is_respected(self) -> None:
        path = self._file("# Contract\n\n## Dispatch\n\nMy own routing rules.\n")
        self.assertFalse(
            MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION)
        )
        self.assertIn("My own routing rules.", path.read_text(encoding="utf-8"))

    def test_missing_file_is_left_missing(self) -> None:
        path = pathlib.Path(tempfile.mkdtemp()) / "AGENTS.md"
        self.assertFalse(
            MODULE.ensure_marked_section(path, "## Dispatch", MODULE.DISPATCH_AGENTS_SECTION)
        )
        self.assertFalse(path.exists())


class EndToEndTests(unittest.TestCase):
    def test_cli_updates_config_and_documents(self) -> None:
        directory = pathlib.Path(tempfile.mkdtemp())
        config_path = directory / "config.yaml"
        config_path.write_text(
            "security:\n  redact_secrets: true\nplatforms:\n  api_server:\n    enabled: true\n",
            encoding="utf-8",
        )
        agents_path = directory / "AGENTS.md"
        agents_path.write_text("# Contract\n", encoding="utf-8")
        soul_path = directory / "SOUL.md"
        soul_path.write_text("# My Saad\n", encoding="utf-8")

        subprocess.run(
            [
                sys.executable, str(SCRIPT), str(config_path),
                "--agents-md", str(agents_path),
                "--soul-md", str(soul_path),
            ],
            check=True,
            capture_output=True,
        )

        config = yaml.safe_load(config_path.read_text(encoding="utf-8"))
        self.assertEqual(config["toolsets"], ["hermes-cli", "kanban"])
        self.assertTrue(config["security"]["redact_secrets"])
        self.assertIn("## Dispatch", agents_path.read_text(encoding="utf-8"))
        self.assertIn("chief of staff", soul_path.read_text(encoding="utf-8"))

    def test_matches_freshly_provisioned_guidance(self) -> None:
        # A reconciled volume and a new provision must carry the same contract.
        spec = importlib.util.spec_from_file_location(
            "provisioner_for_parity_test", SCRIPT.with_name("provision-employee-runtimes.py")
        )
        assert spec and spec.loader
        provisioner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(provisioner)

        directory = pathlib.Path(tempfile.mkdtemp())
        provisioner.write_personal_profile(
            directory, display_name="My Saad", purpose="", start_mode="fresh"
        )
        fresh_agents = (directory / "AGENTS.md").read_text(encoding="utf-8")
        self.assertIn(MODULE.DISPATCH_AGENTS_SECTION.rstrip("\n"), fresh_agents)
        fresh_soul = (directory / "SOUL.md").read_text(encoding="utf-8")
        self.assertIn(MODULE.SOUL_DISPATCH_PARAGRAPH.rstrip("\n"), fresh_soul)


class SwarmContractTests(unittest.TestCase):
    """A single unverified worker is the failure mode swarms exist to prevent."""

    def test_the_dispatch_contract_teaches_the_swarm_graph(self) -> None:
        section = MODULE.DISPATCH_AGENTS_SECTION
        self.assertIn("kanban swarm", section)
        for flag in ("--worker", "--verifier", "--synthesizer"):
            with self.subTest(flag=flag):
                self.assertIn(flag, section)

    def test_the_verifier_may_not_be_the_worker(self) -> None:
        # Self-review is not review; the contract has to say so or the model
        # will pick whichever Agent it already had in hand.
        self.assertIn("verifier that is the same Agent", MODULE.DISPATCH_AGENTS_SECTION)

    def test_width_is_bounded_by_agents_not_by_imagination(self) -> None:
        # Each card is a real process, and the board runs one per profile.
        self.assertIn("one card per Agent runs at a time", MODULE.DISPATCH_AGENTS_SECTION)


if __name__ == "__main__":
    unittest.main()

class ReliableDispatchTests(unittest.TestCase):
    def test_single_owner_preflight_evidence_and_no_blind_retry(self):
        section=MODULE.DISPATCH_AGENTS_SECTION
        for requirement in ('single accountable executor', '--verify-tools', '## Verification', 'same blocker', 'local/private'):
            self.assertIn(requirement, section)
        self.assertNotIn('Work that needs checking before the owner sees it goes out as a swarm', section)
