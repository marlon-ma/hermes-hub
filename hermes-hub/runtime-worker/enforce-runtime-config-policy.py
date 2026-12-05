#!/usr/bin/env python3
"""Enforce the pilot runtime's fail-closed platform and logging policy."""

from __future__ import annotations

import sys
import os
from pathlib import Path

import yaml


EXTERNAL_PLATFORMS = (
    "discord",
    "google_chat",
    "imessage",
    "irc",
    "line",
    "matrix",
    "mattermost",
    "signal",
    "slack",
    "teams",
    "telegram",
    "wechat",
    "wecom",
    "whatsapp",
)


def main() -> None:
    config_path = Path(sys.argv[1])
    config = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}

    security = config.setdefault("security", {})
    security["redact_secrets"] = True

    delegation = config.setdefault("delegation", {})
    delegation["orchestrator_enabled"] = True
    # Default 2, matching runtime_config_baseline: this script used to default
    # to 3, so a runtime missing the key was "enforced" straight past the cap
    # its own provisioner had set.
    delegation["max_concurrent_children"] = min(
        3, max(1, int(delegation.get("max_concurrent_children", 2)))
    )
    delegation["max_spawn_depth"] = 1
    delegation["subagent_auto_approve"] = False

    platforms = config.setdefault("platforms", {})
    for platform in EXTERNAL_PLATFORMS:
        platform_config = platforms.setdefault(platform, {})
        platform_config["enabled"] = False
    platforms.setdefault("api_server", {})["enabled"] = True

    model_gateway_url = os.environ.get("HERMES_MODEL_GATEWAY_URL", "").strip()
    model_gateway_model = os.environ.get("HERMES_MODEL_GATEWAY_MODEL", "").strip()
    if model_gateway_url or model_gateway_model:
        if not model_gateway_url.startswith("http://model-gateway:"):
            raise RuntimeError("Model Gateway URL must use the private Compose service")
        if not model_gateway_model:
            raise RuntimeError("HERMES_MODEL_GATEWAY_MODEL is required")
        model = config.setdefault("model", {})
        if not isinstance(model, dict):
            model = {}
            config["model"] = model
        model["provider"] = "openai-api"
        model["base_url"] = model_gateway_url
        model["default"] = model_gateway_model
        model["api_mode"] = "codex_responses"
        model.pop("api_key", None)

    config_path.write_text(
        yaml.safe_dump(config, sort_keys=False, allow_unicode=True),
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
