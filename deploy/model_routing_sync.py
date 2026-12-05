#!/usr/bin/env python3
"""Refresh the Model Gateway's per-runtime routes from the broker store.

This is the single routing layer: the runtime always calls the local Model
Gateway (provider=openai-api → http://model-gateway:8787/v1, codex_responses),
and the gateway decides who pays for a request by looking up the runtime's
token in ``model-gateway-routes.json``. That file maps each runtime token to
either the company sponsor or the owner's connected BYO credential (held by
the model credential broker — the runtime never sees the provider key).

Event-driven by design: the Hub calls this right after a key is saved or
revoked (Connections → How Saad thinks), and a boot-time oneshot reconciles
after a host restart. It does NOT poll, does NOT touch the runtime config
(which is static: openai-api → the gateway), and does NOT recreate containers
— the gateway re-reads the routes file on every request (mtime check), so a
write is instantly live. The one remaining source of truth is the broker
store; this script just projects it onto the routes file.

Wired providers match the gateway's personal upstreams (OpenAI-wire):
deepseek, openai, anthropic, openrouter. google is stored-but-unrouted.

Run as the hermes user (the Hub's model-connections API invokes this after
every save/revoke; systemd runs it once at boot). --dry-run prints what would
change without writing anything.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import pathlib
import subprocess
import sys
import urllib.error
import urllib.request

LOG = logging.getLogger("model_routing_sync")

DEFAULT_RUNTIME_ROOT = "/home/hermes/runtimes"
DEFAULT_TARGETS_FILE = "/home/hermes/.config/hermes-hub/runtime-targets.json"
DEFAULT_BROKER_STORE = "/home/hermes/.config/hermes-hub/model-credentials"

# Providers the broker can hold but the gateway cannot route yet (no
# OpenAI-wire upstream registered in gateway.py PERSONAL_PROVIDER_UPSTREAMS).
NOT_YET_WIRED = {"google"}


def load_env_file(path: pathlib.Path) -> dict[str, str]:
    values: dict[str, str] = {}
    try:
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            name, value = line.split("=", 1)
            values[name] = value
    except FileNotFoundError:
        pass
    return values


def load_json(path: pathlib.Path) -> dict:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def broker_provider_intent(
    store_root: pathlib.Path, user_id: str
) -> dict[str, str] | None:
    """Latest connected provider for a user from the broker store (metadata only)."""
    user_dir = store_root / user_id.lower()
    candidates: list[dict[str, str]] = []
    if user_dir.is_dir():
        for candidate in sorted(user_dir.glob("*.json")):
            payload = load_json(candidate)
            provider = str(payload.get("provider") or "").strip().lower()
            reference = str(payload.get("broker_reference") or "").strip()
            if not provider or not reference:
                continue
            candidates.append({
                "provider": provider,
                "broker_reference": reference,
                "default_model": str(payload.get("default_model") or "").strip(),
                "updated_at": str(payload.get("updated_at") or ""),
            })
    if not candidates:
        return None
    candidates.sort(key=lambda item: item["updated_at"])
    return candidates[-1]


def load_routes(path: pathlib.Path) -> dict[str, dict[str, str]]:
    routes = load_json(path).get("token_hashes")
    return routes if isinstance(routes, dict) else {}


def secret_file_for_runtime(
    runtime_id: str, secrets_dir: pathlib.Path, routes: dict[str, dict[str, str]]
) -> pathlib.Path | None:
    """Find the .env file carrying MODEL_GATEWAY_RUNTIME_TOKEN for a runtime."""
    for env_file in secrets_dir.glob("*.env"):
        token = load_env_file(env_file).get("MODEL_GATEWAY_RUNTIME_TOKEN", "")
        if not token:
            continue
        digest = hashlib.sha256(token.encode()).hexdigest()
        route = routes.get(digest)
        if isinstance(route, dict) and route.get("runtime_id") == runtime_id:
            return env_file
    deployments_dir = secrets_dir.parent / "deployments"
    if deployments_dir.is_dir():
        for deployment in deployments_dir.glob("*/personal-deployment.json"):
            manifest = load_json(deployment)
            if manifest.get("personal_runtime_id") == runtime_id:
                slug = manifest.get("employee_slug")
                if slug:
                    candidate = secrets_dir / f"{slug}-personal.env"
                    if candidate.is_file():
                        return candidate
    try:
        result = subprocess.run(
            [
                "docker", "ps", "-aq",
                "--filter", f"label=com.hawala.hermes.runtime-id={runtime_id}",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        container_ids = [line for line in result.stdout.splitlines() if line.strip()]
        if container_ids:
            inspect = subprocess.run(
                ["docker", "inspect", container_ids[0], "--format", "{{range .Config.Env}}{{println .}}{{end}}"],
                capture_output=True,
                text=True,
                check=True,
            )
            token = ""
            for line in inspect.stdout.splitlines():
                if line.startswith("MODEL_GATEWAY_RUNTIME_TOKEN="):
                    token = line.split("=", 1)[1].strip()
                    break
            if token:
                for env_file in secrets_dir.glob("*.env"):
                    if load_env_file(env_file).get("MODEL_GATEWAY_RUNTIME_TOKEN") == token:
                        return env_file
    except (subprocess.CalledProcessError, OSError):
        pass
    return None


def fetch_runtime_instances(supabase_url: str, service_key: str) -> dict[str, dict]:
    """runtime_id → {user_id, workspace_mode} for owner mapping.

    One REST call per refresh (refreshes happen on key save/revoke and boot,
    never on a poll loop). Best-effort: on failure personal runtimes fall
    back to company sponsorship and the pass logs a warning.
    """
    try:
        request = urllib.request.Request(
            f"{supabase_url}/rest/v1/runtime_instances?select=id,user_id,workspace_mode",
            headers={
                "apikey": service_key,
                "Authorization": f"Bearer {service_key}",
            },
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            rows = json.loads(response.read().decode("utf-8", errors="replace"))
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        LOG.warning("runtime_instances unavailable (%s) — personal routes stay company", error)
        return {}
    instances: dict[str, dict] = {}
    if isinstance(rows, list):
        for row in rows:
            if not isinstance(row, dict):
                continue
            runtime_id = str(row.get("id") or "")
            if runtime_id:
                instances[runtime_id] = row
    return instances


def write_routes(
    routes_script: pathlib.Path,
    output: pathlib.Path,
    runtime_specs: list[str],
) -> None:
    command = [sys.executable, str(routes_script), "--output", str(output)]
    for spec in runtime_specs:
        command += ["--runtime", spec]
    subprocess.run(command, check=True, capture_output=True, text=True)


def gateway_personal_wiring_ready(runtime_root: pathlib.Path) -> bool:
    env = load_env_file(runtime_root / "secrets" / "model-gateway.env")
    return bool(
        env.get("HERMES_MODEL_CREDENTIAL_BROKER_URL")
        and env.get("HERMES_MODEL_CREDENTIAL_BROKER_TOKEN")
    )


def run_pass(*, dry_run: bool = False) -> int:
    runtime_root = pathlib.Path(os.environ.get("HERMES_RUNTIME_ROOT", DEFAULT_RUNTIME_ROOT))
    targets_file = pathlib.Path(
        os.environ.get("HERMES_RUNTIME_TARGETS_FILE", DEFAULT_TARGETS_FILE)
    )
    broker_store = pathlib.Path(
        os.environ.get("HERMES_MODEL_CREDENTIAL_STORE", DEFAULT_BROKER_STORE)
    )
    secrets_dir = runtime_root / "secrets"
    routes_script = runtime_root / "model-gateway" / "write-runtime-routes.py"
    routes_file = runtime_root / "routes" / "model-gateway-routes.json"

    targets = load_json(targets_file)
    if not targets:
        LOG.error("no runtime targets at %s", targets_file)
        return 2

    supabase_url = os.environ.get("NEXT_PUBLIC_SUPABASE_URL", "").strip()
    service_key = os.environ.get("SUPABASE_SECRET_KEY", "").strip()
    instances = (
        fetch_runtime_instances(supabase_url, service_key)
        if supabase_url and service_key
        else {}
    )
    existing_routes = load_routes(routes_file)
    gateway_ready = gateway_personal_wiring_ready(runtime_root)

    specs: list[str] = []
    for runtime_id, target in sorted(targets.items()):
        if not isinstance(target, dict):
            continue
        workspace_mode = str(target.get("workspace_mode") or "personal")
        secret_file = secret_file_for_runtime(runtime_id, secrets_dir, existing_routes)
        if secret_file is None:
            LOG.warning("no secret env file for runtime %s — skipping route", runtime_id)
            continue

        model_source = "company"
        provider = ""
        broker_reference = ""
        default_model = ""
        if workspace_mode == "personal":
            instance = instances.get(runtime_id) or {}
            owner = str(instance.get("user_id") or "").strip()
            intent = broker_provider_intent(broker_store, owner) if owner else None
            if intent is None:
                LOG.info("runtime %s personal: no connected broker key — company", runtime_id)
            else:
                provider = str(intent["provider"])
                if provider in NOT_YET_WIRED:
                    LOG.warning(
                        "runtime %s: provider %s stored but gateway wiring not ready — company",
                        runtime_id, provider,
                    )
                    provider = ""
                elif not gateway_ready:
                    LOG.warning(
                        "runtime %s: personal key found but gateway broker env missing — company",
                        runtime_id,
                    )
                    provider = ""
                else:
                    model_source = "personal"
                    broker_reference = str(intent["broker_reference"])
                    default_model = str(intent.get("default_model") or "")
                    LOG.info(
                        "runtime %s: personal %s (%s) via broker ref %s",
                        runtime_id, provider, default_model or "default",
                        broker_reference[:8],
                    )

        spec = f"{runtime_id},{workspace_mode},{secret_file}"
        if model_source == "personal":
            spec += f",personal,{broker_reference},{provider},{default_model}"
        specs.append(spec)

    current_routes = load_routes(routes_file)
    new_routes: dict[str, dict[str, str]] = {}
    for spec in specs:
        parts = spec.split(",")
        runtime_id, workspace_mode = parts[0], parts[1]
        model_source = parts[3] if len(parts) > 3 else "company"
        route: dict[str, str] = {
            "model_source": model_source,
            "runtime_id": runtime_id,
            "workspace_mode": workspace_mode,
        }
        if model_source == "personal":
            route["broker_reference"] = parts[4]
            route["provider"] = parts[5]
            if len(parts) > 6 and parts[6]:
                route["default_model"] = parts[6]
        token = load_env_file(pathlib.Path(parts[2])).get("MODEL_GATEWAY_RUNTIME_TOKEN", "")
        new_routes[hashlib.sha256(token.encode()).hexdigest()] = route

    routes_dirty = new_routes != current_routes
    if dry_run:
        print("dry-run: routes_dirty=%s" % routes_dirty)
        for digest, route in sorted(new_routes.items()):
            print("dry-run: route %s -> %s" % (digest[:12], route))
        return 0

    if routes_dirty:
        write_routes(routes_script, routes_file, specs)
        LOG.info("routes file rewritten (%d routes)", len(new_routes))
    else:
        LOG.info("routes file unchanged")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--once", action="store_true", help="run one pass and exit (default)")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    return run_pass(dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
