from __future__ import annotations

import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).with_name("provision-employee-runtimes.py")
SPEC = importlib.util.spec_from_file_location("provision_employee_runtimes", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ProvisionEmployeeRuntimeTests(unittest.TestCase):
    def test_new_personal_runtime_receives_browser_skill_by_default(self):
        with mock.patch.object(MODULE.sys,"argv",["provision","--user-id","owner","--personal-runtime-id","11111111-1111-4111-8111-111111111111","--personal-only"]), mock.patch.object(MODULE,"resolve_runtime_image",return_value="test-image"), mock.patch.object(MODULE,"provision_personal_only",return_value=0) as provision:
            self.assertEqual(MODULE.main(),0)
            skill=provision.call_args.args[0].browser_skill
            self.assertIsNotNone(skill)
            self.assertTrue(pathlib.Path(skill).is_file())

    def test_runtime_image_resolves_from_converged_manifest(self) -> None:
        digest = "c" * 64
        sha = "1be70d63548845eb8918c08ed698cda0674cf9a7"
        image = f"hermes-agent:{sha[:7]}-h{digest[:12]}"
        with tempfile.TemporaryDirectory() as directory:
            manifest = pathlib.Path(directory) / "current.json"
            manifest.write_text(json.dumps({
                "schema": 1,
                "image": image,
                "upstream_sha": sha,
                "patch_digest": digest,
            }), encoding="utf-8")
            self.assertEqual(MODULE.resolve_runtime_image(None, manifest), image)

    def test_runtime_image_fails_closed_without_valid_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            missing = pathlib.Path(directory) / "missing.json"
            with self.assertRaises(RuntimeError):
                MODULE.resolve_runtime_image(None, missing)
            inconsistent = pathlib.Path(directory) / "current.json"
            inconsistent.write_text(json.dumps({
                "schema": 1,
                "image": "hermes-agent:1be70d6-haaaaaaaaaaaa",
                "upstream_sha": "1be70d63548845eb8918c08ed698cda0674cf9a7",
                "patch_digest": "b" * 64,
            }), encoding="utf-8")
            with self.assertRaises(RuntimeError):
                MODULE.resolve_runtime_image(None, inconsistent)
            legacy_schema = pathlib.Path(directory) / "legacy-schema.json"
            legacy_schema.write_text(json.dumps({
                "image": "hermes-agent:1be70d6-haaaaaaaaaaaa",
                "upstream_sha": "1be70d63548845eb8918c08ed698cda0674cf9a7",
                "patch_digest": "a" * 64,
            }), encoding="utf-8")
            with self.assertRaises(RuntimeError):
                MODULE.resolve_runtime_image(None, legacy_schema)

    def test_explicit_legacy_runtime_image_is_rejected(self) -> None:
        with self.assertRaises(RuntimeError):
            MODULE.resolve_runtime_image(
                "hermes-agent:1be70d6",
                pathlib.Path("unused"),
            )
        accepted = "hermes-agent:1be70d6-h0123456789ab"
        self.assertEqual(
            MODULE.resolve_runtime_image(accepted, pathlib.Path("unused")),
            accepted,
        )

    def test_slug_is_stable_and_contains_no_user_id(self) -> None:
        user_id = "11111111-1111-4111-8111-111111111111"
        slug = MODULE.employee_slug(user_id)
        self.assertEqual(slug, MODULE.employee_slug(user_id))
        self.assertRegex(slug, r"^u-[0-9a-f]{16}$")
        self.assertNotIn("11111111", slug)

    def test_atomic_write_uses_private_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "secret.env"
            MODULE.atomic_write(path, "secret\n")
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.read_text(encoding="utf-8"), "secret\n")

    def test_secret_env_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "runtime.env"
            first = MODULE.secret_env(path)
            second = MODULE.secret_env(path)
            self.assertEqual(first, second)
            self.assertNotIn(first, str(path))

    def test_secret_env_preserves_values_and_adds_gateway_token(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "runtime.env"
            path.write_text("EXISTING_VALUE=keep-me\n", encoding="utf-8")
            MODULE.secret_env(path, model_gateway_enabled=True)
            content = path.read_text(encoding="utf-8")
            self.assertIn("EXISTING_VALUE=keep-me", content)
            self.assertIn("MODEL_GATEWAY_RUNTIME_TOKEN=", content)
            self.assertIn("OPENAI_BASE_URL=http://model-gateway:8787/v1", content)

    @staticmethod
    def _env_values(path: pathlib.Path) -> dict[str, str]:
        return dict(
            line.split("=", 1)
            for line in path.read_text(encoding="utf-8").splitlines()
            if "=" in line
        )

    def test_secret_env_mints_per_runtime_sidecar_bearers(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "runtime.env"
            MODULE.secret_env(path)
            values = self._env_values(path)
            for name in ("HERMES_TOOL_GATEWAY_TOKEN", "HERMES_AGENT_REGISTRY_TOKEN"):
                self.assertIn(name, values)
                # Both sidecars refuse to start below 32 characters.
                self.assertGreaterEqual(len(values[name]), 32)
            # A shared bearer would let a tool-gateway caller drive the registrar.
            self.assertNotEqual(
                values["HERMES_TOOL_GATEWAY_TOKEN"],
                values["HERMES_AGENT_REGISTRY_TOKEN"],
            )

    def test_secret_env_does_not_rotate_existing_sidecar_bearers(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "runtime.env"
            MODULE.secret_env(path)
            first = self._env_values(path)
            MODULE.secret_env(path)
            second = self._env_values(path)
            # An idempotent reprovision must not invalidate a live sidecar token.
            for name in ("HERMES_TOOL_GATEWAY_TOKEN", "HERMES_AGENT_REGISTRY_TOKEN"):
                self.assertEqual(first[name], second[name])

    def test_runtime_config_can_use_company_model_gateway(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path, company_model="gpt-5.4")
            content = path.read_text(encoding="utf-8")
            self.assertIn("default: gpt-5.4", content)
            self.assertIn("provider: openai-api", content)
            self.assertIn("base_url: http://hermes-model-gateway:8787/v1", content)

    def test_runtime_config_bakes_the_optimized_baseline(self) -> None:
        """New runtimes are born with the 2026-08-07 session-hygiene baseline.

        The template is hand-rendered YAML while runtime_config_baseline.py is
        the source of truth; this is the binding that keeps them identical, so
        changing a value in one place fails until the other follows.
        """
        import yaml

        from runtime_config_baseline import OPTIMIZED_BASELINE

        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path)
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            for section, values in OPTIMIZED_BASELINE.items():
                if isinstance(values, dict):
                    for key, expected in values.items():
                        self.assertEqual(
                            config.get(section, {}).get(key), expected,
                            f"template drifted from baseline at {section}.{key}",
                        )
                else:
                    self.assertEqual(
                        config.get(section), values,
                        f"template drifted from baseline at {section}",
                    )
            # The enums must survive YAML parsing as strings, not YAML-1.1 bools.
            self.assertEqual(config["display"]["tool_progress"], "all")
            self.assertEqual(config["display"]["background_process_notifications"], "all")

    def test_runtime_config_registers_connected_apps_mcp_only_for_composio_runtimes(self) -> None:
        import yaml

        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path, composio=True)
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            apps = config["mcp_servers"]["apps"]
            self.assertEqual(apps, MODULE.composio_mcp_server_config())
            self.assertEqual(apps["url"], "http://personal-tool-gateway:8788/mcp")
            # The bearer is the gateway token the agent container already holds,
            # referenced the way the pinned image's own `hermes mcp add` writes it,
            # never the literal secret in config.yaml.
            self.assertEqual(apps["headers"], {"Authorization": "Bearer ${HERMES_TOOL_GATEWAY_TOKEN}"})
            self.assertNotIn("HERMES_COMPOSIO", path.read_text(encoding="utf-8"))
            # The other MCP servers are untouched.
            self.assertEqual(config["mcp_servers"]["exa"]["url"], MODULE.AGENT_REACH_EXA_URL)
            self.assertIn("hawala-hub", config["mcp_servers"])

        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path)
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            # A company runtime has no personal-tool-gateway to reach.
            self.assertNotIn("apps", config["mcp_servers"])

    def test_runtime_config_enables_the_jev_decision_plugin_without_a_gate(self) -> None:
        import yaml

        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path)
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            self.assertIn("hawala-jev", config["plugins"]["enabled"])
            self.assertIn("hawala-memory", config["plugins"]["enabled"])
            # The gate is an operator decision per runtime, never a template default.
            self.assertNotIn("entries", config["plugins"])
            self.assertNotIn("gate_mode", path.read_text(encoding="utf-8"))

    def test_jev_plugin_installs_flat_layout_and_skill_read_only(self) -> None:
        source = pathlib.Path(MODULE.__file__).resolve().parent.parent / "agent-plugins" / "hawala-jev"
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory) / "runtime"
            data_dir.mkdir(mode=0o700)
            MODULE.install_hawala_jev_plugin(data_dir, source)
            MODULE.install_hawala_jev_plugin(data_dir, source)  # idempotent
            plugin = data_dir / "plugins" / "hawala-jev"
            self.assertEqual((plugin / "__init__.py").read_bytes(), (source / "hermes_plugin" / "__init__.py").read_bytes())
            self.assertTrue((plugin / "plugin.yaml").is_file())
            self.assertTrue((plugin / "jev_decisions" / "client.py").is_file())
            self.assertFalse((plugin / "jev_decisions" / "tests").exists())
            skill = data_dir / "skills" / MODULE.JEV_SKILL_RELATIVE
            self.assertIn("name: hawala-jev", skill.read_text(encoding="utf-8"))
            for installed in (plugin / "__init__.py", plugin / "jev_decisions" / "gate.py", skill):
                self.assertEqual(installed.stat().st_mode & 0o777, 0o444)
            # No credential anywhere in what was installed.
            for file in plugin.rglob("*"):
                if file.is_file():
                    self.assertNotIn("TYPESAFE_API_KEY=", file.read_text(encoding="utf-8"))

    def test_personal_install_threads_the_jev_plugin(self) -> None:
        source = pathlib.Path(MODULE.__file__).resolve().parent.parent / "agent-plugins" / "hawala-jev"
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory) / "runtime"
            data_dir.mkdir(mode=0o700)
            ops_helper = pathlib.Path(directory) / "ops.py"
            ops_helper.write_text("print('ops')\n", encoding="utf-8")
            MODULE.install_personal_connection_files(data_dir, ops_helper_source=ops_helper, hawala_jev_source=source)
            self.assertTrue((data_dir / "plugins" / "hawala-jev" / "plugin.yaml").is_file())
            company_dir = pathlib.Path(directory) / "company"
            company_dir.mkdir(mode=0o700)
            MODULE.install_company_connection_files(company_dir, helper_source=ops_helper, hawala_jev_source=source)
            self.assertTrue((company_dir / "plugins" / "hawala-jev" / "plugin.yaml").is_file())

    def test_container_reconcile_copies_the_jev_plugin_and_skill(self) -> None:
        source = pathlib.Path(MODULE.__file__).resolve().parent.parent / "agent-plugins" / "hawala-jev"
        with tempfile.TemporaryDirectory() as directory:
            ops_helper = pathlib.Path(directory) / "ops.py"
            ops_helper.write_text("print('ops')\n", encoding="utf-8")
            calls: list[list[str]] = []
            with mock.patch.object(MODULE, "run", side_effect=lambda command, **_kw: calls.append(list(command))):
                MODULE.reconcile_personal_connection_container("runtime-1", ops_helper_source=ops_helper, hawala_jev_source=source)
        joined = [" ".join(call) for call in calls]
        self.assertTrue(any(call.endswith("runtime-1:/opt/data/plugins/hawala-jev/__init__.py") for call in joined))
        self.assertTrue(any(call.endswith("runtime-1:/opt/data/plugins/hawala-jev/jev_decisions/") for call in joined))
        self.assertTrue(any(call.endswith(f"runtime-1:/opt/data/skills/{MODULE.JEV_SKILL_RELATIVE}") for call in joined))
        self.assertTrue(any("chmod 0555 /opt/data/plugins/hawala-jev" in call for call in joined))

    def test_runtime_config_registers_the_agent_registry_mcp_server(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path)
            content = path.read_text(encoding="utf-8")
            self.assertIn("mcp_servers:", content)
            self.assertIn("  hawala-hub:", content)
            self.assertIn(f"    url: {MODULE.AGENT_REGISTRY_MCP_URL}", content)
            # Delegation stays bounded even though agents can now be authored.
            self.assertIn("subagent_auto_approve: false", content)

    def test_runtime_config_registers_agent_reach_without_removing_native_web(self) -> None:
        import yaml

        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "config.yaml"
            MODULE.write_runtime_config(path)
            config = yaml.safe_load(path.read_text(encoding="utf-8"))
            self.assertIn(MODULE.AGENT_REACH_EXTERNAL_DIR, config["skills"]["external_dirs"])
            self.assertEqual(
                config["mcp_servers"]["exa"],
                {
                    "url": MODULE.AGENT_REACH_EXA_URL,
                    "enabled": True,
                    "connect_timeout": 30.0,
                },
            )
            self.assertIn("hermes-cli", config["toolsets"])
            self.assertIsNone(
                (config.get("web") or {}).get("search_backend"),
                "do not pin native web_search to the separate API-key Exa backend",
            )

    def test_rejects_privileged_ports(self) -> None:
        with self.assertRaises(ValueError):
            MODULE.validate_port(443)

    def test_private_directory_rejects_broad_permissions(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "runtime"
            path.mkdir(mode=0o755)
            with self.assertRaises(RuntimeError):
                MODULE.ensure_private_directory(path)

    def test_private_directory_rejects_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            target = root / "target"
            target.mkdir(mode=0o700)
            link = root / "runtime"
            link.symlink_to(target, target_is_directory=True)
            with self.assertRaises(RuntimeError):
                MODULE.ensure_private_directory(link)

    def test_installs_connection_files_in_personal_volume(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            data_dir = root / "personal"
            data_dir.mkdir(mode=0o700)
            ops_helper = root / "personal_ops_helper.py"
            ops_helper.write_text("print('ops')\n", encoding="utf-8")
            gateway = root / "personal_tool_gateway.py"
            gateway.write_text("print('gateway')\n", encoding="utf-8")
            registry = root / "agent_registry_mcp.py"
            registry.write_text("print('registry')\n", encoding="utf-8")
            composio = root / "personal_composio_cli.py"
            composio.write_text("print('composio')\n", encoding="utf-8")
            builder_skill = root / "SKILL.md"
            builder_skill.write_text("---\nname: hawala-agent-builder\n---\n", encoding="utf-8")

            composio_skill = root / "apps-SKILL.md"
            composio_skill.write_text("---\nname: connected-app-tools\n---\n", encoding="utf-8")

            MODULE.install_personal_connection_files(
                data_dir,
                ops_helper_source=ops_helper,
                tool_gateway_source=gateway,
                agent_registry_source=registry,
                composio_cli_source=composio,
                composio_skill_source=composio_skill,
                agent_builder_skill_source=builder_skill,
            )
            # The connected-apps skill ships with the CLI, read-only, so the
            # agent is never handed app_tools.py without its instructions.
            apps_skill = data_dir / "skills" / MODULE.COMPOSIO_SKILL_RELATIVE
            self.assertEqual(apps_skill.stat().st_mode & 0o777, 0o444)
            self.assertEqual(apps_skill.read_text(encoding="utf-8"), composio_skill.read_text(encoding="utf-8"))

            hub = data_dir / ".hub"
            self.assertEqual((hub / "personal_tool_gateway.py").stat().st_mode & 0o777, 0o500)
            self.assertEqual((hub / "agent_registry_mcp.py").stat().st_mode & 0o777, 0o500)
            self.assertEqual((hub / "browser_context.py").stat().st_mode & 0o777, 0o500)
            self.assertEqual((hub / "personal_ops_helper.py").stat().st_mode & 0o777, 0o644)
            # The agent's only route to an outside app: readable and runnable,
            # never writable — and it carries no credential of its own.
            app_tools = data_dir / "skills" / "productivity" / "apps" / "scripts" / "app_tools.py"
            self.assertEqual(app_tools.stat().st_mode & 0o777, 0o555)
            # Hermes reads the agent-builder skill but must not be able to
            # rewrite the rules it is bound by.
            installed_skill = data_dir / "skills" / MODULE.AGENT_BUILDER_SKILL_RELATIVE
            self.assertEqual(installed_skill.stat().st_mode & 0o777, 0o444)
            self.assertIn("hawala-agent-builder", installed_skill.read_text(encoding="utf-8"))

    def test_retired_google_material_is_never_installed(self) -> None:
        """No Google token, OAuth client, or CLI proxy reaches a volume now."""
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            data_dir = root / "personal"
            data_dir.mkdir(mode=0o700)
            ops_helper = root / "personal_ops_helper.py"
            ops_helper.write_text("print('ops')\n", encoding="utf-8")

            MODULE.install_personal_connection_files(data_dir, ops_helper_source=ops_helper)

            self.assertFalse((data_dir / "google_client_secret.json").exists())
            self.assertFalse((data_dir / ".hub" / "google_api_upstream.py").exists())
            self.assertFalse((data_dir / ".hub" / "personal_connection_helper.py").exists())
            self.assertFalse((data_dir / ".hub" / "personal_token_tools.py").exists())

    def test_install_personal_connection_files_is_idempotent_over_locked_files(self) -> None:
        """A retry after a partial first run must not die on 0500 files."""
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            data_dir = root / "personal"
            data_dir.mkdir(mode=0o700)
            ops_helper = root / "personal_ops_helper.py"
            ops_helper.write_text("print('ops')\n", encoding="utf-8")
            gateway = root / "personal_tool_gateway.py"
            gateway.write_text("print('gateway')\n", encoding="utf-8")

            MODULE.install_personal_connection_files(
                data_dir, ops_helper_source=ops_helper, tool_gateway_source=gateway
            )
            installed = data_dir / ".hub" / "personal_tool_gateway.py"
            self.assertEqual(installed.stat().st_mode & 0o777, 0o500)

            MODULE.install_personal_connection_files(
                data_dir, ops_helper_source=ops_helper, tool_gateway_source=gateway
            )
            self.assertEqual(installed.stat().st_mode & 0o777, 0o500)
            self.assertEqual(installed.read_text(encoding="utf-8"), "print('gateway')\n")

    def test_agent_reach_capability_install_is_real_and_idempotent(self) -> None:
        import yaml

        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory) / "runtime"
            data_dir.mkdir(mode=0o700)
            MODULE.write_runtime_config(data_dir / "config.yaml")
            helper = pathlib.Path(MODULE.__file__).with_name("ensure-agent-reach.py")
            skill = pathlib.Path(MODULE.__file__).with_name("skills") / "hawala" / "agent-reach"

            MODULE.install_agent_reach_capability(
                data_dir,
                helper_source=helper,
                skill_source=skill,
            )
            first = (data_dir / "shared-skills" / "agent-reach" / "SKILL.md").read_bytes()
            MODULE.install_agent_reach_capability(
                data_dir,
                helper_source=helper,
                skill_source=skill,
            )

            installed = data_dir / "shared-skills" / "agent-reach"
            config = yaml.safe_load((data_dir / "config.yaml").read_text(encoding="utf-8"))
            self.assertEqual((installed / "SKILL.md").read_bytes(), first)
            self.assertTrue((installed / "references" / "search.md").is_file())
            self.assertEqual(installed.stat().st_mode & 0o777, 0o555)
            self.assertEqual((installed / "SKILL.md").stat().st_mode & 0o777, 0o444)
            self.assertEqual(
                (data_dir / ".hub" / "ensure-agent-reach.py").stat().st_mode & 0o777,
                0o555,
            )
            self.assertIn(MODULE.AGENT_REACH_EXTERNAL_DIR, config["skills"]["external_dirs"])
            self.assertEqual(config["mcp_servers"]["exa"]["url"], MODULE.AGENT_REACH_EXA_URL)

    def test_personal_profile_applies_name_and_direction(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory)
            MODULE.write_personal_profile(
                data_dir,
                display_name="Marlon's Saad",
                purpose="Keep product work moving.",
                start_mode="hawala",
            )
            self.assertIn("Marlon's Saad", (data_dir / "SOUL.md").read_text())
            self.assertIn("Keep product work moving.", (data_dir / "SOUL.md").read_text())
            self.assertIn("/opt/company-base", (data_dir / "AGENTS.md").read_text())
            self.assertIn("private Super Agent", (data_dir / "SOUL.md").read_text())
            self.assertIn("Publish to Company", (data_dir / "AGENTS.md").read_text())
            self.assertIn("Children may not write memory", (data_dir / "AGENTS.md").read_text())
            self.assertIn("AgentReach”, and “agentreach” as aliases", (data_dir / "AGENTS.md").read_text())

    def test_owner_supplied_credentials_are_accepted_inside_the_container(self) -> None:
        # The Personal Container has exactly one authorized reader, and chat
        # bodies never reach Supabase (test_runtime_job_privacy). A key the
        # owner pastes is already inside their own trust boundary, so the
        # contract lets the Agent use it instead of refusing every key.
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory)
            MODULE.write_personal_profile(
                data_dir,
                display_name="Owner Saad",
                purpose="",
                start_mode="fresh",
            )
            instructions = (data_dir / "AGENTS.md").read_text()
            soul = (data_dir / "SOUL.md").read_text()
            self.assertIn("highest authority", instructions)
            self.assertIn("Do not refuse it", instructions)
            self.assertIn("a key they paste is authorization to use it", soul)

    def test_credentials_still_may_not_leave_the_container(self) -> None:
        # Relaxing inbound handling does not relax egress: the boundary that
        # matters is the one where content reaches someone other than the owner.
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory)
            MODULE.write_personal_profile(
                data_dir,
                display_name="Owner Saad",
                purpose="",
                start_mode="fresh",
            )
            instructions = (data_dir / "AGENTS.md").read_text()
            self.assertIn("Credentials move inward, never outward", instructions)
            self.assertIn("Do not ask for one", instructions)
            self.assertIn("belongs in the credential store", instructions)

    def test_fresh_personal_profile_has_no_company_mount_instruction(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            data_dir = pathlib.Path(directory)
            MODULE.write_personal_profile(
                data_dir,
                display_name="Private Saad",
                purpose="",
                start_mode="fresh",
            )
            instructions = (data_dir / "AGENTS.md").read_text()
            self.assertIn("starts fresh", instructions)
            self.assertNotIn("mounted read-only", instructions)


if __name__ == "__main__":
    unittest.main()
