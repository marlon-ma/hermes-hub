"""Contract and provenance guards for the single active Agent Reach skill.

The upstream references are intentionally preserved verbatim while SKILL.md
defines Hermes-specific routing. These tests keep a future content refresh
from silently restoring upstream install, cookie, or shell guidance as active
runtime behavior.
"""

from __future__ import annotations

import hashlib
import pathlib
import re
import unittest


ROOT = pathlib.Path(__file__).with_name("skills") / "hawala" / "agent-reach"
SKILL = ROOT / "SKILL.md"
SOURCE = ROOT / "SOURCE.md"
REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]

UPSTREAM_COMMIT = "f65526cbaaad3879473acc1ba6dbefd195caf2be"
UPSTREAM_HASHES = {
    "LICENSE": "e94c131ac1c2f78cfd8f7e69da354c0ff58e4e54071697703d56856c036de402",
    "references/upstream-SKILL.md": "a9a3ffa3efe24f0d2f52595de2fb1d9d0bea3e36a6caea58eb4e7f752186c8d2",
    "references/career.md": "e70badf6c860a55cc049c15cc5cef31ca0fa2a2ae9ae1f72ade24b91844c1a2f",
    "references/dev.md": "f6f91107557eacf1d28a023d597eb5a61353a8a6ede286c3c0a4888d274df9fe",
    "references/search.md": "8eabfb645505148ea32e22e372c6d5a48615fba2e2f00eb8590e07464833851b",
    "references/social.md": "4226d43a3c1b3d6c9ab312e86d08b93da4493cc6232ffacc308596582a0abc48",
    "references/video.md": "f4b58c88f877b53e259fecbedc5ac5e111dd3403afebd1f86c45027af3fe099f",
    "references/web.md": "2495c2e290508b5b98337db679d5b2ff30314aa5b20243c7ff44486a72c3eff2",
}
REFERENCE_CATEGORIES = {
    "career.md",
    "dev.md",
    "search.md",
    "social.md",
    "video.md",
    "web.md",
}


def frontmatter(text: str) -> dict[str, str]:
    match = re.match(r"^---\n(.*?)\n---\n", text, re.DOTALL)
    assert match, "SKILL.md must open with YAML frontmatter"
    fields: dict[str, str] = {}
    for line in match.group(1).splitlines():
        if ":" in line and not line.startswith((" ", "\t", "#")):
            key, value = line.split(":", 1)
            fields[key.strip()] = value.strip().strip('"').strip("'")
    return fields


class PackageTests(unittest.TestCase):
    def test_there_is_exactly_one_active_skill(self) -> None:
        active = sorted(path.relative_to(ROOT).as_posix() for path in ROOT.rglob("SKILL.md"))
        self.assertEqual(active, ["SKILL.md"])
        self.assertTrue((ROOT / "references" / "upstream-SKILL.md").is_file())

    def test_frontmatter_has_stable_name_and_version(self) -> None:
        fields = frontmatter(SKILL.read_text(encoding="utf-8"))
        self.assertEqual(fields["name"], "hawala-agent-reach")
        self.assertEqual(fields["version"], "1.5.0-hawala.1")
        self.assertEqual(fields["user-invocable"], "true")
        self.assertIn("AgentReach or agentreach", fields["description"])

    def test_agent_reach_spellings_are_explicit_aliases(self) -> None:
        text = SKILL.read_text(encoding="utf-8")
        self.assertIn("canonical Hermes name is `hawala-agent-reach`", text)
        self.assertIn("“Agent Reach”, “AgentReach”, and “agentreach”", text)
        self.assertIn("answer yes and give the canonical name", text)

    def test_all_six_reference_categories_are_present(self) -> None:
        present = {
            path.name
            for path in (ROOT / "references").glob("*.md")
            if path.name != "upstream-SKILL.md"
        }
        self.assertEqual(present, REFERENCE_CATEGORIES)

    def test_vendored_upstream_files_are_byte_exact(self) -> None:
        for relative, expected in UPSTREAM_HASHES.items():
            with self.subTest(relative=relative):
                digest = hashlib.sha256((ROOT / relative).read_bytes()).hexdigest()
                self.assertEqual(digest, expected)

    def test_source_metadata_pins_tag_commit_and_license(self) -> None:
        source = SOURCE.read_text(encoding="utf-8")
        self.assertIn("Panniantong/Agent-Reach", source)
        self.assertIn("v1.5.0", source)
        self.assertIn(UPSTREAM_COMMIT, source)
        self.assertIn("MIT", source)


class HermesOverrideTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = SKILL.read_text(encoding="utf-8")
        self.lowered = self.text.lower()

    def test_override_is_prominent_and_authoritative(self) -> None:
        override = self.text.index("Hermes runtime override")
        routing = self.text.index("Routing contract")
        self.assertLess(override, routing)
        self.assertRegex(self.text, r"override every conflicting\ninstruction")

    def test_dedicated_connector_precedes_generic_internet_routes(self) -> None:
        self.assertIn("A purpose-built connector comes first", self.text)
        self.assertRegex(self.text, r"dedicated\n\s+connector, MCP server, or authenticated product tool")

    def test_public_search_and_fetch_use_direct_exa_tools(self) -> None:
        self.assertIn("mcp__exa__web_search_exa", self.text)
        self.assertIn("mcp__exa__web_fetch_exa", self.text)
        self.assertIn("`urls: [<absolute URL>]`", self.text)
        self.assertIn("Cross-platform research", self.text)
        self.assertIn("Do not wrap either call in `mcporter`", self.text)

    def test_login_ui_routes_to_hawala_browser(self) -> None:
        self.assertIn("Use `hawala-browser` for login UI", self.text)
        self.assertIn("login/takeover", self.text)

    def test_native_web_fallback_is_single_and_failure_gated(self) -> None:
        self.assertRegex(self.text, r"Only after the selected\s+Exa, Jina, or")
        self.assertRegex(
            self.text,
            r"one fallback attempt with native\s+`web_search`",
        )
        self.assertRegex(self.text, r"native\s+`web_extract` for a URL")
        self.assertIn("if that tool is", self.text)
        self.assertIn("Do not loop", self.text)

    def test_runtime_install_and_update_are_forbidden(self) -> None:
        self.assertIn("Do not install or update at runtime", self.text)
        for command in (
            "agent-reach install",
            "agent-reach skill --install",
            "agent-reach check-update",
        ):
            self.assertIn(f"`{command}`", self.text)
        self.assertIn("Never run", self.text)

    def test_chat_never_collects_cookie_or_secret_material(self) -> None:
        self.assertRegex(
            self.text,
            r"Never ask a person to paste a\n\s+cookie, password, API key, token",
        )
        self.assertIn("Never put secret material", self.text)

    def test_user_urls_never_become_shell_text(self) -> None:
        self.assertIn("Do not build shell commands from user URLs", self.text)
        self.assertIn("exact structured `urls` array", self.text)
        self.assertRegex(
            self.text,
            r"Never\s+concatenate, interpolate, quote, or evaluate",
        )

    def test_doctor_is_limited_to_routing_auth_or_failure_diagnosis(self) -> None:
        self.assertIn("Doctor is diagnostic, not a preflight ritual", self.text)
        self.assertIn("only when choosing among multiple installed", self.text)
        self.assertIn("when a login-backed platform needs diagnosis", self.text)
        self.assertIn("or after a selected\n   backend fails", self.text)
        self.assertIn("Do not run it for an ordinary Exa search", self.text)
        self.assertIn(
            "first check whether the operator-provisioned `agent-reach` executable exists",
            self.text,
        )
        self.assertIn("never block ordinary Exa research on the diagnostic", self.text)

    def test_upstream_copy_is_explicitly_non_active(self) -> None:
        self.assertIn("references/upstream-SKILL.md", self.text)
        self.assertIn("It is not a second active skill", self.text)
        self.assertIn("must never\noverride this file", self.text)


class ReleaseBridgeTests(unittest.TestCase):
    def test_legacy_active_agent_reach_is_quarantined_and_disabled(self) -> None:
        migration = (
            REPO_ROOT
            / "hermes-hub"
            / "runtime-worker"
            / "migrate-company-capabilities.py"
        ).read_text(encoding="utf-8")
        helper = (
            REPO_ROOT / "hermes-hub" / "runtime-worker" / "ensure-agent-reach.py"
        ).read_text(encoding="utf-8")

        self.assertIn('"agent-reach",', migration)
        self.assertIn('LEGACY_AGENT_REACH_SKILL = "agent-reach"', helper)
        self.assertIn('skills["disabled"] = normalized_disabled', helper)

    def test_release_updates_the_live_reconciler_for_existing_runtimes(self) -> None:
        release = (REPO_ROOT / "deploy" / "release.sh").read_text(encoding="utf-8")
        installer = (
            REPO_ROOT / "hermes-hub" / "runtime-worker" / "install-runtime-worker.sh"
        ).read_text(encoding="utf-8")

        self.assertIn('"${repo_root}/deploy/hermes-runtime-reconciler.service"', release)
        self.assertIn("runtime_reconciler.py", installer)
        self.assertIn("/usr/local/sbin/hermes-runtime-reconciler", installer)
        self.assertIn("--require-converged --restart-repaired", installer)
        self.assertIn("systemctl stop hermes-runtime-reconciler.service", installer)
        self.assertIn("systemctl start hermes-runtime-reconciler.service", installer)
        self.assertIn("HERMES_START_RUNTIME_RECONCILER=0", release)
        self.assertIn("trap restore_runtime_reconciler EXIT", release)
        install_at = release.index("HERMES_START_RUNTIME_RECONCILER=0")
        updater_at = release.index("sudo /usr/local/sbin/hermes-upstream-update")
        restart_at = release.index(
            "systemctl start hermes-runtime-reconciler.service", updater_at
        )
        self.assertLess(install_at, updater_at)
        self.assertLess(updater_at, restart_at)

    def test_worker_payload_replaces_the_complete_pinned_skill_tree(self) -> None:
        installer = (
            REPO_ROOT / "hermes-hub" / "runtime-worker" / "install-runtime-worker.sh"
        ).read_text(encoding="utf-8")

        self.assertIn('.agent-reach-stage.XXXXXX', installer)
        self.assertIn('mv -- "${agent_reach_stage}" "${agent_reach_target}"', installer)
        self.assertIn('find "${agent_reach_source}" -type f -print0', installer)

    def test_pilot_bootstrap_installs_agent_reach_into_both_runtimes(self) -> None:
        pilot = (
            REPO_ROOT / "hermes-hub" / "runtime-worker" / "provision-pilot-runtimes.sh"
        ).read_text(encoding="utf-8")

        self.assertIn("for runtime_name in marlon-company marlon-personal", pilot)
        self.assertIn("--skill-source", pilot)
        self.assertIn("--all-profiles", pilot)


if __name__ == "__main__":
    unittest.main()
