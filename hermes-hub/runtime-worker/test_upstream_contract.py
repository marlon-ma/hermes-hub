import ast
import importlib.util
import pathlib
import unittest


RUNTIME_WORKER = pathlib.Path(__file__).parent
CONTRACT_PATH = RUNTIME_WORKER / "upstream_contract.py"
CONTRACT_SPEC = importlib.util.spec_from_file_location("upstream_contract_test", CONTRACT_PATH)
CONTRACT = importlib.util.module_from_spec(CONTRACT_SPEC)
assert CONTRACT_SPEC and CONTRACT_SPEC.loader
CONTRACT_SPEC.loader.exec_module(CONTRACT)

UPSTREAM_ROOTS = ("hermes_cli", "tools")


def imported_upstream_symbols() -> set[tuple[str, str]]:
    """Every (module, symbol) our runtime-worker code imports from the image.

    Parsed rather than executed: these are lazy imports inside functions, and the
    upstream packages do not exist on the host, so this is the only way to see
    them without a container.
    """
    found: set[tuple[str, str]] = set()
    for path in sorted(RUNTIME_WORKER.glob("*.py")):
        # Test-only probes run against the patched image and are checked by
        # their own suites; they are not host-worker integration dependencies.
        if path.name.startswith("test_"):
            continue
        if path.name in {"upstream_contract.py", "check-upstream-contract.py", pathlib.Path(__file__).name}:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if not isinstance(node, ast.ImportFrom) or not node.module:
                continue
            if node.module.split(".")[0] not in UPSTREAM_ROOTS:
                continue
            for alias in node.names:
                found.add((node.module, alias.name))
    return found


class UpstreamContractTests(unittest.TestCase):
    def test_every_upstream_import_is_declared(self) -> None:
        """The guard that keeps the contract from silently going stale.

        Import something new from the image without listing it here and this
        fails — which is the point. An undeclared import is one the pre-upgrade
        check would not verify, so it would break in production instead.
        """
        undeclared = imported_upstream_symbols() - CONTRACT.python_symbols()
        self.assertEqual(undeclared, set(), f"Add these to PYTHON_CONTRACT in upstream_contract.py: {sorted(undeclared)}")

    def test_contract_lists_nothing_unused(self) -> None:
        """A contract entry nobody imports is dead weight that fails upgrades for no reason."""
        unused = CONTRACT.python_symbols() - imported_upstream_symbols()
        self.assertEqual(unused, set(), f"Remove these from PYTHON_CONTRACT: {sorted(unused)}")

    def test_the_private_surface_is_named_explicitly(self) -> None:
        # Underscore-prefixed upstream functions are the fragile ones. This does
        # not forbid them — it makes their count visible, so growth is a choice.
        private = {
            f"{module}.{symbol}"
            for module, symbol in CONTRACT.python_symbols()
            if symbol.startswith("_")
        }
        self.assertEqual(private, {
            "hermes_cli.tools_config._get_platform_tools",
            "hermes_cli.mcp_config._env_key_for_server",
            "hermes_cli.mcp_config._get_mcp_servers",
            "hermes_cli.mcp_config._oauth_tokens_present",
            "hermes_cli.mcp_config._probe_single_server",
            "hermes_cli.mcp_config._save_bearer_auth_token",
            "hermes_cli.mcp_config._save_mcp_server",
            "tools.vision_tools._should_use_native_vision_fast_path",
        })

    def test_method_contract_owners_are_declared_symbols(self) -> None:
        declared = {f"{module}:{symbol}" for module, symbol in CONTRACT.python_symbols()}
        for owner in CONTRACT.METHOD_CONTRACT:
            with self.subTest(owner=owner):
                self.assertIn(owner, declared)

    def test_cli_contract_covers_the_subcommands_the_worker_shells_out_to(self) -> None:
        self.assertEqual(sorted(CONTRACT.CLI_CONTRACT["cron"]), ["create", "edit", "list", "pause", "remove", "resume", "run", "runs"])
        self.assertEqual(
            sorted(CONTRACT.CLI_CONTRACT["kanban"]),
            ["archive", "comment", "create", "list", "reopen-review", "request-changes", "request-review", "show", "specify", "swarm", "unblock"],
        )
        # Profile-per-agent: an Agent *is* a profile, and the dispatcher skips
        # cards whose assignee is not a real one — silently, forever.
        self.assertEqual(sorted(CONTRACT.CLI_CONTRACT["profile"]), ["create", "describe", "list"])

    def test_run_history_and_block_reason_source_is_pinned(self) -> None:
        # KanbanSync.read_task_detail reads both from `kanban show --json`, and
        # both reads are best-effort — an upstream rename would empty run
        # history and blank every block reason with no error anywhere.
        self.assertIn("--json", CONTRACT.CLI_CONTRACT["kanban"]["show"])

    def test_fan_out_caps_are_pinned_against_silent_reversion(self) -> None:
        # Neither cap errors when it stops being read; the runtime just wedges.
        for key in (
            "delegation.max_concurrent_children",
            "delegation.max_spawn_depth",
            "delegation.subagent_auto_approve",
            "kanban.max_in_progress_per_profile",
            "kanban.auto_decompose",
        ):
            with self.subTest(key=key):
                self.assertIn(key, CONTRACT.CONFIG_CONTRACT)

    def test_idempotency_key_is_pinned(self) -> None:
        # Losing this flag would not error — it would silently create a duplicate
        # task every time a leased op is retried. Pinned explicitly for that reason.
        self.assertIn("--idempotency-key", CONTRACT.CLI_CONTRACT["kanban"]["create"])

    def test_every_baseline_config_key_is_covered_by_the_contract(self) -> None:
        """A baseline key the contract does not pin would revert silently.

        The gateway ignores unknown keys, so an upstream rename turns our
        optimized value into dead YAML with no error anywhere. Requiring every
        baseline key here means the pre-roll image check verifies it instead.
        """
        from runtime_config_baseline import baseline_keys

        uncovered = baseline_keys() - set(CONTRACT.CONFIG_CONTRACT)
        self.assertEqual(uncovered, set(), f"Add these to CONFIG_CONTRACT in upstream_contract.py: {sorted(uncovered)}")

    def test_config_contract_lists_nothing_no_tooling_sets(self) -> None:
        from runtime_config_baseline import baseline_keys

        # Beyond the baseline, the contract may pin the section roots themselves
        # and the skills-visibility keys sync-skills-visibility.py enforces.
        covered_elsewhere = {
            "session_reset",
            "memory",
            "skills",
            "skills.external_dirs",
            "skills.disabled",
            "skills.platform_disabled",
            # Section roots for the two fan-out sections the baseline now sets.
            "delegation",
            "kanban",
            # Section roots for the context guardrails the baseline now sets.
            "tool_output",
            "compression",
            "terminal",
            # Section root for the scheduled session-store cleanup.
            "sessions",
            # Read at image defaults rather than set by us, but pinned because a
            # rename changes how much work a triage card fans out into.
            "kanban.auto_decompose",
            "kanban.auto_decompose_per_tick",
            "kanban.dispatch_in_gateway",
        }
        stale = set(CONTRACT.CONFIG_CONTRACT) - baseline_keys() - covered_elsewhere
        self.assertEqual(stale, set(), f"Remove these from CONFIG_CONTRACT: {sorted(stale)}")

    def test_session_reset_is_pinned_as_an_accepted_root_key(self) -> None:
        # session_reset is absent from DEFAULT_CONFIG (the config CLI calls it
        # unknown) and is read via the gateway's known-root allowlist — the
        # exact shape that made the 2026-08-07 hand-verification necessary.
        self.assertEqual(CONTRACT.CONFIG_CONTRACT["session_reset"], ("root",))


class ContractCheckerTests(unittest.TestCase):
    """The checker's own logic, exercised without a Hermes image."""

    def setUp(self) -> None:
        path = RUNTIME_WORKER / "check-upstream-contract.py"
        spec = importlib.util.spec_from_file_location("check_upstream_contract_test", path)
        self.checker = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(self.checker)

    def test_named_keyword_is_accepted(self) -> None:
        def target(name, connect_timeout=30):
            return name, connect_timeout

        self.assertTrue(self.checker.accepts_keyword(target, "connect_timeout"))

    def test_removed_keyword_is_caught(self) -> None:
        def target(name):
            return name

        self.assertFalse(self.checker.accepts_keyword(target, "connect_timeout"))

    def test_kwargs_passthrough_counts_as_accepting(self) -> None:
        def target(name, **kwargs):
            return name, kwargs

        self.assertTrue(self.checker.accepts_keyword(target, "only_if_absent"))

    def test_positional_only_keyword_is_rejected(self) -> None:
        source = "def target(connect_timeout, /):\n    return connect_timeout\n"
        namespace: dict = {}
        exec(compile(source, "<test>", "exec"), namespace)
        self.assertFalse(self.checker.accepts_keyword(namespace["target"], "connect_timeout"))


class ConfigContractCheckerTests(unittest.TestCase):
    """check_config's verification kinds, exercised against stub upstream modules.

    The real hermes_cli/gateway packages only exist inside the image, so each
    test installs a minimal stand-in in sys.modules and confirms both the
    passing and the failing direction of one contract kind.
    """

    def tearDown(self) -> None:
        import sys

        for name in list(sys.modules):
            if name == "hermes_cli" or name.startswith("hermes_cli.") or name == "gateway" or name.startswith("gateway."):
                del sys.modules[name]

    def install(self, name: str, **attributes) -> None:
        import sys
        import types

        module = types.ModuleType(name)
        for key, value in attributes.items():
            setattr(module, key, value)
        parent = name.rsplit(".", 1)[0] if "." in name else None
        if parent and parent not in sys.modules:
            sys.modules[parent] = types.ModuleType(parent)
        sys.modules[name] = module

    def run_check(self, contract: dict) -> list[str]:
        import importlib.util
        from unittest import mock

        path = RUNTIME_WORKER / "check-upstream-contract.py"
        spec = importlib.util.spec_from_file_location("check_upstream_contract_config_test", path)
        checker = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(checker)
        failures: list[str] = []
        with mock.patch.dict(checker.CONFIG_CONTRACT, contract, clear=True):
            checker.check_config(failures)
        return failures

    def test_default_kind_walks_the_default_config(self) -> None:
        self.install("hermes_cli.config_defaults", DEFAULT_CONFIG={"agent": {"gateway_timeout": 1800}})
        self.assertEqual(self.run_check({"agent.gateway_timeout": ("default",)}), [])
        failures = self.run_check({"agent.api_max_retries": ("default",)})
        self.assertEqual(len(failures), 1)
        self.assertIn("agent.api_max_retries", failures[0])

    def test_root_kind_reads_the_known_root_allowlist(self) -> None:
        self.install("hermes_cli.config", _KNOWN_ROOT_KEYS=frozenset({"session_reset"}))
        self.assertEqual(self.run_check({"session_reset": ("root",)}), [])
        self.install("hermes_cli.config", _KNOWN_ROOT_KEYS=frozenset())
        failures = self.run_check({"session_reset": ("root",)})
        self.assertEqual(len(failures), 1)
        self.assertIn("session_reset", failures[0])

    def test_field_kind_inspects_dataclass_fields(self) -> None:
        import dataclasses

        @dataclasses.dataclass
        class SessionResetPolicy:
            idle_minutes: int = 1440

        self.install("gateway.config", SessionResetPolicy=SessionResetPolicy)
        contract = {"session_reset.idle_minutes": ("field", "gateway.config", "SessionResetPolicy")}
        self.assertEqual(self.run_check(contract), [])
        failures = self.run_check({"session_reset.notify": ("field", "gateway.config", "SessionResetPolicy")})
        self.assertEqual(len(failures), 1)
        self.assertIn("no longer has field notify", failures[0])

    def test_source_kind_requires_the_quoted_key_in_module_source(self) -> None:
        # getsource needs a real file; point the stub's origin at this test.
        import sys

        self.install("gateway.run")
        sys.modules["gateway.run"].__file__ = __file__
        # This very test names the key in a string, so the passing case holds:
        # "background_process_notifications"
        self.assertEqual(self.run_check({"display.background_process_notifications": ("source", "gateway.run")}), [])
        failures = self.run_check({"display.no_such_key_anywhere_x9": ("source", "gateway.run")})
        self.assertEqual(len(failures), 1)
        self.assertIn("no longer reads", failures[0])

    def test_provider_namespace_kind_allows_dynamic_provider_names(self) -> None:
        import sys

        self.install("hermes_cli.config")
        sys.modules["hermes_cli.config"].__file__ = __file__
        # Provider aliases are deployment-defined; the contract pins the
        # generic quoted "providers" mapping instead of our alias literals.
        self.assertEqual(self.run_check({
            "providers.model-gateway": ("provider_namespace", "hermes_cli.config"),
        }), [])

    def test_import_failures_are_reported_not_raised(self) -> None:
        from unittest import mock

        with mock.patch("importlib.import_module", side_effect=ImportError("fixture dependency unavailable")):
            failures = self.run_check({"agent.gateway_timeout": ("default",)})
        self.assertEqual(len(failures), 1)
        self.assertIn("could not be verified", failures[0])


if __name__ == "__main__":
    unittest.main()
