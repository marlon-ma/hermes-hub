#!/usr/bin/env python3
"""Converge Agent Reach's shared skill and per-profile Hermes bindings.

The skill package is shared read-only at
``/opt/data/shared-skills/agent-reach``.  Every profile that should use it gets
two non-secret config bindings:

* ``skills.external_dirs`` contains that exact in-container path;
* the anonymous, read-only Exa MCP endpoint is enabled.

Hermes's native ``web_search`` / ``web_extract`` toolsets are deliberately
left untouched.  In particular this helper never sets ``web.search_backend``:
the native web tools remain the fallback when Agent Reach's preferred route is
unavailable.

Modes are explicit and mutually exclusive:

* ``--dry-run`` reports drift and exits 0 without writing;
* ``--check`` exits 3 when drift exists, 0 when converged;
* ``--write`` repairs drift atomically where possible.

Root/reconcile installs pass ``--skill-source`` so the complete reviewed skill
tree can be staged and replaced.  Agent Builder calls omit it after creating a
child profile; that path first verifies the already-installed shared skill and
converges the child's broad general capability baseline and standing instructions.
Reconciliation applies the same versioned policy to existing profiles. Explicit
``--toolset`` values extend the baseline; they never narrow it. No command here
installs packages or copies credentials, cookies, memories, or other secrets.
"""

from __future__ import annotations

import argparse
import copy
import contextlib
import io
import hashlib
import json
import os
import pathlib
import re
import shutil
import stat
import sys
import tempfile
import uuid
from dataclasses import dataclass
from typing import Sequence, TextIO

import yaml


SHARED_SKILL_CONFIG_PATH = "/opt/data/shared-skills/agent-reach"
SHARED_SKILL_RELATIVE_PATH = pathlib.Path("shared-skills/agent-reach")
# Role specialisation must not remove the general tools needed to finish work.
# The browser is exposed by the owner-scoped Hub broker, not native browser
# backends which bypass that session's domain/action policy.
CAPABILITY_POLICY_VERSION = 1
DEFAULT_AGENT_TOOLSETS = (
    "skills", "web", "file", "terminal", "code_execution", "vision",
    "cronjob", "todo", "memory", "session_search", "delegation", "clarify",
    "kanban", "image_gen", "tts",
)
SHARED_PROCEDURE_PATHS = (
    "/opt/data/skills/productivity/apps",
    "/opt/data/skills/hawala/browser",
)
APP_BROKER_TEMPLATE = {
    "url": "http://personal-tool-gateway:8788/mcp", "enabled": True,
    "connect_timeout": 30.0, "timeout": 90,
    "headers": {"Authorization": "Bearer ${HERMES_TOOL_GATEWAY_TOKEN}"},
}
CAPABILITY_START = "<!-- hawala-agent-capabilities:start -->"
CAPABILITY_END = "<!-- hawala-agent-capabilities:end -->"
CAPABILITY_INSTRUCTIONS = """## General capabilities (policy v1)

You are a capable general executor with a specialist responsibility. Use your
available research, files, terminal, code execution, vision, memory, planning,
scheduling and task tools to finish authorized work, including verification.
Load relevant skills on demand. Do not claim a tool is missing before checking
its actual schema and the installed procedure. Do not downgrade your model or
narrow your capabilities merely because your role has a specialist title.

Connected apps: load `connected-app-tools`; use the approved app broker or its
installed CLI, select the intended connected account explicitly, and verify it
with a read-only operation. Browser: load `hawala-browser` and use owner-scoped
Hub browser tools; retain their session, domain and action policies. Never
substitute an unrestricted browser backend when the broker denies access.

Capability availability is not action authorization. Honor existing user
instructions, account scopes, private output destinations and explicit approval
policies. Existing authorization persists; do not ask for it again. Do not
copy another profile's credentials or private memory. Image generation and
speech require configured providers; report unavailable dependencies honestly.
Native code execution may require approval in single-query, cron or unattended
sessions even when its schema is present. Honor that execution guard; do not
turn off approvals or reroute a refused action to bypass it.

Own the result end to end. Use one accountable executor by default; delegate
only concrete independent work that benefits the task. A task is running only
when there is execution evidence. A config write is not a verified capability;
a schema check is not account verification; neither proves the requested work
succeeded. Inspect actual output against acceptance criteria before completion.
Resolve authorized local prerequisites yourself and verify the fix before resuming.
Tool/configuration/provider defects are system capability blocks, not requests for
user input. Use `capability` for these and `transient` for temporary failures;
include the failed check and the concrete condition needed to resume. Reserve
`needs_input` for a specific unanswered question or an approval only the user can
provide; ask that question explicitly. Never ask the user to click Unblock for a
system defect. The guardian can resume capability blocks after a verified change,
with durable bounded retry receipts. An unchanged failure stays system-owned;
do not loop, bypass an authorization denial, or claim progress without evidence.
Report the cause honestly and inspect actual output before marking completion.
"""

EXA_MCP = {
    "url": "https://mcp.exa.ai/mcp",
    "enabled": True,
    "connect_timeout": 30.0,
}
LEGACY_AGENT_REACH_SKILL = "agent-reach"
PROFILE_SLUG = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TOOLSET_NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
SKILL_NAME = re.compile(r"(?m)^name:\s*[\"']?([^\n\"']+)")

EXIT_ERROR = 2
EXIT_DRIFT = 3
DIRECTORY_MODE = 0o555
FILE_MODE = 0o444
NEW_CONFIG_MODE = 0o600


class EnsureAgentReachError(ValueError):
    """An unsafe or malformed input that this helper must not mutate."""


@dataclass(frozen=True)
class TreeEntry:
    kind: str
    digest: str | None
    mode: int


@dataclass(frozen=True)
class ConfigPlan:
    path: pathlib.Path
    rendered: str
    mode: int
    uid: int
    gid: int
    changes: tuple[str, ...]


def _lstat(path: pathlib.Path, label: str) -> os.stat_result:
    try:
        return path.lstat()
    except FileNotFoundError as error:
        raise EnsureAgentReachError(f"{label} does not exist: {path}") from error


def _require_plain_directory(path: pathlib.Path, label: str) -> None:
    metadata = _lstat(path, label)
    if stat.S_ISLNK(metadata.st_mode):
        raise EnsureAgentReachError(f"refusing symlink for {label}: {path}")
    if not stat.S_ISDIR(metadata.st_mode):
        raise EnsureAgentReachError(f"{label} is not a regular directory: {path}")


def _open_regular_readonly(path: pathlib.Path, label: str):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        descriptor = os.open(path, flags)
    except OSError as error:
        raise EnsureAgentReachError(f"cannot safely read {label}: {path}: {error}") from error
    metadata = os.fstat(descriptor)
    if not stat.S_ISREG(metadata.st_mode):
        os.close(descriptor)
        raise EnsureAgentReachError(f"{label} is not a regular file: {path}")
    return os.fdopen(descriptor, "rb")


def _file_digest(path: pathlib.Path, label: str) -> str:
    digest = hashlib.sha256()
    with _open_regular_readonly(path, label) as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def scan_skill_tree(root: pathlib.Path, label: str = "skill tree") -> dict[str, TreeEntry]:
    """Return a deterministic manifest, rejecting every link/special file."""
    _require_plain_directory(root, label)
    root_metadata = root.lstat()
    entries: dict[str, TreeEntry] = {
        ".": TreeEntry("directory", None, stat.S_IMODE(root_metadata.st_mode)),
    }

    def walk(directory: pathlib.Path, relative: pathlib.Path) -> None:
        try:
            with os.scandir(directory) as iterator:
                children = sorted(iterator, key=lambda item: item.name)
        except OSError as error:
            raise EnsureAgentReachError(f"cannot scan {label}: {directory}: {error}") from error
        for child in children:
            child_relative = relative / child.name
            key = child_relative.as_posix()
            try:
                metadata = child.stat(follow_symlinks=False)
            except OSError as error:
                raise EnsureAgentReachError(
                    f"cannot inspect {label} entry: {child.path}: {error}"
                ) from error
            if stat.S_ISLNK(metadata.st_mode):
                raise EnsureAgentReachError(f"refusing symlink in {label}: {child.path}")
            if stat.S_ISDIR(metadata.st_mode):
                entries[key] = TreeEntry(
                    "directory", None, stat.S_IMODE(metadata.st_mode)
                )
                walk(pathlib.Path(child.path), child_relative)
                continue
            if stat.S_ISREG(metadata.st_mode):
                child_path = pathlib.Path(child.path)
                entries[key] = TreeEntry(
                    "file",
                    _file_digest(child_path, f"{label} entry"),
                    stat.S_IMODE(metadata.st_mode),
                )
                continue
            raise EnsureAgentReachError(
                f"refusing irregular file in {label}: {child.path}"
            )

    walk(root, pathlib.Path())
    skill = entries.get("SKILL.md")
    if skill is None or skill.kind != "file":
        raise EnsureAgentReachError(f"{label} has no regular root SKILL.md: {root}")
    return entries


def skill_tree_drift(
    source_manifest: dict[str, TreeEntry],
    installed_manifest: dict[str, TreeEntry] | None,
) -> list[str]:
    """Compare content/shape to source and modes to the runtime contract."""
    if installed_manifest is None:
        return ["shared skill is missing"]
    drift: list[str] = []
    all_paths = sorted(set(source_manifest) | set(installed_manifest))
    for relative in all_paths:
        wanted = source_manifest.get(relative)
        actual = installed_manifest.get(relative)
        if wanted is None:
            drift.append(f"shared skill has unexpected entry: {relative}")
            continue
        if actual is None:
            drift.append(f"shared skill is missing entry: {relative}")
            continue
        if wanted.kind != actual.kind:
            drift.append(f"shared skill entry has wrong type: {relative}")
            continue
        if wanted.kind == "file" and wanted.digest != actual.digest:
            drift.append(f"shared skill file content drifted: {relative}")
        expected_mode = DIRECTORY_MODE if wanted.kind == "directory" else FILE_MODE
        if actual.mode != expected_mode:
            drift.append(
                f"shared skill mode drifted: {relative} "
                f"({actual.mode:04o} != {expected_mode:04o})"
            )
    return drift


def installed_skill_drift(installed_manifest: dict[str, TreeEntry] | None) -> list[str]:
    """Validate an installed tree when no authoritative source was supplied."""
    if installed_manifest is None:
        return ["shared skill is missing"]
    drift: list[str] = []
    for relative, entry in sorted(installed_manifest.items()):
        expected_mode = DIRECTORY_MODE if entry.kind == "directory" else FILE_MODE
        if entry.mode != expected_mode:
            drift.append(
                f"shared skill mode drifted: {relative} "
                f"({entry.mode:04o} != {expected_mode:04o})"
            )
    return drift


def _remove_tree(path: pathlib.Path) -> None:
    """Remove one exact helper-owned tree, making read-only entries removable."""
    if not os.path.lexists(path):
        return
    if path.is_symlink() or not path.is_dir():
        path.unlink()
        return
    for directory, subdirectories, files in os.walk(path):
        os.chmod(directory, 0o700)
        for name in subdirectories:
            candidate = pathlib.Path(directory) / name
            if not candidate.is_symlink():
                os.chmod(candidate, 0o700)
        for name in files:
            candidate = pathlib.Path(directory) / name
            if not candidate.is_symlink():
                os.chmod(candidate, 0o600)
    shutil.rmtree(path)


def _fsync_directory(path: pathlib.Path) -> None:
    try:
        descriptor = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(descriptor)
    except OSError:
        pass
    finally:
        os.close(descriptor)


def install_skill_tree(
    source: pathlib.Path,
    source_manifest: dict[str, TreeEntry],
    target: pathlib.Path,
) -> None:
    """Stage a complete immutable package, then transactionally replace it."""
    parent = target.parent
    if os.path.lexists(parent):
        _require_plain_directory(parent, "shared skills directory")
    else:
        parent.mkdir(mode=0o755)
    if os.path.lexists(target):
        # Never rename or remove a tree that became unsafe after preflight.
        scan_skill_tree(target, "installed shared skill")

    holder = pathlib.Path(tempfile.mkdtemp(prefix=".agent-reach-stage-", dir=parent))
    staged = holder / target.name
    backup = parent / f".agent-reach-previous-{uuid.uuid4().hex}"
    old_moved = False
    new_placed = False
    committed = False
    old_root_mode: int | None = None
    try:
        staged.mkdir(mode=0o700)
        directories = [
            pathlib.Path(relative)
            for relative, entry in source_manifest.items()
            if relative != "." and entry.kind == "directory"
        ]
        for relative in sorted(directories, key=lambda value: (len(value.parts), value.as_posix())):
            (staged / relative).mkdir(mode=0o700)

        files = [
            pathlib.Path(relative)
            for relative, entry in source_manifest.items()
            if entry.kind == "file"
        ]
        for relative in sorted(files, key=lambda value: value.as_posix()):
            source_file = source / relative
            destination = staged / relative
            digest = hashlib.sha256()
            with _open_regular_readonly(source_file, "skill source entry") as source_handle:
                descriptor = os.open(
                    destination,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL,
                    0o600,
                )
                with os.fdopen(descriptor, "wb") as destination_handle:
                    for chunk in iter(lambda: source_handle.read(1024 * 1024), b""):
                        destination_handle.write(chunk)
                        digest.update(chunk)
                    destination_handle.flush()
                    os.fsync(destination_handle.fileno())
            expected = source_manifest[relative.as_posix()].digest
            if digest.hexdigest() != expected:
                raise EnsureAgentReachError(
                    f"skill source changed while copying: {source_file}"
                )
            os.chmod(destination, FILE_MODE)

        for relative in sorted(
            directories, key=lambda value: (len(value.parts), value.as_posix()), reverse=True
        ):
            os.chmod(staged / relative, DIRECTORY_MODE)
        if scan_skill_tree(source, "skill source") != source_manifest:
            raise EnsureAgentReachError("skill source changed while staging")
        # Keep the package root writable until after the rename.  macOS
        # requires write permission on a moved directory itself (not only its
        # parents); nested entries are already immutable and no partial tree is
        # ever exposed.
        os.chmod(staged, 0o700)

        if os.path.lexists(target):
            old_root_mode = stat.S_IMODE(target.lstat().st_mode)
            os.chmod(target, 0o700)
            try:
                os.rename(target, backup)
            except BaseException:
                os.chmod(target, old_root_mode)
                raise
            old_moved = True
        try:
            os.rename(staged, target)
            new_placed = True
            os.chmod(target, DIRECTORY_MODE)
            committed = True
            _fsync_directory(parent)
        except BaseException:
            if new_placed and os.path.lexists(target):
                _remove_tree(target)
                new_placed = False
            if old_moved and not os.path.lexists(target):
                os.rename(backup, target)
                os.chmod(target, old_root_mode or DIRECTORY_MODE)
                old_moved = False
            raise
        if old_moved:
            _remove_tree(backup)
            old_moved = False
    finally:
        if old_moved and not committed and not os.path.lexists(target):
            os.rename(backup, target)
            os.chmod(target, old_root_mode or DIRECTORY_MODE)
        if os.path.lexists(holder):
            _remove_tree(holder)


def normalize_toolsets(values: Sequence[str]) -> list[str]:
    """Validate repeatable CLI values and de-duplicate them in input order."""
    normalized: list[str] = []
    seen: set[str] = set()
    for value in values:
        if not isinstance(value, str) or not TOOLSET_NAME.fullmatch(value):
            raise EnsureAgentReachError(f"invalid toolset name: {value!r}")
        if value not in seen:
            seen.add(value)
            normalized.append(value)
    return normalized


def merge_agent_reach(
    config: dict,
    *,
    cli_toolsets: Sequence[str] = (),
    full_capabilities: bool = False,
    app_broker: bool = False,
) -> tuple[dict, list[str]]:
    """Return a non-mutating, minimal merge and its changed dotted keys."""
    if not isinstance(config, dict):
        raise EnsureAgentReachError("runtime config must be a YAML mapping")
    merged = copy.deepcopy(config)
    changes: list[str] = []

    skills = merged.get("skills")
    if skills is None:
        skills = {}
        merged["skills"] = skills
    if not isinstance(skills, dict):
        raise EnsureAgentReachError("skills configuration must be a mapping")
    raw_external = skills.get("external_dirs")
    if raw_external is None:
        external: list[object] = []
    elif isinstance(raw_external, str):
        external = [raw_external]
    elif isinstance(raw_external, list):
        external = list(raw_external)
    else:
        raise EnsureAgentReachError("skills.external_dirs must be a string or list")
    desired_seen = False
    normalized_external: list[object] = []
    for entry in external:
        if entry == SHARED_SKILL_CONFIG_PATH:
            if desired_seen:
                continue
            desired_seen = True
        normalized_external.append(entry)
    if not desired_seen:
        normalized_external.append(SHARED_SKILL_CONFIG_PATH)
    if full_capabilities:
        for procedure in SHARED_PROCEDURE_PATHS:
            if procedure not in normalized_external:
                normalized_external.append(procedure)
    if raw_external != normalized_external:
        skills["external_dirs"] = normalized_external
        changes.append("skills.external_dirs")

    # Older Hawala volumes can contain the upstream active skill under the
    # name `agent-reach`. Its runtime-install/cookie guidance conflicts with
    # the reviewed Hermes adaptation. Preserve the package for audit/history,
    # but deterministically hide that legacy name in every profile so only
    # `hawala-agent-reach` is routable.
    raw_disabled = skills.get("disabled")
    if raw_disabled is None:
        disabled: list[object] = []
    elif isinstance(raw_disabled, str):
        disabled = [raw_disabled]
    elif isinstance(raw_disabled, list):
        disabled = list(raw_disabled)
    else:
        raise EnsureAgentReachError("skills.disabled must be a string or list")
    normalized_disabled: list[str] = []
    seen_disabled: set[str] = set()
    for entry in disabled:
        if not isinstance(entry, str) or not entry.strip():
            raise EnsureAgentReachError("skills.disabled must contain non-empty strings")
        value = entry.strip()
        if value not in seen_disabled:
            seen_disabled.add(value)
            normalized_disabled.append(value)
    if LEGACY_AGENT_REACH_SKILL not in seen_disabled:
        normalized_disabled.append(LEGACY_AGENT_REACH_SKILL)
    if raw_disabled != normalized_disabled:
        skills["disabled"] = normalized_disabled
        changes.append("skills.disabled")

    servers = merged.get("mcp_servers")
    if servers is None:
        servers = {}
        merged["mcp_servers"] = servers
    if not isinstance(servers, dict):
        raise EnsureAgentReachError("mcp_servers configuration must be a mapping")
    if app_broker and "apps" not in servers:
        # Only the canonical broker template is added. No owner credentials,
        # account IDs or browser context tokens are copied from another profile.
        servers["apps"] = copy.deepcopy(APP_BROKER_TEMPLATE)
        changes.append("mcp_servers.apps")
    exa = servers.get("exa")
    if exa is None:
        exa = {}
        servers["exa"] = exa
    if not isinstance(exa, dict):
        raise EnsureAgentReachError("mcp_servers.exa configuration must be a mapping")
    for key, value in EXA_MCP.items():
        if exa.get(key) != value:
            exa[key] = value
            changes.append(f"mcp_servers.exa.{key}")

    requested_toolsets = normalize_toolsets(cli_toolsets)
    if requested_toolsets:
        # A partial CLI entry overrides the top-level declaration in Hermes.
        # Reconciliation used to install just ['skills'], silently removing
        # cron/file/terminal from dispatched workers. Carry existing explicit
        # declarations into the surface the dispatcher actually resolves.
        declared = merged.get("toolsets", [])
        if isinstance(declared, str):
            try:
                declared = json.loads(declared) if declared.lstrip().startswith("[") else [declared]
            except ValueError as error:
                raise EnsureAgentReachError("toolsets contains malformed JSON") from error
        if not isinstance(declared, list):
            raise EnsureAgentReachError("toolsets must be a list of toolset names")
        declared = normalize_toolsets(declared)
        if full_capabilities:
            # Native Kanban checks top-level toolsets, while CLI dispatch reads
            # platform_toolsets.cli. Keep both declarations complete; preserve
            # explicit policies on other platforms.
            declared = normalize_toolsets([*declared, *DEFAULT_AGENT_TOOLSETS])
        if (full_capabilities or "toolsets" in merged) and merged.get("toolsets") != declared:
            merged["toolsets"] = declared
            changes.append("toolsets")
        requested_toolsets = normalize_toolsets([*declared, *requested_toolsets])
        platform_toolsets = merged.get("platform_toolsets")
        if platform_toolsets is None:
            platform_toolsets = {}
            merged["platform_toolsets"] = platform_toolsets
        if not isinstance(platform_toolsets, dict):
            raise EnsureAgentReachError("platform_toolsets configuration must be a mapping")
        raw_cli = platform_toolsets.get("cli")
        if raw_cli is None:
            existing_cli: list[object] = []
        elif isinstance(raw_cli, list):
            existing_cli = list(raw_cli)
        else:
            raise EnsureAgentReachError("platform_toolsets.cli must be a list")
        merged_cli: list[str] = []
        seen_cli: set[str] = set()
        for value in existing_cli:
            if not isinstance(value, str) or not TOOLSET_NAME.fullmatch(value):
                raise EnsureAgentReachError(
                    f"platform_toolsets.cli contains an invalid toolset: {value!r}"
                )
            if value not in seen_cli:
                seen_cli.add(value)
                merged_cli.append(value)
        for value in requested_toolsets:
            if value not in seen_cli:
                seen_cli.add(value)
                merged_cli.append(value)
        if raw_cli != merged_cli:
            platform_toolsets["cli"] = merged_cli
            changes.append("platform_toolsets.cli")

    return merged, changes


def _atomic_write(
    path: pathlib.Path,
    content: str,
    mode: int,
    uid: int,
    gid: int,
) -> None:
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}-", dir=path.parent)
    try:
        os.fchown(descriptor, uid, gid)
        # chown can clear set-id bits on Unix, so restore the exact mode after
        # ownership rather than before it.
        os.fchmod(descriptor, mode)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        _fsync_directory(path.parent)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def _config_plan(
    home: pathlib.Path,
    *,
    cli_toolsets: Sequence[str] = (),
    full_capabilities: bool = False,
    app_broker: bool = False,
) -> ConfigPlan:
    _require_plain_directory(home, "runtime profile directory")
    path = home / "config.yaml"
    if os.path.lexists(path):
        metadata = path.lstat()
        if stat.S_ISLNK(metadata.st_mode) or not stat.S_ISREG(metadata.st_mode):
            raise EnsureAgentReachError(f"config is not a regular file: {path}")
        original = path.read_text(encoding="utf-8")
        loaded = yaml.safe_load(original) or {}
        if not isinstance(loaded, dict):
            raise EnsureAgentReachError(f"config does not contain a YAML mapping: {path}")
        mode = stat.S_IMODE(metadata.st_mode)
        uid = metadata.st_uid
        gid = metadata.st_gid
    else:
        loaded = {}
        mode = NEW_CONFIG_MODE
        # A host reconciler may run as root for a runtime-owned profile.
        # New owner-only configs must remain readable by that profile.
        metadata = home.stat()
        uid = metadata.st_uid
        gid = metadata.st_gid
    merged, changes = merge_agent_reach(loaded, cli_toolsets=cli_toolsets, full_capabilities=full_capabilities, app_broker=app_broker)
    rendered = yaml.safe_dump(merged, sort_keys=False, allow_unicode=True)
    return ConfigPlan(path, rendered, mode, uid, gid, tuple(changes))


def _has_runtime_app_broker(runtime_root: pathlib.Path) -> bool:
    config_path = runtime_root / "config.yaml"
    if not os.path.lexists(config_path):
        return False
    with _open_regular_readonly(config_path, "runtime config") as handle:
        config = yaml.safe_load(handle) or {}
    servers = config.get("mcp_servers", {}) if isinstance(config, dict) else {}
    apps = servers.get("apps") if isinstance(servers, dict) else None
    return (isinstance(apps, dict) and apps.get("enabled") is True
            and apps.get("url") == APP_BROKER_TEMPLATE["url"]
            and apps.get("headers") == APP_BROKER_TEMPLATE["headers"])


def _instructions_plan(home: pathlib.Path) -> ConfigPlan:
    path = home / "AGENTS.md"
    metadata = home.stat()
    mode, uid, gid = NEW_CONFIG_MODE, metadata.st_uid, metadata.st_gid
    original = ""
    if os.path.lexists(path):
        with _open_regular_readonly(path, "profile instructions") as handle:
            metadata = os.fstat(handle.fileno())
            original = handle.read().decode("utf-8")
        mode, uid, gid = stat.S_IMODE(metadata.st_mode), metadata.st_uid, metadata.st_gid
    block = CAPABILITY_START + "\n" + CAPABILITY_INSTRUCTIONS + CAPABILITY_END
    if CAPABILITY_START in original or CAPABILITY_END in original:
        if (original.count(CAPABILITY_START) != 1 or original.count(CAPABILITY_END) != 1
                or original.index(CAPABILITY_START) > original.index(CAPABILITY_END)):
            raise EnsureAgentReachError(f"malformed managed capability instructions: {path}")
        start, end = original.index(CAPABILITY_START), original.index(CAPABILITY_END) + len(CAPABILITY_END)
        rendered = original[:start] + block + original[end:]
    else:
        rendered = original + ("\n\n" if original else "") + block + "\n"
    return ConfigPlan(path, rendered, mode, uid, gid,
                      ("capability instructions",) if original != rendered else ())


def _validate_profile_slug(slug: str) -> str:
    if slug == "default" or not PROFILE_SLUG.fullmatch(slug):
        raise EnsureAgentReachError(f"invalid child profile slug: {slug!r}")
    return slug


def config_homes(
    runtime_root: pathlib.Path,
    *,
    profile: str | None = None,
    all_profiles: bool = False,
) -> list[pathlib.Path]:
    _require_plain_directory(runtime_root, "runtime root")
    if profile is not None and all_profiles:
        raise EnsureAgentReachError("--profile and --all-profiles are mutually exclusive")
    if profile is not None:
        slug = _validate_profile_slug(profile)
        profiles_root = runtime_root / "profiles"
        _require_plain_directory(profiles_root, "profiles directory")
        home = profiles_root / slug
        _require_plain_directory(home, "runtime profile directory")
        return [home]
    if not all_profiles:
        return [runtime_root]

    homes = [runtime_root]
    profiles_root = runtime_root / "profiles"
    if not os.path.lexists(profiles_root):
        return homes
    _require_plain_directory(profiles_root, "profiles directory")
    try:
        with os.scandir(profiles_root) as iterator:
            children = sorted(iterator, key=lambda item: item.name)
    except OSError as error:
        raise EnsureAgentReachError(f"cannot scan profiles directory: {error}") from error
    for child in children:
        if child.is_symlink():
            raise EnsureAgentReachError(f"refusing symlink in profiles directory: {child.path}")
        if not child.is_dir(follow_symlinks=False):
            continue
        if child.name == "default" or not PROFILE_SLUG.fullmatch(child.name):
            continue
        homes.append(pathlib.Path(child.path))
    return homes


def _installed_manifest(target: pathlib.Path) -> dict[str, TreeEntry] | None:
    if not os.path.lexists(target):
        return None
    return scan_skill_tree(target, "installed shared skill")


def legacy_agent_reach_skills(home: pathlib.Path) -> list[pathlib.Path]:
    """Find discoverable legacy `agent-reach` packages without following links."""
    skills_root = home / "skills"
    if not os.path.lexists(skills_root):
        return []
    _require_plain_directory(skills_root, "runtime skills directory")
    matches: list[pathlib.Path] = []
    for directory, subdirectories, files in os.walk(skills_root, followlinks=False):
        current = pathlib.Path(directory)
        # Never enter symlinked subtrees. They belong to another capability
        # owner and cannot be safely quarantined by this helper.
        subdirectories[:] = [
            name
            for name in subdirectories
            if not (current / name).is_symlink()
        ]
        if "SKILL.md" not in files:
            continue
        skill_file = current / "SKILL.md"
        try:
            with _open_regular_readonly(skill_file, "runtime skill") as handle:
                prefix = handle.read(8192).decode("utf-8", errors="replace")
        except EnsureAgentReachError:
            continue
        name = SKILL_NAME.search(prefix)
        if name and name.group(1).strip() == LEGACY_AGENT_REACH_SKILL:
            matches.append(current)
            # One package root is one quarantine unit; nested content is data,
            # not another independently discoverable skill.
            subdirectories[:] = []
    return matches


def quarantine_legacy_skill(home: pathlib.Path, skill: pathlib.Path) -> pathlib.Path:
    """Move one reviewed legacy package outside every discoverable skills tree."""
    _require_plain_directory(skill, "legacy Agent Reach skill")
    hub = home / ".hub"
    quarantine_root = hub / "quarantined-skills"
    archive = quarantine_root / "agent-reach"
    for directory, label in (
        (hub, "runtime helper directory"),
        (quarantine_root, "skill quarantine directory"),
        (archive, "legacy Agent Reach quarantine"),
    ):
        if os.path.lexists(directory):
            _require_plain_directory(directory, label)
        else:
            directory.mkdir(mode=0o700)
    relative = skill.relative_to(home / "skills").as_posix()
    digest = hashlib.sha256(relative.encode("utf-8")).hexdigest()[:12]
    destination = archive / f"agent-reach-{digest}"
    if os.path.lexists(destination):
        # A previous interrupted/manual repair may already hold this path.
        # Preserve both packages rather than overwriting audit evidence.
        destination = archive / f"agent-reach-{digest}-{uuid.uuid4().hex[:8]}"
    os.rename(skill, destination)
    _fsync_directory(skill.parent)
    _fsync_directory(archive)
    return destination


def converge(
    runtime_root: pathlib.Path,
    *,
    mode: str,
    skill_source: pathlib.Path | None = None,
    profile: str | None = None,
    all_profiles: bool = False,
    toolsets: Sequence[str] = (),
    output: TextIO | None = None,
) -> int:
    """Plan/check/apply one runtime without reading or writing credentials."""
    if mode not in {"dry-run", "check", "write"}:
        raise EnsureAgentReachError(f"unknown mode: {mode}")
    if output is None:
        output = sys.stdout
    normalized_toolsets = normalize_toolsets(toolsets)
    if normalized_toolsets and profile is None:
        raise EnsureAgentReachError("--toolset requires one explicit --profile")
    runtime_root = pathlib.Path(runtime_root)
    homes = config_homes(runtime_root, profile=profile, all_profiles=all_profiles)
    target = runtime_root / SHARED_SKILL_RELATIVE_PATH
    if os.path.lexists(target.parent):
        _require_plain_directory(target.parent, "shared skills directory")

    source_manifest: dict[str, TreeEntry] | None = None
    if skill_source is not None:
        skill_source = pathlib.Path(skill_source)
        source_manifest = scan_skill_tree(skill_source, "skill source")
    installed_manifest = _installed_manifest(target)
    if source_manifest is None:
        skill_changes = installed_skill_drift(installed_manifest)
    else:
        skill_changes = skill_tree_drift(source_manifest, installed_manifest)

    app_broker = _has_runtime_app_broker(runtime_root)
    # Parse and validate every config before performing the first write.
    plans = [
        _config_plan(
            home,
            cli_toolsets=(*DEFAULT_AGENT_TOOLSETS, *normalized_toolsets),
            full_capabilities=True,
            app_broker=app_broker,
        )
        for home in homes
    ]
    plans.extend(_instructions_plan(home) for home in homes)
    changed_plans = [plan for plan in plans if plan.changes]
    legacy_skills = [
        (home, skill)
        for home in homes
        for skill in legacy_agent_reach_skills(home)
    ]
    drift_units = (1 if skill_changes else 0) + len(changed_plans) + len(legacy_skills)

    if skill_changes:
        print(f"{target}: shared skill drift ({len(skill_changes)} issue(s))", file=output)
        for change in skill_changes:
            print(f"  ~ {change}", file=output)
    else:
        print(f"{target}: shared skill aligned", file=output)
    for plan in plans:
        if plan.changes:
            print(f"{plan.path}: config drift ({len(plan.changes)} key(s))", file=output)
            for change in plan.changes:
                print(f"  ~ {change}", file=output)
        else:
            print(f"{plan.path}: config aligned", file=output)
    for _home, legacy in legacy_skills:
        print(f"{legacy}: legacy active Agent Reach must be quarantined", file=output)

    if mode == "check":
        if drift_units:
            print(f"check: {drift_units} drifted unit(s)", file=output)
            return EXIT_DRIFT
        print("check: Agent Reach is converged", file=output)
        return 0
    if mode == "dry-run":
        if drift_units:
            print(f"dry-run: {drift_units} unit(s) would change", file=output)
        else:
            print("dry-run: nothing would change", file=output)
        return 0

    if skill_changes and source_manifest is None:
        raise EnsureAgentReachError(
            "shared Agent Reach skill is missing or drifted; "
            "run the root/reconcile install with --skill-source first"
        )
    if skill_changes:
        assert skill_source is not None and source_manifest is not None
        install_skill_tree(skill_source, source_manifest, target)
        print(f"{target}: shared skill installed", file=output)
    for plan in changed_plans:
        _atomic_write(plan.path, plan.rendered, plan.mode, plan.uid, plan.gid)
        print(f"{plan.path}: config updated", file=output)
    for home, legacy in legacy_skills:
        destination = quarantine_legacy_skill(home, legacy)
        print(f"{legacy}: quarantined at {destination}", file=output)
    if not drift_units:
        print("write: nothing to do", file=output)
    else:
        print(f"write: converged {drift_units} unit(s)", file=output)
    return 0


def capability_report(required, effective, schemas, expected_tools) -> dict:
    """Compare the requested surface with what the executor can actually see."""
    available = {row.get("function", {}).get("name") for row in schemas if isinstance(row, dict)}
    missing_sets = sorted(set(required) - set(effective))
    unknown = sorted(name for name in required if not expected_tools.get(name))
    missing_tools = sorted({tool for name in required for tool in expected_tools.get(name, ())} - available)
    capabilities = {}
    for name in sorted(set(effective) | set(required)):
        expected = set(expected_tools.get(name, ()))
        missing = sorted(expected - available)
        capabilities[name] = {
            "status": ("not_configured" if name not in effective else
                       "unknown" if not expected else "unavailable" if missing else "available"),
            "available_tools": sorted(expected & available), "missing_tools": missing,
        }
    return {"ready": not (missing_sets or missing_tools or unknown),
            "policy_version": CAPABILITY_POLICY_VERSION, "capabilities": capabilities,
            "effective_toolsets": sorted(effective), "missing_toolsets": missing_sets,
            "missing_tools": missing_tools, "unknown_toolsets": unknown,
            "verification": "tool_schema_only", "execution_verified": False}


def shared_procedure_report(runtime_root: pathlib.Path, config: dict) -> dict:
    """Report discovery prerequisites; never claim broker/account connectivity."""
    skills = config.get("skills") or {}
    external = skills.get("external_dirs") or []
    if isinstance(external, str):
        external = [external]
    disabled = skills.get("disabled") or []
    if isinstance(disabled, str):
        disabled = [disabled]
    result = {}
    for name, path in zip(("connected-app-tools", "hawala-browser"), SHARED_PROCEDURE_PATHS):
        skill_file = runtime_root / pathlib.Path(path).relative_to("/opt/data") / "SKILL.md"
        installed = skill_file.is_file() and not skill_file.is_symlink()
        configured = path in external
        result[name] = {"configured": configured, "installed": installed,
                        "status": "disabled" if name in disabled else
                                  "not_configured" if not configured else
                                  "missing" if not installed else "available"}
    return result


def verify_profile_tools(runtime_root: pathlib.Path, profile: str, required: Sequence[str]) -> dict:
    """Read-only check in the runtime, using the dispatcher's upstream resolver.

    This verifies native schemas, not provider credentials or a job's output.
    No tool is executed and no config/credential is written.
    """
    homes = config_homes(runtime_root, profile=profile if profile != "default" else None)
    home = homes[0]
    required = normalize_toolsets(required)
    sys.path.insert(0, "/opt/hermes")
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    token = set_hermes_home_override(str(home))
    # Match cli.main bootstrap even for -q workers. Native cron schemas
    # are intentionally hidden outside a CLI/gateway session.
    previous_interactive = os.environ.get("HERMES_INTERACTIVE")
    os.environ["HERMES_INTERACTIVE"] = "1"
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            from hermes_cli.config import load_config
            from hermes_cli.tools_config import _get_platform_tools
            from model_tools import get_tool_definitions
            from toolsets import resolve_toolset
            config = load_config()
            effective = sorted(_get_platform_tools(config, "cli"))
            # Dispatch checks the native execution capabilities explicitly
            # declared by this profile. A task can request additional ones.
            if not required:
                declared = config.get("toolsets", [])
                if isinstance(declared, str):
                    declared = json.loads(declared) if declared.lstrip().startswith("[") else [declared]
                required = [name for name in ("terminal", "file", "cronjob")
                            if name in declared or name in effective]
            schemas = get_tool_definitions(enabled_toolsets=effective, quiet_mode=True, skip_tool_search_assembly=True)
            expected = {name: set(resolve_toolset(name)) for name in set(required) | set(effective)}
        return {"profile": profile, **capability_report(required, effective, schemas, expected),
                "shared_procedures": shared_procedure_report(runtime_root, config),
                "execution_policy": {key: (config.get("approvals") or {}).get(key, default)
                                     for key, default in (("mode", "manual"),
                                         ("single_query_mode", "deny"), ("cron_mode", "deny"),
                                         ("unattended_mode", "deny"))},
                "account_verification": "not_performed",
                "browser_session_verification": "not_performed"}
    finally:
        reset_hermes_home_override(token)
        if previous_interactive is None:
            os.environ.pop("HERMES_INTERACTIVE", None)
        else:
            os.environ["HERMES_INTERACTIVE"] = previous_interactive


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--runtime-root",
        required=True,
        type=pathlib.Path,
        help="Runtime data root on the host or in-container (for example /opt/data)",
    )
    parser.add_argument(
        "--skill-source",
        type=pathlib.Path,
        help="Reviewed complete Agent Reach skill directory (root/reconcile installs only)",
    )
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--profile", help="Merge only this existing child profile")
    selection.add_argument(
        "--all-profiles",
        action="store_true",
        help="Merge the default profile and every valid child profile",
    )
    parser.add_argument(
        "--toolset",
        action="append",
        default=[],
        metavar="NAME",
        help=(
            "Add a capability to platform_toolsets.cli for an explicit --profile; "
            "repeatable and order-preserving"
        ),
    )
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--dry-run", action="store_true", help="Report drift without writing")
    action.add_argument("--check", action="store_true", help="Exit 3 when drift is present")
    action.add_argument("--write", action="store_true", help="Converge the skill and configs")
    action.add_argument("--verify-tools", action="store_true", help="Read-only native CLI schema preflight inside the runtime")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    mode = "write" if args.write else "check" if args.check else "dry-run"
    try:
        if args.verify_tools:
            if not args.profile or args.all_profiles or args.skill_source:
                raise EnsureAgentReachError("--verify-tools requires one explicit --profile")
            report = verify_profile_tools(args.runtime_root, args.profile, args.toolset)
            print(json.dumps(report))
            return 0 if report["ready"] else EXIT_DRIFT
        return converge(
            args.runtime_root,
            mode=mode,
            skill_source=args.skill_source,
            profile=args.profile,
            all_profiles=args.all_profiles,
            toolsets=args.toolset,
        )
    except (EnsureAgentReachError, OSError, UnicodeError, yaml.YAMLError) as error:
        print(f"error: {error}", file=sys.stderr)
        return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
