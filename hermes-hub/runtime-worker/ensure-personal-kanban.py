#!/usr/bin/env python3
"""Install Saad-as-CEO dispatch into an already-provisioned Personal runtime.

New runtimes get all of this from provision-employee-runtimes.py. Volumes
provisioned before dispatch existed need three things without being
reprovisioned:

  * `kanban` in the profile's `toolsets` (opens kanban_create/list/link/unblock;
    the dispatcher that executes cards is already on by default in the image)
  * the `## Dispatch` contract appended to AGENTS.md
  * the chief-of-staff paragraph appended to SOUL.md

The contract text is imported from provision-employee-runtimes.py, so a
reconciled volume and a freshly provisioned one carry byte-identical guidance.

Idempotent: running it twice is a no-op. Mirrors ensure-personal-agent-builder.py.

    python3 ensure-personal-kanban.py /path/to/personal/config.yaml \
        [--agents-md /path/to/AGENTS.md] [--soul-md /path/to/SOUL.md]
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import pathlib
import tempfile

import yaml

_PROVISIONER = pathlib.Path(__file__).with_name("provision-employee-runtimes.py")
_SPEC = importlib.util.spec_from_file_location("hermes_provisioner_for_kanban", _PROVISIONER)
assert _SPEC and _SPEC.loader
_MODULE = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MODULE)

DISPATCH_AGENTS_SECTION: str = _MODULE.DISPATCH_AGENTS_SECTION
SOUL_DISPATCH_PARAGRAPH: str = _MODULE.SOUL_DISPATCH_PARAGRAPH

# The reconcile markers. A volume whose owner rewrote these sections in their
# own words keeps their version — presence of the marker is the contract, not
# the exact wording after it.
AGENTS_MARKER = "## Dispatch"
SOUL_MARKER = "chief of staff"


def ensure_kanban_toolset(config: dict) -> dict:
    toolsets = config.setdefault("toolsets", ["hermes-cli"])
    if not isinstance(toolsets, list):
        raise RuntimeError("The toolsets configuration must be a list")
    for name in ("hermes-cli", "kanban"):
        if name not in toolsets:
            toolsets.append(name)
    return config


def ensure_marked_section(
    path: pathlib.Path,
    marker: str,
    section: str,
    *,
    refresh: bool = False,
) -> bool:
    """Append `section` to the file unless `marker` is already present.

    Returns True when the file was changed. A missing file is left missing —
    profile documents are the provisioner's job; this script only amends ones
    that exist.

    With `refresh`, an existing section is rewritten to the current text
    instead of being left alone. That is opt-in because the default contract
    (see the marker comments above) is that an owner who rewrote the section in
    their own words keeps their version; a corrected contract — e.g. the
    2026-08-07 `origin_session_id` clause, without which a dispatched card
    never reports back — is the case that needs to overwrite it. The rewritten
    span runs from the marker's own line to the next `## ` heading or managed
    capability block, so
    everything the owner wrote elsewhere in the file survives.
    """
    if not path.is_file():
        return False
    content = path.read_text(encoding="utf-8")
    if marker in content and not refresh:
        return False
    if marker in content:
        lines = content.splitlines(keepends=True)
        start = next(i for i, line in enumerate(lines) if marker in line)
        end = next(
            (
                i
                for i in range(start + 1, len(lines))
                if lines[i].startswith("## ")
                or lines[i].startswith("<!-- hawala-agent-capabilities:start -->")
            ),
            len(lines),
        )
        tail = "".join(lines[end:])
        # Blank line before a following heading; nothing extra at end of file,
        # so a refresh of a freshly appended section is byte-identical to it.
        updated = (
            "".join(lines[:start])
            + section.rstrip("\n")
            + ("\n\n" if tail else "\n")
            + tail
        )
        if updated == content:
            return False
        atomic_write(path, updated)
        return True
    if content and not content.endswith("\n"):
        content += "\n"
    atomic_write(path, content + "\n" + section.rstrip("\n") + "\n")
    return True


def atomic_write(path: pathlib.Path, content: str) -> None:
    mode = path.stat().st_mode & 0o777
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=pathlib.Path)
    parser.add_argument("--agents-md", type=pathlib.Path, default=None)
    parser.add_argument("--soul-md", type=pathlib.Path, default=None)
    parser.add_argument(
        "--refresh-contract",
        action="store_true",
        help="Rewrite an existing ## Dispatch section to the current text "
             "(default: leave whatever is already there alone).",
    )
    args = parser.parse_args()
    config = yaml.safe_load(args.config.read_text(encoding="utf-8")) or {}
    if not isinstance(config, dict):
        raise RuntimeError("Existing runtime configuration is invalid")
    ensure_kanban_toolset(config)
    atomic_write(args.config, yaml.safe_dump(config, sort_keys=False))
    if args.agents_md:
        ensure_marked_section(
            args.agents_md, AGENTS_MARKER, DISPATCH_AGENTS_SECTION,
            refresh=args.refresh_contract,
        )
    if args.soul_md:
        # SOUL is voice, not contract: never rewritten, only ever added once.
        ensure_marked_section(args.soul_md, SOUL_MARKER, SOUL_DISPATCH_PARAGRAPH)


if __name__ == "__main__":
    main()
