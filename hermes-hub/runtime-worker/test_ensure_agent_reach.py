from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

import yaml


MODULE_PATH = pathlib.Path(__file__).with_name("ensure-agent-reach.py")
SPEC = importlib.util.spec_from_file_location("ensure_agent_reach", MODULE_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)


class EnsureAgentReachTests(unittest.TestCase):
    def test_reconcile_does_not_mask_declared_worker_capabilities(self):
        config = {"toolsets": ["cronjob", "kanban", "file"],
                  "platform_toolsets": {"cli": ["skills"], "slack": ["web"]}}
        merged, _ = MODULE.merge_agent_reach(config, cli_toolsets=["skills"])
        self.assertEqual(merged["platform_toolsets"]["cli"], ["skills", "cronjob", "kanban", "file"])
        self.assertEqual(merged["platform_toolsets"]["slack"], ["web"])
        self.assertEqual(config["platform_toolsets"]["cli"], ["skills"])
        self.assertEqual(MODULE.merge_agent_reach(merged, cli_toolsets=["skills"])[1], [])

    def test_legacy_json_string_toolsets_become_a_real_list(self):
        merged, _ = MODULE.merge_agent_reach({"toolsets": '["terminal"]'}, cli_toolsets=["skills"])
        self.assertEqual(merged["toolsets"], ["terminal"])
        self.assertEqual(merged["platform_toolsets"]["cli"], ["terminal", "skills"])

    def test_invalid_declarations_fail_before_any_projection(self):
        for value in ['[broken', '["terminal", 4]', {"terminal": True}]:
            with self.subTest(value=value), self.assertRaises(MODULE.EnsureAgentReachError):
                MODULE.merge_agent_reach({"toolsets": value}, cli_toolsets=["skills"])

    def make_runtime(self, parent: str) -> pathlib.Path:
        runtime = pathlib.Path(parent) / "runtime"
        runtime.mkdir()
        return runtime

    def make_skill(self, parent: str, *, body: str = "Use Exa first.\n") -> pathlib.Path:
        source = pathlib.Path(parent) / "source-agent-reach"
        references = source / "references"
        references.mkdir(parents=True)
        (source / "SKILL.md").write_text(
            "---\nname: agent-reach\ndescription: Search the public internet.\n---\n\n"
            + body,
            encoding="utf-8",
        )
        (source / "LICENSE").write_text("MIT\n", encoding="utf-8")
        (references / "search.md").write_text("# Search\n", encoding="utf-8")
        (references / "empty").mkdir()
        return source

    def write_config(self, home: pathlib.Path, config: dict) -> pathlib.Path:
        path = home / "config.yaml"
        path.write_text(
            yaml.safe_dump(config, sort_keys=False, allow_unicode=True),
            encoding="utf-8",
        )
        path.chmod(0o640)
        return path

    def read_config(self, home: pathlib.Path) -> dict:
        return yaml.safe_load((home / "config.yaml").read_text(encoding="utf-8"))

    def converge(
        self,
        runtime: pathlib.Path,
        source: pathlib.Path | None,
        **kwargs,
    ) -> tuple[int, str]:
        output = io.StringIO()
        result = MODULE.converge(
            runtime,
            mode=kwargs.pop("mode", "write"),
            skill_source=source,
            output=output,
            **kwargs,
        )
        return result, output.getvalue()

    def test_merge_adds_only_research_bindings_and_preserves_native_web(self) -> None:
        original = {
            "toolsets": ["hermes-cli", "web", "kanban"],
            "web": {"search_backend": "ddgs", "extract_backend": "firecrawl"},
            "skills": {
                "external_dirs": ["/opt/company-skills"],
                "disabled": ["unused"],
            },
            "mcp_servers": {
                "hawala-hub": {"url": "http://agent-registry:8791/mcp"},
                "exa": {"enabled": False, "custom_timeout": 9},
            },
            "platforms": {"api_server": {"enabled": True}},
        }

        merged, changed = MODULE.merge_agent_reach(original)

        self.assertEqual(original["mcp_servers"]["exa"]["enabled"], False)
        self.assertEqual(merged["toolsets"], original["toolsets"])
        self.assertEqual(merged["web"], original["web"])
        self.assertEqual(merged["platforms"], original["platforms"])
        self.assertEqual(
            merged["skills"]["disabled"],
            ["unused", MODULE.LEGACY_AGENT_REACH_SKILL],
        )
        self.assertEqual(
            merged["skills"]["external_dirs"],
            ["/opt/company-skills", MODULE.SHARED_SKILL_CONFIG_PATH],
        )
        self.assertEqual(merged["mcp_servers"]["hawala-hub"], original["mcp_servers"]["hawala-hub"])
        self.assertEqual(merged["mcp_servers"]["exa"]["custom_timeout"], 9)
        self.assertEqual(
            {key: merged["mcp_servers"]["exa"][key] for key in MODULE.EXA_MCP},
            MODULE.EXA_MCP,
        )
        self.assertIn("skills.external_dirs", changed)
        self.assertIn("skills.disabled", changed)
        self.assertNotIn("web.search_backend", changed)

    def test_legacy_upstream_skill_is_disabled_without_hiding_hawala_agent_reach(self) -> None:
        merged, _ = MODULE.merge_agent_reach(
            {"skills": {"disabled": ["keep-disabled", "agent-reach", "agent-reach"]}}
        )

        self.assertEqual(merged["skills"]["disabled"], ["keep-disabled", "agent-reach"])
        self.assertNotIn("hawala-agent-reach", merged["skills"]["disabled"])

    def test_merge_normalizes_scalar_and_deduplicates_only_our_external_dir(self) -> None:
        merged, _ = MODULE.merge_agent_reach(
            {"skills": {"external_dirs": MODULE.SHARED_SKILL_CONFIG_PATH}}
        )
        self.assertEqual(
            merged["skills"]["external_dirs"], [MODULE.SHARED_SKILL_CONFIG_PATH]
        )

        merged, _ = MODULE.merge_agent_reach(
            {
                "skills": {
                    "external_dirs": [
                        "/same",
                        "/same",
                        MODULE.SHARED_SKILL_CONFIG_PATH,
                        MODULE.SHARED_SKILL_CONFIG_PATH,
                    ]
                }
            }
        )
        self.assertEqual(
            merged["skills"]["external_dirs"],
            ["/same", "/same", MODULE.SHARED_SKILL_CONFIG_PATH],
        )

    def test_merge_is_idempotent(self) -> None:
        first, first_changes = MODULE.merge_agent_reach({})
        second, second_changes = MODULE.merge_agent_reach(first)
        self.assertTrue(first_changes)
        self.assertEqual(second, first)
        self.assertEqual(second_changes, [])

    def test_active_legacy_agent_reach_is_moved_out_of_the_skills_tree(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            legacy = runtime / "skills" / "legacy-restored" / "agent-reach-old"
            legacy.mkdir(parents=True)
            (legacy / "SKILL.md").write_text(
                "---\nname: agent-reach\ndescription: old\n---\ninstall things\n",
                encoding="utf-8",
            )
            (legacy / "payload.txt").write_text("preserve me\n", encoding="utf-8")

            check, _ = self.converge(runtime, source, mode="check")
            self.assertEqual(check, MODULE.EXIT_DRIFT)
            self.assertTrue(legacy.is_dir())

            result, output = self.converge(runtime, source)
            self.assertEqual(result, 0)
            self.assertIn("legacy active Agent Reach must be quarantined", output)
            self.assertFalse(legacy.exists())
            archived = list(
                (runtime / ".hub" / "quarantined-skills" / "agent-reach").glob(
                    "agent-reach-*"
                )
            )
            self.assertEqual(len(archived), 1)
            self.assertEqual(
                (archived[0] / "payload.txt").read_text(encoding="utf-8"),
                "preserve me\n",
            )
            self.assertEqual(MODULE.legacy_agent_reach_skills(runtime), [])

    def test_profile_capability_toolsets_are_a_stable_ordered_union(self) -> None:
        merged, changed = MODULE.merge_agent_reach(
            {
                "toolsets": ["leave-top-level-alone"],
                "platform_toolsets": {
                    "cli": ["memory", "web", "memory"],
                    "slack": ["search"],
                },
            },
            cli_toolsets=[
                "skills",
                "web",
                "file",
                "terminal",
                "task_specific",
                "terminal",
            ],
        )

        self.assertEqual(merged["toolsets"], ["leave-top-level-alone"])
        self.assertEqual(merged["platform_toolsets"]["slack"], ["search"])
        self.assertEqual(
            merged["platform_toolsets"]["cli"],
            ["memory", "web", "leave-top-level-alone", "skills", "file", "terminal", "task_specific"],
        )
        self.assertEqual(changed.count("platform_toolsets.cli"), 1)

    def test_no_requested_toolsets_never_touches_platform_or_top_level_toolsets(self) -> None:
        config = {
            "toolsets": ["hermes-cli"],
            "platform_toolsets": "preserve-even-if-unrelated-and-malformed",
        }
        merged, _ = MODULE.merge_agent_reach(config)
        self.assertEqual(merged["toolsets"], ["hermes-cli"])
        self.assertEqual(
            merged["platform_toolsets"],
            "preserve-even-if-unrelated-and-malformed",
        )

    def test_merge_rejects_malformed_sections(self) -> None:
        invalid = [
            {"skills": []},
            {"skills": {"external_dirs": {"bad": True}}},
            {"skills": {"disabled": {"bad": True}}},
            {"mcp_servers": []},
            {"mcp_servers": {"exa": "not-a-mapping"}},
        ]
        for config in invalid:
            with self.subTest(config=config):
                with self.assertRaises(MODULE.EnsureAgentReachError):
                    MODULE.merge_agent_reach(config)

    def test_write_installs_complete_immutable_tree_and_config(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            config = self.write_config(
                runtime,
                {"toolsets": ["hermes-cli", "kanban"], "security": {"redact_secrets": True}},
            )

            result, output = self.converge(runtime, source)

            self.assertEqual(result, 0)
            self.assertIn("shared skill installed", output)
            target = runtime / MODULE.SHARED_SKILL_RELATIVE_PATH
            self.assertEqual((target / "SKILL.md").read_text(encoding="utf-8"), (source / "SKILL.md").read_text(encoding="utf-8"))
            self.assertEqual((target / "references/search.md").read_text(encoding="utf-8"), "# Search\n")
            self.assertTrue((target / "references/empty").is_dir())
            for path in [target, target / "references", target / "references/empty"]:
                self.assertEqual(path.stat().st_mode & 0o777, 0o555)
            for path in [target / "SKILL.md", target / "LICENSE", target / "references/search.md"]:
                self.assertEqual(path.stat().st_mode & 0o777, 0o444)
            self.assertEqual(target.stat().st_uid, os.geteuid())
            self.assertEqual(target.stat().st_gid, os.getegid())
            merged = self.read_config(runtime)
            self.assertEqual(merged["toolsets"], ["hermes-cli", "kanban", *[v for v in MODULE.DEFAULT_AGENT_TOOLSETS if v != "kanban"]])
            self.assertNotIn("web", merged)
            self.assertEqual(merged["mcp_servers"]["exa"], MODULE.EXA_MCP)
            self.assertEqual(
                merged["skills"]["external_dirs"], [MODULE.SHARED_SKILL_CONFIG_PATH, *MODULE.SHARED_PROCEDURE_PATHS]
            )
            self.assertEqual(
                merged["skills"]["disabled"], [MODULE.LEGACY_AGENT_REACH_SKILL]
            )
            self.assertEqual(config.stat().st_mode & 0o777, 0o640)
            self.assertEqual(config.stat().st_uid, os.geteuid())
            self.assertEqual(config.stat().st_gid, os.getegid())

    def test_second_write_is_a_true_no_op(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.converge(runtime, source)
            target = runtime / MODULE.SHARED_SKILL_RELATIVE_PATH
            config = runtime / "config.yaml"
            target_inode = target.stat().st_ino
            config_inode = config.stat().st_ino
            config_text = config.read_text(encoding="utf-8")

            result, output = self.converge(runtime, source)

            self.assertEqual(result, 0)
            self.assertIn("write: nothing to do", output)
            self.assertEqual(target.stat().st_ino, target_inode)
            self.assertEqual(config.stat().st_ino, config_inode)
            self.assertEqual(config.read_text(encoding="utf-8"), config_text)

    def test_write_repairs_content_mode_and_extra_file_drift(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.converge(runtime, source)
            target = runtime / MODULE.SHARED_SKILL_RELATIVE_PATH
            target.chmod(0o755)
            skill = target / "SKILL.md"
            skill.chmod(0o644)
            skill.write_text("drifted\n", encoding="utf-8")
            extra = target / "unexpected.txt"
            extra.write_text("remove me\n", encoding="utf-8")

            result, output = self.converge(runtime, source)

            self.assertEqual(result, 0)
            self.assertIn("content drifted", output)
            self.assertFalse(extra.exists())
            self.assertEqual(skill.read_text(encoding="utf-8"), (source / "SKILL.md").read_text(encoding="utf-8"))
            self.assertEqual(target.stat().st_mode & 0o777, 0o555)
            self.assertEqual(skill.stat().st_mode & 0o777, 0o444)

    def test_copy_rollback_restores_old_tree_when_final_rename_fails(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            old_source = self.make_skill(directory, body="old\n")
            self.converge(runtime, old_source)
            target = runtime / MODULE.SHARED_SKILL_RELATIVE_PATH
            before = (target / "SKILL.md").read_text(encoding="utf-8")
            new_source = pathlib.Path(directory) / "new-source"
            references = new_source / "references"
            references.mkdir(parents=True)
            (new_source / "SKILL.md").write_text(
                "---\nname: agent-reach\n---\nnew\n", encoding="utf-8"
            )
            manifest = MODULE.scan_skill_tree(new_source, "skill source")
            real_rename = MODULE.os.rename
            calls = 0

            def fail_second_rename(source, destination):
                nonlocal calls
                calls += 1
                if calls == 2:
                    raise OSError("injected rename failure")
                return real_rename(source, destination)

            with mock.patch.object(MODULE.os, "rename", side_effect=fail_second_rename):
                with self.assertRaises(OSError):
                    MODULE.install_skill_tree(new_source, manifest, target)

            self.assertEqual((target / "SKILL.md").read_text(encoding="utf-8"), before)
            self.assertEqual(list(target.parent.glob(".agent-reach-previous-*")), [])

    def test_source_rejects_symlinks_and_irregular_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            source = self.make_skill(directory)
            (source / "linked").symlink_to(source / "LICENSE")
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "symlink"):
                MODULE.scan_skill_tree(source, "skill source")

        if hasattr(os, "mkfifo"):
            with tempfile.TemporaryDirectory() as directory:
                source = self.make_skill(directory)
                os.mkfifo(source / "pipe")
                with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "irregular"):
                    MODULE.scan_skill_tree(source, "skill source")

    def test_installed_target_and_parent_reject_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            outside = pathlib.Path(directory) / "outside"
            outside.mkdir()
            (outside / "SKILL.md").write_text("---\nname: agent-reach\n---\n", encoding="utf-8")
            shared = runtime / "shared-skills"
            shared.mkdir()
            (shared / "agent-reach").symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "symlink"):
                self.converge(runtime, source, mode="dry-run")

        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            outside = pathlib.Path(directory) / "outside-shared"
            outside.mkdir()
            (runtime / "shared-skills").symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "symlink"):
                self.converge(runtime, source, mode="dry-run")

    def test_check_and_dry_run_report_drift_without_writing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)

            check, _ = self.converge(runtime, source, mode="check")
            dry_run, _ = self.converge(runtime, source, mode="dry-run")

            self.assertEqual(check, MODULE.EXIT_DRIFT)
            self.assertEqual(dry_run, 0)
            self.assertFalse((runtime / "config.yaml").exists())
            self.assertFalse((runtime / "shared-skills").exists())

            self.converge(runtime, source, mode="write")
            aligned, output = self.converge(runtime, source, mode="check")
            self.assertEqual(aligned, 0)
            self.assertIn("Agent Reach is converged", output)

    def test_profile_write_creates_only_child_config_without_a_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.write_config(runtime, {"toolsets": ["hermes-cli"]})
            self.converge(runtime, source)
            root_config = (runtime / "config.yaml").read_bytes()
            child = runtime / "profiles" / "research-agent"
            child.mkdir(parents=True)

            result, output = self.converge(
                runtime, None, profile="research-agent", mode="write"
            )

            self.assertEqual(result, 0)
            self.assertIn(str(child / "config.yaml"), output)
            self.assertEqual((runtime / "config.yaml").read_bytes(), root_config)
            child_config = self.read_config(child)
            self.assertEqual(child_config["mcp_servers"]["exa"], MODULE.EXA_MCP)
            self.assertEqual(
                child_config["skills"]["external_dirs"],
                [MODULE.SHARED_SKILL_CONFIG_PATH, *MODULE.SHARED_PROCEDURE_PATHS],
            )
            self.assertEqual((child / "config.yaml").stat().st_mode & 0o777, 0o600)

    def test_profile_write_adds_baseline_and_task_toolsets_only_under_cli(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.converge(runtime, source)
            child = runtime / "profiles" / "capable-agent"
            child.mkdir(parents=True)

            result, _ = self.converge(
                runtime,
                None,
                profile="capable-agent",
                toolsets=[
                    "skills",
                    "web",
                    "file",
                    "terminal",
                    "cronjob",
                    "terminal",
                ],
            )

            self.assertEqual(result, 0)
            config = self.read_config(child)
            self.assertEqual(
                config["platform_toolsets"]["cli"],
                list(MODULE.DEFAULT_AGENT_TOOLSETS),
            )
            self.assertEqual(config["toolsets"], list(MODULE.DEFAULT_AGENT_TOOLSETS))

    def test_cli_accepts_repeatable_toolsets_for_one_profile(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.converge(runtime, source)
            child = runtime / "profiles" / "cli-agent"
            child.mkdir(parents=True)

            with contextlib.redirect_stdout(io.StringIO()):
                result = MODULE.main(
                    [
                        "--runtime-root",
                        str(runtime),
                        "--profile",
                        "cli-agent",
                        "--toolset",
                        "skills",
                        "--toolset",
                        "web",
                        "--toolset",
                        "skills",
                        "--write",
                    ]
                )

            self.assertEqual(result, 0)
            config = self.read_config(child)
            self.assertEqual(config["platform_toolsets"]["cli"], list(MODULE.DEFAULT_AGENT_TOOLSETS))
            self.assertEqual(config["toolsets"], list(MODULE.DEFAULT_AGENT_TOOLSETS))

    def test_toolsets_require_an_explicit_profile_and_safe_tokens(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            for value in ("web/search", "Bad", "../terminal", "", "tool space"):
                with self.subTest(value=value):
                    with self.assertRaises(MODULE.EnsureAgentReachError):
                        MODULE.converge(
                            runtime,
                            mode="dry-run",
                            toolsets=[value],
                            output=io.StringIO(),
                        )
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "explicit --profile"):
                MODULE.converge(
                    runtime,
                    mode="dry-run",
                    toolsets=["web"],
                    output=io.StringIO(),
                )

    def test_profile_write_without_installed_shared_skill_fails_before_config_write(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            child = runtime / "profiles" / "research-agent"
            child.mkdir(parents=True)
            stdout = io.StringIO()
            stderr = io.StringIO()

            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                result = MODULE.main(
                    [
                        "--runtime-root",
                        str(runtime),
                        "--profile",
                        "research-agent",
                        "--write",
                    ]
                )

            self.assertEqual(result, MODULE.EXIT_ERROR)
            self.assertIn("--skill-source", stderr.getvalue())
            self.assertFalse((child / "config.yaml").exists())

    def test_profile_slug_prevents_path_traversal_and_default_alias(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            for slug in ("../escape", "/absolute", "BadName", "default", "a/b"):
                with self.subTest(slug=slug):
                    with self.assertRaises(MODULE.EnsureAgentReachError):
                        MODULE.config_homes(runtime, profile=slug)

    def test_all_profiles_updates_root_and_every_valid_child(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            profiles = runtime / "profiles"
            first = profiles / "one"
            second = profiles / "two_agent"
            ignored = profiles / ".archive"
            first.mkdir(parents=True)
            second.mkdir()
            ignored.mkdir()
            self.write_config(runtime, {"root": True})
            self.write_config(first, {"name": "one", "toolsets": ["web"]})
            self.write_config(second, {"name": "two", "web": {"backend": "ddgs"}})

            result, _ = self.converge(runtime, source, all_profiles=True)

            self.assertEqual(result, 0)
            for home in (runtime, first, second):
                config = self.read_config(home)
                self.assertEqual(config["mcp_servers"]["exa"], MODULE.EXA_MCP)
                self.assertIn(MODULE.SHARED_SKILL_CONFIG_PATH, config["skills"]["external_dirs"])
            self.assertEqual(self.read_config(runtime)["platform_toolsets"]["cli"], list(MODULE.DEFAULT_AGENT_TOOLSETS))
            self.assertEqual(
                self.read_config(first)["platform_toolsets"]["cli"],
                ["web", *[v for v in MODULE.DEFAULT_AGENT_TOOLSETS if v != "web"]],
            )
            self.assertEqual(
                self.read_config(second)["platform_toolsets"]["cli"],
                list(MODULE.DEFAULT_AGENT_TOOLSETS),
            )
            self.assertFalse((ignored / "config.yaml").exists())
            self.assertEqual(self.read_config(first)["toolsets"], ["web", *[v for v in MODULE.DEFAULT_AGENT_TOOLSETS if v != "web"]])
            self.assertEqual(self.read_config(second)["web"], {"backend": "ddgs"})

    def test_all_profiles_rejects_profile_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            profiles = runtime / "profiles"
            profiles.mkdir()
            outside = pathlib.Path(directory) / "outside-profile"
            outside.mkdir()
            (profiles / "linked").symlink_to(outside, target_is_directory=True)
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "symlink"):
                MODULE.config_homes(runtime, all_profiles=True)

    def test_config_symlink_and_non_mapping_are_rejected_without_writes(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            outside = pathlib.Path(directory) / "outside.yaml"
            outside.write_text("safe: true\n", encoding="utf-8")
            (runtime / "config.yaml").symlink_to(outside)
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "regular file"):
                MODULE._config_plan(runtime)
            self.assertEqual(outside.read_text(encoding="utf-8"), "safe: true\n")

        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            (runtime / "config.yaml").write_text("- not\n- a\n- mapping\n", encoding="utf-8")
            with self.assertRaisesRegex(MODULE.EnsureAgentReachError, "YAML mapping"):
                MODULE._config_plan(runtime)

    def test_existing_config_owner_is_carried_into_the_atomic_write(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            runtime = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.converge(runtime, source)
            config_path = runtime / "config.yaml"
            config = self.read_config(runtime)
            config["mcp_servers"]["exa"]["enabled"] = False
            config_path.chmod(0o640)
            config_path.write_text(
                yaml.safe_dump(config, sort_keys=False), encoding="utf-8"
            )
            metadata = config_path.stat()

            with mock.patch.object(MODULE, "_atomic_write") as atomic_write:
                result, _ = self.converge(runtime, source)

            self.assertEqual(result, 0)
            atomic_write.assert_called_once()
            args = atomic_write.call_args.args
            self.assertEqual(args[0], config_path)
            self.assertEqual(args[2], metadata.st_mode & 0o777)
            self.assertEqual(args[3], metadata.st_uid)
            self.assertEqual(args[4], metadata.st_gid)


if __name__ == "__main__":
    unittest.main()

class CapabilityCheckTests(unittest.TestCase):
    def test_declared_but_absent_native_tools_are_not_ready(self):
        self.assertTrue(hasattr(MODULE, 'capability_report'), 'Need executable capability preflight')
        report = MODULE.capability_report(['cronjob','file'], ['skills','file'],
            [{'function':{'name':'read_file'}}], {'cronjob':{'cronjob'},'file':{'read_file','write_file'}})
        self.assertFalse(report['ready'])
        self.assertEqual(report['missing_toolsets'], ['cronjob'])
        self.assertEqual(report['missing_tools'], ['cronjob','write_file'])

    def test_ready_means_resolved_and_present_in_the_schema(self):
        self.assertTrue(hasattr(MODULE, 'capability_report'), 'Need executable capability preflight')
        report = MODULE.capability_report(['file'], ['file','skills'],
            [{'function':{'name':'read_file'}}], {'file':{'read_file'}})
        self.assertTrue(report['ready'])
        unknown = MODULE.capability_report(['unknown'], ['unknown'], [], {'unknown':set()})
        self.assertFalse(unknown['ready'])

    def test_preflight_matches_cli_session_and_restores_environment(self):
        import types
        def schemas(**_kwargs):
            self.assertEqual(os.environ.get('HERMES_INTERACTIVE'), '1')
            return [{'function': {'name': 'cronjob'}}]
        modules = {
            'hermes_constants': types.SimpleNamespace(set_hermes_home_override=lambda _home: 'token', reset_hermes_home_override=lambda _token: None),
            'hermes_cli.config': types.SimpleNamespace(load_config=lambda: {'toolsets': ['cronjob']}),
            'hermes_cli.tools_config': types.SimpleNamespace(_get_platform_tools=lambda *_args: ['cronjob']),
            'model_tools': types.SimpleNamespace(get_tool_definitions=schemas),
            'toolsets': types.SimpleNamespace(resolve_toolset=lambda _name: ['cronjob']),
        }
        with mock.patch.dict(sys.modules, modules), mock.patch.object(MODULE, 'config_homes', return_value=[pathlib.Path('/opt/data')]), mock.patch.dict(os.environ, {'HERMES_INTERACTIVE':'0'}):
            report = MODULE.verify_profile_tools(pathlib.Path('/opt/data'), 'default', ['cronjob'])
            self.assertTrue(report['ready'])
            self.assertEqual(os.environ['HERMES_INTERACTIVE'], '0')

class FullCapabilityTests(unittest.TestCase):
    make_runtime = EnsureAgentReachTests.make_runtime
    make_skill = EnsureAgentReachTests.make_skill
    write_config = EnsureAgentReachTests.write_config
    read_config = EnsureAgentReachTests.read_config
    converge = EnsureAgentReachTests.converge
    def test_new_and_existing_profiles_get_durable_general_capabilities(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.make_runtime(directory)
            source = self.make_skill(directory)
            child = root / 'profiles' / 'specialist'
            child.mkdir(parents=True)
            original = {'model': {'default': 'approved-model'},
                        'platform_toolsets': {'cli': ['custom'], 'slack': ['web']},
                        'skills': {'disabled': ['do-not-enable']},
                        'mcp_servers': {'private': {'enabled': False}}}
            self.write_config(child, original)
            (child / '.env').write_text('PRIVATE=untouched\n')
            (child / 'AGENTS.md').write_text('Role instructions stay here.\n')
            self.converge(root, source, all_profiles=True)
            for home in [root, child]:
                cfg = self.read_config(home)
                self.assertTrue(set(MODULE.DEFAULT_AGENT_TOOLSETS) <= set(cfg['platform_toolsets']['cli']))
                self.assertTrue(set(MODULE.SHARED_PROCEDURE_PATHS) <= set(cfg['skills']['external_dirs']))
                self.assertIn('Capability availability is not action authorization', (home / 'AGENTS.md').read_text())
            cfg = self.read_config(child)
            self.assertEqual(cfg['model'], original['model'])
            self.assertEqual(cfg['platform_toolsets']['slack'], ['web'])
            self.assertIn('custom', cfg['platform_toolsets']['cli'])
            self.assertIn('do-not-enable', cfg['skills']['disabled'])
            self.assertFalse(cfg['mcp_servers']['private']['enabled'])
            self.assertEqual((child / '.env').read_text(), 'PRIVATE=untouched\n')
            self.assertTrue((child / 'AGENTS.md').read_text().startswith('Role instructions stay here.'))
            before = {p: p.read_bytes() for h in [root, child] for p in [h / 'AGENTS.md', h / 'config.yaml']}
            self.assertEqual(self.converge(root, source, all_profiles=True, mode='check')[0], 0)
            self.converge(root, source, all_profiles=True)
            self.assertEqual(before, {p: p.read_bytes() for p in before})
            new_child = root / 'profiles' / 'new-agent'
            new_child.mkdir()
            self.converge(root, None, profile='new-agent')
            self.assertTrue(set(MODULE.DEFAULT_AGENT_TOOLSETS) <= set(self.read_config(new_child)['platform_toolsets']['cli']))
            self.assertFalse((new_child / '.env').exists())

    def test_instruction_symlink_rejected_before_config_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.make_runtime(directory)
            source = self.make_skill(directory)
            outside = pathlib.Path(directory) / 'outside'
            outside.write_text('do not touch')
            (root / 'AGENTS.md').symlink_to(outside)
            with self.assertRaises(MODULE.EnsureAgentReachError):
                self.converge(root, source)
            self.assertFalse((root / 'config.yaml').exists())
            self.assertEqual(outside.read_text(), 'do not touch')

    def test_inventory_exposes_optional_dependency_gap_without_blocking_core(self):
        report = MODULE.capability_report(['file'], ['file', 'image_gen'],
            [{'function': {'name': 'read_file'}}],
            {'file': {'read_file'}, 'image_gen': {'image_generate'}})
        self.assertTrue(report['ready'])
        self.assertEqual(report['capabilities']['file']['status'], 'available')
        self.assertEqual(report['capabilities']['image_gen']['status'], 'unavailable')
        self.assertEqual(report['capabilities']['image_gen']['missing_tools'], ['image_generate'])
        self.assertEqual(report['verification'], 'tool_schema_only')

    def test_children_get_only_the_installed_runtime_app_broker_template(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.make_runtime(directory)
            source = self.make_skill(directory)
            approved = {'url': 'http://personal-tool-gateway:8788/mcp', 'enabled': True,
                        'headers': {'Authorization': 'Bearer ${HERMES_TOOL_GATEWAY_TOKEN}'}}
            self.write_config(root, {'mcp_servers': {'apps': approved, 'other': {'headers': {'secret': 'private'}}}})
            child = root / 'profiles' / 'worker'
            child.mkdir(parents=True)
            self.converge(root, source, all_profiles=True)
            servers = self.read_config(child)['mcp_servers']
            self.assertEqual(servers['apps']['headers'], approved['headers'])
            self.assertNotIn('other', servers)
            cfg = self.read_config(child)
            cfg['mcp_servers']['apps']['enabled'] = False
            self.write_config(child, cfg)
            self.converge(root, source, all_profiles=True)
            self.assertFalse(self.read_config(child)['mcp_servers']['apps']['enabled'])

    def test_raw_credentials_are_never_inherited_from_root_mcp(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.write_config(root, {'mcp_servers': {'apps': {
                'url': 'http://personal-tool-gateway:8788/mcp', 'enabled': True,
                'headers': {'Authorization': 'Bearer private-secret'}}}})
            child = root / 'profiles' / 'worker'
            child.mkdir(parents=True)
            self.converge(root, source, all_profiles=True)
            self.assertNotIn('apps', self.read_config(child)['mcp_servers'])

    def test_shared_procedure_report_distinguishes_configuration_from_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.make_runtime(directory)
            config = {'skills': {'external_dirs': list(MODULE.SHARED_PROCEDURE_PATHS)}}
            report = MODULE.shared_procedure_report(root, config)
            self.assertEqual(report['connected-app-tools']['status'], 'missing')
            skill = root / 'skills/productivity/apps/SKILL.md'
            skill.parent.mkdir(parents=True)
            skill.write_text('---\nname: connected-app-tools\n---\n')
            report = MODULE.shared_procedure_report(root, config)
            self.assertEqual(report['connected-app-tools']['status'], 'available')
            config['skills']['disabled'] = ['connected-app-tools']
            self.assertEqual(MODULE.shared_procedure_report(root, config)['connected-app-tools']['status'], 'disabled')

    def test_native_kanban_gate_can_see_the_top_level_declaration(self):
        with tempfile.TemporaryDirectory() as directory:
            root = self.make_runtime(directory)
            source = self.make_skill(directory)
            self.write_config(root, {'toolsets': ['custom'], 'platform_toolsets': {'slack': ['web']}})
            self.converge(root, source)
            cfg = self.read_config(root)
            self.assertIn('kanban', cfg['toolsets'])
            self.assertIn('custom', cfg['toolsets'])
            self.assertEqual(cfg['platform_toolsets']['slack'], ['web'])
            self.assertTrue(set(MODULE.DEFAULT_AGENT_TOOLSETS) <= set(cfg['toolsets']))

    def test_new_config_uses_profile_owner_not_privileged_reconciler_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            home = pathlib.Path(directory)
            owner = home.stat()
            with mock.patch.object(MODULE.os, 'geteuid', return_value=owner.st_uid + 1), mock.patch.object(MODULE.os, 'getegid', return_value=owner.st_gid + 1):
                plan = MODULE._config_plan(home, cli_toolsets=MODULE.DEFAULT_AGENT_TOOLSETS, full_capabilities=True)
            self.assertEqual((plan.uid, plan.gid), (owner.st_uid, owner.st_gid))
