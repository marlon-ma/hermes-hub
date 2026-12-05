#!/usr/bin/env python3
"""Bring every Personal runtime up to the current contract, in one command.

New runtimes are born correct — `provision-employee-runtimes.py` bakes in the
config baseline and the dispatch contract. Existing ones do not move: config.yaml
is only written when absent, and the dispatch text lives inside each container's
own AGENTS.md. So every time we improve either, the fleet silently splits into
"provisioned before" and "provisioned after".

That was survivable with one employee. It is not survivable with a team: an
Agent whose runtime never learned about swarms will never fan work out, and a
runtime that never learned the fan-out caps can still wedge its own box.

This script closes that gap for the whole fleet:

  * `align-runtime-config.py`  → the session/timeout/fan-out baseline
  * `ensure-personal-kanban.py --refresh-contract` → the dispatch contract
  * `ensure-agent-reach.py` → shared research skill + Exa/profile bindings

Both are idempotent and both already exist; this only discovers the containers
and drives them. It reads the same 0600 runtime-targets.json the worker routes
by, so it can never touch a runtime the Hub does not already serve.

**It deliberately does not restart anything.** A config change takes effect on
the next gateway start, and restarting a container mid-turn drops whatever that
employee is waiting on. The report ends with the exact restart commands for the
runtimes that changed; a human picks the moment.

    ./reconcile-personal-runtimes.py            # dry run, report only
    ./reconcile-personal-runtimes.py --write
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import stat
import subprocess
import sys

CONTAINER_REF = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
HELPERS = (
    "align-runtime-config.py",
    "runtime_config_baseline.py",
    "ensure-personal-kanban.py",
    "ensure-agent-reach.py",
    "ensure-hawala-jev.py",
    "provision-employee-runtimes.py",
)
AGENT_REACH_SOURCE = pathlib.Path("skills/hawala/agent-reach")
AGENT_REACH_TEMP = re.compile(r"^/tmp/hawala-agent-reach\.[A-Za-z0-9]+$")
# The installed worker root mirrors the repo: agent-plugins/ sits one level
# above it (install-runtime-worker.sh), exactly where the provisioner's
# --hawala-jev default resolves.
JEV_PLUGIN_SOURCE = pathlib.Path("../agent-plugins/hawala-jev")
JEV_TEMP = re.compile(r"^/tmp/hawala-jev\.[A-Za-z0-9]+$")


def load_targets(path: pathlib.Path) -> dict[str, dict]:
    file_stat = path.stat()
    if not stat.S_ISREG(file_stat.st_mode):
        raise RuntimeError("Runtime targets path must be a regular file")
    if file_stat.st_mode & (stat.S_IRWXG | stat.S_IRWXO):
        raise RuntimeError("Runtime targets file must not be accessible by group or others")
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict) or not payload:
        raise RuntimeError("Runtime targets file must contain at least one target")
    return payload


def personal_containers(targets: dict[str, dict]) -> list[tuple[str, str]]:
    """(runtime_id, container) for every personal runtime we can reach."""
    found: list[tuple[str, str]] = []
    for runtime_id, value in sorted(targets.items()):
        if not isinstance(value, dict) or value.get("workspace_mode") != "personal":
            continue
        container = value.get("container_ref")
        if isinstance(container, str) and CONTAINER_REF.match(container):
            found.append((runtime_id, container))
    return found


def docker(docker_bin: str, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    completed = subprocess.run(
        [docker_bin, *args], capture_output=True, text=True, check=False, timeout=120,
    )
    if check and completed.returncode != 0:
        detail = " ".join((completed.stderr or "").split())[:200]
        raise RuntimeError(f"docker {' '.join(args[:2])} failed: {detail}")
    return completed


BROWSER_PAYLOADS = ("agent_registry_mcp.py", "browser_context.py")
BROWSER_PAYLOAD_TEMP = re.compile(r"^/tmp/hawala-browser-payload\.[A-Za-z0-9]+$")
_BROWSER_PAYLOAD_SCRIPT = r'''
import hashlib,json,os,stat,sys,uuid
from pathlib import Path
root=Path(sys.argv[1]); stage=Path(sys.argv[2]) if sys.argv[2] else None
owner=int(sys.argv[3]); names=json.loads(sys.argv[4]); changed=[]
if root.is_symlink(): raise ValueError("Browser payload directory must not be a symlink")
if not root.exists():
    if stage is None:
        print(json.dumps({"changed":list(names),"directory_drift":True})); sys.exit(0)
    root.mkdir(mode=0o755)
fd=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
try:
    directory=os.fstat(fd); directory_drift=stat.S_IMODE(directory.st_mode)!=0o755 or directory.st_uid!=owner
    if stage is not None:
        os.fchown(fd,owner,-1); os.fchmod(fd,0o755)
    for name,expected in names.items():
        digest=None; current=None
        try:
            source_fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=fd)
            with os.fdopen(source_fd,"rb") as source:
                current=os.fstat(source.fileno())
                if stat.S_ISREG(current.st_mode): digest=hashlib.sha256(source.read(1000001)).hexdigest()
        except FileNotFoundError: pass
        if digest==expected and current.st_uid==owner and stat.S_IMODE(current.st_mode)==0o500: continue
        changed.append(name)
        if stage is None: continue
        payload=(stage/name).read_bytes()
        if hashlib.sha256(payload).hexdigest()!=expected: raise ValueError("Browser payload checksum mismatch")
        temporary=".browser-payload-"+uuid.uuid4().hex
        destination=os.open(temporary,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o500,dir_fd=fd)
        try:
            with os.fdopen(destination,"wb") as output:
                output.write(payload); output.flush(); os.fsync(output.fileno())
                os.fchown(output.fileno(),owner,-1); os.fchmod(output.fileno(),0o500)
            os.replace(temporary,name,src_dir_fd=fd,dst_dir_fd=fd)
        finally:
            try: os.unlink(temporary,dir_fd=fd)
            except FileNotFoundError: pass
finally: os.close(fd)
print(json.dumps({"changed":changed,"directory_drift":directory_drift}))
'''


def reconcile_browser_payloads(docker_bin: str, container: str, here: pathlib.Path, write: bool) -> list[str]:
    """Install only the two reviewed compatibility payloads; never restart."""
    import hashlib
    expected = {}
    for name in BROWSER_PAYLOADS:
        source = here / name
        if not source.is_file() or source.is_symlink():
            raise RuntimeError(f"Missing regular browser payload: {name}")
        expected[name] = hashlib.sha256(source.read_bytes()).hexdigest()
    def invoke(stage: str):
        result = docker(docker_bin,"exec","--user","0:0",container,"python","-c",_BROWSER_PAYLOAD_SCRIPT,
                        "/opt/data/.hub",stage,"0",json.dumps(expected))
        return json.loads(result.stdout)
    state = invoke("")
    if not state.get("changed") and not state.get("directory_drift"):
        return []
    if not write:
        return ["Browser broker payload: would update reviewed files and directory permissions"]
    stage = docker(docker_bin,"exec","--user","0:0",container,"mktemp","-d","/tmp/hawala-browser-payload.XXXXXX").stdout.strip()
    if not BROWSER_PAYLOAD_TEMP.fullmatch(stage):
        raise RuntimeError("Unsafe browser payload staging directory")
    try:
        for name in BROWSER_PAYLOADS:
            docker(docker_bin,"cp",str(here/name),f"{container}:{stage}/{name}")
        invoke(stage)
    finally:
        docker(docker_bin,"exec","--user","0:0",container,"rm","-rf",stage,check=False)
    return ["Browser broker payload: updated; recreate the registry service with its read-only host code mounts during rollout"]


def reconcile(docker_bin: str, container: str, here: pathlib.Path, write: bool) -> list[str]:
    """Run all reconcilers inside one container. Returns human-readable changes."""
    for helper in HELPERS:
        docker(docker_bin, "cp", str(here / helper), f"{container}:/tmp/{helper}")
    changes: list[str] = []

    align = docker(
        docker_bin, "exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data",
        container, "/opt/hermes/.venv/bin/python", "/tmp/align-runtime-config.py",
        "--config", "/opt/data/config.yaml", *(("--write",) if write else ()),
        check=False,
    )
    summary = " ".join((align.stdout or align.stderr or "").split())[:300]
    if align.returncode != 0:
        changes.append(f"config: FAILED — {summary}")
    elif "already aligned" not in summary:
        changes.append(f"config: {summary}")

    contract = docker(
        docker_bin, "exec", "--user", "10000:10000", "--env", "HERMES_HOME=/opt/data",
        container, "/opt/hermes/.venv/bin/python", "/tmp/ensure-personal-kanban.py",
        "/opt/data/config.yaml", "--agents-md", "/opt/data/AGENTS.md",
        "--soul-md", "/opt/data/SOUL.md", "--refresh-contract",
        check=False,
    ) if write else None
    if contract is not None and contract.returncode != 0:
        detail = " ".join((contract.stderr or "").split())[:200]
        changes.append(f"dispatch contract: FAILED — {detail}")
    elif contract is not None:
        changes.append("dispatch contract: refreshed")
    elif not write:
        changes.append("dispatch contract: would refresh")

    temporary = docker(
        docker_bin,
        "exec", "--user", "0:0", container,
        "mktemp", "-d", "/tmp/hawala-agent-reach.XXXXXX",
    ).stdout.strip()
    if not AGENT_REACH_TEMP.fullmatch(temporary):
        raise RuntimeError("container returned an unsafe Agent Reach temporary path")
    try:
        skill_source = here / AGENT_REACH_SOURCE
        docker(docker_bin, "cp", f"{skill_source}/.", f"{container}:{temporary}/")
        agent_reach = docker(
            docker_bin,
            "exec", "--user", "0:0", container,
            "/opt/hermes/.venv/bin/python", "/tmp/ensure-agent-reach.py",
            "--runtime-root", "/opt/data",
            "--skill-source", temporary,
            "--all-profiles",
            "--write" if write else "--dry-run",
            check=False,
        )
        if write and agent_reach.returncode == 0:
            # Agent Builder runs this immutable helper after creating a child
            # profile. Manual fleet repair must install the same runtime copy
            # as provisioning and the automatic reconciler, not merely use a
            # throwaway /tmp copy for today's default profile.
            docker(
                docker_bin,
                "exec", "--user", "0:0", container,
                "install", "-D", "-m", "0555", "-o", "0", "-g", "0",
                "/tmp/ensure-agent-reach.py",
                "/opt/data/.hub/ensure-agent-reach.py",
            )
    finally:
        docker(
            docker_bin,
            "exec", "--user", "0:0", container,
            "rm", "-rf", temporary,
            check=False,
        )
    agent_reach_summary = " ".join(
        (agent_reach.stdout or agent_reach.stderr or "").split()
    )[:400]
    if agent_reach.returncode != 0:
        changes.append(f"Agent Reach: FAILED — {agent_reach_summary}")
    elif not any(
        marker in agent_reach_summary
        for marker in ("nothing would change", "nothing to do")
    ):
        changes.append(f"Agent Reach: {agent_reach_summary}")
    changes.extend(reconcile_jev_plugin(docker_bin, container, here, write))
    return changes


def reconcile_jev_plugin(docker_bin: str, container: str, here: pathlib.Path, write: bool) -> list[str]:
    """Stage agent-plugins/hawala-jev into the container and converge it.

    Same shape as the Agent Reach step: copy the reviewed source tree to a
    root-owned temp dir, run the in-image helper, clean up. The helper owns
    the file comparison and the config edit; this only drives it.
    """
    source = (here / JEV_PLUGIN_SOURCE).resolve()
    if not source.is_dir():
        return ["Jev plugin: SKIPPED — agent-plugins/hawala-jev is not installed next to the worker"]
    temporary = docker(
        docker_bin, "exec", "--user", "0:0", container, "mktemp", "-d", "/tmp/hawala-jev.XXXXXX",
    ).stdout.strip()
    if not JEV_TEMP.fullmatch(temporary):
        raise RuntimeError("container returned an unsafe Jev plugin temporary path")
    try:
        docker(docker_bin, "cp", f"{source}/.", f"{container}:{temporary}/")
        result = docker(
            docker_bin, "exec", "--user", "0:0", container,
            "/opt/hermes/.venv/bin/python", "/tmp/ensure-hawala-jev.py",
            "--config", "/opt/data/config.yaml", "--data-dir", "/opt/data",
            "--source", temporary, "--write" if write else "--dry-run",
            check=False,
        )
    finally:
        docker(docker_bin, "exec", "--user", "0:0", container, "rm", "-rf", temporary, check=False)
    summary = " ".join((result.stdout or result.stderr or "").split())[:400]
    if result.returncode != 0:
        return [f"Jev plugin: FAILED — {summary}"]
    if "nothing to do" in summary:
        return []
    return [f"Jev plugin: {summary}"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--targets",
        type=pathlib.Path,
        default=pathlib.Path(os.environ.get(
            "HERMES_RUNTIME_TARGETS_FILE", "/home/hermes/.config/hermes-hub/runtime-targets.json",
        )),
    )
    parser.add_argument("--docker-bin", default=os.environ.get("DOCKER_BIN", "docker"))
    parser.add_argument("--write", action="store_true", help="Apply (default: report only).")
    parser.add_argument("--browser-only", action="store_true", help="Reconcile only browser broker compatibility payloads; never restart.")
    parser.add_argument("--runtime-root", type=pathlib.Path, default=pathlib.Path(os.environ.get("HERMES_RUNTIME_ROOT", "/home/hermes/runtimes")))
    args = parser.parse_args()

    here = pathlib.Path(__file__).resolve().parent
    needed = BROWSER_PAYLOADS if args.browser_only else (*HELPERS, *BROWSER_PAYLOADS)
    missing = [helper for helper in needed if not (here / helper).is_file()]
    if not args.browser_only and not (here / AGENT_REACH_SOURCE).is_dir():
        missing.append(str(AGENT_REACH_SOURCE))
    if missing:
        print(f"reconcile: missing helpers next to this script: {', '.join(missing)}", file=sys.stderr)
        return 2

    containers = personal_containers(load_targets(args.targets))
    if not containers:
        print("reconcile: no personal runtimes with containers in the targets file")
        return 0

    if args.write:
        from browser_context import bootstrap_signing_keys
        bootstrap_signing_keys(args.targets, args.runtime_root)
    touched: list[str] = []
    failures = 0
    for runtime_id, container in containers:
        print(f"\n{container}  (runtime {runtime_id[:8]})")
        try:
            changes = reconcile_browser_payloads(args.docker_bin, container, here, args.write)
            if not args.browser_only:
                changes.extend(reconcile(args.docker_bin, container, here, args.write))
        except Exception as error:  # noqa: BLE001 — one bad container must not stop the fleet
            failures += 1
            print(f"  ✗ {type(error).__name__}: {error}")
            continue
        if not changes:
            print("  ✓ already current")
            continue
        for change in changes:
            print(f"  · {change}")
            failures += int("FAILED" in change)
        touched.append(container)

    if touched and args.write and args.browser_only:
        print("\nBroker payloads prepared without restarting. During rollout, recreate each personal-agent-registry service with the new compose read-only code mounts.")
    elif touched and args.write:
        print("\nRestart these when nobody is mid-turn — config takes effect at gateway start:")
        for container in touched:
            print(f"  {args.docker_bin} restart {container}")
    elif touched:
        print("\nDry run. Re-run with --write to apply.")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
