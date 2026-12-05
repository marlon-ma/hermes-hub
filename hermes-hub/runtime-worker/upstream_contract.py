#!/usr/bin/env python3
"""What Hawala depends on inside the vendored Hermes image, as checkable data.

`hermes-agent` is upstream (github.com/NousResearch/hermes-agent) and moves fast —
162 commits in the two days after the image we pinned. Staying current is the
right posture, but our helpers reach into upstream *private* functions
(`_save_mcp_server`, `_probe_single_server`, …), which carry no compatibility
promise. Worse, every one of those calls is a lazy import inside a function, so a
rename does not fail at build, at import, or in the test suite — it fails the
first time an employee clicks Connect, in production.

This module is the contract: every upstream symbol we touch, and every keyword we
pass to it, written down once. `check-upstream-contract.py` verifies a candidate
image against it before anything is recreated; `test_upstream_contract.py` fails
if code starts importing something the contract does not list, so the two cannot
drift apart.

Adding an upstream import? Add it here in the same commit. That is the whole
maintenance burden, and it is what makes a 162-commit jump a checkable event
rather than a leap of faith.
"""

from __future__ import annotations


# module -> symbol -> keyword arguments we pass by name.
#
# Positional arguments are deliberately not pinned: renaming a positional
# parameter cannot break us, while removing a keyword we pass silently can.
PYTHON_CONTRACT: dict[str, dict[str, tuple[str, ...]]] = {
    "hermes_cli.config": {
        "load_config": (),
        "save_env_value": (),
    },
    "hermes_cli.tools_config": {
        "_get_platform_tools": (),
    },
    "hermes_cli.mcp_config": {
        "_env_key_for_server": (),
        "_get_mcp_servers": (),
        "_oauth_tokens_present": (),
        "_probe_single_server": ("connect_timeout",),
        "_save_bearer_auth_token": (),
        "_save_mcp_server": (),
    },
    "tools.mcp_dashboard_oauth": {
        "dashboard_oauth_flow": (),
    },
    "tools.mcp_oauth": {
        "HermesTokenStorage": (),
        "force_interactive_oauth": (),
    },
    "tools.mcp_oauth_manager": {
        "get_manager": (),
    },
    "tools.vision_tools": {
        "_should_use_native_vision_fast_path": (),
    },
}

# Methods called on instances the factories above hand back. These break exactly
# as silently as the functions do, and `restore(..., only_if_absent=True)` is the
# one that would quietly stop protecting a token on rollback.
METHOD_CONTRACT: dict[str, dict[str, tuple[str, ...]]] = {
    "tools.mcp_oauth:HermesTokenStorage": {
        "has_cached_tokens": (),
        "remove": (),
        "restore": ("only_if_absent",),
        "snapshot": (),
    },
    "tools.mcp_oauth_manager:get_manager": {
        "remove": ("hermes_home",),
        "restore_entry": ("hermes_home",),
    },
}

# `hermes <group> <subcommand>` invocations the worker shells out to, mapped to
# the flags we actually pass. Verified with --help, so the check mutates nothing.
#
# The flags matter as much as the subcommands. If `--idempotency-key` were to
# disappear, `kanban create` would keep working and every leased-then-retried op
# would quietly create a second task — the kind of breakage that shows up as
# confusing data weeks later rather than as an error.
CLI_CONTRACT: dict[str, dict[str, tuple[str, ...]]] = {
    "cron": {
        # RoutinesSync stopped shelling out to `hermes cron list --json` when
        # the pinned image dropped the flag (rc=2 usage error) — it reads
        # /opt/data/cron/jobs.json directly instead. Keep verifying the
        # subcommand still exists, but stop requiring the removed flag.
        "list": (),
        "pause": (),
        "resume": (),
        "create": ("--name", "--deliver"),
        "edit": ("--name", "--schedule", "--prompt"),
        "run": (),
        "remove": (),
        "runs": ("--limit",),
    },
    "kanban": {
        "archive": (),
        "request-review": ("--reviewer", "--summary"),
        "request-changes": (),
        "reopen-review": ("--reason",),
        "comment": ("--author",),
        "create": ("--assignee", "--body", "--idempotency-key", "--json", "--parent", "--priority"),
        # `--assignee` is how the agent-builder skill verifies its own work
        # (Step 7); losing it turns that check into a false pass.
        "list": ("--assignee", "--json"),
        # KanbanSync.read_runs shells out to this for the entire per-task run
        # history *and* the block reason. Both reads are best-effort by design
        # (history must never fail the board sync), so an upstream rename would
        # empty run history and blank every "why is this blocked" with no error
        # anywhere — the exact silent-failure shape this module exists to catch.
        "show": ("--json",),
        # TaskOpRunner queues the Hub's ✨ Specify action through this verb; the
        # auxiliary LLM (auxiliary.triage_specifier) does the rewrite in-runtime.
        "specify": ("--all", "--author", "--json"),
        # The dispatch contract teaches Saad to fan work out as a swarm graph
        # (parallel workers → verifier → synthesizer). Pinned because the prompt
        # names the flags: a renamed flag is a command the model cannot run.
        "swarm": ("--json", "--synthesizer", "--verifier", "--worker"),
        "unblock": ("--reason",),
    },
    # Profile-per-agent is the foundation of the whole Agent mechanism: an
    # Agent *is* a Hermes profile, and `kanban` silently skips forever any card
    # whose assignee is not a real profile. The agent-builder skill drives these
    # verbs directly, so a rename breaks every new Agent with no error.
    "profile": {
        "create": ("--description",),
        # Reads/sets the description the kanban decomposer routes work by.
        "describe": (),
        "list": (),
    },
}


# Config keys our runtimes rely on (runtime_config_baseline.py values, baked
# into every provisioned config.yaml), mapped to where the pinned image reads
# them. These are the "unknown key" traps: `hermes config check` does not
# register several of them even though the gateway reads them, so a CLI check
# proves nothing and an upstream rename would silently revert a runtime to
# defaults (24h idle sessions, 30-minute hangs) with no error anywhere.
# `test_upstream_contract.py` fails if the baseline names a key this table does
# not cover, so the two cannot drift apart.
#
# dotted key -> ("default",)                        key path in hermes_cli.config_defaults.DEFAULT_CONFIG
#               ("root",)                           accepted root key (hermes_cli.config._KNOWN_ROOT_KEYS)
#               ("field", module, class)            dataclass field parsed from the section
#               ("display_override",)               per-platform display key (gateway.display_config._GLOBAL_DEFAULTS)
#               ("source", module)                  literal key read straight from module source (cfg_get)
#               ("provider_namespace", module)       dynamic providers.<name> mapping remains supported
CONFIG_CONTRACT: dict[str, tuple[str, ...]] = {
    "memory": ("root",),
    "memory.memory_char_limit": ("default",),
    "memory.user_char_limit": ("default",),
    "agent.api_max_retries": ("default",),
    # --- Fan-out safety. Two independent paths spawn concurrent model work, and
    # both caps live here rather than in runtime_config_baseline because they are
    # tied to container CPU/RAM, not to the session/timeout baseline.
    #
    # `delegation.*` bounds in-turn subagents; `kanban.*` bounds board workers,
    # which are heavier (a separate OS process per card). A silent revert to
    # upstream defaults — delegation unbounded-by-our-standards, and
    # `max_in_progress_per_profile: None` — is how a 2-vCPU runtime wedges
    # (incident 2026-08-06: three concurrent children pegged CPU, pinned memory,
    # and blocked the worker's stream). Nothing errors; the box just dies.
    "delegation": ("root",),
    "delegation.max_concurrent_children": ("default",),
    "delegation.max_spawn_depth": ("default",),
    "delegation.orchestrator_enabled": ("default",),
    "delegation.subagent_auto_approve": ("default",),
    "kanban": ("root",),
    "kanban.auto_decompose": ("default",),
    "kanban.auto_decompose_per_tick": ("default",),
    "kanban.dispatch_in_gateway": ("default",),
    "kanban.dispatch_interval_seconds": ("default",),
    "kanban.max_in_progress_per_profile": ("default",),
    # Per-model context windows. Hermes reads providers.<key>.models.<model>.
    # context_length via hermes_cli/config.py (get_compatible_custom_providers
    # -> get_custom_provider_context_length); a rename breaks context override
    # and silently re-enables the wrong 1M deepseek catalog value.
    "providers.model-gateway": ("provider_namespace", "hermes_cli.config"),
    "providers.hermes-model-gateway": ("provider_namespace", "hermes_cli.config"),
    "agent.gateway_notify_interval": ("default",),
    "agent.gateway_timeout": ("default",),
    "agent.gateway_timeout_warning": ("default",),
    "agent.max_turns": ("default",),
    "display.background_process_notifications": ("source", "gateway.run"),
    "display.interim_assistant_messages": ("default",),
    "display.tool_progress": ("display_override",),
    # Context guardrails — the biggest lever against runaway context (tool
    # outputs re-sent every turn) and the codex thread that Hermes could not
    # otherwise compact.
    "tool_output": ("root",),
    "tool_output.max_bytes": ("default",),
    "tool_output.max_lines": ("default",),
    "tool_output.max_line_length": ("default",),
    "file_read_max_chars": ("default",),
    "compression": ("root",),
    "compression.enabled": ("default",),
    "compression.threshold": ("default",),
    "compression.target_ratio": ("default",),
    "compression.protect_last_n": ("default",),
    "compression.hygiene_hard_message_limit": ("default",),
    "compression.proactive_prune_tokens": ("default",),
    "compression.proactive_prune_min_result_chars": ("default",),
    "compression.proactive_prune_min_reclaim_tokens": ("default",),
    "compression.codex_app_server_auto": ("default",),
    "terminal": ("root",),
    "terminal.timeout": ("default",),
    "session_reset": ("root",),
    "session_reset.idle_minutes": ("field", "gateway.config", "SessionResetPolicy"),
    "session_reset.mode": ("field", "gateway.config", "SessionResetPolicy"),
    "session_reset.at_hour": ("field", "gateway.config", "SessionResetPolicy"),
    "session_reset.notify": ("field", "gateway.config", "SessionResetPolicy"),
    "security.tirith_enabled": ("default",),
    "sessions": ("root",),
    "sessions.auto_prune": ("default",),
    "sessions.retention_days": ("default",),
    "sessions.vacuum_after_prune": ("default",),
    "sessions.min_interval_hours": ("default",),
    # Read by hermes_cli/skills_config.py; enforced from skills-visibility.yaml
    # by sync-skills-visibility.py rather than from the baseline.
    "skills": ("default",),
    "skills.external_dirs": ("source", "agent.skill_utils"),
    "skills.disabled": ("source", "hermes_cli.skills_config"),
    "skills.platform_disabled": ("source", "hermes_cli.skills_config"),
}


def python_symbols() -> set[tuple[str, str]]:
    """Flat (module, symbol) set, for cross-checking against real imports."""
    return {
        (module, symbol)
        for module, symbols in PYTHON_CONTRACT.items()
        for symbol in symbols
    }
