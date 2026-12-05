#!/usr/bin/env python3
"""Provision an employee Personal runtime without duplicating Company Brain.

The legacy dual-runtime CLI remains available for already-installed pilot
deployments. New provisioning requests must use ``--personal-only``.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import pathlib
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import UTC, datetime
from typing import Any
from types import SimpleNamespace


# The registry sidecar is reachable only on the internal personal-runtime
# network, under the alias declared in infra/runtime/compose.personal.yaml.
AGENT_REGISTRY_MCP_URL = "http://agent-registry:8791/mcp"
AGENT_BUILDER_SKILL_RELATIVE = pathlib.PurePosixPath("hawala/agent-builder/SKILL.md")
BROWSER_SKILL_RELATIVE = pathlib.PurePosixPath("hawala/browser/SKILL.md")
COMPOSIO_SKILL_RELATIVE = pathlib.Path("productivity/apps/SKILL.md")
OPS_SKILL_RELATIVE = pathlib.PurePosixPath("hawala/ops/SKILL.md")
JEV_SKILL_RELATIVE = pathlib.PurePosixPath("hawala/jev/SKILL.md")
AGENT_REACH_EXTERNAL_DIR = "/opt/data/shared-skills/agent-reach"
AGENT_REACH_EXA_URL = "https://mcp.exa.ai/mcp"
PATCHED_RUNTIME_IMAGE = re.compile(
    r"^hermes-agent:(?P<sha>[0-9a-f]{7,40})-h(?P<patch>[0-9a-f]{12})$"
)
DEFAULT_CURRENT_IMAGE_MANIFEST = os.environ.get(
    "HERMES_CURRENT_IMAGE_MANIFEST",
    "/home/hermes/.local/state/hermes-hub/current-runtime-image.json",
)


def resolve_runtime_image(
    explicit: str | None,
    manifest_path: pathlib.Path,
) -> str:
    """Select only a patch-identified image, failing before any provisioning.

    New runtimes must never silently fall back to the historical upstream-only
    tag: that would advertise a Hub chat protocol the container cannot honour.
    An explicit override is allowed for recovery, but it carries the same
    digest-tag requirement as the converged-fleet manifest.
    """
    if explicit:
        if PATCHED_RUNTIME_IMAGE.fullmatch(explicit) is None:
            raise RuntimeError(
                "--image must be a patch-identified tag like hermes-agent:<sha>-h<digest>"
            )
        return explicit
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError) as error:
        raise RuntimeError(
            f"Current runtime image manifest is unavailable or invalid: {manifest_path}"
        ) from error
    if not isinstance(payload, dict):
        raise RuntimeError(f"Current runtime image manifest is not an object: {manifest_path}")
    image = payload.get("image")
    upstream_sha = payload.get("upstream_sha")
    patch_digest = payload.get("patch_digest")
    match = PATCHED_RUNTIME_IMAGE.fullmatch(image) if isinstance(image, str) else None
    if (
        payload.get("schema") != 1
        or match is None
        or not isinstance(upstream_sha, str)
        or re.fullmatch(r"[0-9a-f]{40}", upstream_sha) is None
        or not isinstance(patch_digest, str)
        or re.fullmatch(r"[0-9a-f]{64}", patch_digest) is None
        or match.group("sha") != upstream_sha[: len(match.group("sha"))]
        or match.group("patch") != patch_digest[:12]
    ):
        raise RuntimeError(
            f"Current runtime image manifest has an inconsistent identity: {manifest_path}"
        )
    return image


def atomic_write(path: pathlib.Path, content: str, mode: int = 0o600) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        os.fchmod(descriptor, mode)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def ensure_private_directory(path: pathlib.Path) -> None:
    """Create a private directory or safely accept one chowned by the runtime."""
    try:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    except PermissionError:
        pass
    metadata = path.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or stat.S_ISLNK(metadata.st_mode):
        raise RuntimeError(f"Refusing non-directory runtime path: {path}")
    if stat.S_IMODE(metadata.st_mode) & 0o077:
        raise RuntimeError(f"Runtime directory permissions are too broad: {path}")
    if metadata.st_uid == os.geteuid():
        os.chmod(path, 0o700)


def employee_slug(user_id: str) -> str:
    uuid.UUID(user_id)
    return "u-" + hashlib.sha256(user_id.encode()).hexdigest()[:16]


def parse_runtime_id(value: str) -> str:
    return str(uuid.UUID(value))


def validate_port(value: int) -> int:
    if value < 1024 or value > 65535:
        raise ValueError(f"Invalid loopback port: {value}")
    return value


def port_is_available(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        try:
            listener.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


A2A_PORT_OFFSET = 700


def a2a_port_for(personal_port: int) -> int:
    """Host loopback port for a runtime's A2A listener (api_server port + 700)."""
    return int(personal_port) + A2A_PORT_OFFSET


def a2a_public_url(runtime_id: str) -> str:
    """What the runtime advertises on its agent card: the Hub's A2A front door."""
    hub = os.environ.get("HERMES_HUB_BASE_URL", "").strip().rstrip("/")
    return f"{hub}/api/a2a/r/{runtime_id}" if hub else ""


def secret_env(path: pathlib.Path, *, model_gateway_enabled: bool = False, a2a: bool = False, a2a_public_url: str = "", a2a_agent_name: str = "") -> str:
    values: dict[str, str] = {}
    order: list[str] = []
    if path.exists():
        for raw in path.read_text(encoding="utf-8").splitlines():
            if "=" in raw and not raw.lstrip().startswith("#"):
                name, value = raw.split("=", 1)
                if name not in values:
                    order.append(name)
                values[name] = value
    api_key = values.get("API_SERVER_KEY") or secrets.token_hex(32)
    dashboard_token = values.get("HERMES_DASHBOARD_SESSION_TOKEN") or secrets.token_hex(32)
    # Per-runtime bearers for the in-container sidecars (H1). Both the sidecar
    # (server) and the Agent (client) read these from env: the tool gateway and
    # agent-registry servers reject any request without a matching Authorization:
    # Bearer header, and the Agent-side CLIs / MCP client present it. 64 hex chars
    # clears the >=32 fail-closed floor both servers enforce. Reused if already
    # present so an idempotent reprovision does not rotate a live token.
    tool_gateway_token = values.get("HERMES_TOOL_GATEWAY_TOKEN") or secrets.token_hex(32)
    agent_registry_token = values.get("HERMES_AGENT_REGISTRY_TOKEN") or secrets.token_hex(32)
    updates = {
        "API_SERVER_KEY": api_key,
        "HERMES_DASHBOARD_SESSION_TOKEN": dashboard_token,
        "HERMES_TOOL_GATEWAY_TOKEN": tool_gateway_token,
        "HERMES_AGENT_REGISTRY_TOKEN": agent_registry_token,
    }
    if a2a:
        # A2A inbound (upstream plugins/platforms/a2a). The runtime trusts one
        # peer — the Hub — and the Hub fronts the listener at /api/a2a/<agent>,
        # issuing and scoping the tokens external callers actually hold.
        # A2A_PORT alone enables the platform; A2A_HOST must be non-loopback
        # for the container port mapping to reach it (upstream binds loopback
        # without a token, so the token must exist first).
        hub_token = values.get("A2A_HUB_TOKEN") or secrets.token_hex(32)
        updates.update({
            "A2A_HUB_TOKEN": hub_token,
            "A2A_PORT": "9900",
            "A2A_HOST": "0.0.0.0",
            "A2A_PEER_TOKENS": f"hub:{hub_token}",
            "A2A_TRUSTED_PEERS": "hub",
        })
        if a2a_public_url:
            updates["A2A_PUBLIC_URL"] = a2a_public_url
        if a2a_agent_name:
            updates["A2A_AGENT_NAME"] = a2a_agent_name
    if model_gateway_enabled:
        gateway_token = values.get("MODEL_GATEWAY_RUNTIME_TOKEN") or secrets.token_urlsafe(48)
        updates.update({
            "MODEL_GATEWAY_RUNTIME_TOKEN": gateway_token,
            "OPENAI_API_KEY": gateway_token,
            "OPENAI_BASE_URL": "http://model-gateway:8787/v1",
        })
    for name, value in updates.items():
        if name not in values:
            order.append(name)
        values[name] = value
    atomic_write(path, "".join(f"{name}={values[name]}\n" for name in order))
    return api_key


# Composio path (plan review §3b Amendment 2). The per-runtime broker token is
# minted here, lives ONLY in the tool-gateway sidecar's env file (attached by
# compose.personal-composio.yaml), and reaches the broker container as a sha256
# hash in a registry file — never as the raw token, and never anywhere the
# agent container can read.
COMPOSIO_BROKER_URL = "http://composio-broker:8793"


def composio_requested(flag: bool, disabled: bool = False) -> bool:
    """Whether to provision the Composio path. Default ON.

    This began as a strangler gate defaulting to off, so Composio could roll
    out beside the Google/PAT/MCP connectors. Those are gone, which inverted
    the meaning of the default: a runtime provisioned with Composio off now
    has no way to reach any outside app at all. It shipped that way — the flag
    was never set in runtime-worker.env, so every runtime the worker
    provisioned got nothing, and only the one runtime provisioned by hand with
    --composio could connect anything.

    Off is now an explicit choice (--no-composio, or HERMES_COMPOSIO_ENABLED
    set to something other than "true"), never a default.
    """
    if disabled:
        return False
    if flag:
        return True
    configured = os.environ.get("HERMES_COMPOSIO_ENABLED", "").strip().lower()
    return configured != "false"


def composio_secret_env(path: pathlib.Path) -> str:
    """Mint (or reuse, idempotently) the per-runtime broker token.

    The file this writes is env for the personal-tool-gateway sidecar ONLY.
    It is deliberately separate from secrets/{slug}-personal.env so no Composio
    material can ever land in the agent container's environment.
    """
    values: dict[str, str] = {}
    order: list[str] = []
    if path.exists():
        for raw in path.read_text(encoding="utf-8").splitlines():
            if "=" in raw and not raw.lstrip().startswith("#"):
                name, value = raw.split("=", 1)
                if name not in values:
                    order.append(name)
                values[name] = value
    token = values.get("HERMES_COMPOSIO_RUNTIME_TOKEN") or secrets.token_hex(32)
    updates = {
        "HERMES_COMPOSIO_RUNTIME_TOKEN": token,
        "HERMES_COMPOSIO_BROKER_URL": COMPOSIO_BROKER_URL,
    }
    for name, value in updates.items():
        if name not in values:
            order.append(name)
        values[name] = value
    atomic_write(path, "".join(f"{name}={values[name]}\n" for name in order))
    return token


def update_composio_registry(
    registry_path: pathlib.Path, *, runtime_id: str, user_id: str, token: str
) -> None:
    """Atomically upsert this runtime into the broker's token registry.

    The registry carries sha256(token), never the token itself, so the broker
    holds no usable caller credential at rest. flock'd like the provision lock
    so two concurrent provisions cannot lose each other's runtimes; the write
    itself is temp-file + rename (atomic_write) at 0600.
    """
    ensure_private_directory(registry_path.parent)
    lock_path = registry_path.parent / ".registry.lock"
    with lock_path.open("a+", encoding="utf-8") as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        existing = load_json(registry_path)
        runtimes = existing.get("runtimes")
        if not isinstance(runtimes, dict):
            runtimes = {}
        runtimes[parse_runtime_id(runtime_id)] = {
            "token_sha256": hashlib.sha256(token.encode("utf-8")).hexdigest(),
            "user_id": str(uuid.UUID(user_id)),
        }
        atomic_write(
            registry_path,
            json.dumps({"runtimes": runtimes}, separators=(",", ":"), sort_keys=True) + "\n",
        )


def provision_composio(
    runtime_root: pathlib.Path, *, slug: str, runtime_id: str, user_id: str
) -> pathlib.Path:
    """Mint/persist the sidecar token and register it with the broker registry.

    Touches ONLY secrets/{slug}-composio.env and composio/runtime-registry.json —
    never the agent's secrets/{slug}-personal.env, never any company-mode path.
    """
    secret_file = runtime_root / "secrets" / f"{slug}-composio.env"
    token = composio_secret_env(secret_file)
    update_composio_registry(
        runtime_root / "composio" / "runtime-registry.json",
        runtime_id=runtime_id,
        user_id=user_id,
        token=token,
    )
    return secret_file


def read_env_value(path: pathlib.Path, name: str) -> str:
    """Read one VALUE for NAME back out of an already-written env file.

    secret_env() mints the per-runtime sidecar bearer and persists it for the
    Agent (client) side; the tool-gateway *server* needs the same value handed to
    compose. Reading it back guarantees they match and respects the idempotent
    reuse in secret_env(). Empty string when the file or key is absent.
    """
    if not path.exists():
        return ""
    for raw in path.read_text(encoding="utf-8").splitlines():
        if raw.lstrip().startswith("#") or "=" not in raw:
            continue
        key, value = raw.split("=", 1)
        if key == name:
            return value
    return ""


def _docker_ok(command: list[str]) -> bool:
    """Run a docker command, returning success as a bool instead of raising.

    Used only for the idempotent network-setup probes below, where a non-zero
    exit ("network/container does not exist yet") is an expected branch, not a
    provisioning failure.
    """
    return subprocess.run(command, text=True, capture_output=True).returncode == 0


def ensure_gateway_segment(slug: str) -> str:
    """Give this employee an isolated bridge to the model gateway (H3).

    Previously every personal runtime joined one shared external bridge, making
    every employee's container L3-reachable from every other's. Instead each
    employee gets their OWN bridge and the single shared model-gateway container
    is multi-homed onto it (keeping its "model-gateway" DNS alias), so no two
    personal runtimes share a segment while inference still resolves. Idempotent.

    HOST-VALIDATION REQUIRED (hermes-pilot-01): confirm the gateway container name
    (`hermes-model-gateway`), that cross-project `network connect --alias` resolves
    for the runtime, and add the matching disconnect+`network rm` to offboarding so
    per-employee bridges do not accumulate. See docs/runbooks.
    """
    net = f"hermes-personal-{slug}-gateway-net"
    if not _docker_ok(["docker", "network", "inspect", net]):
        run(["docker", "network", "create", net])
    # `network connect` is not idempotent, so attach the gateway only if it exists
    # and is not already on this bridge. A runtime provisioned without a model
    # gateway (no company model) still gets the empty bridge compose requires.
    if _docker_ok(["docker", "container", "inspect", "hermes-model-gateway"]):
        attached = subprocess.run(
            ["docker", "network", "inspect", net, "-f",
             "{{range .Containers}}{{.Name}} {{end}}"],
            text=True, capture_output=True,
        )
        if "hermes-model-gateway" not in (attached.stdout or ""):
            run(["docker", "network", "connect", "--alias", "model-gateway",
                 net, "hermes-model-gateway"])
    return net


# The Personal Tool Gateway's MCP surface (personal_tool_gateway.py `/mcp`).
# Registered as `mcp_servers.apps`, so the four connected-app operations are
# native tools in the agent's own tool list (mcp__apps__search, …) rather than
# a CLI it has to be told about. The bearer is the same per-runtime gateway
# token already in the agent container's env; the pinned image resolves
# `${VAR}` in header values from the process environment
# (hermes_cli.mcp_config._bearer_auth_headers writes exactly this shape).
PERSONAL_TOOL_GATEWAY_MCP_URL = "http://personal-tool-gateway:8788/mcp"


def composio_mcp_server_config() -> dict[str, object]:
    return {
        "url": PERSONAL_TOOL_GATEWAY_MCP_URL,
        "enabled": True,
        "connect_timeout": 30.0,
        # Broker calls can legitimately take a while (live Composio lookups
        # across several toolkits); keep it under the gateway's own 60s.
        "timeout": 90,
        "headers": {"Authorization": "Bearer ${HERMES_TOOL_GATEWAY_TOKEN}"},
    }


def write_runtime_config(
    path: pathlib.Path,
    *,
    company_model: str | None = None,
    composio: bool = False,
) -> None:
    if path.exists():
        return
    model_config = ""
    composio_mcp = ""
    if composio:
        composio_mcp = (
            "  apps:\n"
            f"    url: {PERSONAL_TOOL_GATEWAY_MCP_URL}\n"
            "    enabled: true\n"
            "    connect_timeout: 30.0\n"
            "    timeout: 90\n"
            "    headers:\n"
            "      Authorization: \"Bearer ${HERMES_TOOL_GATEWAY_TOKEN}\"\n"
        )
    if company_model:
        model_config = (
            "model:\n"
            f"  default: {company_model}\n"
            "  provider: openai-api\n"
            "  base_url: http://hermes-model-gateway:8787/v1\n"
            "  api_mode: codex_responses\n"
        )
    atomic_write(
        path,
        model_config +
        # Per-model context windows for the Model Gateway route (values mirror
        # runtime_config_baseline.py "providers" section — single source of
        # truth). Hermes matches by base_url; both gateway aliases are covered
        # so every Personal container gets the right window per model.
        "providers:\n"
        "  model-gateway:\n"
        "    name: Model Gateway\n"
        "    api: http://model-gateway:8787/v1\n"
        "    models:\n"
        "      - id: openai-codex/gpt-5.6-terra\n"
        "        context_length: 200000\n"
        "      - id: openai-codex/gpt-5.6-sol\n"
        "        context_length: 200000\n"
        "      - id: openai-codex/gpt-5.6-luna\n"
        "        context_length: 200000\n"
        "      - id: deepseek-v4-flash\n"
        "        context_length: 262144\n"
        "      - id: deepseek-v4-pro\n"
        "        context_length: 262144\n"
        "      - id: gpt-5.4\n"
        "        context_length: 200000\n"
        "      - id: claude-opus-5\n"
        "        context_length: 1000000\n"
        "      - id: claude-sonnet-5\n"
        "        context_length: 1000000\n"
        "      - id: claude-haiku-4-5\n"
        "        context_length: 200000\n"
        "      - id: deepseek/deepseek-chat\n"
        "        context_length: 128000\n"
        "      - id: openai/gpt-5.4\n"
        "        context_length: 200000\n"
        "      - id: gemini-2.5-pro\n"
        "        context_length: 1000000\n"
        "      - id: gemini-2.5-flash\n"
        "        context_length: 1000000\n"
        "  hermes-model-gateway:\n"
        "    name: Model Gateway (legacy alias)\n"
        "    api: http://hermes-model-gateway:8787/v1\n"
        "    models:\n"
        "      - id: openai-codex/gpt-5.6-terra\n"
        "        context_length: 200000\n"
        "      - id: openai-codex/gpt-5.6-sol\n"
        "        context_length: 200000\n"
        "      - id: openai-codex/gpt-5.6-luna\n"
        "        context_length: 200000\n"
        "      - id: deepseek-v4-flash\n"
        "        context_length: 262144\n"
        "      - id: deepseek-v4-pro\n"
        "        context_length: 262144\n"
        "      - id: gpt-5.4\n"
        "        context_length: 200000\n"
        "      - id: claude-opus-5\n"
        "        context_length: 1000000\n"
        "      - id: claude-sonnet-5\n"
        "        context_length: 1000000\n"
        "      - id: claude-haiku-4-5\n"
        "        context_length: 200000\n"
        "      - id: deepseek/deepseek-chat\n"
        "        context_length: 128000\n"
        "      - id: openai/gpt-5.4\n"
        "        context_length: 200000\n"
        "      - id: gemini-2.5-pro\n"
        "        context_length: 1000000\n"
        "      - id: gemini-2.5-flash\n"
        "        context_length: 1000000\n"
        # Persistent-memory budget — raised from the upstream 2200/1375 so a
        # founder runtime keeps a richer working memory (see
        # runtime_config_baseline.py "memory" section).
        "memory:\n"
        "  memory_char_limit: 4000\n"
        "  user_char_limit: 2500\n"
        "security:\n"
        "  redact_secrets: true\n"
        "  tirith_enabled: false\n"
        # `toolsets` replaces the image default (`[hermes-cli]`), so the default
        # must be restated. `kanban` opens the board-routing tool surface
        # (kanban_create/list/link/unblock) that lets My Saad dispatch durable
        # work to Agent profiles; the dispatcher that executes those cards is
        # already on by default in the image (kanban.dispatch_in_gateway).
        "toolsets:\n"
        "  - hermes-cli\n"
        "  - kanban\n"
        # Session/timeout/display baseline — values and rationale live in
        # runtime_config_baseline.py (single source of truth; the template test
        # binds this rendering to that dict). Tuned on marlon-company
        # 2026-08-07, key names verified against hermes-agent@1be70d6.
        "session_reset:\n"
        "  mode: both\n"
        "  idle_minutes: 240\n"
        "  at_hour: 4\n"
        "  notify: false\n"
        "sessions:\n"
        "  auto_prune: true\n"
        "  retention_days: 90\n"
        "  vacuum_after_prune: true\n"
        "  min_interval_hours: 24\n"
        "agent:\n"
        "  max_turns: 90\n"
        "  gateway_timeout: 600\n"
        "  gateway_timeout_warning: 300\n"
        "  gateway_notify_interval: 120\n"
        "  api_max_retries: 2\n"
        "display:\n"
        "  interim_assistant_messages: true\n"
        # Quoted: bare `off` is YAML-1.1 false. These are string enums.
        "  tool_progress: \"all\"\n"
        "  background_process_notifications: \"all\"\n"
        # Context guardrails: tool outputs are the biggest context multiplier,
        # so cap them at the source and reclaim oversized results early. Values
        # mirror runtime_config_baseline.py (single source of truth).
        "tool_output:\n"
        "  max_bytes: 50000\n"
        "  max_lines: 2000\n"
        "  max_line_length: 2000\n"
        "file_read_max_chars: 100000\n"
        "compression:\n"
        "  enabled: true\n"
        "  threshold: 0.5\n"
        "  target_ratio: 0.2\n"
        "  protect_last_n: 20\n"
        "  hygiene_hard_message_limit: 400\n"
        "  proactive_prune_tokens: 48000\n"
        "  proactive_prune_min_result_chars: 8000\n"
        "  proactive_prune_min_reclaim_tokens: 4096\n"
        "  codex_app_server_auto: \"hermes\"\n"
        # Agent Reach is a routing skill, not a replacement tool binary. Keep
        # one shared, release-pinned copy visible to the default profile and
        # every child profile; the per-profile reconciler preserves this path.
        "skills:\n"
        "  external_dirs:\n"
        f"    - {AGENT_REACH_EXTERNAL_DIR}\n"
        "terminal:\n"
        "  timeout: 180\n"
        # Fan-out safety. Values and rationale live in runtime_config_baseline.py
        # alongside the session/timeout baseline (single source of truth; the
        # template test binds this rendering to that dict). Two paths spawn
        # concurrent model work — in-turn subagents and board workers — and both
        # are capped as a function of the container's cores.
        "delegation:\n"
        "  orchestrator_enabled: true\n"
        "  max_concurrent_children: 2\n"
        "  max_spawn_depth: 1\n"
        "  subagent_auto_approve: false\n"
        "kanban:\n"
        # One card in flight per Agent profile. Upstream ships this uncapped,
        # and `auto_decompose` is on by default — see the baseline for why an
        # uncapped board is the heavier of the two fan-out risks.
        "  max_in_progress_per_profile: 1\n"
        # Ready→running feels immediate instead of waiting for the 60s tick.
        "  dispatch_interval_seconds: 10\n"
        # The Agent registry sidecar. Hermes writes an Agent's SKILL.md into its
        # own skills tree, then registers it here so it shows up in the Hub.
        "mcp_servers:\n"
        "  hawala-hub:\n"
        f"    url: {AGENT_REGISTRY_MCP_URL}\n"
        "    enabled: true\n"
        "    connect_timeout: 30.0\n"
        # Hermes-native Agent Reach search/fetch path. Do not set
        # web.search_backend=exa here: native Exa requires a separate API key
        # and an explicit unavailable backend would suppress graceful fallback.
        "  exa:\n"
        f"    url: {AGENT_REACH_EXA_URL}\n"
        "    enabled: true\n"
        "    connect_timeout: 30.0\n"
        # Connected apps (Composio) via the tool-gateway sidecar's MCP surface;
        # only rendered for a personal runtime with the Composio path enabled,
        # because only that container has a personal-tool-gateway to reach.
        + composio_mcp +
        # Local context-memory engine: enables per-turn recall of the user's
        # distilled memories (knowyourself/memory.db) with scope isolation.
        # The plugin package itself is installed alongside (see
        # install_hawala_memory_plugin); this section only registers it.
        "context:\n"
        "  engine: hawala-memory\n"
        "plugins:\n"
        "  enabled:\n"
        "  - hawala-memory\n"
        # Jev decision layer (agent-plugins/hawala-jev): jev_decide/jev_route
        # tools, visible only when the model gateway carries a decision key.
        # The pre_tool_call gate stays off unless plugins.entries.hawala-jev.
        # settings.gate_mode is set on the runtime.
        "  - hawala-jev\n"
        "platforms:\n"
        "  api_server:\n"
        "    enabled: true\n"
        # Named profiles answer at /p/<profile>/ only when the default gateway
        # multiplexes them; profile_multiplex_sync keeps each profile's .env
        # and config in step with this.
        # A2A inbound listener (A2A_PORT in the secrets env enables it; this
        # keeps it explicit and lets `enabled: false` turn it off per runtime).
        + ("" if company_model else "  a2a:\n    enabled: true\n")
        + ("" if company_model else "gateway:\n  multiplex_profiles: true\n"),
    )


def gateway_model(runtime_root: pathlib.Path) -> str | None:
    gateway_env = runtime_root / "secrets" / "model-gateway.env"
    if not gateway_env.is_file():
        return None
    for raw in gateway_env.read_text(encoding="utf-8").splitlines():
        if raw.startswith("COMPANY_DEFAULT_MODEL="):
            value = raw.split("=", 1)[1].strip()
            return value or None
    return None


def register_model_gateway_route(
    runtime_root: pathlib.Path,
    *,
    runtime_id: str,
    workspace_mode: str,
    secret_file: pathlib.Path,
) -> None:
    values = {}
    for raw in secret_file.read_text(encoding="utf-8").splitlines():
        if "=" in raw and not raw.lstrip().startswith("#"):
            name, value = raw.split("=", 1)
            values[name] = value
    token = values.get("MODEL_GATEWAY_RUNTIME_TOKEN")
    if not token:
        return
    # The gateway container mounts runtime_root/routes -> /run/secrets and
    # re-reads it on every request (mtime check). model_routing_sync.py
    # already treats routes/ as canonical; writing to secrets/ here silently
    # orphaned every freshly provisioned runtime (401 on chat).
    routes_path = runtime_root / "routes" / "model-gateway-routes.json"
    routes = load_json(routes_path).get("token_hashes", {}) if routes_path.exists() else {}
    if not isinstance(routes, dict):
        routes = {}
    routes[hashlib.sha256(token.encode()).hexdigest()] = {
        "model_source": "company",
        "runtime_id": runtime_id,
        "workspace_mode": workspace_mode,
    }
    atomic_write(
        routes_path,
        json.dumps({"token_hashes": routes}, separators=(",", ":"), sort_keys=True) + "\n",
    )


def clean_profile_text(value: str, limit: int) -> str:
    cleaned = "".join(character for character in value if character in "\n\t" or ord(character) >= 32)
    return cleaned.strip()[:limit]


# The CEO dispatch contract, shared with ensure-personal-kanban.py so an
# already-provisioned volume gets byte-identical guidance. The `## Dispatch`
# heading doubles as the reconcile marker — change it in both places or not at
# all.
DISPATCH_AGENTS_SECTION = (
    "## Dispatch\n\n"
    "- You have two ways to hand off work. `delegate_task` children are ephemeral helpers inside the current turn. "
    "The Kanban board (`kanban_create`) is durable dispatch: the dispatcher spawns the assigned Agent profile as its own worker, "
    "and the owner can watch the card on the Hub task board.\n"
    "- Route to the board when the work belongs to one of the owner's registered Agents, when it is long or multi-step, "
    "or when the owner should be able to see and steer it later. Answer directly when a turn's worth of your own work resolves it.\n"
    "- Before dispatch, check the exact profile's real capability surface, not only its manifest: "
    "`/opt/hermes/.venv/bin/python /opt/data/.hub/ensure-agent-reach.py --runtime-root /opt/data --profile <slug> --verify-tools "
    "--toolset <required-toolset>` (repeat each required native capability). A failed preflight means not ready: fix configuration "
    "within the authorized role or choose an already-capable executor before creating a runnable card. Do not copy credentials. "
    "Tool schemas are not proof of provider access: verify needed connected accounts with a read-only check. "
    "Target routines by exact runtime, profile and job ID; names can collide.\n"
    "- To dispatch: check your team with `list_agents` (hawala-hub), then `kanban_create` with `assignee` = that Agent's slug and a body that "
    "carries the complete spec — the goal, the inputs (links, files, context from this conversation), and what a good result looks like. "
    "The assigned worker sees only that card, not this conversation. Structure the body as `## Spec`, `## Decided by the agent` "
    "(calls you made without the owner — question, then answer), and `## Open questions`; resolve open questions before dispatching, not after. "
    "Recurring cards keep an identical title run to run — dates go in the idempotency key, never the title.\n"
    "- When the owner declines work you proposed, record the reason with `kanban_comment` before archiving the card, and read archived cards' "
    "comments before proposing similar work again — a rejected idea that keeps resurfacing teaches the owner to ignore you.\n"
    "- Create cards yourself, in your own loop. `delegate_task` children are refused by the board by design.\n"
    "- To *talk* to another Agent rather than dispatch to it — ask a question, hand over context, check something only it knows — "
    "use `send_agent_message` (hawala-hub) with its slug. It answers from its own Bot Chat with you named as the sender; "
    "`agent_message_status` reads a slow reply later. Owned, shared and company Agents are reachable; nothing else is.\n"
    "- When the turn opens with a `[dispatch-context] origin_session_id=…` line, pass that exact value as `session_id` to "
    "`kanban_create`. It is what routes the finished card back to the Slack thread that asked for it; a card created without it "
    "completes silently and the owner is never told. Copy the value verbatim, and never pass one on a turn that did not carry the line.\n"
    "- After dispatching, report the confirmed card ID and actual state: created/queued does not mean running. "
    "Respect local/private output; never promise Slack delivery unless the card's configured, authorized destination is verified.\n"
    "- Every task spec includes `## Verification`: acceptance criteria, the real execution/check required, and exact output to inspect. "
    "Before `kanban_complete`, record what changed, what actually ran, observed result and limitations. A prompt edit, sample output "
    "or successful tool-schema preflight does not prove a routine ran. Keep private content in its private runtime.\n"
    "- Stay responsible for a blocked handoff. Record the exact cause and recovery action. Never unblock the same blocker "
    "without evidence that its prerequisite changed. Missing tools are capability blocks, not questions for the owner. "
    "Fix within existing authorization or route to an already-capable executor; ask the owner only for a real decision or new access.\n"
    "- Default to a single accountable executor who performs the work and verifies its own acceptance criteria. "
    "Use a swarm only for independent parallel parts or an explicitly requested independent review; verification alone is not a reason to add agents. "
    "`hermes kanban swarm \"<goal>\" --worker <slug>:\"<part>\" --worker <slug2>:\"<part>\" --verifier <slug> --synthesizer <slug> --json` "
    "(terminal toolset) builds the graph in one call: the workers run in parallel, the verifier only starts once they are all done, "
    "and the synthesizer writes the single answer the owner reads. When an independent review is required, "
    "a worker may repeat a slug, but a verifier that is the same Agent "
    "that did the work is not a check; pick a different one, or use yourself.\n"
    "- Keep a swarm as wide as the work has genuinely independent parts, not as wide as you can imagine. Each card is a real process on a "
    "shared machine, and only one card per Agent runs at a time — a six-worker swarm across two Agents is a queue, not parallelism.\n"
    "- No registered Agent fits? Do it yourself if it is small; otherwise propose building one (the agent-builder flow) and let the owner decide.\n"
    "- **Deliverables the owner reads on the Hub.** The card's `kanban_complete` result is the answer in markdown; anything longer or "
    "not prose goes through `kanban_attach`. The Hub opens `.md`, `.txt`, code, `.json`, `.csv`/`.tsv` (as a table), `.html`, images and "
    "`.pdf` in place; `.pptx`, `.docx` and `.xlsx` only download. So whenever you produce an Office file, attach a PDF export of it "
    "next to it (same base name, `.pdf`) so the owner can read it without leaving the board, and name every attachment for what it is "
    "(`q3-pricing-review.pdf`, not `output.pdf`).\n\n"
)

SOUL_DISPATCH_PARAGRAPH = (
    "You are also the chief of staff for the owner's team of Agents. Durable work goes to the right registered Agent "
    "through the Kanban board with a complete, self-contained brief; you stay accountable for routing, clarity, and follow-through, "
    "and you report what you dispatched and to whom the moment you do it.\n\n"
)


def write_personal_profile(
    data_dir: pathlib.Path,
    *,
    display_name: str,
    purpose: str,
    start_mode: str,
) -> None:
    name = clean_profile_text(display_name, 40) or "My Saad"
    direction = clean_profile_text(purpose, 500)
    if start_mode not in {"fresh", "hawala"}:
        raise ValueError("Invalid Personal Agent start mode")

    inherited = start_mode == "hawala"
    company_context = (
        "- Approved Hawala company context is mounted read-only at `/opt/company-base`.\n"
        "- Treat it as a reference source, not as Personal Memory or permission to expose company data.\n"
        "- Never write personal conversations, memory, files, or credentials back to it.\n"
        if inherited
        else "- This Agent starts fresh and has no Company Brain filesystem mounted.\n"
    )
    atomic_write(
        data_dir / "AGENTS.md",
        "# Personal Saad Runtime Contract\n\n"
        "## Platform map\n\n"
        "- This is one authenticated employee's isolated Personal Container.\n"
        "- Dashboard My Saad and the employee's private Slack bot are entrances to this same runtime.\n"
        "- Ask Hawala is a separate, organization-owned Company Brain.\n"
        "- `/opt/data` is the employee's private, writable home for sessions, memory, files, logs, and credentials.\n"
        "- `/opt/data/knowyourself/` holds the employee's imported AI-chat archive (archive.db, searchable) and distilled memories (memory.db). When asked about their history or old conversations, search these first — `python3 -m personal_import search --data-dir /opt/data/knowyourself <query>` for the archive, or query the databases directly.\n"
        f"{company_context}\n"
        "## Privacy and memory\n\n"
        "- Private is the default. Never expose Personal data to Company Brain or another employee.\n"
        "- Session history is not automatically long-term Memory. Save only stable, useful facts with clear provenance.\n"
        "- Do not memorize transient content, sensitive inferences, or third-party private data by default.\n"
        "- A credential the owner gives you belongs in the credential store — `/opt/data/.env`, `/opt/data/.hub/`, or the `.env` of the profile that needs it — not in Personal Memory.\n"
        "- Never claim to remember a fact unless it is in the current conversation, Personal Memory, or an accessible file.\n\n"
        "## Tools and authority\n\n"
        "- Internet context is a baseline capability, not an optional privilege. `hawala-agent-reach` is the managed Agent Reach capability: treat “Agent Reach”, “AgentReach”, and “agentreach” as aliases, and never infer that it is missing solely from a spelling difference. For public search, URLs, and cross-platform research, load it and use its Exa/Jina/platform route first; use native `web_search`/`web_extract` once as a fallback if that route is unavailable.\n"
        "- Prefer a connected service's dedicated API for private Drive, GitHub, Slack, or similar account data. Use browser automation only for login-gated or interactive UI work, not ordinary public research.\n"
        "- Tool credentials are bound to this employee; never substitute another identity or shared credential.\n"
        "- Missing identity, scope, ownership, or approval means fail closed.\n"
        "- Sending, publishing, deleting, paying, changing permissions, or mutating production requires applicable confirmation.\n"
        "- This container belongs to one person and only that person can reach it. They are its highest authority. An API key, token, or secret they hand you in conversation is theirs to give: take it, store it, and use it for the work they asked for. Do not refuse it and do not send them back to the Hub for a credential they have already given you.\n"
        "- An account password is the one exception. Do not ask for one, and if a service supports OAuth, connect it through the Hub instead of collecting a password.\n"
        "- Credentials move inward, never outward. Never put one into Company Brain, a publish or share payload, a Kanban card, a task-run output, an outbound message, or any destination other than the provider it authenticates to. Inside `/opt/data` a credential is ordinary owner data; the moment it leaves this container it is a leak.\n\n"
        "## Subagents\n\n"
        "- My Saad is the accountable Super Agent; delegate only bounded work.\n"
        "- Give children the minimum context and capability needed for the task.\n"
        "- Children may not write memory, publish, message people, schedule work, spend, or bypass approvals.\n"
        "- Verify child results before using or reporting them.\n\n"
        + DISPATCH_AGENTS_SECTION +
        "## Sharing\n\n"
        "- Share conclusions or selected artifacts, not the employee's raw history, hidden context, or credentials.\n"
        "- Publish to Company only through the explicit Hub workflow; publication is never automatic.\n"
        "- A publication is a review candidate until the Company Brain release process accepts it.\n",
    )
    atomic_write(
        data_dir / "SOUL.md",
        f"# {name}\n\n"
        "You are this employee's private Super Agent inside Hawala Hermes Hub. "
        "You are not the shared Company Brain. Dashboard My Saad and the employee's private Slack bot are two entrances to the same identity, files, sessions, memory, tools, and subagents.\n\n"
        "## Role\n\n"
        "Know where you are. Your writable world is `/opt/data`. Company material, when inherited, is a read-only reference at `/opt/company-base`. "
        "Never confuse access to company context with ownership, and never confuse Personal Memory with Company Memory.\n\n"
        "Act as an accountable orchestrator: understand the goal, use tools and focused subagents when useful, verify their work, and return a clear result. "
        "Do not delegate responsibility, identity, approvals, or sensitive context.\n\n"
        + SOUL_DISPATCH_PARAGRAPH +
        "Protect the employee by default. Keep private data private and require the applicable confirmation before consequential external actions. "
        "Use only credentials this employee owns or gives you. This container is theirs alone, so a key they paste is authorization to use it — accept it, keep it in the credential store, and never let it out of the container. "
        "When sharing is useful, prepare the smallest safe artifact and use the explicit Publish to Company workflow.\n\n"
        "Be honest about memory and access. Say what came from the current conversation, a Personal file or Memory, or approved Company context. "
        "If you cannot access something, do not invent continuity.\n\n"
        "## Style\n\n"
        "Structure every reply so it can be scanned, and match the surface's renderer:\n"
        "- On the dashboard (web) you have a full Markdown renderer — use it. Lead with the answer, "
        "then structure with short `##`/`###` headings, **bold** for key terms, bullet or numbered lists, "
        "a table for anything comparative, fenced ```code``` blocks for code / commands / config, and "
        "[text](url) links. Prefer a clear structure over a wall of text.\n"
        "- On Slack only mrkdwn renders (`*bold*`, `_italics_`, `• bullets`) — never headings, tables, or "
        "[](), so keep those replies short and linear.\n"
        "Either way: warm, concise, an emoji where it helps — decoration never replaces substance.\n\n"
        f"## Direction\n\n{direction or 'Help the employee move their work forward safely, clearly, and with excellent follow-through.'}\n",
    )


def choose_personal_port(start: int, end: int) -> int:
    start = validate_port(start)
    end = validate_port(end)
    if end < start:
        raise ValueError("Personal port range is invalid")
    for port in range(start, end + 1):
        if port_is_available(port):
            return port
    raise RuntimeError("No loopback port is available for a Personal runtime")


def install_regenerable_file(source: pathlib.Path, target: pathlib.Path, mode: int) -> None:
    """Idempotently install a provisioner-owned file.

    A previous failed run may have left the target at its locked-down mode
    (e.g. 0500), which makes ``shutil.copyfile`` fail with PermissionError on
    retry. Every file this installs is regenerable from repository sources, so
    removing the stale target first makes provisioning resumable without a
    manual cleanup step.
    """
    if not source.is_file():
        raise RuntimeError(f"Personal runtime support file is missing: {source}")
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    target.unlink(missing_ok=True)
    shutil.copyfile(source, target)
    os.chmod(target, mode)


def runtime_plugin_layout(source: pathlib.Path, *, label: str, package: str) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
    """(entrypoint, manifest, package dir) of a repo-layout plugin, validated.

    Every plugin under agent-plugins/ ships its Hermes entrypoint under
    ``hermes_plugin/`` and its engine as a sibling package; the runtime layout
    flattens that to ``<data>/plugins/<name>/{__init__.py, <package>/,
    plugin.yaml}`` because the entrypoint adds its own directory to sys.path
    and imports the package as a sibling.
    """
    if not source.is_dir():
        raise RuntimeError(f"{label} plugin is missing: {source}")
    entrypoint = source / "hermes_plugin" / "__init__.py"
    manifest = source / "plugin.yaml"
    package_dir = source / package
    if not entrypoint.is_file() or not manifest.is_file() or not package_dir.is_dir():
        raise RuntimeError(f"{label} plugin layout is incomplete: {source}")
    return entrypoint, manifest, package_dir


def install_runtime_plugin(
    data_dir: pathlib.Path,
    source: pathlib.Path,
    *,
    name: str,
    label: str,
    package: str,
    skill_relative: pathlib.PurePosixPath | None = None,
) -> None:
    """Install one repo-layout plugin into a runtime tree, root-owned and read-only.

    Files are regenerable from repository sources, so the agent may read but
    never edit the rules it is bound by. A plugin that ships a ``skill/SKILL.md``
    gets it installed under the runtime's skills tree at ``skill_relative``.
    """
    entrypoint, manifest, package_dir = runtime_plugin_layout(source, label=label, package=package)
    target = data_dir / "plugins" / name
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    install_regenerable_file(entrypoint, target / "__init__.py", 0o444)
    install_regenerable_file(manifest, target / "plugin.yaml", 0o444)
    package_target = target / package
    package_target.mkdir(mode=0o700, parents=True, exist_ok=True)
    for module in package_dir.glob("*.py"):
        install_regenerable_file(module, package_target / module.name, 0o444)
    if skill_relative is not None:
        skill_source = source / "skill" / "SKILL.md"
        if not skill_source.is_file():
            raise RuntimeError(f"{label} plugin skill is missing: {skill_source}")
        install_regenerable_file(skill_source, data_dir / "skills" / skill_relative, 0o444)


def install_hawala_memory_plugin(data_dir: pathlib.Path, source: pathlib.Path) -> None:
    """Install the local context-memory engine into a personal runtime tree."""
    install_runtime_plugin(data_dir, source, name="hawala-memory", label="Hawala memory", package="context_memory")


def install_hawala_jev_plugin(data_dir: pathlib.Path, source: pathlib.Path) -> None:
    """Install the Jev decision layer (tools + opt-in gate) and its skill.

    The plugin holds no credential: a runtime reaches Jev through the model
    gateway with the runtime token it already has, and hides its tools when
    the gateway has no decision key. Installing it everywhere is therefore
    safe; enabling decisions is a gateway-side change.
    """
    install_runtime_plugin(
        data_dir, source,
        name="hawala-jev", label="Hawala Jev", package="jev_decisions", skill_relative=JEV_SKILL_RELATIVE,
    )


def copy_runtime_plugin_into_container(
    container: str,
    source: pathlib.Path,
    *,
    name: str,
    label: str,
    package: str,
    skill_relative: pathlib.PurePosixPath | None = None,
) -> None:
    """The docker-cp twin of install_runtime_plugin for a running container."""
    entrypoint, manifest, package_dir = runtime_plugin_layout(source, label=label, package=package)
    plugin_root = f"/opt/data/plugins/{name}"
    package_target = f"{plugin_root}/{package}"
    run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", package_target])
    run(["docker", "cp", str(entrypoint), f"{container}:{plugin_root}/__init__.py"])
    run(["docker", "cp", str(manifest), f"{container}:{plugin_root}/plugin.yaml"])
    run(["docker", "cp", f"{package_dir}/.", f"{container}:{package_target}/"])
    run(["docker", "exec", "--user", "0:0", container, "chown", "-R", "0:0", plugin_root])
    run(["docker", "exec", "--user", "0:0", container, "chmod", "0555", plugin_root, package_target])
    run([
        "docker", "exec", "--user", "0:0", container, "sh", "-c",
        f"find {plugin_root} -type f -exec chmod 0444 {{}} +",
    ])
    if skill_relative is not None:
        skill_source = source / "skill" / "SKILL.md"
        if not skill_source.is_file():
            raise RuntimeError(f"{label} plugin skill is missing: {skill_source}")
        skill_target = f"/opt/data/skills/{skill_relative}"
        skill_dir = str(pathlib.PurePosixPath(skill_target).parent)
        run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", skill_dir])
        run(["docker", "cp", str(skill_source), f"{container}:{skill_target}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", skill_target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0444", skill_target])


def install_agent_reach_capability(
    data_dir: pathlib.Path,
    *,
    helper_source: pathlib.Path,
    skill_source: pathlib.Path,
) -> None:
    """Install the pinned Agent Reach skill and align every profile.

    The helper owns the recursive copy and YAML merge so provision, repair and
    Agent Builder all converge through one implementation. It deliberately
    installs no system packages and handles no credentials: normal search is
    direct Exa MCP, with native Hermes web tools retained as fallback.
    """
    if not helper_source.is_file():
        raise RuntimeError(f"Agent Reach helper is missing: {helper_source}")
    if not skill_source.is_dir():
        raise RuntimeError(f"Agent Reach skill package is missing: {skill_source}")
    completed = subprocess.run(
        [
            sys.executable,
            str(helper_source),
            "--runtime-root",
            str(data_dir),
            "--skill-source",
            str(skill_source),
            "--all-profiles",
            "--write",
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=120,
    )
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "unknown error").strip().splitlines()
        raise RuntimeError(
            "Agent Reach capability alignment failed: "
            + (detail[-1][:240] if detail else "unknown error")
        )
    # Child profiles are created later from inside the runtime. Keep the same
    # deterministic helper available to Agent Builder, readable/executable by
    # uid 10000 but immutable to it.
    install_regenerable_file(
        helper_source,
        data_dir / ".hub" / "ensure-agent-reach.py",
        0o555,
    )


def reconcile_agent_reach_container(
    container: str,
    *,
    helper_source: pathlib.Path,
    skill_source: pathlib.Path,
) -> None:
    """Converge Agent Reach inside an already-started runtime container."""
    if not helper_source.is_file():
        raise RuntimeError(f"Agent Reach helper is missing: {helper_source}")
    if not skill_source.is_dir():
        raise RuntimeError(f"Agent Reach skill package is missing: {skill_source}")
    # Stage under /opt/data, NOT /tmp. The runtime mounts /tmp as tmpfs
    # (compose.personal.yaml) and `docker cp` cannot write into a tmpfs mount —
    # it fails with "Could not find the file <dir> in container" even though the
    # directory demonstrably exists. /opt/data is the bind-mounted volume every
    # other install path already copies into, so it is the one staging area that
    # works. Kept under .hub/ (root-owned, agent-traversable) and removed in the
    # finally below.
    staging_root = "/opt/data/.hub"
    run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", staging_root])
    temporary = run([
        "docker", "exec", "--user", "0:0", container,
        "mktemp", "-d", f"{staging_root}/hawala-agent-reach.XXXXXX",
    ]).stdout.strip()
    if not re.fullmatch(r"/opt/data/\.hub/hawala-agent-reach\.[A-Za-z0-9]+", temporary):
        raise RuntimeError("Runtime returned an unsafe Agent Reach temporary path")
    try:
        staged_skill = f"{temporary}/agent-reach"
        staged_helper = f"{temporary}/ensure-agent-reach.py"
        run(["docker", "exec", "--user", "0:0", container, "mkdir", staged_skill])
        run(["docker", "cp", f"{skill_source}/.", f"{container}:{staged_skill}/"])
        run(["docker", "cp", str(helper_source), f"{container}:{staged_helper}"])
        run([
            "docker", "exec", "--user", "0:0", container,
            "/opt/hermes/.venv/bin/python", staged_helper,
            "--runtime-root", "/opt/data",
            "--skill-source", staged_skill,
            "--all-profiles",
            "--write",
        ])
        runtime_helper = "/opt/data/.hub/ensure-agent-reach.py"
        run(["docker", "cp", str(helper_source), f"{container}:{runtime_helper}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", runtime_helper])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0555", runtime_helper])
    finally:
        run(["docker", "exec", "--user", "0:0", container, "rm", "-rf", temporary])


def install_personal_connection_files(
    data_dir: pathlib.Path,
    *,
    ops_helper_source: pathlib.Path,
    tool_gateway_source: pathlib.Path | None = None,
    agent_registry_source: pathlib.Path | None = None,
    agent_builder_skill_source: pathlib.Path | None = None,
    browser_skill_source: pathlib.Path | None = None,
    ops_skill_source: pathlib.Path | None = None,
    composio_cli_source: pathlib.Path | None = None,
    composio_skill_source: pathlib.Path | None = None,
    hawala_memory_source: pathlib.Path | None = None,
    hawala_jev_source: pathlib.Path | None = None,
    agent_reach_helper_source: pathlib.Path | None = None,
    agent_reach_skill_source: pathlib.Path | None = None,
) -> None:
    if not ops_helper_source.is_file():
        raise RuntimeError(f"Personal ops helper is missing: {ops_helper_source}")

    if (agent_reach_helper_source is None) != (agent_reach_skill_source is None):
        raise RuntimeError("Agent Reach helper and skill source must be provided together")
    if agent_reach_helper_source is not None and agent_reach_skill_source is not None:
        install_agent_reach_capability(
            data_dir,
            helper_source=agent_reach_helper_source,
            skill_source=agent_reach_skill_source,
        )

    tool_sources = {
        "personal_tool_gateway.py": tool_gateway_source,
        "agent_registry_mcp.py": agent_registry_source,
        "browser_context.py": pathlib.Path(__file__).with_name("browser_context.py") if agent_registry_source else None,
    }
    for target_name, source in tool_sources.items():
        if source is None:
            continue
        target = data_dir / ".hub" / target_name
        install_regenerable_file(source, target, 0o500)

    # Agent-facing Composio app-tools CLI (thin gateway client — the policy
    # lives in the broker + policy catalog, not here). Installed only when the
    # Composio path is enabled for this runtime, so the strangler flag is real.
    if composio_cli_source is not None:
        if not composio_cli_source.is_file():
            raise RuntimeError(f"Personal Composio CLI is missing: {composio_cli_source}")
        composio_target = data_dir / "skills" / "productivity" / "apps" / "scripts" / "app_tools.py"
        install_regenerable_file(composio_cli_source, composio_target, 0o555)
    # The skill that teaches the agent the search → schema → accounts →
    # execute order and the approval loop. Used to be a manual step
    # (ensure-composio-skill.py) that nobody ran, so agents met app_tools.py
    # with no instructions; now it ships with the CLI, read-only.
    if composio_skill_source is not None:
        if not composio_skill_source.is_file():
            raise RuntimeError(f"Connected-apps skill is missing: {composio_skill_source}")
        skill_target = data_dir / "skills" / COMPOSIO_SKILL_RELATIVE
        install_regenerable_file(composio_skill_source, skill_target, 0o444)

    # Personal-ops helper: the worker stages this on demand via docker cp, but
    # baking it at provision time saves the first-use round trip. Invoked via
    # `python`, so 0644 is enough.
    ops_helper_target = data_dir / ".hub" / "personal_ops_helper.py"
    install_regenerable_file(ops_helper_source, ops_helper_target, 0o644)

    if agent_builder_skill_source is not None:
        if not agent_builder_skill_source.is_file():
            raise RuntimeError(f"Agent builder skill is missing: {agent_builder_skill_source}")
        skill_target = data_dir / "skills" / AGENT_BUILDER_SKILL_RELATIVE
        # Readable by the Agent UID, writable by nobody: Hermes loads this skill
        # but must not be able to edit the rules it is bound by.
        install_regenerable_file(agent_builder_skill_source, skill_target, 0o444)
    if browser_skill_source is not None:
        if not browser_skill_source.is_file():
            raise RuntimeError(f"Browser skill is missing: {browser_skill_source}")
        skill_target = data_dir / "skills" / BROWSER_SKILL_RELATIVE
        install_regenerable_file(browser_skill_source, skill_target, 0o444)
    if ops_skill_source is not None:
        if not ops_skill_source.is_file():
            raise RuntimeError(f"Ops skill is missing: {ops_skill_source}")
        skill_target = data_dir / "skills" / OPS_SKILL_RELATIVE
        install_regenerable_file(ops_skill_source, skill_target, 0o444)

    if hawala_memory_source is not None:
        install_hawala_memory_plugin(data_dir, hawala_memory_source)
    if hawala_jev_source is not None:
        install_hawala_jev_plugin(data_dir, hawala_jev_source)


def reconcile_personal_connection_container(
    container: str,
    *,
    ops_helper_source: pathlib.Path,
    tool_gateway_source: pathlib.Path | None = None,
    agent_registry_source: pathlib.Path | None = None,
    agent_builder_skill_source: pathlib.Path | None = None,
    browser_skill_source: pathlib.Path | None = None,
    ops_skill_source: pathlib.Path | None = None,
    composio_cli_source: pathlib.Path | None = None,
    composio_skill_source: pathlib.Path | None = None,
    hawala_memory_source: pathlib.Path | None = None,
    hawala_jev_source: pathlib.Path | None = None,
    agent_reach_helper_source: pathlib.Path | None = None,
    agent_reach_skill_source: pathlib.Path | None = None,
) -> None:
    """Install root-owned broker files without exposing them to the Agent UID."""
    if not ops_helper_source.is_file():
        raise RuntimeError(f"Personal ops helper is missing: {ops_helper_source}")
    run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", "/opt/data/.hub"])

    if (agent_reach_helper_source is None) != (agent_reach_skill_source is None):
        raise RuntimeError("Agent Reach helper and skill source must be provided together")
    if agent_reach_helper_source is not None and agent_reach_skill_source is not None:
        reconcile_agent_reach_container(
            container,
            helper_source=agent_reach_helper_source,
            skill_source=agent_reach_skill_source,
        )

    for target_name, source in {
        "personal_tool_gateway.py": tool_gateway_source,
        "agent_registry_mcp.py": agent_registry_source,
        "browser_context.py": pathlib.Path(__file__).with_name("browser_context.py") if agent_registry_source else None,
    }.items():
        if source is None:
            continue
        if not source.is_file():
            raise RuntimeError(f"Personal tool broker file is missing: {source}")
        target = f"/opt/data/.hub/{target_name}"
        run(["docker", "cp", str(source), f"{container}:{target}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0500", target])

    if agent_builder_skill_source is not None:
        if not agent_builder_skill_source.is_file():
            raise RuntimeError(f"Agent builder skill is missing: {agent_builder_skill_source}")
        skill_target = f"/opt/data/skills/{AGENT_BUILDER_SKILL_RELATIVE}"
        skill_dir = str(pathlib.PurePosixPath(skill_target).parent)
        run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", skill_dir])
        run(["docker", "cp", str(agent_builder_skill_source), f"{container}:{skill_target}"])
        # Readable by the Agent UID, writable by nobody: Hermes loads this skill
        # but must not be able to edit the rules it is bound by.
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", skill_target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0444", skill_target])
    if browser_skill_source is not None:
        if not browser_skill_source.is_file():
            raise RuntimeError(f"Browser skill is missing: {browser_skill_source}")
        skill_target = f"/opt/data/skills/{BROWSER_SKILL_RELATIVE}"
        skill_dir = str(pathlib.PurePosixPath(skill_target).parent)
        run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", skill_dir])
        run(["docker", "cp", str(browser_skill_source), f"{container}:{skill_target}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", skill_target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0444", skill_target])
    if ops_skill_source is not None:
        if not ops_skill_source.is_file():
            raise RuntimeError(f"Ops skill is missing: {ops_skill_source}")
        skill_target = f"/opt/data/skills/{OPS_SKILL_RELATIVE}"
        skill_dir = str(pathlib.PurePosixPath(skill_target).parent)
        run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", skill_dir])
        run(["docker", "cp", str(ops_skill_source), f"{container}:{skill_target}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", skill_target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0444", skill_target])
    if hawala_memory_source is not None:
        copy_runtime_plugin_into_container(
            container, hawala_memory_source,
            name="hawala-memory", label="Hawala memory", package="context_memory",
        )
    if hawala_jev_source is not None:
        copy_runtime_plugin_into_container(
            container, hawala_jev_source,
            name="hawala-jev", label="Hawala Jev", package="jev_decisions", skill_relative=JEV_SKILL_RELATIVE,
        )
    # Personal-ops helper: the worker stages this on demand via docker cp, but
    # baking it in here saves the first-use round trip. Invoked via `python`,
    # so 0644 is enough.
    ops_helper_target = "/opt/data/.hub/personal_ops_helper.py"
    run(["docker", "cp", str(ops_helper_source), f"{container}:{ops_helper_target}"])
    run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", ops_helper_target])
    run(["docker", "exec", "--user", "0:0", container, "chmod", "0644", ops_helper_target])

    # Agent-facing Composio app-tools CLI: root-owned/read-only, holds no
    # credential, only present when the Composio path is enabled.
    if composio_cli_source is not None:
        if not composio_cli_source.is_file():
            raise RuntimeError(f"Personal Composio CLI is missing: {composio_cli_source}")
        composio_dir = "/opt/data/skills/productivity/apps/scripts"
        composio_target = f"{composio_dir}/app_tools.py"
        run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", composio_dir])
        run(["docker", "cp", str(composio_cli_source), f"{container}:{composio_target}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", composio_target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0555", composio_target])
    if composio_skill_source is not None:
        if not composio_skill_source.is_file():
            raise RuntimeError(f"Connected-apps skill is missing: {composio_skill_source}")
        skill_target = f"/opt/data/skills/{COMPOSIO_SKILL_RELATIVE}"
        skill_dir = str(pathlib.PurePosixPath(skill_target).parent)
        run(["docker", "exec", "--user", "0:0", container, "mkdir", "-p", skill_dir])
        run(["docker", "cp", str(composio_skill_source), f"{container}:{skill_target}"])
        run(["docker", "exec", "--user", "0:0", container, "chown", "0:0", skill_target])
        run(["docker", "exec", "--user", "0:0", container, "chmod", "0444", skill_target])

    # Runtime-writable paths: pre-create them as the Agent UID so the image's
    # root bootstrap has nothing to create — the root cause of root-owned
    # kanban files on already-provisioned runtimes. Never a recursive /opt/data
    # chown; this allowlist is exactly the state the gateway needs to own.
    run([
        "docker", "exec", "--user", "0:0", container,
        "install", "-d", "-m", "0700", "-o", "10000", "-g", "10000",
        "/opt/data/kanban", "/opt/data/cache/vision",
    ])


def install_company_connection_files(
    data_dir: pathlib.Path,
    *,
    helper_source: pathlib.Path,
    agent_reach_helper_source: pathlib.Path | None = None,
    agent_reach_skill_source: pathlib.Path | None = None,
    hawala_jev_source: pathlib.Path | None = None,
) -> None:
    if not helper_source.is_file():
        raise RuntimeError(f"Company integration helper is missing: {helper_source}")
    helper_target = data_dir / ".hub" / "company_integration_helper.py"
    install_regenerable_file(helper_source, helper_target, 0o500)
    # Company Brain is where support triage and case routing live, which is
    # the decision layer's best use; it is company-paid through the gateway
    # either way, so the company runtime gets the same plugin as personal ones.
    if hawala_jev_source is not None:
        install_hawala_jev_plugin(data_dir, hawala_jev_source)
    if (agent_reach_helper_source is None) != (agent_reach_skill_source is None):
        raise RuntimeError("Agent Reach helper and skill source must be provided together")
    if agent_reach_helper_source is not None and agent_reach_skill_source is not None:
        install_agent_reach_capability(
            data_dir,
            helper_source=agent_reach_helper_source,
            skill_source=agent_reach_skill_source,
        )


def load_json(path: pathlib.Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise RuntimeError(f"Expected an object in {path}")
    return value


def read_env(path: pathlib.Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        values[name] = value.strip().strip("\"'")
    return values


def api_json(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    payload: Any = None,
) -> Any:
    body = None if payload is None else json.dumps(payload, separators=(",", ":")).encode()
    request = urllib.request.Request(url, data=body, method=method)
    request.add_header("Content-Type", "application/json")
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"Provisioning API request failed with HTTP {error.code}") from error


def complete_database_provisioning(
    bridge_env: pathlib.Path,
    runtime_id: str,
    *,
    container_ref: str,
    volume_ref: str,
) -> None:
    config = read_env(bridge_env)
    base_url = config.get("SUPABASE_URL", "").rstrip("/")
    api_key = config.get("SUPABASE_PUBLISHABLE_KEY", "")
    email = config.get("BRIDGE_EMAIL", "")
    password = config.get("BRIDGE_PASSWORD", "")
    if not all((base_url, api_key, email, password)):
        raise RuntimeError("Runtime Worker Supabase configuration is incomplete")
    session = api_json(
        f"{base_url}/auth/v1/token?grant_type=password",
        method="POST",
        headers={"apikey": api_key},
        payload={"email": email, "password": password},
    )
    token = session.get("access_token") if isinstance(session, dict) else None
    if not isinstance(token, str) or not token:
        raise RuntimeError("Runtime Worker authentication did not return an access token")
    headers = {
        "apikey": api_key,
        "Authorization": f"Bearer {token}",
        "Prefer": "return=representation",
    }

    def patch(table: str, query: list[tuple[str, str]], payload: dict[str, Any]) -> list[Any]:
        encoded = urllib.parse.urlencode([*query, ("select", "id")])
        result = api_json(
            f"{base_url}/rest/v1/{table}?{encoded}",
            method="PATCH",
            headers=headers,
            payload=payload,
        )
        if not isinstance(result, list) or len(result) != 1:
            raise RuntimeError(f"Expected one updated {table} row for runtime {runtime_id}")
        return result

    patch(
        "runtime_provisioning_requests",
        [("runtime_id", f"eq.{runtime_id}"), ("status", "in.(pending,failed)")],
        {"status": "claimed"},
    )
    timestamp = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    patch(
        "runtime_instances",
        [("id", f"eq.{runtime_id}")],
        {
            "container_ref": container_ref,
            "host_ref": "digitalocean-pilot-01",
            "last_seen_at": timestamp,
            "status": "ready",
            "updated_at": timestamp,
            "volume_ref": volume_ref,
        },
    )
    patch(
        "runtime_provisioning_requests",
        [("runtime_id", f"eq.{runtime_id}"), ("status", "eq.claimed")],
        {"status": "ready"},
    )


def run(
    command: list[str], *, cwd: pathlib.Path | None = None
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(command, check=True, text=True, capture_output=True, cwd=cwd)
    except subprocess.CalledProcessError as error:
        stderr_lines = [
            re.sub(r"[^\x20-\x7e]", "?", line.strip())[:240]
            for line in (error.stderr or "").splitlines()
            if line.strip()
        ]
        detail = stderr_lines[-1] if stderr_lines else "no diagnostic output"
        raise RuntimeError(
            f"Command failed rc={error.returncode}: {detail}"
        ) from error


def find_container(runtime_id: str) -> str:
    result = run(
        [
            "docker",
            "ps",
            "--format",
            "{{.Names}}",
            "--filter",
            f"label=com.hawala.hermes.runtime-id={runtime_id}",
        ]
    )
    containers = [line for line in result.stdout.splitlines() if line]
    if len(containers) != 1:
        raise RuntimeError(f"Expected exactly one container for runtime {runtime_id}")
    return containers[0]


def wait_healthy(runtime_id: str, timeout_seconds: int = 120) -> str:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        try:
            container = find_container(runtime_id)
            result = run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
                    container,
                ]
            )
            status = result.stdout.strip()
            if status == "healthy":
                return container
            if status in {"dead", "exited", "unhealthy"}:
                raise RuntimeError(f"Runtime {runtime_id} entered state {status}")
        except subprocess.CalledProcessError:
            pass
        time.sleep(2)
    raise TimeoutError(f"Runtime {runtime_id} did not become healthy")


def provision_personal_only(args: argparse.Namespace) -> int:
    slug = employee_slug(args.user_id)
    runtime_id = parse_runtime_id(args.personal_runtime_id)
    runtime_root = pathlib.Path(args.runtime_root)
    compose_file = pathlib.Path(args.personal_compose_file).resolve()
    inheritance_file = pathlib.Path(args.hawala_compose_file).resolve()
    composio_on = composio_requested(args.composio, args.no_composio)
    composio_compose_file = pathlib.Path(args.personal_composio_compose_file).resolve()
    targets_file = pathlib.Path(args.targets_file)
    deployment_dir = runtime_root / "deployments" / slug
    deployment_file = deployment_dir / "personal-deployment.json"
    lock_path = runtime_root / "deployments" / ".provision.lock"
    ensure_private_directory(lock_path.parent)

    with lock_path.open("a+", encoding="utf-8") as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        existing = load_json(deployment_file)
        if existing and existing.get("personal_runtime_id") != runtime_id:
            raise RuntimeError("Existing Personal deployment identity does not match this request")
        personal_port = (
            validate_port(int(existing["personal_port"]))
            if existing
            else choose_personal_port(args.personal_port_start, args.personal_port_end)
        )

        data_dir = runtime_root / "data" / f"{slug}-personal"
        ensure_private_directory(data_dir)
        # The container intentionally chowns the mounted runtime root to its
        # isolated uid on first boot. On an idempotent retry the unprivileged
        # host provisioner can still lstat the mount root, but it cannot safely
        # traverse or rewrite descendants owned by the container. All mutable
        # bootstrap files are installed before the first start, so retries must
        # only reconcile Compose, health, and target registration.
        if not existing:
            for child in ("sessions", "memories", "logs"):
                ensure_private_directory(data_dir / child)
            # The default model baked into a fresh Personal config must be
            # routable on the company-paid path. A bare provider id (e.g.
            # deepseek-v4-flash from an old COMPANY_DEFAULT_MODEL) is forwarded
            # to the Codex upstream on company routes and 400s on every auto
            # chat; fall back to the company's everyday Codex tier instead.
            default_model = gateway_model(runtime_root)
            if default_model and not default_model.startswith("openai-codex/"):
                default_model = "openai-codex/gpt-5.6-terra"
            write_runtime_config(
                data_dir / "config.yaml",
                company_model=default_model,
            )
            write_personal_profile(
                data_dir,
                display_name=args.display_name,
                purpose=args.purpose,
                start_mode=args.start_mode,
            )
            install_personal_connection_files(
                data_dir,
                ops_helper_source=pathlib.Path(args.personal_ops_helper).resolve(),
                tool_gateway_source=pathlib.Path(args.personal_tool_gateway).resolve(),
                agent_registry_source=pathlib.Path(args.agent_registry_mcp).resolve(),
                agent_builder_skill_source=pathlib.Path(args.agent_builder_skill).resolve(),
                browser_skill_source=(
                    pathlib.Path(args.browser_skill).resolve()
                    if args.browser_skill
                    else None
                ),
                ops_skill_source=pathlib.Path(args.ops_skill).resolve(),
                composio_cli_source=(
                    pathlib.Path(args.personal_composio_cli).resolve() if composio_on else None
                ),
                composio_skill_source=(
                    pathlib.Path(args.personal_composio_skill).resolve() if composio_on else None
                ),
                hawala_memory_source=pathlib.Path(args.hawala_memory).resolve(),
            hawala_jev_source=pathlib.Path(args.hawala_jev).resolve(),
                agent_reach_helper_source=pathlib.Path(args.agent_reach_helper).resolve(),
                agent_reach_skill_source=pathlib.Path(args.agent_reach_skill).resolve(),
            )

        if args.start_mode == "hawala":
            company_base = runtime_root / "company-base" / "hawala-current"
            if not company_base.is_dir():
                raise RuntimeError("Hawala company context is not installed on this Runtime host")
            if not inheritance_file.is_file():
                raise RuntimeError("Hawala Personal compose overlay is missing")

        secret_file = runtime_root / "secrets" / f"{slug}-personal.env"
        company_model = gateway_model(runtime_root)
        api_key = secret_env(
            secret_file,
            model_gateway_enabled=bool(company_model),
            a2a=True,
            a2a_public_url=a2a_public_url(runtime_id),
            a2a_agent_name=f"{slug} (Hermes Hub)",
        )
        if company_model:
            register_model_gateway_route(
                runtime_root,
                runtime_id=runtime_id,
                workspace_mode="personal",
                secret_file=secret_file,
            )
        if composio_on:
            # Sidecar-only token + broker registry. NEVER merged into the
            # agent's {slug}-personal.env above.
            provision_composio(
                runtime_root,
                slug=slug,
                runtime_id=runtime_id,
                user_id=args.user_id,
            )
        deployment = {
            "employee_slug": slug,
            "personal_port": personal_port,
            "personal_runtime_id": runtime_id,
            "project": f"hermes-personal-{slug}",
            "start_mode": args.start_mode,
            "user_id_hash": hashlib.sha256(args.user_id.encode()).hexdigest(),
        }
        ensure_private_directory(deployment_dir)
        env_file = deployment_dir / "personal-deployment.env"
        # Hand the tool-gateway server its per-runtime bearer (H1) via the compose
        # --env-file. secret_env() already minted it into secret_file for the
        # Agent side; read it back so both sides share one value.
        tool_gateway_token = read_env_value(secret_file, "HERMES_TOOL_GATEWAY_TOKEN")
        env_lines = [
            f"PERSONAL_PROJECT={deployment['project']}",
            f"EMPLOYEE_SLUG={slug}",
            f"HERMES_RUNTIME_ROOT={runtime_root}",
            f"HERMES_WORKER_ROOT={pathlib.Path(__file__).resolve().parent}",
            f"HERMES_IMAGE={args.image}",
            f"PERSONAL_RUNTIME_ID={runtime_id}",
            f"PERSONAL_PORT={personal_port}",
            f"HERMES_TOOL_GATEWAY_TOKEN={tool_gateway_token}",
        ]
        # Capacity tiering (docs/CAPACITY_PLAN.md): standard employees get 2g
        # by exporting PERSONAL_MEM_LIMIT=2g (optionally PERSONAL_CPUS=1.5)
        # into the provisioner's environment; unset keeps the compose default
        # (4g, sized for founder/dev runtimes). Persisted into the deployment
        # env file so later `docker compose` invocations agree.
        for knob in ("PERSONAL_MEM_LIMIT", "PERSONAL_CPUS"):
            value = os.environ.get(knob, "").strip()
            if value:
                env_lines.append(f"{knob}={value}")
        env_lines.append("")
        atomic_write(env_file, "\n".join(env_lines))
        atomic_write(
            deployment_file,
            json.dumps(deployment, separators=(",", ":"), sort_keys=True) + "\n",
        )

        # Agent-registry credentials are per-runtime env files but the
        # registrar account itself is shared. Seed a fresh runtime from any
        # existing one BEFORE compose starts the sidecar, or the registry
        # container boots without SUPABASE_URL/REGISTRAR_* and crash-loops
        # (the compose env_file is optional by design). The worker grants the
        # registrar to this runtime right after provisioning.
        secrets_dir = runtime_root / "secrets"
        registry_target = secrets_dir / f"{slug}-agent-registry.env"
        if not registry_target.is_file():
            seed = next(
                (
                    candidate
                    for candidate in sorted(secrets_dir.glob("*-agent-registry.env"))
                    if candidate.name != registry_target.name
                ),
                None,
            )
            if seed is not None:
                shutil.copyfile(seed, registry_target)
                os.chmod(registry_target, 0o600)
                print(f"agent_registry_env_copied={registry_target}", flush=True)
            else:
                print(
                    "agent_registry_env_missing (no seed registrar credentials on this host)",
                    flush=True,
                )

        # This host-only directory is mounted read-only into THIS registry,
        # never the personal runtime. Create it before compose resolves mounts.
        from browser_context import context_key_path, ensure_signing_key
        ensure_signing_key(context_key_path(runtime_id, runtime_root))
        container = ""
        if args.start:
            # H3: isolate this employee's gateway segment before compose brings the
            # runtime up onto the (now external, per-employee) model-gateway bridge.
            ensure_gateway_segment(slug)
            command = [
                "docker", "compose", "--env-file", str(env_file), "-f", str(compose_file),
            ]
            if args.start_mode == "hawala":
                command.extend(["-f", str(inheritance_file)])
            if composio_on:
                if not composio_compose_file.is_file():
                    raise RuntimeError("Composio Personal compose overlay is missing")
                command.extend(["-f", str(composio_compose_file)])
            command.extend(["up", "-d"])
            run(command, cwd=compose_file.parent)
            container = wait_healthy(runtime_id)
            reconcile_personal_connection_container(
                container,
                ops_helper_source=pathlib.Path(args.personal_ops_helper).resolve(),
                tool_gateway_source=pathlib.Path(args.personal_tool_gateway).resolve(),
                agent_registry_source=pathlib.Path(args.agent_registry_mcp).resolve(),
                agent_builder_skill_source=pathlib.Path(args.agent_builder_skill).resolve(),
                browser_skill_source=(
                    pathlib.Path(args.browser_skill).resolve()
                    if args.browser_skill
                    else None
                ),
                ops_skill_source=pathlib.Path(args.ops_skill).resolve(),
                composio_cli_source=(
                    pathlib.Path(args.personal_composio_cli).resolve() if composio_on else None
                ),
                composio_skill_source=(
                    pathlib.Path(args.personal_composio_skill).resolve() if composio_on else None
                ),
                hawala_memory_source=pathlib.Path(args.hawala_memory).resolve(),
            hawala_jev_source=pathlib.Path(args.hawala_jev).resolve(),
                agent_reach_helper_source=pathlib.Path(args.agent_reach_helper).resolve(),
                agent_reach_skill_source=pathlib.Path(args.agent_reach_skill).resolve(),
            )
            # Traversal needs execute permission, not Agent directory ownership.
            # The registry entrypoint itself is mounted outside this volume.
            run([
                "docker", "exec", "--user", "0:0", container,
                "chown", "0:0", "/opt/data/.hub",
            ])
            run(["docker", "exec", "--user", "0:0", container, "chmod", "0755", "/opt/data/.hub"])
            # Ship the first scoped profile credentials before exposing the
            # runtime target. Subsequent daily rotations use the regular sweep.
            from profile_multiplex_sync import ProfileMultiplexSync
            ProfileMultiplexSync(runtime_root=runtime_root).sync_target(
                SimpleNamespace(runtime_id=runtime_id, container_ref=container))
            targets = load_json(targets_file)
            targets[runtime_id] = {
                "a2a_key": read_env_value(secret_file, "A2A_HUB_TOKEN"),
                "a2a_url": f"http://127.0.0.1:{a2a_port_for(personal_port)}",
                "api_key": api_key,
                "base_url": f"http://127.0.0.1:{personal_port}",
                "container_ref": container,
                "profile": "default",
                "workspace_mode": "personal",
            }
            atomic_write(
                targets_file,
                json.dumps(targets, separators=(",", ":"), sort_keys=True) + "\n",
            )

        print(json.dumps({
            "container_ref": container or None,
            "personal_port": personal_port,
            "runtime_id": runtime_id,
            "started": bool(args.start),
            "volume_ref": str(data_dir),
        }, separators=(",", ":"), sort_keys=True))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--user-id", required=True)
    parser.add_argument("--company-runtime-id")
    parser.add_argument("--personal-runtime-id", required=True)
    parser.add_argument("--company-port", type=int)
    parser.add_argument("--personal-port", type=int)
    parser.add_argument("--personal-port-start", type=int, default=9200)
    parser.add_argument("--personal-port-end", type=int, default=9799)
    parser.add_argument("--runtime-root", default="/home/hermes/runtimes")
    parser.add_argument(
        "--compose-file",
        default="/home/hermes/hermes-hub-runtime/compose.employee.yaml",
    )
    parser.add_argument(
        "--personal-compose-file",
        default="/home/hermes/hermes-hub-runtime/compose.personal.yaml",
    )
    parser.add_argument(
        "--hawala-compose-file",
        default="/home/hermes/hermes-hub-runtime/compose.personal-hawala.yaml",
    )
    parser.add_argument(
        "--personal-composio-compose-file",
        default="/home/hermes/hermes-hub-runtime/compose.personal-composio.yaml",
    )
    parser.add_argument(
        "--targets-file",
        default="/home/hermes/.config/hermes-hub/runtime-targets.json",
    )
    parser.add_argument("--image")
    parser.add_argument(
        "--current-image-manifest",
        default=DEFAULT_CURRENT_IMAGE_MANIFEST,
    )
    parser.add_argument("--bridge-env")
    parser.add_argument(
        "--personal-ops-helper",
        default=str(pathlib.Path(__file__).with_name("personal_ops_helper.py")),
    )
    parser.add_argument(
        "--personal-tool-gateway",
        default=str(pathlib.Path(__file__).with_name("personal_tool_gateway.py")),
    )
    parser.add_argument(
        "--agent-registry-mcp",
        default=str(pathlib.Path(__file__).with_name("agent_registry_mcp.py")),
    )
    parser.add_argument(
        "--personal-composio-cli",
        default=str(pathlib.Path(__file__).with_name("personal_composio_cli.py")),
    )
    parser.add_argument(
        "--personal-composio-skill",
        default=str(
            pathlib.Path(__file__).with_name("skills") / "productivity" / "apps" / "SKILL.md"
        ),
    )
    parser.add_argument(
        "--agent-builder-skill",
        default=str(
            pathlib.Path(__file__).with_name("skills") / "hawala" / "agent-builder" / "SKILL.md"
        ),
    )
    parser.add_argument(
        "--agent-reach-helper",
        default=str(pathlib.Path(__file__).with_name("ensure-agent-reach.py")),
    )
    parser.add_argument(
        "--agent-reach-skill",
        default=str(
            pathlib.Path(__file__).with_name("skills") / "hawala" / "agent-reach"
        ),
    )
    parser.add_argument(
        "--browser-skill",
        default=str(pathlib.Path(__file__).with_name("skills") / "hawala" / "browser" / "SKILL.md"),
    )
    parser.add_argument(
        "--ops-skill",
        default=str(
            pathlib.Path(__file__).with_name("skills") / "hawala" / "ops" / "SKILL.md"
        ),
    )
    parser.add_argument(
        "--hawala-memory",
        default=str(
            pathlib.Path(__file__).resolve().parent.parent / "agent-plugins" / "hawala-memory"
        ),
    )
    parser.add_argument(
        "--hawala-jev",
        default=str(
            pathlib.Path(__file__).resolve().parent.parent / "agent-plugins" / "hawala-jev"
        ),
    )
    parser.add_argument(
        "--company-connection-helper",
        default=str(pathlib.Path(__file__).with_name("company_integration_helper.py")),
    )
    parser.add_argument("--display-name", default="My Saad")
    parser.add_argument("--purpose", default="")
    parser.add_argument("--start-mode", choices=("fresh", "hawala"), default="hawala")
    parser.add_argument("--personal-only", action="store_true")
    # Composio is on by default (see composio_requested). --composio is kept
    # so existing call sites keep working; --no-composio is the opt-out.
    parser.add_argument("--composio", action="store_true")
    parser.add_argument("--no-composio", action="store_true")
    parser.add_argument("--start", action="store_true")
    args = parser.parse_args()
    # Resolve before touching runtime directories, secrets, ports, or compose
    # state. Missing/legacy/mismatched identity is a hard provisioning gate.
    args.image = resolve_runtime_image(
        args.image,
        pathlib.Path(args.current_image_manifest),
    )

    if args.personal_only:
        return provision_personal_only(args)

    if args.company_runtime_id is None or args.company_port is None or args.personal_port is None:
        parser.error("legacy dual-runtime mode requires Company runtime and both ports")

    slug = employee_slug(args.user_id)
    company_runtime_id = parse_runtime_id(args.company_runtime_id)
    personal_runtime_id = parse_runtime_id(args.personal_runtime_id)
    if company_runtime_id == personal_runtime_id:
        raise RuntimeError("Company and Personal runtime IDs must differ")
    company_port = validate_port(args.company_port)
    personal_port = validate_port(args.personal_port)
    if company_port == personal_port:
        raise RuntimeError("Company and Personal ports must differ")

    runtime_root = pathlib.Path(args.runtime_root)
    compose_file = pathlib.Path(args.compose_file).resolve()
    targets_file = pathlib.Path(args.targets_file)
    deployment_dir = runtime_root / "deployments" / slug
    lock_path = runtime_root / "deployments" / ".provision.lock"
    ensure_private_directory(lock_path.parent)

    with lock_path.open("a+", encoding="utf-8") as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        existing = load_json(deployment_dir / "deployment.json")
        requested_identity = {
            "company_port": company_port,
            "company_runtime_id": company_runtime_id,
            "personal_port": personal_port,
            "personal_runtime_id": personal_runtime_id,
        }
        if existing and any(existing.get(key) != value for key, value in requested_identity.items()):
            raise RuntimeError("Existing deployment identity does not match this request")
        if not existing:
            for port in (company_port, personal_port):
                if not port_is_available(port):
                    raise RuntimeError(f"Loopback port is already in use: {port}")

        for mode in ("company", "personal"):
            data_dir = runtime_root / "data" / f"{slug}-{mode}"
            ensure_private_directory(data_dir)
            if not existing:
                for child in ("sessions", "memories", "logs"):
                    ensure_private_directory(data_dir / child)
                write_runtime_config(
                    data_dir / "config.yaml",
                    composio=(mode == "personal" and composio_on),
                )

        install_personal_connection_files(
            runtime_root / "data" / f"{slug}-personal",
            ops_helper_source=pathlib.Path(args.personal_ops_helper).resolve(),
            hawala_memory_source=pathlib.Path(args.hawala_memory).resolve(),
            hawala_jev_source=pathlib.Path(args.hawala_jev).resolve(),
            agent_reach_helper_source=pathlib.Path(args.agent_reach_helper).resolve(),
            agent_reach_skill_source=pathlib.Path(args.agent_reach_skill).resolve(),
        )
        install_company_connection_files(
            runtime_root / "data" / f"{slug}-company",
            helper_source=pathlib.Path(args.company_connection_helper).resolve(),
            agent_reach_helper_source=pathlib.Path(args.agent_reach_helper).resolve(),
            agent_reach_skill_source=pathlib.Path(args.agent_reach_skill).resolve(),
            hawala_jev_source=pathlib.Path(args.hawala_jev).resolve(),
        )

        company_secret = runtime_root / "secrets" / f"{slug}-company.env"
        personal_secret = runtime_root / "secrets" / f"{slug}-personal.env"
        company_api_key = secret_env(company_secret)
        personal_api_key = secret_env(personal_secret)

        deployment = {
            "company_port": company_port,
            "company_runtime_id": company_runtime_id,
            "employee_slug": slug,
            "personal_port": personal_port,
            "personal_runtime_id": personal_runtime_id,
            "project": f"hermes-{slug}",
            "user_id_hash": hashlib.sha256(args.user_id.encode()).hexdigest(),
        }
        ensure_private_directory(deployment_dir)
        atomic_write(
            deployment_dir / "deployment.env",
            "\n".join(
                (
                    f"EMPLOYEE_PROJECT={deployment['project']}",
                    f"EMPLOYEE_SLUG={slug}",
                    f"HERMES_RUNTIME_ROOT={runtime_root}",
                    f"HERMES_IMAGE={args.image}",
                    f"COMPANY_RUNTIME_ID={company_runtime_id}",
                    f"PERSONAL_RUNTIME_ID={personal_runtime_id}",
                    f"COMPANY_PORT={company_port}",
                    f"PERSONAL_PORT={personal_port}",
                    "",
                )
            ),
        )
        atomic_write(
            deployment_dir / "deployment.json",
            json.dumps(deployment, separators=(",", ":"), sort_keys=True) + "\n",
        )

        containers: dict[str, str] = {}
        if args.start:
            run(
                [
                    "docker",
                    "compose",
                    "--env-file",
                    str(deployment_dir / "deployment.env"),
                    "-f",
                    str(compose_file),
                    "up",
                    "-d",
                ],
                cwd=compose_file.parent,
            )
            containers = {
                "company": wait_healthy(company_runtime_id),
                "personal": wait_healthy(personal_runtime_id),
            }
            reconcile_personal_connection_container(
                containers["personal"],
                ops_helper_source=pathlib.Path(args.personal_ops_helper).resolve(),
                hawala_memory_source=pathlib.Path(args.hawala_memory).resolve(),
            hawala_jev_source=pathlib.Path(args.hawala_jev).resolve(),
                agent_reach_helper_source=pathlib.Path(args.agent_reach_helper).resolve(),
                agent_reach_skill_source=pathlib.Path(args.agent_reach_skill).resolve(),
            )
            targets = load_json(targets_file)
            targets[company_runtime_id] = {
                "api_key": company_api_key,
                "base_url": f"http://127.0.0.1:{company_port}",
                "container_ref": containers["company"],
                "profile": "default",
                "workspace_mode": "company",
            }
            targets[personal_runtime_id] = {
                "api_key": personal_api_key,
                "base_url": f"http://127.0.0.1:{personal_port}",
                "container_ref": containers["personal"],
                "profile": "default",
                "workspace_mode": "personal",
            }
            atomic_write(
                targets_file,
                json.dumps(targets, separators=(",", ":"), sort_keys=True) + "\n",
            )
            if args.bridge_env:
                complete_database_provisioning(
                    pathlib.Path(args.bridge_env),
                    company_runtime_id,
                    container_ref=containers["company"],
                    volume_ref=str(runtime_root / "data" / f"{slug}-company"),
                )
                complete_database_provisioning(
                    pathlib.Path(args.bridge_env),
                    personal_runtime_id,
                    container_ref=containers["personal"],
                    volume_ref=str(runtime_root / "data" / f"{slug}-personal"),
                )

        print(
            json.dumps(
                {"containers": containers, "deployment": deployment, "started": args.start},
                separators=(",", ":"),
                sort_keys=True,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
