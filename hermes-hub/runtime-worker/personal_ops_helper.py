#!/usr/bin/env python3
"""In-container helper for personal persona and skills.

Runs inside a personal runtime container (staged into /opt/data/.hub by the
runtime worker via the docker-cp pattern) and speaks JSON: request on stdin,
one JSON object on stdout. It is the only thing that touches config.yaml and
SOUL.md, so every mutation lives next to its backup logic instead of being
scattered across docker-exec one-liners.

Invocation (from the host):

    docker exec -i --user 10000:10000 --env HERMES_HOME=/opt/data <container> \
        /opt/hermes/.venv/bin/python /opt/data/.hub/personal_ops_helper.py <op>

Ops: webhook_enable, soul_read, soul_write, skills_list, skill_toggle.

Fact this file encodes (verified against hermes-agent:1be70d6, read-only):
  - Skill enablement is config.yaml `skills.disabled` (hermes_cli/skills_config.py);
    inventory is directory-shaped: /opt/hermes/skills (builtin) and
    /opt/data/skills (local), category dirs holding skill dirs with SKILL.md.
  - SOUL.md is re-read on every message ("loaded fresh each message" per the
    vendored template), so soul_write needs no gateway restart.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import sys
import tempfile
from datetime import UTC, datetime

try:
    import yaml
except ImportError:  # pragma: no cover - the runtime venv always has PyYAML
    yaml = None

HERMES_HOME = pathlib.Path(os.environ.get("HERMES_HOME", "/opt/data"))
BUILTIN_SKILLS_DIR = pathlib.Path("/opt/hermes/skills")

SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
SOUL_MAX_CHARS = 65536
SOUL_BACKUPS_KEPT = 5
MAX_SKILLS = 1000


class HelperError(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def utc_stamp() -> str:
    return datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")


def atomic_write(path: pathlib.Path, content: str, mode: int) -> None:
    descriptor, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        os.fchmod(descriptor, mode)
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


def load_config(path: pathlib.Path) -> dict:
    if yaml is None:
        raise HelperError("yaml_unavailable")
    if not path.is_file() or path.is_symlink():
        raise HelperError("config_missing")
    loaded = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    if not isinstance(loaded, dict):
        raise HelperError("config_invalid")
    return loaded


def write_config(path: pathlib.Path, config: dict, *, backup_tag: str) -> None:
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    if path.exists():
        backup = path.with_name(f"{path.name}.pre-{backup_tag}-{utc_stamp()}")
        atomic_write(backup, path.read_text(encoding="utf-8"), mode)
        prune_backups(path.parent, f"{path.name}.pre-{backup_tag}-", SOUL_BACKUPS_KEPT)
    rendered = yaml.safe_dump(config, sort_keys=False, allow_unicode=True)
    atomic_write(path, rendered, mode)


def prune_backups(directory: pathlib.Path, prefix: str, kept: int) -> None:
    backups = sorted(entry for entry in directory.iterdir() if entry.name.startswith(prefix))
    for stale in backups[:-kept] if len(backups) > kept else []:
        try:
            stale.unlink()
        except OSError:
            pass


# --- ops -------------------------------------------------------------------


def op_webhook_enable(_request: dict) -> dict:
    config_path = HERMES_HOME / "config.yaml"
    config = load_config(config_path)
    platforms = config.get("platforms")
    if not isinstance(platforms, dict):
        platforms = {}
    section = platforms.get("webhook")
    if not isinstance(section, dict):
        section = {}
    already = bool(section.get("enabled"))
    section["enabled"] = True
    platforms["webhook"] = section
    config["platforms"] = platforms
    if not already:
        write_config(config_path, config, backup_tag="platforms")
    return {"ok": True, "platform": "webhook", "enabled": True, "changed": not already}


def op_soul_read(_request: dict) -> dict:
    path = HERMES_HOME / "SOUL.md"
    if not path.is_file():
        return {"ok": True, "content": "", "updated_at": None}
    content = path.read_text(encoding="utf-8")[:SOUL_MAX_CHARS]
    updated = datetime.fromtimestamp(path.stat().st_mtime, UTC).isoformat()
    return {"ok": True, "content": content, "updated_at": updated}


def op_soul_write(request: dict) -> dict:
    content = request.get("content")
    if not isinstance(content, str) or not content.strip():
        raise HelperError("soul_content_empty")
    if len(content) > SOUL_MAX_CHARS:
        raise HelperError("soul_content_too_large")
    path = HERMES_HOME / "SOUL.md"
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    if path.exists():
        backup = path.with_name(f"SOUL.md.bak-{utc_stamp()}")
        atomic_write(backup, path.read_text(encoding="utf-8"), mode)
        prune_backups(path.parent, "SOUL.md.bak-", SOUL_BACKUPS_KEPT)
    if not content.endswith("\n"):
        content += "\n"
    atomic_write(path, content, mode)
    return {"ok": True, "bytes": len(content.encode("utf-8"))}


def _skill_description(skill_md: pathlib.Path) -> tuple[str | None, str | None]:
    """Best-effort (description, frontmatter name) from a SKILL.md."""
    try:
        text = skill_md.read_text(encoding="utf-8", errors="replace")[:20000]
    except OSError:
        return None, None
    description = None
    name = None
    lines = text.splitlines()
    if lines and lines[0].strip() == "---":
        for line in lines[1:60]:
            if line.strip() == "---":
                break
            if description is None and re.match(r"^description\s*:", line):
                description = line.split(":", 1)[1].strip().strip("\"'")[:400] or None
            if name is None and re.match(r"^name\s*:", line):
                name = line.split(":", 1)[1].strip().strip("\"'")[:128] or None
    if description is None:
        for line in lines:
            stripped = line.strip()
            if stripped and not stripped.startswith(("#", "---", "<!--")):
                description = stripped[:400]
                break
    return description, name


def _walk_skill_dirs(root: pathlib.Path, source: str) -> list[dict]:
    """Skill dirs are either <root>/<category>/<name>/SKILL.md or <root>/<name>/SKILL.md."""
    found: list[dict] = []
    if not root.is_dir():
        return found
    for first in sorted(root.iterdir()):
        if not first.is_dir() or first.name.startswith("."):
            continue
        direct = first / "SKILL.md"
        if direct.is_file():
            description, front_name = _skill_description(direct)
            found.append({
                "name": front_name or first.name,
                "description": description,
                "category": None,
                "source": source,
            })
            continue
        for second in sorted(first.iterdir()):
            if not second.is_dir() or second.name.startswith("."):
                continue
            nested = second / "SKILL.md"
            if not nested.is_file():
                continue
            description, front_name = _skill_description(nested)
            found.append({
                "name": front_name or second.name,
                "description": description,
                "category": first.name[:64],
                "source": source,
            })
    return found


def op_skills_list(_request: dict) -> dict:
    config = {}
    try:
        config = load_config(HERMES_HOME / "config.yaml")
    except HelperError:
        pass
    skills_section = config.get("skills") if isinstance(config.get("skills"), dict) else {}
    disabled_raw = skills_section.get("disabled")
    if isinstance(disabled_raw, str):
        disabled = {disabled_raw}
    elif isinstance(disabled_raw, list):
        disabled = {str(item) for item in disabled_raw}
    else:
        disabled = set()

    merged: dict[str, dict] = {}
    # Local wins over builtin on a name collision: an owner-modified copy in
    # /opt/data is what the agent actually loads.
    for entry in _walk_skill_dirs(BUILTIN_SKILLS_DIR, "builtin") + _walk_skill_dirs(
        HERMES_HOME / "skills", "local"
    ):
        name = entry["name"]
        if not SKILL_NAME_RE.fullmatch(name):
            continue
        merged[name] = entry
        if len(merged) >= MAX_SKILLS:
            break
    skills = []
    for name in sorted(merged):
        entry = merged[name]
        entry["enabled"] = name not in disabled
        skills.append(entry)
    return {"ok": True, "skills": skills}


def op_skill_toggle(request: dict) -> dict:
    name = request.get("name")
    enabled = request.get("enabled")
    if not isinstance(name, str) or not SKILL_NAME_RE.fullmatch(name):
        raise HelperError("invalid_skill_name")
    if not isinstance(enabled, bool):
        raise HelperError("invalid_enabled_flag")
    config_path = HERMES_HOME / "config.yaml"
    config = load_config(config_path)
    skills_section = config.get("skills")
    if not isinstance(skills_section, dict):
        skills_section = {}
    disabled_raw = skills_section.get("disabled")
    if isinstance(disabled_raw, str):
        disabled = [disabled_raw]
    elif isinstance(disabled_raw, list):
        disabled = [str(item) for item in disabled_raw]
    else:
        disabled = []
    changed = False
    if enabled and name in disabled:
        disabled = [item for item in disabled if item != name]
        changed = True
    elif not enabled and name not in disabled:
        disabled.append(name)
        changed = True
    if changed:
        skills_section["disabled"] = sorted(disabled)
        config["skills"] = skills_section
        write_config(config_path, config, backup_tag="skills")
    return {"ok": True, "name": name, "enabled": enabled, "changed": changed}


OPS = {
    "webhook_enable": op_webhook_enable,
    "soul_read": op_soul_read,
    "soul_write": op_soul_write,
    "skills_list": op_skills_list,
    "skill_toggle": op_skill_toggle,
}


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in OPS:
        print(json.dumps({"ok": False, "error": "unknown_operation"}))
        return 2
    raw = sys.stdin.read() if not sys.stdin.isatty() else ""
    request: dict = {}
    if raw.strip():
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            print(json.dumps({"ok": False, "error": "invalid_json"}))
            return 2
        if not isinstance(parsed, dict):
            print(json.dumps({"ok": False, "error": "invalid_request"}))
            return 2
        request = parsed
    try:
        result = OPS[sys.argv[1]](request)
    except HelperError as error:
        print(json.dumps({"ok": False, "error": error.code}))
        return 1
    except Exception as error:  # noqa: BLE001 - surface as JSON for the host side
        print(json.dumps({"ok": False, "error": f"helper_failed:{type(error).__name__}"}))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
