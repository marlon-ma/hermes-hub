#!/usr/bin/env python3
"""Provision opaque per-runtime Model Gateway tokens and a hashed route file."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import secrets
import tempfile


def write_atomic(path: pathlib.Path, content: str) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        os.fchmod(descriptor, 0o600)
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


def upsert_runtime_env(path: pathlib.Path) -> str:
    values: dict[str, str] = {}
    order: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        if name not in values:
            order.append(name)
        values[name] = value
    token = values.get("MODEL_GATEWAY_RUNTIME_TOKEN") or secrets.token_urlsafe(48)
    updates = {
        "MODEL_GATEWAY_RUNTIME_TOKEN": token,
        "OPENAI_API_KEY": token,
        "OPENAI_BASE_URL": "http://model-gateway:8787/v1",
    }
    for name, value in updates.items():
        if name not in values:
            order.append(name)
        values[name] = value
    write_atomic(path, "".join(f"{name}={values[name]}\n" for name in order))
    return token


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    parser.add_argument(
        "--runtime",
        action="append",
        required=True,
        metavar="RUNTIME_ID,WORKSPACE_MODE,ENV_FILE[,MODEL_SOURCE[,BROKER_REFERENCE[,PROVIDER]]]",
        help=(
            "MODEL_SOURCE defaults to 'company'. For 'personal' (the runtime's "
            "active workspace_model_preferences row selects a BYO key), pass the "
            "connection's broker reference and provider so the gateway can "
            "resolve the credential per request."
        ),
    )
    args = parser.parse_args()
    routes: dict[str, dict[str, str]] = {}
    for raw in args.runtime:
        parts = raw.split(",", 5)
        if len(parts) < 3:
            raise RuntimeError(f"Invalid --runtime spec: {raw}")
        runtime_id, workspace_mode, env_path = parts[0], parts[1], parts[2]
        model_source = parts[3].strip() if len(parts) > 3 and parts[3].strip() else "company"
        if workspace_mode not in {"company", "personal"}:
            raise RuntimeError(f"Invalid workspace mode: {workspace_mode}")
        if model_source not in {"company", "personal"}:
            raise RuntimeError(f"Invalid model source: {model_source}")
        # BYOK is a personal-workspace concept: a shared company runtime must
        # never bill one person's key.
        if model_source == "personal" and workspace_mode != "personal":
            raise RuntimeError(
                f"model_source=personal is only valid for a personal workspace: {runtime_id}"
            )
        token = upsert_runtime_env(pathlib.Path(env_path))
        route: dict[str, str] = {
            "model_source": model_source,
            "runtime_id": runtime_id,
            "workspace_mode": workspace_mode,
        }
        if model_source == "personal":
            broker_reference = parts[4].strip() if len(parts) > 4 else ""
            if not broker_reference:
                raise RuntimeError(
                    f"model_source=personal requires a broker reference: {runtime_id}"
                )
            route["broker_reference"] = broker_reference
            if len(parts) > 5 and parts[5].strip():
                route["provider"] = parts[5].strip()
        routes[hashlib.sha256(token.encode()).hexdigest()] = route
    write_atomic(
        pathlib.Path(args.output),
        json.dumps({"token_hashes": routes}, separators=(",", ":"), sort_keys=True) + "\n",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
