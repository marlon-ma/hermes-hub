"""Mirror each installed Agent's identity into its runtime profile as a bot.

Upstream hermes-agent (v0.21, "Bot Mode") treats a profile as a bot when
``<profile>/profile.yaml`` carries a ``ui_meta['hermes-bots']`` block. The core
reads two things from it — ``title`` for the teammate roster that Bot Chat
sessions see, and the top-level ``description`` — and the Desktop reads the
rest (avatar ``shape`` + ``color``). Nothing on the runtime side writes that
block except the Desktop's own ``profiles.configure`` RPC, so an Agent built
through the Hub shows up there as a bare directory name.

This sweep closes that gap from the host side: for every runtime the worker
serves it asks the Hub which installations live in a profile
(``list_runtime_bot_identities``) and, per profile, runs a small script inside
the container as the runtime user that merges name, description and a colour
derived from the same slug hash the Hub's avatar uses. The write is idempotent
(no change, no write), keeps unknown keys, bumps upstream's
``_ui_meta_revisions`` counter so a Desktop compare-and-swap does not clobber
it, and respects an avatar the owner customised in the Desktop
(``custom: true`` freezes shape/colour; title and description still follow the
Hub, which owns the name).

No restart is needed: upstream re-evaluates bot management per prompt build,
and its capability fingerprint hashes the roster, so the next Bot Chat message
sees the new identity.
"""

from __future__ import annotations

import hashlib
from native_scope import PIN_DIRECTORY_SCRIPT
import colorsys
import json
import os
import re
import subprocess
import time
from typing import Any, Iterable, Protocol

SYNC_INTERVAL_SECONDS = 900.0
PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
RUNTIME_PYTHON = os.environ.get("RUNTIME_PYTHON_BIN", "/opt/hermes/.venv/bin/python3")
EXEC_TIMEOUT_SECONDS = 30

# Runs inside the container with HERMES_HOME pointing at the profile directory.
# Stdlib + PyYAML + upstream's atomic writer only; the payload is substituted
# in as a JSON literal so nothing rides argv.
_CONTAINER_SCRIPT = PIN_DIRECTORY_SCRIPT + r'''
import json, os, sys, hashlib, fcntl
from pathlib import Path
payload = json.loads(__PAYLOAD__)
home = Path(os.environ["HERMES_HOME"])
profile_yaml = home / "profile.yaml"
if home.is_symlink() or profile_yaml.is_symlink():
    raise ValueError("Unsafe profile path")
if not home.is_dir():
    print(json.dumps({"changed": False, "reason": "no_profile_dir"})); sys.exit(0)
# Serialize Hub projections. Native configure has only a process-local lock;
# detect its revision changes and report conflicts instead of claiming success.
home_fd = pin_directory(str(home))
os.fchdir(home_fd)
home = Path(".")
profile_yaml = home / "profile.yaml"
lock_fd = os.open(home / ".hub-description.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
fcntl.flock(lock_fd, fcntl.LOCK_EX)
import yaml
from utils import atomic_yaml_write
def read_profile():
    try: handle = os.open("profile.yaml", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError: return None
    try:
        if not stat.S_ISREG(os.fstat(handle).st_mode): raise ValueError("Invalid profile metadata")
        with os.fdopen(handle, "rb", closefd=False) as source: data = source.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024: raise ValueError("Profile metadata too large")
        return data
    finally: os.close(handle)
existing = {}
original_bytes = read_profile()
if original_bytes is not None:
    loaded = yaml.safe_load(original_bytes)
    if not isinstance(loaded, dict): raise ValueError("Invalid profile metadata")
    existing = loaded
ui_meta = existing.get("ui_meta")
ui_meta = dict(ui_meta) if isinstance(ui_meta, dict) else {}
current = ui_meta.get("hermes-bots")
current = dict(current) if isinstance(current, dict) else {}
desired = dict(current)
desired["title"] = payload["title"]
desired["description"] = payload["description"]
if not current.get("custom"):
    desired["shape"] = current.get("shape") or "circle"
    desired["color"] = payload["color"]
    desired["imageKind"] = current.get("imageKind") or "shape"
changed = (
    existing.get("display_name") != payload["title"]
    or existing.get("description") != payload["description"]
    or current != desired
)
current_revisions = existing.get("_ui_meta_revisions") or {}
actual_revision = current_revisions.get("hermes-bots", 0)
if not isinstance(actual_revision, int) or isinstance(actual_revision, bool): raise ValueError("Invalid native revision")
expected = payload.get("native_revision")
if changed and expected is not None and actual_revision != expected and (expected == -1 or existing.get("description") != payload["description"]):
    print(json.dumps({"changed": False, "projection_status": "conflict", "revision": actual_revision})); sys.exit(0)
if not changed:
    print(json.dumps({"changed": False, "projection_status": "synced", "revision": actual_revision,
      "description_hash": hashlib.sha256(payload["description"].encode()).hexdigest()})); sys.exit(0)
existing["display_name"] = payload["title"]
existing["description"] = payload["description"]
existing["description_auto"] = False
ui_meta["hermes-bots"] = desired
existing["ui_meta"] = ui_meta
revisions = existing.get("_ui_meta_revisions")
revisions = dict(revisions) if isinstance(revisions, dict) else {}
try:
    revisions["hermes-bots"] = int(revisions.get("hermes-bots") or 0) + 1
except (TypeError, ValueError):
    revisions["hermes-bots"] = 1
existing["_ui_meta_revisions"] = revisions
if (read_profile()) != original_bytes:
    print(json.dumps({"changed": False, "projection_status": "conflict", "revision": actual_revision})); sys.exit(0)
atomic_yaml_write(profile_yaml, existing)
if profile_yaml.is_symlink(): raise ValueError("Unsafe profile readback")
confirmed = yaml.safe_load(read_profile())
confirmed_bots = (confirmed.get("ui_meta") or {}).get("hermes-bots") or {}
exact = confirmed.get("description") == payload["description"] and confirmed_bots.get("description") == payload["description"] and (confirmed.get("_ui_meta_revisions") or {}).get("hermes-bots") == revisions["hermes-bots"]
print(json.dumps({"changed": True, "projection_status": "synced" if exact else "conflict", "revision": revisions["hermes-bots"],
 "description_hash": hashlib.sha256(payload["description"].encode()).hexdigest() if exact else None}))
'''


class RuntimeTargetLike(Protocol):
    runtime_id: str
    container_ref: str | None


def fnv1a32(text: str) -> int:
    """Same 32-bit FNV-1a the Hub's AgentAvatar uses (components/agent-avatar.tsx)."""
    value = 0x811C9DC5
    for char in text:
        # The Hub hashes UTF-16 code units; slugs are ASCII so ord() matches.
        value ^= ord(char) & 0xFFFF
        value = (value * 0x01000193) & 0xFFFFFFFF
    return value


def avatar_hue(slug: str, name: str | None = None) -> int:
    return fnv1a32((slug or name or "").strip().lower()) % 360


def avatar_color(slug: str, name: str | None = None) -> str:
    """A mid-tone of the Hub's avatar hue as the Desktop's avatar fill.

    The Hub paints hsl(hue 56% 89%) behind hsl(hue 48% 32%) text; a shape
    avatar needs one colour, so this sits between the two.
    """
    red, green, blue = colorsys.hls_to_rgb(avatar_hue(slug, name) / 360.0, 0.45, 0.48)
    return "#%02x%02x%02x" % (round(red * 255), round(green * 255), round(blue * 255))


def container_script(payload: dict[str, Any]) -> str:
    return _CONTAINER_SCRIPT.replace("__PAYLOAD__", json.dumps(json.dumps(payload)))


def identity_payload(row: dict[str, Any]) -> dict[str, Any] | None:
    profile = row.get("profile")
    title = row.get("display_name")
    slug = row.get("slug")
    if not isinstance(profile, str) or not PROFILE_RE.match(profile) or profile == "default":
        return None
    if not isinstance(title, str) or not title.strip():
        return None
    if not isinstance(slug, str) or not slug:
        slug = profile
    description = row.get("description")
    description = description.strip() if isinstance(description, str) else ""
    return {
        "profile": profile,
        "title": title.strip()[:80],
        "description": description[:600],
        "color": avatar_color(slug),
        "native_revision": row.get("native_revision"),
    }


class BotIdentitySync:
    def __init__(self, clock: Any = time.monotonic, runner: Any = subprocess.run) -> None:
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        interval_raw = os.environ.get("BOT_IDENTITY_SYNC_INTERVAL_SECONDS", "").strip()
        try:
            self.interval = float(interval_raw) if interval_raw else SYNC_INTERVAL_SECONDS
        except ValueError:
            self.interval = SYNC_INTERVAL_SECONDS
        self.interval = max(self.interval, 60.0)
        self._clock = clock
        self._run = runner
        # First pass shortly after start, then every interval.
        self._next_run = 0.0

    def due(self) -> bool:
        return self._clock() >= self._next_run

    def run(self, bridge: Any, targets: Iterable[RuntimeTargetLike]) -> int:
        """One pass over every runtime. Returns the number of profiles rewritten."""
        self._next_run = self._clock() + self.interval
        changed = 0
        for target in targets:
            if not target.container_ref:
                continue
            try:
                changed += self.sync_target(bridge, target)
            except Exception as error:  # noqa: BLE001 - one runtime must not stop the rest
                print(
                    f"bot_identity_sync_failed runtime={target.runtime_id[:8]} "
                    f"type={type(error).__name__}",
                    flush=True,
                )
        return changed

    def sync_target(self, bridge: Any, target: RuntimeTargetLike) -> int:
        rows = bridge.rest(
            "rpc/list_runtime_description_projections",
            method="POST",
            payload={"target_runtime_id": target.runtime_id},
        )
        if not isinstance(rows, list):
            return 0
        changed = 0
        for row in rows:
            payload = identity_payload(row) if isinstance(row, dict) else None
            if payload is None:
                continue
            try:
                expected_hash = hashlib.sha256(payload["description"].encode()).hexdigest()
                if row.get("description_hash") != expected_hash:
                    raise RuntimeError("Hub description does not match the projected text")
                result = self._apply(target, payload)
                status = result.get("projection_status")
                if status not in {"synced", "conflict"}:
                    raise RuntimeError("Native description readback unavailable")
                if status == "synced" and result.get("description_hash") != expected_hash:
                    raise RuntimeError("Native description readback did not match")
                acknowledged = bridge.rest("rpc/ack_runtime_description_projection", method="POST", payload={
                    "target_runtime_id": target.runtime_id, "target_installation_id": row.get("installation_id"),
                    "target_profile": payload["profile"], "target_revision": row.get("description_revision"),
                    "target_hash": row.get("description_hash"), "target_status": status,
                    "target_native_revision": result.get("revision"),
                })
                if acknowledged is True and status == "synced" and result.get("changed"):
                    changed += 1
                    print(f"bot_identity_synced runtime={target.runtime_id[:8]} profile={payload['profile']}", flush=True)
            except Exception as error:  # noqa: BLE001 - one profile must not stop the rest
                print(
                    f"bot_identity_profile_failed runtime={target.runtime_id[:8]} "
                    f"profile={payload['profile']} type={type(error).__name__}",
                    flush=True,
                )
        return changed

    def _apply(self, target: RuntimeTargetLike, payload: dict[str, Any]) -> dict[str, Any]:
        profile = payload["profile"]
        completed = self._run(
            [
                self.docker_bin, "exec", "-i",
                "--user", "10000:10000",
                "--env", f"HERMES_HOME=/opt/data/profiles/{profile}",
                target.container_ref,
                RUNTIME_PYTHON, "-",
            ],
            input=container_script(payload),
            capture_output=True,
            text=True,
            timeout=EXEC_TIMEOUT_SECONDS,
            check=False,
        )
        if completed.returncode != 0:
            raise RuntimeError(f"exit {completed.returncode}: {(completed.stderr or '')[-200:]}")
        last = (completed.stdout or "").strip().splitlines()
        result = json.loads(last[-1]) if last else {}
        if not isinstance(result, dict): raise RuntimeError("Invalid native projection readback")
        return result
