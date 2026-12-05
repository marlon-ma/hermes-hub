"""Contract guard for the skill that teaches Hermes how to build an Agent.

The skill is the product behaviour: if someone trims the registration step or
the governance clauses, agent creation silently regresses to the thing we
replaced. These assertions are deliberately about *contract*, not prose.
"""

from __future__ import annotations

import pathlib
import re
import unittest


SKILL = pathlib.Path(__file__).with_name("skills") / "hawala" / "agent-builder" / "SKILL.md"


def frontmatter(text: str) -> dict[str, str]:
    match = re.match(r"^---\n(.*?)\n---\n", text, re.DOTALL)
    assert match, "SKILL.md must open with YAML frontmatter"
    fields: dict[str, str] = {}
    for line in match.group(1).splitlines():
        if ":" in line and not line.startswith((" ", "\t", "#")):
            key, value = line.split(":", 1)
            fields[key.strip()] = value.strip().strip('"').strip("'")
    return fields


class FrontmatterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = SKILL.read_text(encoding="utf-8")
        self.fields = frontmatter(self.text)

    def test_skill_is_installed_under_a_stable_name(self) -> None:
        self.assertEqual(self.fields["name"], "hawala-agent-builder")

    def test_skill_is_user_invocable(self) -> None:
        self.assertEqual(self.fields["user-invocable"], "true")

    def test_description_names_the_triggers_hermes_must_match(self) -> None:
        description = self.fields["description"].lower()
        for trigger in ("agent", "/create-agent", "hub"):
            self.assertIn(trigger, description)


class ContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = SKILL.read_text(encoding="utf-8")

    def test_registration_is_a_mandatory_step(self) -> None:
        self.assertIn("register_agent", self.text)
        self.assertIn("not optional", self.text)

    def test_all_four_registry_tools_are_documented(self) -> None:
        for tool in ("register_agent", "update_agent", "list_agents", "retire_agent"):
            self.assertIn(tool, self.text)

    def test_each_agent_gets_its_own_profile(self) -> None:
        # An agent used to be a file inside the owner's single profile, which
        # meant every agent shared one memory, one .env, and one tool grant.
        self.assertIn("hermes profile create", self.text)
        self.assertIn("--description", self.text)

    def test_the_agent_is_written_inside_its_own_profile(self) -> None:
        self.assertIn("skill_manage", self.text)
        self.assertIn("/opt/data/profiles/<slug>/skills/", self.text)

    def test_cloning_the_owners_profile_is_forbidden(self) -> None:
        # --clone copies .env, which is the exact blast radius profiles prevent.
        self.assertIn("--clone", self.text)
        self.assertRegex(self.text, r"[Nn]ever `--clone`")

    def test_recurring_work_goes_on_the_kanban_board(self) -> None:
        # A cron run that fails leaves nothing behind; a card that fails is
        # still on the board, and the Hub reads the board.
        self.assertIn("cronjob", self.text)
        self.assertIn("kanban create", self.text)
        self.assertIn("--assignee", self.text)

    def test_card_conventions_survive(self) -> None:
        # The Hub folds recurring cards by (assignee, title); a dated title
        # breaks the fold. The body sections are the decision trail the
        # dispatched worker — who sees only the card — depends on.
        self.assertIn("title identical from run to run", self.text)
        self.assertIn("## Spec", self.text)
        self.assertIn("## Decided by the agent", self.text)
        self.assertIn("## Open questions", self.text)

    def test_refusals_are_recorded_before_archiving(self) -> None:
        self.assertIn("kanban_comment", self.text)
        self.assertRegex(self.text, r"(?i)before proposing similar work again")

    def test_interrogation_is_explicitly_capped(self) -> None:
        # This is the behaviour the whole change exists to fix.
        self.assertIn("at most two", self.text.lower())
        self.assertRegex(self.text, r"(?i)do not interrogate")
        self.assertRegex(self.text, r"(?i)never ask them to list tools")

    def test_verification_precedes_claiming_success(self) -> None:
        self.assertRegex(self.text, r"(?i)do not claim success from intent")

    def test_governance_clauses_survive(self) -> None:
        lowered = self.text.lower()
        for clause in (
            "fail closed",
            "read-only",
            "credentials",
            "approval",
        ):
            self.assertIn(clause, lowered)

    def test_account_passwords_are_never_requested_from_the_user(self) -> None:
        # A key the owner produces is theirs to give; an account password is not
        # a thing an agent should ever be collecting.
        self.assertRegex(self.text, r"(?i)do not ask them for a password")
        self.assertRegex(self.text, r"(?i)never invent a credential")

    def test_an_owner_supplied_key_is_accepted_and_stored_in_the_profile_env(self) -> None:
        # The container has exactly one reader. Deflecting every key to the Hub
        # cost real capability and bought no privacy, so the skill now takes the
        # key — into the child profile's .env, and nowhere else.
        self.assertRegex(self.text, r"(?i)ask for it plainly and take it")
        self.assertRegex(self.text, r"profile's `\.env`")
        self.assertRegex(self.text, r"(?i)never into `SOUL\.md`")

    def test_a_child_never_inherits_the_owners_whole_env(self) -> None:
        self.assertRegex(self.text, r"(?i)never the owner's\n?\s*whole `\.env`")

    def test_toolset_names_match_the_runtime(self) -> None:
        # Names Hermes will pass to register_agent must be real toolsets from
        # the agent bundle's toolsets.py, or the manifest describes nothing.
        for toolset in ("web", "x_search", "browser", "file", "terminal", "cronjob"):
            self.assertRegex(self.text, rf"`{re.escape(toolset)}`")

    def test_full_capability_creation_and_verification_contract(self) -> None:
        for tool in ("code_execution", "vision", "cronjob", "todo", "memory",
                     "session_search", "delegation", "clarify", "kanban"):
            self.assertIn(f"`{tool}`", self.text)
        self.assertIn("owner-scoped", self.text)
        self.assertIn("approved runtime model", self.text)
        self.assertNotIn("cheap-and-fast", self.text)
        self.assertNotIn("Ship it, or adjust?", self.text)
        self.assertNotIn("--priority triage", self.text)
        self.assertIn("unavailable", self.text)

    def test_every_agent_gets_a_context_capability_baseline(self) -> None:
        for toolset in ("skills", "web", "file", "terminal"):
            self.assertRegex(
                self.text,
                rf"--toolset {re.escape(toolset)}",
                f"missing deterministic baseline toolset {toolset}",
            )
        self.assertIn("platform_toolsets.cli", self.text)

    def test_agent_reach_is_wired_into_the_real_child_profile(self) -> None:
        self.assertIn("/opt/data/.hub/ensure-agent-reach.py", self.text)
        self.assertIn("--profile <slug>", self.text)
        self.assertIn("hawala-agent-reach", self.text)
        self.assertIn("Exa MCP", self.text)


if __name__ == "__main__":
    unittest.main()
