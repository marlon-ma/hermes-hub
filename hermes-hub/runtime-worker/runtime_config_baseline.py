#!/usr/bin/env python3
"""The session/timeout/display baseline every Hawala runtime should run with.

These values were tuned and validated in production on the marlon-company
runtime on 2026-08-07: a Slack thread could previously ride one session for 24
idle hours (prompts observed at 156k tokens, p90 of 99 messages per session),
a wedged provider call could occupy a turn for 30 minutes, and tool/interim
progress chatter drowned the actual answers. Every key name below was verified
against the pinned image's source (hermes-agent@1be70d6) — the config CLI
reports some of them as "unknown keys" even though the gateway reads them, so
the CLI registry must not be treated as the authority. `CONFIG_CONTRACT` in
`upstream_contract.py` pins where each key is read so an upstream rename fails
the pre-roll check instead of silently reverting these to defaults.

Three consumers, one source of truth:
- `provision-employee-runtimes.py` bakes these into every new runtime's
  config.yaml (`test_provision_employee_runtimes.py` binds the rendered
  template to this dict).
- `align-runtime-config.py` retrofits an already-provisioned runtime, e.g. a
  Personal container that predates the baseline.
- `test_upstream_contract.py` requires every key here to be covered by
  CONFIG_CONTRACT, so the baseline cannot drift ahead of the contract.

Change a value here and the template test tells you the second place to touch.
"""

from __future__ import annotations

from typing import Any


OPTIMIZED_BASELINE: dict[str, dict[str, Any]] = {
    # Persistent-memory budget (MEMORY.md / USER.md char limits). Raised from
    # the upstream 2200/1375 so a founder runtime can keep a richer working
    # memory without the memory tool erroring on every write; still bounded so
    # the system-prompt injection stays small.
    # tirith (pre-exec command scanner) cannot install inside the read-only
    # runtime image: every `hermes chat` invocation retried the download,
    # failed with ENOSPC on the 32 MB tmpfs and fell back to pattern matching
    # anyway — and the stderr noise reached the agent as "no space left on
    # device" (seen 2026-09-04 on a relayed DM). Off until the image ships it.
    "security": {
        "tirith_enabled": False,
    },
    "memory": {
        "memory_char_limit": 4000,
        "user_char_limit": 2500,
    },
    # Top-level section read by gateway/config.py (SessionResetPolicy), NOT part
    # of DEFAULT_CONFIG — which is why `hermes config check` calls it unknown.
    "session_reset": {
        # Match the company runtime: idle 4h OR daily 4am reset, so a DM/thread
        # can never ride one session forever. Down from the 24h default that
        # let stale threads drag ever-growing context into every reply.
        "mode": "both",
        "idle_minutes": 240,
        "at_hour": 4,
        # No "session was reset" chatter in the channel.
        "notify": False,
    },
    "sessions": {
        # Scheduled store cleanup: the gateway prunes sessions older than 90
        # days once per day and vacuums the SQLite store. Upstream default is
        # off; the 90d retention matches the company runtime's policy.
        "auto_prune": True,
        "retention_days": 90,
        "vacuum_after_prune": True,
        "min_interval_hours": 24,
    },
    "agent": {
        # Hard turn cap per conversation — the company runtime's guard against
        # a runaway agentic loop (90 turns was tuned on marlon-company).
        "max_turns": 90,
        # Inactivity timeout on the agent's own gateway call. 10 minutes: a
        # silently hung turn releases the per-profile slot quickly so other
        # conversations are not starved. Actively-working long turns are not
        # affected (this is an inactivity timeout); genuinely long work belongs
        # in background tasks/cron, not a pinned chat turn.
        "gateway_timeout": 600,
        # Staged warning at half the timeout so a hung task is visible early.
        "gateway_timeout_warning": 300,
        # "Still working" heartbeat for genuinely long turns.
        "gateway_notify_interval": 120,
        # Fail over fast instead of retrying a flaky primary three times.
        "api_max_retries": 2,
    },
    # Tool outputs are the single biggest context multiplier (observed: a 76
    # message session carried 400 KB of raw tool output). Cap at the source so
    # a read_file / terminal / search result cannot balloon the conversation.
    "tool_output": {
        "max_bytes": 50000,
        "max_lines": 2000,
        "max_line_length": 2000,
    },
    # Top-level scalar (gateway/config.py reads it directly, not under a
    # section). Same rationale as tool_output: bound whole-file reads.
    "file_read_max_chars": 100000,
    "compression": {
        "enabled": True,
        # Compress when context usage exceeds 50% of the model window.
        "threshold": 0.5,
        "target_ratio": 0.2,
        "protect_last_n": 20,
        # Force-compress long conversations well before the upstream default
        # of 5000 messages — 400 was the company runtime's tuned value.
        "hygiene_hard_message_limit": 400,
        # Deterministic no-LLM prune of oversized tool results (opt-in
        # upstream; 0 = off). Reclaims old tool output that otherwise rides in
        # history and is re-sent every turn.
        "proactive_prune_tokens": 48000,
        "proactive_prune_min_result_chars": 8000,
        # Only commit a prune when it reclaims at least this many tokens, so
        # prompt-cache breaks stay episodic rather than per-turn.
        "proactive_prune_min_reclaim_tokens": 4096,
        # Codex app-server thread: let Hermes' threshold trigger codex
        # compaction instead of waiting for codex to decide on its own
        # ("native"), which left a 259k-token session uncompacted.
        "codex_app_server_auto": "hermes",
    },
    "terminal": {
        "timeout": 180,
    },
    "display": {
        # Mid-turn "thinking / writing answer…" narration so a long turn never
        # looks dead — the user asked for visible progress, and the Slack
        # status line complements this.
        "interim_assistant_messages": True,
        # String enum off|new|all|verbose|log. Keep it a string: bare YAML
        # `off` is YAML-1.1 false, which the gateway tolerates but the
        # canonical form does not rely on. "all" narrates every tool the agent
        # invokes (search, terminal, browser), which is the mid-task progress
        # report the owner wants.
        "tool_progress": "all",
        # Enum all|result|error|off (gateway/run.py). "all" notifies the owner
        # when a background process the agent started finishes — the
        # notify_on_complete half of the long-task story.
        "background_process_notifications": "all",
    },
    # --- Fan-out safety -----------------------------------------------------
    # Two independent paths spawn concurrent model work inside one container,
    # and only one of them used to be bounded. Both belong here because both
    # are functions of container CPU/RAM, and because a runtime that silently
    # reverts either one does not error — it wedges.
    "delegation": {
        # In-turn subagents. 2 fits a 2-vCPU runtime; 3 on the old
        # 1vCPU/1GiB box pegged CPU and pinned memory until the turn wedged and
        # the worker blocked on its stream (incident 2026-08-06). Both the
        # Personal and Company containers are 2 vCPU / 4 GiB today. Raise this
        # only together with cpus/mem_limit, never ahead of them.
        "max_concurrent_children": 2,
        # A child may not spawn its own children: depth 1 keeps the blast
        # radius of one turn countable.
        "max_spawn_depth": 1,
        "orchestrator_enabled": True,
        # An agent-authoring runtime must never auto-approve what its children do.
        "subagent_auto_approve": False,
    },
    "kanban": {
        # Board workers are the *heavier* fan-out path — one OS process per
        # card, not an in-turn child — and upstream ships this uncapped
        # (`max_in_progress_per_profile: None`). Uncapped plus `auto_decompose`
        # (on by default, 3 triage cards per dispatcher tick) means one vague
        # request can become an unbounded process stampede on a 2-vCPU box.
        #
        # 1 per *profile*, not per runtime: a single Agent works one card at a
        # time, while genuinely parallel work still runs — a swarm fans out
        # across distinct profiles, so its width is bounded by how many Agents
        # exist rather than by how many cards one Agent was handed.
        "max_in_progress_per_profile": 1,
        # The upstream 60s tick keeps a card sitting in ready for up to a
        # minute before a worker spawns. On a small board 10s is negligible
        # cost and makes ready→running feel immediate.
        "dispatch_interval_seconds": 10,
    },
    # Per-model context windows for the Model Gateway route. Hermes' own
    # catalog hardcodes deepseek-v4-* at 1M tokens, which is wrong and keeps
    # auto-compression (triggered at ~50% of the window) from ever firing —
    # observed 2026-08-09: p90 prompt 227k tokens, threshold ~500k.
    # providers.<entry>.models.<model>.context_length is Hermes' native
    # per-model override (matched by base_url), so switching models never
    # reuses another model's window. Two entries cover the gateway's compose
    # network aliases; Company runtimes talk to the Codex backend directly
    # and are unaffected.
    "providers": {
        "model-gateway": {
            "name": "Model Gateway",
            "api": "http://model-gateway:8787/v1",
            "models": [
                {"id": "openai-codex/gpt-5.6-terra", "context_length": 200000},
                {"id": "openai-codex/gpt-5.6-sol", "context_length": 200000},
                {"id": "openai-codex/gpt-5.6-luna", "context_length": 200000},
                {"id": "deepseek-v4-flash", "context_length": 262144},
                {"id": "deepseek-v4-pro", "context_length": 262144},
                {"id": "gpt-5.4", "context_length": 200000},
                {"id": "claude-opus-5", "context_length": 1000000},
                {"id": "claude-sonnet-5", "context_length": 1000000},
                {"id": "claude-haiku-4-5", "context_length": 200000},
                {"id": "deepseek/deepseek-chat", "context_length": 128000},
                {"id": "openai/gpt-5.4", "context_length": 200000},
                {"id": "gemini-2.5-pro", "context_length": 1000000},
                {"id": "gemini-2.5-flash", "context_length": 1000000},
            ],
        },
        "hermes-model-gateway": {
            "name": "Model Gateway (legacy alias)",
            "api": "http://hermes-model-gateway:8787/v1",
            "models": [
                {"id": "openai-codex/gpt-5.6-terra", "context_length": 200000},
                {"id": "openai-codex/gpt-5.6-sol", "context_length": 200000},
                {"id": "openai-codex/gpt-5.6-luna", "context_length": 200000},
                {"id": "deepseek-v4-flash", "context_length": 262144},
                {"id": "deepseek-v4-pro", "context_length": 262144},
                {"id": "gpt-5.4", "context_length": 200000},
                {"id": "claude-opus-5", "context_length": 1000000},
                {"id": "claude-sonnet-5", "context_length": 1000000},
                {"id": "claude-haiku-4-5", "context_length": 200000},
                {"id": "deepseek/deepseek-chat", "context_length": 128000},
                {"id": "openai/gpt-5.4", "context_length": 200000},
                {"id": "gemini-2.5-pro", "context_length": 1000000},
                {"id": "gemini-2.5-flash", "context_length": 1000000},
            ],
        },
    },
}


def baseline_keys() -> set[str]:
    """Dotted key paths of every value the baseline sets."""
    keys: set[str] = set()
    for section, values in OPTIMIZED_BASELINE.items():
        if isinstance(values, dict):
            keys.update(f"{section}.{key}" for key in values)
        else:
            keys.add(section)
    return keys


def apply_baseline(config: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """Merge the baseline over ``config`` without touching unrelated keys.

    Returns the merged config and the dotted keys whose values changed.
    Sections and keys the baseline does not name are preserved as-is.
    """
    merged = dict(config)
    changed: list[str] = []
    for section, values in OPTIMIZED_BASELINE.items():
        if not isinstance(values, dict):
            if merged.get(section) != values:
                changed.append(section)
            merged[section] = values
            continue
        existing = merged.get(section)
        section_out = dict(existing) if isinstance(existing, dict) else {}
        for key, value in values.items():
            if section_out.get(key) != value:
                changed.append(f"{section}.{key}")
            section_out[key] = value
        merged[section] = section_out
    return merged, changed
