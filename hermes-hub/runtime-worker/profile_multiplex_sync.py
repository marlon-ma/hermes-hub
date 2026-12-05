"""Make every named profile reachable at `/p/<profile>/` on its runtime.

Upstream serves a profile prefix only when the default profile's gateway runs
as a *profile multiplexer* (`gateway.multiplex_profiles: true`). Multiplexing
also changes how secrets resolve: every request and turn runs inside the
profile's own secret scope, which is that profile's `.env` and nothing else —
no fallback to the container environment, no inheritance from the default
profile. So flipping the flag on an existing runtime needs three things first
(hermes_cli/profiles.py `profiles_to_serve`, agent/secret_scope.py,
gateway/platforms/api_server.py `_expected_api_key`):

  1. the default profile's `.env` must carry the provider and tool keys the
     container passes as environment variables today;
  2. each named profile's `.env` must carry the same provider keys plus its
     own `API_SERVER_KEY` (the default key is rejected on a named prefix);
  3. each named profile's `config.yaml` must pin `platforms.api_server.enabled:
     false`, because a profile whose `.env` resolves `API_SERVER_KEY` would
     otherwise auto-enable the port-binding platform and be skipped.

The per-profile key is derived, not stored: sha256("<runtime key>:<profile>").
The Hub derives the same value when it prefixes a request with `/p/<profile>`
(lib/hermes/profile-api-key.ts), so no new secret crosses the wire and a runtime
key rotation rotates every profile key with it.

Everything runs *inside* the container, as the runtime user, reading the
values from the container's own environment, so the worker never handles the
secrets. The sweep is idempotent and cheap; it runs every two minutes so an
Agent the builder just created is reachable before its owner opens its page.
The multiplex flag itself only takes effect on the next gateway start; the
sweep reports `restart_required` and leaves the restart to the operator (a
provisioned runtime is born with the flag on).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
from typing import Any, Iterable, Protocol
from pathlib import Path
from browser_context import context_key_path, ensure_signing_key, issue_context_token

SYNC_INTERVAL_SECONDS = 120.0
RUNTIME_PYTHON = os.environ.get("RUNTIME_PYTHON_BIN", "/opt/hermes/.venv/bin/python3")
EXEC_TIMEOUT_SECONDS = 60
# Keys a turn needs that the container passes as environment variables.
SHARED_ENV_KEYS = (
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "MODEL_GATEWAY_RUNTIME_TOKEN",
    "HERMES_TOOL_GATEWAY_TOKEN",
    "HERMES_AGENT_REGISTRY_TOKEN",
)


def profile_scoped_api_key(runtime_api_key: str, profile: str) -> str:
    """The API key a named profile answers to. Mirrored in the Hub (TypeScript)."""
    return hashlib.sha256(f"{runtime_api_key}:{profile}".encode("utf-8")).hexdigest()


_CONTAINER_SCRIPT = r'''
import hashlib, json, os, re, sys
from pathlib import Path
SHARED = json.loads(__SHARED__)
home = Path(os.environ["HERMES_HOME"])
profile_re = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
base_key = os.environ.get("API_SERVER_KEY", "")
changed = []

def read_env(path):
    lines = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
    return lines

def write_env(path, updates):
    lines = read_env(path)
    present = {}
    for index, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        body = stripped[7:] if stripped.startswith("export ") else stripped
        if "=" in body:
            present[body.split("=", 1)[0].strip()] = index
    out = list(lines)
    dirty = False
    # A key written twice (seen on a builder-made profile) is ambiguous to
    # dotenv readers; keep the first occurrence, drop the rest.
    seen = set()
    deduped = []
    for line in out:
        stripped = line.strip()
        body = stripped[7:] if stripped.startswith("export ") else stripped
        key = body.split("=", 1)[0].strip() if body and not body.startswith("#") and "=" in body else None
        if key and key in seen:
            dirty = True
            continue
        if key:
            seen.add(key)
        deduped.append(line)
    out = deduped
    present = {}
    for index, line in enumerate(out):
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        body = stripped[7:] if stripped.startswith("export ") else stripped
        if "=" in body:
            present[body.split("=", 1)[0].strip()] = index
    for key, value in updates.items():
        rendered = f"{key}={value}"
        if key in present:
            if out[present[key]].strip() != rendered:
                out[present[key]] = rendered
                dirty = True
        else:
            out.append(rendered)
            dirty = True
    if not dirty:
        return False
    tmp = path.with_name(path.name + ".tmp-multiplex")
    tmp.write_text("\n".join(out) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return True

shared = {k: os.environ[k] for k in SHARED if os.environ.get(k)}
if base_key:
    if write_env(home / ".env", dict(shared, API_SERVER_KEY=base_key)):
        changed.append(".env")
else:
    print(json.dumps({"changed": [], "error": "no_api_server_key"})); sys.exit(0)

try:
    from hermes_cli.profiles import named_profile_is_deleted
except Exception:
    def named_profile_is_deleted(name):
        return False

import yaml
from utils import atomic_yaml_write

profiles_dir = home / "profiles"
served_profiles = []
for entry in sorted(profiles_dir.iterdir()) if profiles_dir.is_dir() else []:
    name = entry.name
    if entry.is_symlink() or not entry.is_dir() or name == "default" or not profile_re.match(name):
        continue
    try:
        if named_profile_is_deleted(name):
            continue
    except Exception:
        pass
    served_profiles.append(name)
    key = hashlib.sha256(f"{base_key}:{name}".encode("utf-8")).hexdigest()
    if write_env(entry / ".env", dict(shared, API_SERVER_KEY=key)):
        changed.append(f"{name}/.env")
    cfg_path = entry / "config.yaml"
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else None
    cfg = cfg if isinstance(cfg, dict) else {}
    platforms = cfg.get("platforms") if isinstance(cfg.get("platforms"), dict) else {}
    dirty = False
    # Port-binding platforms belong to the default profile only. A2A is
    # enabled by A2A_PORT in the container env, which every profile sees, so
    # each secondary profile would retry binding 9900 every few minutes.
    for platform in ("api_server", "a2a"):
        entry = platforms.get(platform) if isinstance(platforms.get(platform), dict) else {}
        if entry.get("enabled") is not False:
            platforms = dict(platforms)
            platforms[platform] = dict(entry, enabled=False)
            cfg["platforms"] = platforms
            dirty = True
    # CLI turns for the profile (A2A forwarding, relayed DMs) read the
    # profile's own config: keep the tirith scanner off there too, or its
    # failed-install banner lands in every reply.
    security = cfg.get("security") if isinstance(cfg.get("security"), dict) else {}
    if security.get("tirith_enabled") is not False:
        cfg["security"] = dict(security, tirith_enabled=False)
        dirty = True
    if dirty:
        atomic_yaml_write(cfg_path, cfg)
        changed.append(f"{name}/config.yaml")

cfg_path = home / "config.yaml"
cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else None
cfg = cfg if isinstance(cfg, dict) else {}
gateway = cfg.get("gateway") if isinstance(cfg.get("gateway"), dict) else {}
restart_required = False
dirty_cfg = False
if gateway.get("multiplex_profiles") is not True:
    gateway = dict(gateway, multiplex_profiles=True)
    cfg["gateway"] = gateway
    changed.append("config.yaml:multiplex_profiles")
    restart_required = True
    dirty_cfg = True
# A2A inbound: every named profile is a served agent at /<profile> on the
# runtime's A2A listener (forwarded by the gateway via `hermes chat` inside
# the profile). Only when the runtime has the listener configured.
if os.environ.get("A2A_PORT"):
    served = {name: {"profile": name, "path": name} for name in served_profiles}
    if cfg.get("a2a_served_agents") != served:
        cfg["a2a_served_agents"] = served
        changed.append("config.yaml:a2a_served_agents")
        dirty_cfg = True
if dirty_cfg:
    atomic_yaml_write(cfg_path, cfg)
print(json.dumps({"changed": changed, "restart_required": restart_required, "profiles": ["default", *served_profiles]}))
'''


class RuntimeTargetLike(Protocol):
    runtime_id: str
    container_ref: str | None
    workspace_mode: str


def container_script() -> str:
    return _CONTAINER_SCRIPT.replace("__SHARED__", json.dumps(json.dumps(list(SHARED_ENV_KEYS))))


_CONTEXT_SCRIPT = r'''
import json, os, re, sys, tempfile
from urllib.parse import urlsplit
from pathlib import Path
import yaml
tokens = json.loads(__TOKENS__)
home = Path(os.environ["HERMES_HOME"])
changed = []
errors = []
class InvalidMapping(ValueError):
    def __init__(self,field): self.field=field
def mapping(parent,key,field):
    value=parent.get(key)
    if value is None:
        value={}
        parent[key]=value
    if not isinstance(value,dict): raise InvalidMapping(field)
    return value
def atomic(path, text):
    if path.is_symlink():
        raise ValueError("Profile files must not be symlinks")
    if path.is_file() and path.read_text(encoding="utf-8") == text:
        if path.stat().st_mode & 0o777 != 0o600:
            os.chmod(path,0o600)
            return True
        return False
    fd, tmp = tempfile.mkstemp(prefix=".browser-context-",dir=path.parent)
    try:
        with os.fdopen(fd,"w",encoding="utf-8") as output:
            output.write(text)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(tmp,0o600)
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
    return True
def sync_profile(name,token):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}",name):
        raise ValueError("Invalid profile name")
    profile = home if name == "default" else home / "profiles" / name
    if profile.is_symlink() or not profile.is_dir() or (home / "profiles").is_symlink():
        raise ValueError("Profile directory is unavailable or a symlink")
    env_path, cfg_path = profile / ".env", profile / "config.yaml"
    if env_path.is_symlink() or cfg_path.is_symlink():
        raise ValueError("Profile files must not be symlinks")
    lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.is_file() else []
    lines = [line for line in lines if not re.match(r"\s*(?:export\s+)?HERMES_BROWSER_CONTEXT_TOKEN\s*=",line)]
    lines.append("HERMES_BROWSER_CONTEXT_TOKEN=" + token)
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else {}
    if cfg is None: cfg = {}
    if not isinstance(cfg,dict): raise InvalidMapping("config")
    servers = mapping(cfg,"mcp_servers","mcp_servers")
    entry = mapping(servers,"hawala-hub","mcp_servers.hawala-hub")
    headers = mapping(entry,"headers","mcp_servers.hawala-hub.headers")
    headers["X-Hermes-Browser-Context"] = token
    entry.update({"url":"http://agent-registry:8791/mcp","enabled":True,"connect_timeout":30.0})
    # Only automatic vision gets the route verified against the company
    # gateway. Explicit owner auxiliary settings and the main model survive.
    auxiliary = cfg.get("auxiliary") or {}
    vision = auxiliary.get("vision") if isinstance(auxiliary,dict) else None
    automatic = vision is None or vision == {} or (
        isinstance(vision,dict) and set(vision).issubset({"provider","model"})
        and vision.get("provider") in (None,"","auto") and vision.get("model") in (None,"","auto"))
    model = cfg.get("model")
    base_url = model.get("base_url") if isinstance(model,dict) else None
    if not base_url:
        for line in lines:
            match = re.match(r"\s*(?:export\s+)?OPENAI_BASE_URL\s*=(.*)",line)
            if match: base_url = match.group(1).strip().strip("\"'")
    try:
        parsed = urlsplit(base_url or "")
        gateway = (parsed.scheme == "http" and parsed.hostname in {"hermes-model-gateway","model-gateway"}
            and parsed.port == 8787 and parsed.path.rstrip("/") in {"","/v1"}
            and parsed.username is None and parsed.password is None and not parsed.query and not parsed.fragment)
    except (ValueError,TypeError):
        gateway = False
    if automatic and gateway and isinstance(auxiliary,dict):
        auxiliary["vision"] = {"provider":"custom","model":"openai-codex/gpt-5.6-terra", "base_url":base_url,
            "key_env":"OPENAI_API_KEY","api_mode":"codex_responses"}
        cfg["auxiliary"] = auxiliary
    rendered = yaml.safe_dump(cfg,sort_keys=False)
    dirty = atomic(env_path,"\n".join(lines)+"\n")
    dirty = atomic(cfg_path,rendered) or dirty
    if dirty: changed.append(name + "/browser-context")
for name,token in tokens.items():
    try:
        sync_profile(name,token)
    except InvalidMapping as error:
        errors.append({"profile":name,"code":"invalid_mapping","field":error.field})
    except yaml.YAMLError:
        errors.append({"profile":name,"code":"invalid_yaml","field":"config"})
    except (OSError,ValueError,TypeError):
        errors.append({"profile":name,"code":"profile_unavailable","field":"files"})
print(json.dumps({"changed":changed,"errors":errors}))
sys.exit(1 if errors else 0)
'''


def browser_context_script(tokens: dict[str, str]) -> str:
    """Only scoped credentials cross into the container; the signing key stays on host."""
    return _CONTEXT_SCRIPT.replace("__TOKENS__", json.dumps(json.dumps(tokens)))


class ProfileMultiplexSync:
    def __init__(self, clock: Any = time.monotonic, runner: Any = subprocess.run, runtime_root: Path | None = None) -> None:
        self.runtime_root = runtime_root or Path(os.environ.get("HERMES_RUNTIME_ROOT", "/home/hermes/runtimes"))
        self.docker_bin = os.environ.get("DOCKER_BIN", "docker")
        interval_raw = os.environ.get("PROFILE_MULTIPLEX_SYNC_INTERVAL_SECONDS", "").strip()
        try:
            self.interval = float(interval_raw) if interval_raw else SYNC_INTERVAL_SECONDS
        except ValueError:
            self.interval = SYNC_INTERVAL_SECONDS
        self.interval = max(self.interval, 30.0)
        self._clock = clock
        self._run = runner
        self._next_run = 0.0

    def due(self) -> bool:
        return self._clock() >= self._next_run

    def run(self, targets: Iterable[RuntimeTargetLike]) -> int:
        """One pass over the personal runtimes. Returns runtimes with changes."""
        self._next_run = self._clock() + self.interval
        changed = 0
        for target in targets:
            if not target.container_ref or getattr(target, "workspace_mode", "") != "personal":
                continue
            try:
                result = self.sync_target(target)
            except Exception as error:  # noqa: BLE001 - one runtime must not stop the rest
                print(f"profile_multiplex_sync_failed runtime={target.runtime_id[:8]} type={type(error).__name__}", flush=True)
                continue
            if result.get("changed"):
                changed += 1
                print(
                    f"profile_multiplex_synced runtime={target.runtime_id[:8]} "
                    f"changed={','.join(result['changed'])}"
                    + (" restart_required" if result.get("restart_required") else ""),
                    flush=True,
                )
        return changed

    def sync_target(self, target: RuntimeTargetLike) -> dict[str, Any]:
        completed = self._run(
            [
                self.docker_bin, "exec", "-i",
                "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data",
                target.container_ref,
                RUNTIME_PYTHON, "-",
            ],
            input=container_script(),
            capture_output=True,
            text=True,
            timeout=EXEC_TIMEOUT_SECONDS,
            check=False,
        )
        if completed.returncode != 0:
            raise RuntimeError(f"Profile sync exited {completed.returncode}")
        lines = (completed.stdout or "").strip().splitlines()
        result = json.loads(lines[-1]) if lines else {}
        if not isinstance(result, dict):
            return {}
        profiles = result.pop("profiles", [])
        if profiles:
            secret = ensure_signing_key(context_key_path(target.runtime_id, self.runtime_root))
            # Stable within the UTC day; overlap gives a full day to recover if
            # a sync is missed, and a daily config change refreshes the MCP pool.
            issued = int(time.time()) // 86400 * 86400
            tokens = {name: issue_context_token(secret, target.runtime_id, name, now=issued) for name in profiles}
            written = self._run([
                self.docker_bin, "exec", "-i", "--user", "10000:10000",
                "--env", "HERMES_HOME=/opt/data", target.container_ref, RUNTIME_PYTHON, "-",
            ], input=browser_context_script(tokens), capture_output=True, text=True,
                timeout=EXEC_TIMEOUT_SECONDS, check=False)
            if written.returncode != 0:
                # The script isolates profiles and reports only fixed error
                # codes. Never print arbitrary stderr, config or token values.
                try:
                    failure = json.loads((written.stdout or "").strip().splitlines()[-1])
                    for error in failure.get("errors", []):
                        if (isinstance(error, dict)
                            and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", str(error.get("profile", "")))
                            and error.get("code") in {"invalid_mapping", "invalid_yaml", "profile_unavailable"}
                            and error.get("field") in {"config", "mcp_servers", "mcp_servers.hawala-hub", "mcp_servers.hawala-hub.headers", "files"}):
                            print(f"browser_context_profile_failed runtime={target.runtime_id[:8]} profile={error['profile']} code={error['code']} field={error['field']}", flush=True)
                except (ValueError, IndexError, AttributeError, TypeError):
                    pass
                raise RuntimeError(f"Browser context sync exited {written.returncode}")
            lines = (written.stdout or "").strip().splitlines()
            outcome = json.loads(lines[-1]) if lines else {}
            result.setdefault("changed", []).extend(outcome.get("changed", []))
        return result
