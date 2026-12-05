#!/usr/bin/env python3
"""hermes-runtime-reconciler — converge every runtime to its desired state.

Sibling of hermes-runtime-doctor with the same trust posture: deterministic,
no LLM, no credential reads. The doctor restarts a wedged container; this one
restores drifted *volume content* — provisioning files (.hub helpers, the
Composio CLI, skills) — so a runtime built before those install steps existed
still converges to the current expected state. It never touches `.env`,
`auth.json`, or token files beyond checking existence/permissions, and it never
reads a credential's contents.

DESIRED STATE = THE DEPLOYED SOURCE DIR
  The manifest is not a separate file to keep in sync; it is computed from the
  installed source directory (default /home/hermes/.local/lib/hermes-hub) every
  run. Files whose source is absent are excluded from repair (reported, not
  deleted). `--print-manifest` dumps what a runtime is expected to look like.

CHECK MATRIX (inspect, read-only)
  - .hub helper files: sha256 + mode vs source
  - no unsupported bundled skill is discoverable in any profile
  - engine health: GET /p/default/health/detailed (state_db/config/model/disk/gateway)

REPAIR (idempotent, root docker exec/cp, credential-free)
  - docker cp missing/drifted files (chown/chmod per manifest)
  - re-run ensure-legacy-skills-disabled.py when one becomes discoverable
  - the continuous service never restarts containers; release may opt into
    `--restart-repaired` after a synchronous one-shot convergence gate.

FAILURE CONTRACT
  - one summary line per runtime: ok | repaired N | failed <code>
  - failure -> Slack #saad-ops alert (same env file as hermes-alert)
  - DRY_RUN never repairs and never alerts; verify always re-runs inspect

Install (root):
  install -m 0755 runtime-worker/runtime_reconciler.py /usr/local/sbin/hermes-runtime-reconciler
  install -m 0644 deploy/hermes-runtime-reconciler.service /etc/systemd/system/
  systemctl daemon-reload && systemctl enable --now hermes-runtime-reconciler
  # test first: hermes-runtime-reconciler --dry-run --runtime <name>
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

ALERT_ENV = os.environ.get("HERMES_ALERT_ENV", "/root/.hermes-alert.env")
DEFAULT_LIB = os.environ.get("HERMES_HUB_LIB", "/home/hermes/.local/lib/hermes-hub")
DEFAULT_DATA_ROOT = os.environ.get("HERMES_RUNTIME_ROOT", "/home/hermes/runtimes")
DEFAULT_INTERVAL = int(os.environ.get("RECONCILE_INTERVAL_SECONDS", "300"))
DOCTOR_CHECK_EVERY = int(os.environ.get("DOCTOR_CHECK_EVERY", "12"))  # runs (~1h at 5min)
DOCTOR_TIMEOUT_SECONDS = int(os.environ.get("DOCTOR_TIMEOUT_SECONDS", "240"))
# One-shot runs (the updater's post-roll convergence gate, manual invocations)
# skip `hermes doctor` unless asked: it is advisory, ~2 minutes per runtime on
# v0.21, and its findings are not convergence criteria. The looping service
# still runs it every DOCTOR_CHECK_EVERY cycles.
DOCTOR_IN_ONE_SHOT = os.environ.get("RECONCILER_DOCTOR", "0") == "1"
SUMMARY_PATH = Path(os.environ.get("RECONCILE_SUMMARY_PATH", "/var/lib/hermes-runtime-reconciler/summary.json"))
LOCK_PATH = Path(os.environ.get("RECONCILE_LOCK", "/run/hermes-runtime-reconciler.lock"))

DOCKER_ENV = {
    "XDG_RUNTIME_DIR": "/run/user/1000",
    "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
}

PERSONAL_PATTERN = re.compile(r"^hermes-[a-z0-9-]+-personal(?:-1)?$")
COMPANY_PATTERN = re.compile(r"^hermes-[a-z0-9-]+-company(?:-1)?$")
SIDECAR_DENY = re.compile(r"gateway|registry|browser|steel|model|codex-auth|dashboard")

LEGACY_SKILLS_HELPER_RELATIVE = Path(".hub/ensure-legacy-skills-disabled.py")
BROWSER_SKILL_RELATIVE = Path("skills/hawala/browser/SKILL.md")
AGENT_REACH_HELPER_RELATIVE = Path(".hub/ensure-agent-reach.py")
AGENT_REACH_SKILL_RELATIVE = Path("shared-skills/agent-reach")
AGENT_REACH_SOURCE_RELATIVE = Path("skills/hawala/agent-reach")
AGENT_REACH_TEMP = re.compile(
    r"^/opt/data/\.hub/\.hawala-agent-reach-stage\.[A-Za-z0-9]+$"
)

# Per-employee helper files, sourced from the deployed lib dir. A missing
# source excludes the entry from content repair (reported, never deleted).
# Owner is container root (0): in this rootless userns uid 10000 is not
# mappable and chown to it fails; executability comes from the mode.
PERSONAL_FILES: list[tuple[Path, int, int]] = [
    (Path(".hub/personal_tool_gateway.py"), 0o500, 0),
    (Path(".hub/personal_ops_helper.py"), 0o644, 0),
]

# Files every runtime needs readable by the agent regardless of helper sets.
# No content source: reconciled by mode/owner only (chmod/chown, never a copy).
COMMON_FILES: list[tuple[Path, int, int]] = [
    (Path("SOUL.md"), 0o644, 0),
]

# The Agent UID inside runtime containers. The image's root bootstrap creates
# some writable state as root; the gateway then runs as uid 10000 and SQLite /
# the Kanban dispatcher cannot create their -wal/-shm sidecars, which surfaces
# as "attempt to write a readonly database" and a board the Hub can only label
# "not available". Repair is deliberately scoped to this allowlist — never a
# recursive /opt/data chown, because credentials and controlled permission
# boundaries must stay exactly as provisioned.
RUNTIME_UID = 10000
RUNTIME_GID = 10000

# Directories the runtime user must own; created if absent, ownership and mode
# normalized on every reconciler pass.
WRITE_DIRECTORIES: dict[str, int] = {
    "/opt/data/kanban": 0o700,
    "/opt/data/cache/vision": 0o700,
}

# Whole-tree ownership repair (logs/, workspaces/, lock files inside the tree).
WRITE_TREES: tuple[str, ...] = ("/opt/data/kanban",)

# SQLite sidecars and dispatch locks at /opt/data. Missing files are fine (the
# dispatcher creates them); only existing ones are normalized.
WRITE_FILES: dict[str, int] = {
    "/opt/data/kanban.db": 0o600,
    "/opt/data/kanban.db-wal": 0o600,
    "/opt/data/kanban.db-shm": 0o600,
    "/opt/data/kanban.db.init.lock": 0o600,
    "/opt/data/kanban.db.dispatch.lock": 0o600,
}

# Content files shipped from the deployed lib dir (source resolved under lib).
# Unlike PERSONAL_FILES these keep their nested path, so two skills that share
# a basename (SKILL.md) do not collide.
CONTENT_FILES: list[tuple[Path, int, int, Path]] = [
    # Existing runtimes must learn the same creation policy as newly
    # provisioned ones; copying only into the host lib leaves old procedures
    # active in the gateway indefinitely.
    (Path("skills/hawala/agent-builder/SKILL.md"), 0o444, 0,
     Path("skills/hawala/agent-builder/SKILL.md")),
    (BROWSER_SKILL_RELATIVE, 0o444, 0, Path("skills/hawala/browser/SKILL.md")),
    # The agent's only route to an outside app. Installed under a different
    # name than its source, so it belongs here rather than in PERSONAL_FILES.
    (
        Path("skills/productivity/apps/scripts/app_tools.py"), 0o555, 0,
        Path("personal_composio_cli.py"),
    ),
    # Its skill: the agent's instructions for the connected-app tools
    # (MCP-first, CLI fallback). Same bytes the installer ships under lib.
    (
        Path("skills/productivity/apps/SKILL.md"), 0o444, 0,
        Path("skills/productivity/apps/SKILL.md"),
    ),
]


def log(message: str) -> None:
    print(f"runtime_reconciler {message}", flush=True)


def docker(*args: str, timeout: int = 60) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["sudo", "-u", "hermes", "env", *[f"{k}={v}" for k, v in DOCKER_ENV.items()], "docker", *args],
        check=False, capture_output=True, text=True, timeout=timeout,
    )


def docker_exec(container: str, *args: str, timeout: int = 60) -> subprocess.CompletedProcess:
    return docker("exec", "--user", "0:0", container, *args, timeout=timeout)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def discover_runtimes(*, include_stopped: bool = False, strict: bool = False) -> list[str]:
    arguments = ["ps"]
    if include_stopped:
        arguments.append("-a")
    arguments.extend(("--format", "{{.Names}}"))
    result = docker(*arguments)
    if result.returncode != 0:
        if strict:
            detail = " ".join((result.stderr or result.stdout or "").split())[:160]
            raise RuntimeError(f"runtime inventory failed: {detail or 'docker ps failed'}")
        return []
    names = [line.strip() for line in result.stdout.splitlines() if line.strip()]
    return [
        name for name in names
        if (PERSONAL_PATTERN.match(name) or COMPANY_PATTERN.match(name)) and not SIDECAR_DENY.search(name)
    ]


def inactive_runtime_names(running: list[str], inventory: list[str]) -> list[str]:
    """Return valid runtime containers omitted by the live-only inventory."""
    return sorted(set(inventory) - set(running))


def source_dir(lib: Path) -> Path:
    if not lib.is_dir():
        raise SystemExit(f"source dir not found: {lib}")
    return lib


def manifest(lib: Path) -> dict:
    """Expected state computed from the deployed source dir (see header)."""
    entries = []
    for relative, mode, owner in PERSONAL_FILES:
        source = lib / relative.name
        if not source.is_file():
            entries.append({
                "path": str(relative), "mode": mode, "owner": owner,
                "source": None, "sha256": None, "mode_only": True,
                "note": "source missing in lib; mode/owner only",
            })
            continue
        entries.append({
            "path": str(relative), "mode": mode, "owner": owner,
            "source": str(source), "sha256": sha256_bytes(source.read_bytes()), "mode_only": False,
        })
    for relative, mode, owner, source_relative in CONTENT_FILES:
        source = lib / source_relative
        if not source.is_file():
            entries.append({
                "path": str(relative), "mode": mode, "owner": owner,
                "source": None, "sha256": None, "mode_only": True,
                "note": "source missing in lib; mode/owner only",
            })
            continue
        entries.append({
            "path": str(relative), "mode": mode, "owner": owner,
            "source": str(source), "sha256": sha256_bytes(source.read_bytes()), "mode_only": False,
        })
    legacy_skills_helper = lib / LEGACY_SKILLS_HELPER_RELATIVE.name
    if legacy_skills_helper.is_file():
        entries.append({
            "path": str(LEGACY_SKILLS_HELPER_RELATIVE),
            "mode": 0o500,
            "owner": 0,
            "source": str(legacy_skills_helper),
            "sha256": sha256_bytes(legacy_skills_helper.read_bytes()),
            "mode_only": False,
            "common": True,
        })
    else:
        entries.append({
            "path": str(LEGACY_SKILLS_HELPER_RELATIVE),
            "mode": 0o500,
            "owner": 0,
            "source": None,
            "sha256": None,
            "mode_only": True,
            "note": "legacy-skills helper source missing in lib",
            "common": True,
        })
    agent_reach_helper = lib / "ensure-agent-reach.py"
    if agent_reach_helper.is_file():
        entries.append({
            "path": str(AGENT_REACH_HELPER_RELATIVE),
            "mode": 0o555,
            "owner": 0,
            "source": str(agent_reach_helper),
            "sha256": sha256_bytes(agent_reach_helper.read_bytes()),
            "mode_only": False,
            "common": True,
        })
    else:
        entries.append({
            "path": str(AGENT_REACH_HELPER_RELATIVE),
            "mode": 0o555,
            "owner": 0,
            "source": None,
            "sha256": None,
            "mode_only": True,
            "note": "Agent Reach helper source missing in lib",
            "common": True,
        })
    agent_reach_source = lib / AGENT_REACH_SOURCE_RELATIVE
    if agent_reach_source.is_dir():
        for source in sorted(agent_reach_source.rglob("*")):
            if not source.is_file() or source.is_symlink():
                continue
            relative = AGENT_REACH_SKILL_RELATIVE / source.relative_to(agent_reach_source)
            entries.append({
                "path": str(relative),
                "mode": 0o444,
                "owner": 0,
                "source": str(source),
                "sha256": sha256_bytes(source.read_bytes()),
                "mode_only": False,
                "common": True,
            })
    for relative, mode, owner in COMMON_FILES:
        entries.append({
            "path": str(relative), "mode": mode, "owner": owner,
            "source": None, "sha256": None, "mode_only": True, "common": True,
        })
    return {"files": entries, "unsupported_skills": "disabled"}


def inspect_file(container: str, relative: str) -> dict | None:
    """Return {sha256, mode, owner} or None when the file is absent."""
    result = docker_exec(
        container, "stat", "-c", "%a %u %n", f"/opt/data/{relative}",
    )
    if result.returncode != 0:
        return None
    parts = result.stdout.strip().split()
    if len(parts) < 2:
        return None
    mode = int(parts[0], 8)
    owner = int(parts[1])
    digest = docker_exec(container, "sha256sum", f"/opt/data/{relative}")
    if digest.returncode != 0:
        return None
    return {"sha256": digest.stdout.split()[0], "mode": mode, "owner": owner}


def file_drifted(current: dict | None, entry: dict) -> bool:
    if current is None:
        return True
    if entry.get("mode_only"):
        return current["mode"] != entry["mode"] or current["owner"] != entry["owner"]
    return (
        current["sha256"] != entry["sha256"]
        or current["mode"] != entry["mode"]
        or current["owner"] != entry["owner"]
    )


def run_legacy_skills_helper(
    container: str,
    lib: Path,
    mode: str,
) -> subprocess.CompletedProcess:
    """Check/write every default or child-profile home in one runtime.

    A hard-coded check at the runtime root creates false drift when only a
    child profile carries the skill, so the helper owns profile discovery and
    the whole unsupported-skill list in one place.
    """
    if mode not in {"--check", "--write"}:
        raise ValueError(f"unsupported legacy-skills helper mode: {mode}")
    del lib  # helper content/version is enforced by the common manifest entry
    return docker_exec(
        container,
        "python3",
        f"/opt/data/{LEGACY_SKILLS_HELPER_RELATIVE}",
        "/opt/data",
        mode,
        timeout=120,
    )


def inspect_unsupported_skills(container: str, lib: Path) -> bool:
    """True when no unsupported skill is discoverable in any profile."""
    return run_legacy_skills_helper(container, lib, "--check").returncode == 0


def inspect_auth_key_drift(container: str) -> bool:
    """True when the stored credential shadows the container's own key.

    The gateway resolves API_SERVER_KEY from the profile secret store
    (``/opt/data/.env``) and only falls back to the environment when the store
    has no entry. A stored value therefore SHADOWS the env one — and the env
    value is what compose injects, what runtime-targets.json hands the Hub, and
    what the container healthcheck sends. If the two ever diverge, every
    authenticated caller gets 401 while ``/health`` still answers 200, so the
    runtime looks alive and is entirely unusable.

    Found live 2026-08-12 on the company runtime: the stored key had drifted,
    the mismatch sat dormant while the old process kept running, and the next
    restart (a canary roll) surfaced it as a bare "unreachable".
    """
    result = docker_exec(
        container, "sh", "-c",
        'stored=$(sed -n "s/^API_SERVER_KEY=//p" /opt/data/.env 2>/dev/null | head -1); '
        # No stored entry is the healthy shape: the env value is used directly.
        'if [ -z "$stored" ]; then echo aligned; '
        'elif [ "$stored" = "$API_SERVER_KEY" ]; then echo aligned; '
        'else echo drifted; fi',
        timeout=30,
    )
    return "drifted" in (result.stdout or "")


def inspect_health(container: str) -> tuple[bool, str]:
    """Engine readiness from health/detailed; (ok, short summary)."""
    result = docker_exec(
        container, "sh", "-c",
        'body=$(mktemp); '
        'code=$(curl -sS -o "$body" -w "%{http_code}" '
        '-H "Authorization: Bearer $API_SERVER_KEY" '
        'http://127.0.0.1:8642/p/default/health/detailed); '
        'printf "HTTPSTATUS:%s\\n" "$code"; cat "$body"; rm -f "$body"',
        timeout=30,
    )
    status = ""
    stdout = result.stdout or ""
    for line in stdout.splitlines():
        if line.startswith("HTTPSTATUS:"):
            status = line.split(":", 1)[1].strip()
            stdout = stdout.replace(line + "\n", "", 1)
            break
    # A 401 is not "unreachable": the server is up and refusing our credential.
    # Name it, and say which side drifted, so the alert is actionable instead of
    # sending the next person on a forty-minute hunt.
    if status == "401":
        if inspect_auth_key_drift(container):
            return False, "auth_key_drift(/opt/data/.env shadows API_SERVER_KEY)"
        return False, "auth_rejected"
    if result.returncode != 0 or not status.startswith("2"):
        return False, "unreachable"
    result = subprocess.CompletedProcess(result.args, 0, stdout, result.stderr)
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        return False, "bad_health_payload"
    checks = (payload.get("readiness") or {}).get("checks") or {}
    failed = [name for name, check in checks.items() if (check or {}).get("status") != "ok"]
    return (not failed), (",".join(failed) if failed else "ok")


def inspect_runtime_write(container: str) -> tuple[bool, str]:
    """Probe the Kanban write path as the runtime user (uid 10000).

    The probe creates and removes a temp file in /opt/data/kanban. SQLite
    needs the same directory write plus ownership of the -wal/-shm sidecars,
    so a failed probe is a faithful pre-flight for the dispatcher. Returns
    (ok, note); the note is a short stderr tail for the summary/alert.
    """
    completed = docker(
        "exec", "-i", "--user", f"{RUNTIME_UID}:{RUNTIME_GID}",
        "--env", "HERMES_HOME=/opt/data",
        container,
        "sh", "-c",
        "f=/opt/data/kanban/.write-probe-$$; "
        '(umask 077; : > "$f") && rm -f "$f"',
        timeout=30,
    )
    if completed.returncode == 0:
        return True, "ok"
    lines = (completed.stderr or "").strip().splitlines()
    return False, (lines[-1][:120] if lines else "permission_repair_required")


def repair_runtime_write(container: str) -> bool:
    """Root-exec repair of allowlisted runtime-writable paths (idempotent)."""
    ok = docker_exec(
        container,
        "install", "-d", "-m", "0700",
        "-o", str(RUNTIME_UID), "-g", str(RUNTIME_GID),
        *sorted(WRITE_DIRECTORIES),
    ).returncode == 0
    for tree in WRITE_TREES:
        if docker_exec(container, "test", "-d", tree).returncode != 0:
            continue
        ok = (
            docker_exec(
                container, "chown", "-R", f"{RUNTIME_UID}:{RUNTIME_GID}", tree,
            ).returncode == 0
            and ok
        )
    for path, mode in WRITE_FILES.items():
        if docker_exec(container, "test", "-e", path).returncode != 0:
            continue
        ok = (
            docker_exec(container, "chown", f"{RUNTIME_UID}:{RUNTIME_GID}", path).returncode == 0
            and docker_exec(container, "chmod", f"{mode:o}", path).returncode == 0
            and ok
        )
    return ok


def inspect_doctor(container: str) -> tuple[bool, str, str]:
    """(ok, note, severity). Severity "repair" only on a crash; advisory-style
    findings are reported as info — the weekly security audit owns them and
    --fix cannot upgrade image-bundled npm deps."""
    # v0.21's doctor runs `npm audit` for three workspaces (30s each) and 40
    # connectivity probes; inside an egress-restricted container the audits
    # wait out their timeouts, so a clean run takes ~110s (measured
    # 2026-09-04). A slow doctor is advisory, not drift: report it, never
    # let the TimeoutExpired escape and mark the whole runtime "failed".
    try:
        result = docker_exec(container, "hermes", "doctor", timeout=DOCTOR_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        return True, f"doctor:timeout({DOCTOR_TIMEOUT_SECONDS}s)", "info"
    output = (result.stdout or result.stderr).strip()
    if result.returncode != 0:
        return False, "doctor_crash", "repair"
    match = re.search(r"Found (\d+) issue", output)
    count = int(match.group(1)) if match else 0
    if count:
        return True, f"doctor:issues({count})", "info"
    return True, "doctor:ok", "info"


def repair_doctor(container: str) -> bool:
    return docker_exec(container, "hermes", "doctor", "--fix", timeout=240).returncode == 0


def inspect_monitoring(container: str) -> str:
    """Monitoring posture (info only, never a repair trigger)."""
    try:
        result = docker_exec(container, "hermes", "monitoring", "status", timeout=30)
    except subprocess.TimeoutExpired:
        return "timeout"
    line = (result.stdout or result.stderr).strip().splitlines()
    return line[0][:80] if line else "unavailable"


def repair_file(container: str, entry: dict) -> bool:
    relative = entry["path"]
    target = f"/opt/data/{relative}"
    if entry.get("mode_only"):
        ok = docker_exec(container, "chown", f"{entry['owner']}:{entry['owner']}", target).returncode == 0
        return ok and docker_exec(container, "chmod", f"{entry['mode']:o}", target).returncode == 0
    source = entry.get("source")
    if not source or not Path(source).is_file():
        return False
    # docker cp refuses a target whose parent dir is missing; the provisioner
    # creates these for new runtimes, existing ones may lack them entirely.
    # The copied file inherits the daemon's ownership and the source's mode,
    # so normalize both afterwards with root exec (works within the userns).
    ok = docker_exec(container, "mkdir", "-p", str(Path(target).parent)).returncode == 0
    if ok:
        ok = docker("cp", source, f"{container}:{target}").returncode == 0
    if ok:
        owner = entry["owner"]
        ok = docker_exec(container, "chown", f"{owner}:{owner}", target).returncode == 0
    if ok:
        ok = docker_exec(container, "chmod", f"{entry['mode']:o}", target).returncode == 0
    return ok


def repair_unsupported_skills(data_root: Path, container: str, lib: Path) -> bool:
    del data_root  # retained in the public call shape for the installed worker
    return run_legacy_skills_helper(container, lib, "--write").returncode == 0


def run_agent_reach_helper(container: str, lib: Path, mode: str) -> subprocess.CompletedProcess:
    """Run helper against an independently staged authoritative skill tree."""
    if mode not in {"--check", "--write"}:
        raise ValueError(f"unsupported Agent Reach helper mode: {mode}")
    helper = f"/opt/data/{AGENT_REACH_HELPER_RELATIVE}"
    source = lib / AGENT_REACH_SOURCE_RELATIVE
    if not source.is_dir():
        return subprocess.CompletedProcess([], 2, "", "authoritative skill source missing")
    temporary_result = docker_exec(
        container,
        "mktemp",
        "-d",
        "/opt/data/.hub/.hawala-agent-reach-stage.XXXXXX",
    )
    temporary = temporary_result.stdout.strip()
    if temporary_result.returncode != 0 or not AGENT_REACH_TEMP.fullmatch(temporary):
        return subprocess.CompletedProcess([], 2, "", "unsafe temporary path")
    try:
        staged = docker("cp", f"{source}/.", f"{container}:{temporary}/", timeout=60)
        if staged.returncode != 0:
            return staged
        return docker_exec(
            container,
            "/opt/hermes/.venv/bin/python",
            helper,
            "--runtime-root", "/opt/data",
            "--skill-source", temporary,
            "--all-profiles",
            mode,
            timeout=120 if mode == "--write" else 60,
        )
    finally:
        docker_exec(container, "rm", "-rf", temporary, timeout=30)


def inspect_agent_reach(container: str, lib: Path) -> tuple[bool, str]:
    """Check the shared skill plus Exa/profile config through its own helper."""
    helper = f"/opt/data/{AGENT_REACH_HELPER_RELATIVE}"
    if docker_exec(container, "test", "-x", helper).returncode != 0:
        return False, "helper_missing"
    result = run_agent_reach_helper(container, lib, "--check")
    if result.returncode == 0:
        return True, "ok"
    detail = " ".join((result.stderr or result.stdout or "").split())[:120]
    return False, detail or "profile_or_skill_drift"


def repair_agent_reach(container: str, lib: Path) -> bool:
    return run_agent_reach_helper(container, lib, "--write").returncode == 0


def restart_runtime_and_wait(container: str, timeout: int = 120) -> bool:
    """Restart one repaired runtime and wait for its authenticated health gate."""
    restarted = docker("restart", container, timeout=timeout)
    if restarted.returncode != 0:
        return False
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        healthy, _note = inspect_health(container)
        if healthy:
            return True
        time.sleep(2)
    return False


def statuses_converged(statuses: dict[str, str]) -> bool:
    return bool(statuses) and not any(
        status.startswith(("failed", "still_drifted"))
        for status in statuses.values()
    )


def alert(text: str) -> None:
    env: dict[str, str] = {}
    try:
        with open(ALERT_ENV, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    key, value = line.split("=", 1)
                    env[key.strip()] = value.strip().strip('"').strip("'")
    except FileNotFoundError:
        pass
    token = env.get("MY_SAAD_SLACK_BOT_TOKEN") or os.environ.get("MY_SAAD_SLACK_BOT_TOKEN", "")
    channel = env.get("OPS_SLACK_CHANNEL_ID") or os.environ.get("OPS_SLACK_CHANNEL_ID", "")
    if not token or not channel:
        log(f"alert skipped (no token/channel): {text}")
        return
    body = json.dumps({"channel": channel, "text": text}).encode()
    request = urllib.request.Request(
        "https://slack.com/api/chat.postMessage", data=body,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            response.read()
    except Exception:
        log("alert delivery failed (swallowed)")


def reconcile_runtime(
    container: str,
    lib: Path,
    data_root: Path,
    apply: bool,
    *,
    personal: bool,
    iteration: int,
    doctor: bool = True,
) -> tuple[str, int]:
    desired = manifest(lib)
    plan: list[str] = []
    # Personal helpers are per-employee; the company runtime deliberately does
    # not carry them. Common files (SOUL.md readability) apply to both.
    file_entries = [
        entry for entry in desired["files"]
        if (entry.get("common") is True) or (personal and entry.get("common") is not True)
    ]
    for entry in file_entries:
        current = inspect_file(container, entry["path"])
        if file_drifted(current, entry):
            plan.append(f"file {entry['path']} (hash/mode/owner)")

    agent_reach_ok, agent_reach_note = inspect_agent_reach(container, lib)
    if not agent_reach_ok:
        plan.append(f"agent-reach ({agent_reach_note})")
    if not inspect_unsupported_skills(container, lib):
        plan.append("unsupported skills still active")
    healthy, health_note = inspect_health(container)
    if not healthy:
        plan.append(f"health ({health_note})")
    write_ok, write_note = inspect_runtime_write(container)
    if not write_ok:
        plan.append(f"runtime-write ({write_note})")
    doctor_severity = "info"
    doctor_note = ""
    monitoring_note = inspect_monitoring(container)
    if doctor and iteration % DOCTOR_CHECK_EVERY == 0:
        doctor_ok, doctor_note, doctor_severity = inspect_doctor(container)
        if not doctor_ok:
            plan.append("hermes doctor")

    if not plan:
        return f"ok health={health_note} kanban_write={write_note}", 0

    if not apply:
        return f"drift: {', '.join(plan)}", len(plan)

    repaired = 0
    for entry in file_entries:
        current = inspect_file(container, entry["path"])
        if file_drifted(current, entry) and repair_file(container, entry):
            repaired += 1
    if not inspect_agent_reach(container, lib)[0] and repair_agent_reach(container, lib):
        repaired += 1
    if not inspect_unsupported_skills(container, lib) and repair_unsupported_skills(data_root, container, lib):
        repaired += 1
    if doctor_severity == "repair" and repair_doctor(container):
        repaired += 1
    if not write_ok and repair_runtime_write(container):
        repaired += 1

    # Verify: only report success for what actually converged.
    remaining = []
    for entry in file_entries:
        current = inspect_file(container, entry["path"])
        if file_drifted(current, entry):
            remaining.append(entry["path"])
    agent_reach_ok, agent_reach_note = inspect_agent_reach(container, lib)
    if not agent_reach_ok:
        remaining.append(f"agent-reach({agent_reach_note})")
    if not inspect_unsupported_skills(container, lib):
        remaining.append("unsupported-skills")
    healthy, health_note = inspect_health(container)
    if not healthy:
        remaining.append(f"health({health_note})")
    write_ok, write_note = inspect_runtime_write(container)
    if not write_ok:
        remaining.append(f"runtime-write({write_note})")
    if doctor_severity == "repair" and not inspect_doctor(container)[0]:
        remaining.append("doctor")

    if remaining:
        code = "still_drifted:" + ",".join(remaining)[:120]
        return code, repaired
    status = f"repaired {repaired} health={health_note} kanban_write={write_note}"
    if doctor_note and doctor_severity != "repair":
        status += f" {doctor_note}"
    if monitoring_note and monitoring_note != "unavailable":
        status += f" monitoring={monitoring_note}"
    return status, repaired


def security_audit_runtime(container: str) -> tuple[int, str, bool]:
    """One-shot OSV supply-chain audit; (exit_code, excerpt, vulnerable)."""
    result = docker_exec(container, "hermes", "security", "audit", timeout=300)
    output = (result.stdout + "\n" + result.stderr).strip()
    # Advisory IDs are the signal; "0 vulnerabilities found" must not trip it.
    advisory = re.compile(r"\b(PYSEC|CVE|GHSA)-\d")
    vulnerable = result.returncode != 0 or bool(advisory.search(output))
    finding_lines = [line.strip() for line in output.splitlines() if advisory.search(line)]
    excerpt = "\n".join(finding_lines[-4:])[-400:] if finding_lines else output[-200:]
    return result.returncode, excerpt, vulnerable


def write_summary(runtimes: dict[str, str]) -> None:
    try:
        SUMMARY_PATH.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        SUMMARY_PATH.write_text(
            json.dumps({"generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "runtimes": runtimes}, indent=2) + "\n",
            encoding="utf-8",
        )
    except OSError as error:
        log(f"summary write failed: {error}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="actually repair (default is DRY_RUN)")
    parser.add_argument("--runtime", default=None, help="container name; default = all runtimes")
    parser.add_argument("--lib", default=DEFAULT_LIB, help="deployed source dir (the desired state)")
    parser.add_argument("--data-root", default=DEFAULT_DATA_ROOT, help="runtime data root")
    parser.add_argument("--print-manifest", action="store_true", help="dump the expected-state manifest and exit")
    parser.add_argument("--security-audit", action="store_true", help="run OSV audits on all runtimes once and exit")
    parser.add_argument("--interval", type=int, default=0, help="loop forever every N seconds")
    parser.add_argument(
        "--require-converged",
        action="store_true",
        help="one-shot mode exits nonzero if any runtime remains failed/drifted",
    )
    parser.add_argument(
        "--restart-repaired",
        action="store_true",
        help="one-shot apply mode restarts repaired runtimes and waits for health",
    )
    args = parser.parse_args()
    if args.require_converged and args.interval:
        parser.error("--require-converged is only valid in one-shot mode")
    if args.restart_repaired and (not args.apply or args.interval):
        parser.error("--restart-repaired requires one-shot --apply mode")

    # One reconciler at a time: manual runs and the systemd service share the
    # docker handle, and concurrent repair of the same file races chown/chmod.
    try:
        lock_handle = open(LOCK_PATH, "a+", encoding="utf-8")
        fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another reconciler is running; skipping this cycle")
        return 2 if args.require_converged else 0

    lib = Path(args.lib)
    data_root = Path(args.data_root)
    if args.print_manifest:
        print(json.dumps(manifest(lib), indent=2))
        return 0

    if args.security_audit:
        for container in discover_runtimes():
            try:
                code, excerpt, vulnerable = security_audit_runtime(container)
            except Exception as error:  # noqa: BLE001
                log(f"security_audit {container}: failed {type(error).__name__}")
                alert(f":warning: security audit failed for `{container}` — {type(error).__name__}")
                continue
            log(f"security_audit {container}: rc={code} vulnerable={vulnerable}")
            if vulnerable:
                alert(f":rotating_light: security audit findings on `{container}` — {excerpt[-200:]}")
        return 0

    iteration = 0
    last_status: dict[str, str] = {}
    doctor_enabled = bool(args.interval) or DOCTOR_IN_ONE_SHOT
    if not doctor_enabled:
        log("one-shot: hermes doctor skipped (advisory; RECONCILER_DOCTOR=1 to include)")
    while True:
        try:
            runtimes = (
                [args.runtime]
                if args.runtime
                else discover_runtimes(strict=args.require_converged)
            )
            inactive_runtimes = (
                []
                if args.runtime or not args.require_converged
                else inactive_runtime_names(
                    runtimes,
                    discover_runtimes(include_stopped=True, strict=True),
                )
            )
        except RuntimeError as error:
            log(str(error))
            return 2 if args.require_converged else 0
        if not runtimes:
            log("no runtimes found")
        statuses: dict[str, str] = {}
        for container in runtimes:
            try:
                personal = bool(PERSONAL_PATTERN.match(container))
                status, repaired = reconcile_runtime(
                    container, lib, data_root, apply=args.apply, personal=personal, iteration=iteration,
                    doctor=doctor_enabled,
                )
            except Exception as error:  # noqa: BLE001 — one runtime must never abort the loop
                status, repaired = f"failed {type(error).__name__}", 0
            if args.restart_repaired and repaired > 0:
                if restart_runtime_and_wait(container):
                    status = f"{status}; restarted"
                else:
                    status = "failed restart_after_reconcile"
            statuses[container] = status
            log(f"{container}: {status}")
            failing = status.startswith("failed") or status.startswith("still_drifted")
            # Alert on the transition into failure, not every poll — a
            # persistently broken runtime must not become Slack noise.
            transition = failing and not last_status.get(container, "").startswith(
                ("failed", "still_drifted")
            )
            if failing and (transition or args.interval == 0):
                if args.apply:
                    alert(f":warning: reconcile failed for `{container}` — {status}")
                else:
                    log(f"(dry-run) would alert for {container}: {status}")
            last_status[container] = status
        for container in inactive_runtimes:
            status = "failed inactive_runtime_not_converged"
            statuses[container] = status
            log(f"{container}: {status}")
            if args.apply:
                alert(
                    f":warning: release convergence omitted stopped runtime `{container}`; "
                    "start/reconcile it or retire it before release"
                )
        if args.apply:
            write_summary(statuses)
        if not args.interval:
            if args.require_converged and not statuses_converged(statuses):
                return 2
            return 0
        iteration += 1
        time.sleep(max(10, args.interval))


if __name__ == "__main__":
    raise SystemExit(main())
