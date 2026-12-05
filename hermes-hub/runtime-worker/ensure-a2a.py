#!/usr/bin/env python3
"""Give every existing Personal runtime an A2A inbound listener the Hub can front.

New runtimes get this at provision time (provision-employee-runtimes.py):
A2A_* in the runtime's secrets env, PERSONAL_A2A_PORT in the compose env,
`a2a_url` / `a2a_key` in runtime-targets.json, and the compose port mapping.
Existing runtimes do not move on their own, so this does the same idempotently
for each deployment under <runtime root>/deployments/ and recreates the
container (the env file changed) unless --no-restart.

    python3 ensure-a2a.py --write            # apply to every personal runtime
    python3 ensure-a2a.py                    # report only

Runs on the host as the hermes user with the rootless docker socket (the same
environment as the runtime worker). Secrets never print.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("provisioner", HERE / "provision-employee-runtimes.py")
_provisioner = importlib.util.module_from_spec(_spec)
assert _spec.loader is not None
_spec.loader.exec_module(_provisioner)
secret_env = _provisioner.secret_env
a2a_port_for = _provisioner.a2a_port_for
a2a_public_url = _provisioner.a2a_public_url
read_env_value = _provisioner.read_env_value
atomic_write = _provisioner.atomic_write
load_json = _provisioner.load_json


def env_lines(path: pathlib.Path) -> list[str]:
    return path.read_text(encoding="utf-8").splitlines() if path.is_file() else []


def ensure_env_line(path: pathlib.Path, key: str, value: str) -> bool:
    lines = env_lines(path)
    rendered = f"{key}={value}"
    for index, line in enumerate(lines):
        if line.split("=", 1)[0].strip() == key:
            if line.strip() == rendered:
                return False
            lines[index] = rendered
            atomic_write(path, "\n".join(lines) + "\n")
            return True
    lines.append(rendered)
    atomic_write(path, "\n".join([line for line in lines if line != ""]) + "\n")
    return True


def compose_command(deployment_dir: pathlib.Path, deployment: dict, runtime_root: pathlib.Path, compose_root: pathlib.Path) -> list[str]:
    command = ["docker", "compose", "--env-file", str(deployment_dir / "personal-deployment.env"), "-f", str(compose_root / "compose.personal.yaml")]
    if deployment.get("start_mode") == "hawala":
        command += ["-f", str(compose_root / "compose.personal-hawala.yaml")]
    if deployment.get("composio"):
        command += ["-f", str(compose_root / "compose.personal-composio.yaml")]
    return command


def card_reachable(port: int, token: str) -> bool:
    request = urllib.request.Request(f"http://127.0.0.1:{port}/.well-known/agent-card.json", headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status == 200
    except Exception:
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime-root", default=os.environ.get("HERMES_RUNTIME_ROOT", "/home/hermes/runtimes"))
    parser.add_argument("--compose-root", default=os.environ.get("HERMES_COMPOSE_ROOT", "/home/hermes/hermes-hub-runtime"))
    parser.add_argument("--targets", default=os.environ.get("HERMES_RUNTIME_TARGETS_FILE", "/home/hermes/.config/hermes-hub/runtime-targets.json"))
    parser.add_argument("--write", action="store_true", help="Apply (default: report only).")
    parser.add_argument("--no-restart", action="store_true", help="Write files but do not recreate containers.")
    args = parser.parse_args()

    runtime_root = pathlib.Path(args.runtime_root)
    compose_root = pathlib.Path(args.compose_root)
    targets_path = pathlib.Path(args.targets)
    targets = load_json(targets_path) if targets_path.is_file() else {}
    if not a2a_public_url("x"):
        print("ensure-a2a: HERMES_HUB_BASE_URL is not set; the agent card would advertise no URL", file=sys.stderr)
        return 2

    changed_any = False
    for deployment_dir in sorted((runtime_root / "deployments").glob("u-*")):
        deployment_file = deployment_dir / "personal-deployment.json"
        if not deployment_file.is_file():
            continue
        deployment = load_json(deployment_file)
        slug = deployment.get("employee_slug") or deployment_dir.name
        runtime_id = str(deployment.get("personal_runtime_id") or "")
        personal_port = int(deployment.get("personal_port") or 0)
        if not runtime_id or not personal_port:
            print(f"{slug}: incomplete deployment record, skipped")
            continue
        secret_file = runtime_root / "secrets" / f"{slug}-personal.env"
        env_file = deployment_dir / "personal-deployment.env"
        a2a_port = a2a_port_for(personal_port)
        have_token = bool(read_env_value(secret_file, "A2A_HUB_TOKEN")) if secret_file.is_file() else False
        have_port = any(line.startswith("PERSONAL_A2A_PORT=") for line in env_lines(env_file))
        target = targets.get(runtime_id, {})
        have_target = target.get("a2a_url") == f"http://127.0.0.1:{a2a_port}" and bool(target.get("a2a_key"))
        print(f"{slug}: runtime={runtime_id[:8]} a2a_port={a2a_port} secrets={'ok' if have_token else 'missing'} compose_env={'ok' if have_port else 'missing'} targets={'ok' if have_target else 'missing'}")
        if not args.write or (have_token and have_port and have_target):
            continue
        secret_env(
            secret_file,
            model_gateway_enabled=bool(read_env_value(secret_file, "MODEL_GATEWAY_RUNTIME_TOKEN")),
            a2a=True,
            a2a_public_url=a2a_public_url(runtime_id),
            a2a_agent_name=f"{slug} (Hermes Hub)",
        )
        ensure_env_line(env_file, "PERSONAL_A2A_PORT", str(a2a_port))
        targets[runtime_id] = dict(
            target,
            a2a_url=f"http://127.0.0.1:{a2a_port}",
            a2a_key=read_env_value(secret_file, "A2A_HUB_TOKEN"),
        )
        atomic_write(targets_path, json.dumps(targets, separators=(",", ":"), sort_keys=True) + "\n")
        changed_any = True
        print(f"{slug}: written")
        if args.no_restart:
            continue
        command = compose_command(deployment_dir, deployment, runtime_root, compose_root) + ["up", "-d", "personal"]
        print(f"{slug}: recreating personal container")
        subprocess.run(command, check=True, cwd=str(compose_root))
        token = targets[runtime_id]["a2a_key"]
        for _ in range(30):
            time.sleep(5)
            if card_reachable(a2a_port, token):
                print(f"{slug}: agent card reachable on 127.0.0.1:{a2a_port}")
                break
        else:
            print(f"{slug}: WARNING agent card not reachable yet on 127.0.0.1:{a2a_port}", file=sys.stderr)
    if args.write and changed_any:
        print("ensure-a2a: done; the multiplex sweep publishes a2a_served_agents within two minutes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
