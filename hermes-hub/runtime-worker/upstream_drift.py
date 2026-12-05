#!/usr/bin/env python3
"""Upstream drift report: how far the pinned hermes-agent has fallen behind,
and — more usefully — *what would break* if we jumped.

The weekly updater (deploy/hermes-upstream-update) is fail-closed on a
hand-maintained patch: when the patch stops applying it aborts and posts one
Slack line, every Sunday, with no information about how big the rebase is.
This module turns that into a triage report that needs no Docker and no
droplet, so it can run in CI against upstream `main` and the latest release
tag:

  1. does the runtime patch still apply exactly (`git apply --check`)?
  2. if not, a three-way merge against the patch's base tree: how many
     conflict blocks, of what size, inside which functions;
  3. which of the private upstream symbols the worker relies on
     (upstream_contract.PYTHON_CONTRACT plus the two the config checker reads)
     are still defined, by reading upstream source statically;
  4. how many upstream commits touched the patched file since the base.

It reports; it never decides. The updater keeps its exact-apply rule.

    upstream_drift.py --upstream ~/src/hermes-agent --base-sha <sha> \
        --patch hermes-hub/runtime-worker/patches/<patch> [--json out.json] [--markdown out.md]
"""
from __future__ import annotations

import argparse
import dataclasses
import hashlib
import importlib.util
import json
import pathlib
import re
import subprocess
import sys
import tempfile
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
DEFAULT_PATCH = HERE / "patches" / "hermes-agent-api-server-session-chat-v1.patch"
DEFAULT_PATCHES = (DEFAULT_PATCH, HERE / "patches" / "hermes-agent-browser-multimodal.patch")
DEFAULT_CONTRACT = HERE / "upstream_contract.py"
# Private symbols check-upstream-contract.py reaches beyond PYTHON_CONTRACT.
EXTRA_PRIVATE_SYMBOLS: dict[str, tuple[str, ...]] = {
    "hermes_cli.config": ("_KNOWN_ROOT_KEYS",),
    "gateway.display_config": ("_GLOBAL_DEFAULTS",),
    "gateway.config": ("SessionResetPolicy",),
}

_DIFF_GIT = re.compile(r"^diff --git a/(\S+) b/(\S+)$", re.MULTILINE)
_INDEX = re.compile(r"^index ([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})", re.MULTILINE)
_DEF = re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)|^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)")


@dataclasses.dataclass
class Conflict:
    line: int
    ours: int
    base: int
    theirs: int
    function: str

    def as_dict(self) -> dict[str, Any]:
        return dataclasses.asdict(self)


@dataclasses.dataclass
class SymbolStatus:
    module: str
    symbol: str
    present: bool
    keywords_missing: list[str]

    def as_dict(self) -> dict[str, Any]:
        return dataclasses.asdict(self)


def run(command: list[str], *, cwd: pathlib.Path | None = None, check: bool = True) -> subprocess.CompletedProcess:
    completed = subprocess.run(command, capture_output=True, text=True, cwd=cwd, check=False)
    if check and completed.returncode != 0:
        detail = " ".join((completed.stderr or completed.stdout or "").strip().split())[:400]
        raise RuntimeError(f"{' '.join(command[:3])} failed rc={completed.returncode}: {detail}")
    return completed


def patched_files(patch_text: str) -> list[str]:
    return sorted({match.group(2) for match in _DIFF_GIT.finditer(patch_text)})


def patch_base_blob(patch_text: str) -> str | None:
    match = _INDEX.search(patch_text)
    return match.group(1) if match else None


def patch_for_file(patch_text: str, relative: str) -> str:
    """Isolate one diff before replay; patch <file> ignores header paths."""
    headers = list(_DIFF_GIT.finditer(patch_text))
    for index, header in enumerate(headers):
        if header.group(2) == relative:
            end = headers[index + 1].start() if index + 1 < len(headers) else len(patch_text)
            return patch_text[header.start():end]
    raise ValueError(f"no patch diff for {relative}")


def parse_conflicts(merged: str) -> list[Conflict]:
    """Read `git merge-file --diff3` output: one entry per conflict block, with
    the size of each side and the nearest enclosing def/class above it."""
    lines = merged.split("\n")
    conflicts: list[Conflict] = []
    index = 0
    while index < len(lines):
        if not lines[index].startswith("<<<<<<<"):
            index += 1
            continue
        start = index
        base_marker = equals = None
        cursor = index + 1
        while cursor < len(lines) and not lines[cursor].startswith(">>>>>>>"):
            if lines[cursor].startswith("|||||||") and base_marker is None:
                base_marker = cursor
            elif lines[cursor].startswith("=======") and equals is None:
                equals = cursor
            cursor += 1
        if equals is None or cursor >= len(lines):
            break
        ours_end = base_marker if base_marker is not None else equals
        function = "?"
        for back in range(start, -1, -1):
            match = _DEF.match(lines[back])
            if match:
                function = match.group(1) or match.group(2) or "?"
                break
        conflicts.append(Conflict(
            line=start + 1,
            ours=ours_end - start - 1,
            base=(equals - base_marker - 1) if base_marker is not None else 0,
            theirs=cursor - equals - 1,
            function=function,
        ))
        index = cursor + 1
    return conflicts


def git_apply_check(upstream: pathlib.Path, patch: pathlib.Path | list[pathlib.Path]) -> tuple[bool, str]:
    patches = [patch] if isinstance(patch, pathlib.Path) else patch
    completed = run(["git", "apply", "--check", *map(str, patches)], cwd=upstream, check=False)
    detail = " ".join((completed.stderr or "").strip().split())[:600]
    return completed.returncode == 0, detail


def three_way(upstream: pathlib.Path, patch: pathlib.Path, base_sha: str, relative: str) -> tuple[list[Conflict], str]:
    """Merge patch-on-base into the current upstream file. Returns the
    conflicts and a note; never touches the upstream checkout."""
    file_patch = patch_for_file(patch.read_text(encoding="utf-8"), relative)
    base_result = run(["git", "show", f"{base_sha}:{relative}"], cwd=upstream, check=False)
    ours_path = upstream / relative
    if base_result.returncode != 0:
        if "--- /dev/null\n" in file_patch:
            return [], "new file added by patch" if not ours_path.exists() else "new file path already exists upstream"
        return [], f"{relative} was not found at base {base_sha[:12]}"
    base_text = base_result.stdout
    if not ours_path.is_file():
        return [], f"{relative} no longer exists upstream"
    with tempfile.TemporaryDirectory() as directory:
        scratch = pathlib.Path(directory)
        base = scratch / "base.py"
        theirs = scratch / "theirs.py"
        base.write_text(base_text, encoding="utf-8")
        theirs.write_text(base_text, encoding="utf-8")
        # Replay only this file's hunks; the browser patch contains two files.
        applied = subprocess.run(
            ["patch", "-p1", "--forward", "--silent", "-F3", str(theirs)],
            input=file_patch, capture_output=True, text=True, cwd=scratch,
        )
        rejected = re.search(r"(\d+) out of (\d+) hunks? failed", applied.stdout or "")
        replay_note = ""
        if applied.returncode != 0:
            if rejected is None:
                return [], (
                    "the patch could not be replayed on base "
                    f"{base_sha[:12]} ({' '.join(applied.stdout.split())[:200]}); "
                    "pass the patch's real base commit with --base-sha"
                )
            # The given base is older than the patch's own; the hunks that
            # did replay still give a faithful picture of the merge, and the
            # count of rejected ones is reported rather than hidden.
            replay_note = (
                f" ({rejected.group(1)} of {rejected.group(2)} patch hunks did not replay on base "
                f"{base_sha[:12]} and are excluded; pass the patch's real base with --base-sha for an exact count)"
            )
        merged = subprocess.run(
            ["git", "merge-file", "-p", "--diff3", "-L", "upstream", "-L", "base", "-L", "patch",
             str(ours_path), str(base), str(theirs)],
            capture_output=True, text=True,
        )
        conflicts = parse_conflicts(merged.stdout)
        summary = "clean three-way merge" if not conflicts else f"{len(conflicts)} conflict block(s)"
        return conflicts, summary + replay_note


def load_python_contract(contract_path: pathlib.Path) -> dict[str, dict[str, tuple[str, ...]]]:
    spec = importlib.util.spec_from_file_location("upstream_contract_for_drift", contract_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return dict(module.PYTHON_CONTRACT)


def module_source(upstream: pathlib.Path, module: str) -> str | None:
    relative = pathlib.Path(*module.split("."))
    for candidate in (upstream / relative.with_suffix(".py"), upstream / relative / "__init__.py"):
        if candidate.is_file():
            return candidate.read_text(encoding="utf-8", errors="replace")
    return None


def scan_symbols(
    upstream: pathlib.Path,
    contract: dict[str, dict[str, tuple[str, ...]]],
    extra: dict[str, tuple[str, ...]] | None = None,
) -> list[SymbolStatus]:
    """Static presence check: `def NAME(` / `class NAME` / `NAME =` at module
    level in the upstream source. Cheaper than importing the package and
    exactly the question that matters for a lazily-imported private symbol."""
    wanted: dict[str, dict[str, tuple[str, ...]]] = {module: dict(symbols) for module, symbols in contract.items()}
    for module, symbols in (extra or {}).items():
        wanted.setdefault(module, {})
        for symbol in symbols:
            wanted[module].setdefault(symbol, ())
    statuses: list[SymbolStatus] = []
    for module, symbols in sorted(wanted.items()):
        source = module_source(upstream, module)
        for symbol, keywords in sorted(symbols.items()):
            if source is None:
                statuses.append(SymbolStatus(module, symbol, False, list(keywords)))
                continue
            pattern = re.compile(
                rf"^(?:async\s+def|def|class)\s+{re.escape(symbol)}\b|^{re.escape(symbol)}\s*(?::[^=\n]+)?=",
                re.MULTILINE,
            )
            match = pattern.search(source)
            missing_keywords: list[str] = []
            if match and keywords:
                signature_start = match.start()
                signature_end = source.find(":\n", signature_start)
                signature = source[signature_start:signature_end if signature_end > 0 else signature_start + 2000]
                if "**" not in signature:
                    missing_keywords = [keyword for keyword in keywords if not re.search(rf"\b{re.escape(keyword)}\b", signature)]
            statuses.append(SymbolStatus(module, symbol, match is not None, missing_keywords))
    return statuses


def commits_touching(upstream: pathlib.Path, base_sha: str, target: str, relative: str) -> int | None:
    completed = run(["git", "rev-list", "--count", f"{base_sha}..{target}", "--", relative], cwd=upstream, check=False)
    return int(completed.stdout.strip()) if completed.returncode == 0 and completed.stdout.strip().isdigit() else None


def build_report(
    *,
    upstream: pathlib.Path,
    patch: pathlib.Path | None = None,
    patches: list[pathlib.Path] | None = None,
    base_sha: str | None,
    contract: pathlib.Path,
    label: str,
) -> dict[str, Any]:
    selected = patches if patches is not None else ([patch] if patch else list(DEFAULT_PATCHES))
    artifacts = []
    files_to_patch: dict[str, pathlib.Path] = {}
    digest = hashlib.sha256(b"hermes-runtime-patches-v1\0")
    errors = []
    for selected_patch in selected:
        try:
            payload = selected_patch.read_bytes()
            if not payload:
                raise ValueError("empty patch")
            patch_text = payload.decode("utf-8")
        except (OSError, ValueError) as error:
            errors.append(f"{selected_patch.name}: {error}")
            continue
        digest.update(selected_patch.name.encode("utf-8") + b"\0" + len(payload).to_bytes(8, "big") + payload)
        patch_files = patched_files(patch_text)
        artifacts.append({"patch": selected_patch.name, "sha256": hashlib.sha256(payload).hexdigest(),
                          "patched_files": patch_files, "patch_base_blob": patch_base_blob(patch_text)})
        files_to_patch.update((relative, selected_patch) for relative in patch_files)
    files = sorted(files_to_patch)
    head = run(["git", "rev-parse", "HEAD"], cwd=upstream).stdout.strip()
    describe = run(["git", "describe", "--tags", "--always"], cwd=upstream, check=False).stdout.strip()
    applies, apply_detail = (False, "; ".join(errors)) if errors else git_apply_check(upstream, selected)
    report: dict[str, Any] = {
        "label": label,
        "upstream_head": head,
        "upstream_describe": describe,
        "patch": ", ".join(p.name for p in selected),
        "patches": artifacts,
        "patch_set_digest": None if errors else digest.hexdigest(),
        "patched_files": files,
        "patch_base_blob": artifacts[0]["patch_base_blob"] if len(artifacts) == 1 else None,
        "applies_exactly": applies,
        "apply_detail": apply_detail,
        "conflicts": [],
        "merge_note": None,
        "commits_touching_patched_files": None,
        "symbols": [],
    }
    if base_sha and files:
        conflicts_all: list[dict[str, Any]] = []
        notes: list[str] = []
        touching = 0
        touching_known = True
        for relative in files:
            conflicts, note = three_way(upstream, files_to_patch[relative], base_sha, relative)
            conflicts_all.extend({"file": relative, **conflict.as_dict()} for conflict in conflicts)
            notes.append(f"{relative}: {note}")
            count = commits_touching(upstream, base_sha, head, relative)
            if count is None:
                touching_known = False
            else:
                touching += count
        report["conflicts"] = conflicts_all
        report["merge_note"] = "; ".join(notes)
        report["commits_touching_patched_files"] = touching if touching_known else None
    report["symbols"] = [status.as_dict() for status in scan_symbols(upstream, load_python_contract(contract), EXTRA_PRIVATE_SYMBOLS)]
    return report


def render_markdown(report: dict[str, Any]) -> str:
    lines = [f"## Upstream drift — {report['label']} (`{report['upstream_describe']}`, {report['upstream_head'][:12]})", ""]
    if report["applies_exactly"]:
        lines.append(f"- ✅ `{report['patch']}` applies exactly. The updater separately verifies artifact ownership and file allowlists before building.")
    else:
        lines.append(f"- ❌ `{report['patch']}` does not apply: `{report['apply_detail'] or 'git apply --check failed'}`")
    if report["merge_note"]:
        lines.append(f"- Three-way merge: {report['merge_note']}")
    if report["commits_touching_patched_files"] is not None:
        lines.append(f"- Upstream commits touching the patched file(s) since the base: {report['commits_touching_patched_files']}")
    conflicts = report["conflicts"]
    if conflicts:
        lines += ["", "| file | line | function | upstream lines | base lines | patch lines |", "|---|---|---|---|---|---|"]
        for conflict in conflicts:
            lines.append(
                f"| {conflict['file']} | {conflict['line']} | `{conflict['function']}` | "
                f"{conflict['ours']} | {conflict['base']} | {conflict['theirs']} |"
            )
    missing = [s for s in report["symbols"] if not s["present"] or s["keywords_missing"]]
    lines.append("")
    if missing:
        lines.append(f"- ❌ {len(missing)} contract symbol(s) changed upstream:")
        for status in missing:
            reason = "missing" if not status["present"] else f"keyword(s) gone: {', '.join(status['keywords_missing'])}"
            lines.append(f"  - `{status['module']}.{status['symbol']}` — {reason}")
    else:
        lines.append(f"- ✅ all {len(report['symbols'])} contract symbols still defined upstream.")
    lines.append("")
    lines.append("_Static report only: the in-image contract check, canary, and soak still run in `hermes-upstream-update`._")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--upstream", required=True, type=pathlib.Path, help="Checkout of NousResearch/hermes-agent at the candidate revision")
    parser.add_argument("--patch", type=pathlib.Path, action="append", help="Repeat for a custom patch set; defaults to both shipped patches")
    parser.add_argument("--contract", type=pathlib.Path, default=DEFAULT_CONTRACT)
    parser.add_argument("--base-sha", help="Upstream commit the patch was made against (must be fetchable in --upstream)")
    parser.add_argument("--label", default="upstream")
    parser.add_argument("--json", type=pathlib.Path, help="Write the JSON report here")
    parser.add_argument("--markdown", type=pathlib.Path, help="Write the Markdown summary here")
    parser.add_argument("--fail-on-drift", action="store_true", help="Exit 1 when the patch no longer applies or a symbol is gone")
    args = parser.parse_args(argv)
    report = build_report(
        upstream=args.upstream.resolve(), patches=[p.resolve() for p in (args.patch or DEFAULT_PATCHES)], base_sha=args.base_sha,
        contract=args.contract.resolve(), label=args.label,
    )
    markdown = render_markdown(report)
    if args.json:
        args.json.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    if args.markdown:
        args.markdown.write_text(markdown, encoding="utf-8")
    sys.stdout.write(markdown)
    drifted = not report["applies_exactly"] or any(not s["present"] or s["keywords_missing"] for s in report["symbols"])
    return 1 if (args.fail_on_drift and drifted) else 0


if __name__ == "__main__":
    raise SystemExit(main())
