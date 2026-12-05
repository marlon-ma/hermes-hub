#!/usr/bin/env python3
"""Install the company model credential without echoing it or using shell history."""

from __future__ import annotations

import getpass
import os
import pathlib
import re
import tempfile


MODEL_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


def main() -> int:
    runtime_root = pathlib.Path(os.environ.get("HERMES_RUNTIME_ROOT", "/home/hermes/runtimes"))
    secret_path = runtime_root / "secrets" / "model-gateway.env"
    api_key = getpass.getpass("Company OpenAI service-account API key (hidden): ").strip()
    model = input("Approved company model id: ").strip()
    if not api_key or "\n" in api_key or "\r" in api_key:
        raise RuntimeError("A non-empty single-line API key is required")
    if not MODEL_PATTERN.fullmatch(model):
        raise RuntimeError("The model id contains unsupported characters")

    content = "\n".join(
        (
            f"COMPANY_OPENAI_API_KEY={api_key}",
            "COMPANY_OPENAI_BASE_URL=https://api.openai.com/v1",
            f"COMPANY_DEFAULT_MODEL={model}",
            "MODEL_GATEWAY_ALLOWED_UPSTREAM_HOSTS=api.openai.com",
            "MODEL_GATEWAY_ROUTES_FILE=/run/secrets/model-gateway-routes.json",
            "MODEL_GATEWAY_REQUESTS_PER_MINUTE=120",
            "",
        )
    )
    secret_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(
        dir=secret_path.parent,
        prefix=f".{secret_path.name}-",
    )
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, secret_path)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise
    print(f"Installed company model credential at {secret_path} with mode 0600.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
