#!/usr/bin/env python3
"""Restore legacy Company/Hawala skills without activating personal-only ones."""

from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
import shutil
import tempfile
from typing import Any


NAME_PATTERN = re.compile(r"(?m)^name:\s*[\"']?([^\n\"']+)")

# These skills were archived by the old curator, but are organization-facing
# capabilities that the Company runtime previously relied on.
FORCE_ENABLE_ARCHIVED = {
    "admin-dashboard-agent-integration",
    "agent-mcp-server-installation",
    "expo-eas-release",
    "git-forensics",
    "hawala-rewards-approval-reporting",
    "hawala-wallet-infrastructure-ops",
    "hermes-maintenance",
    "hermes-webui-integration",
    "messaging-gateway-troubleshooting",
    "official-source-research",
    "repository-contribution-analytics",
    "sentry-observability",
}

# Preserve these packages in the Company volume, but keep them outside the
# live skills tree because they require a personal Mac/device, control games or
# home services, train large models, or can mutate the agent's own authority.
QUARANTINE_NAMES = {
    "Self-Improving Agent (With Self-Reflection)",
    # Superseded by the pinned, Hermes-reviewed `hawala-agent-reach` shared
    # skill. The upstream active copy contains runtime installer and pasted
    # credential guidance, so it must never be restored into the live tree.
    "agent-reach",
    "apple-macos-automation",
    "audio-music-production",
    "audiocraft-audio-generation",
    "axolotl",
    "baoyu-article-illustrator",
    "baoyu-comic",
    "brandon-self-optimization",
    "cc-godmode",
    "creative-writing-and-ideation",
    "creative-writing-and-media",
    "create-teammate",
    "fine-tuning-with-trl",
    "game-automation-and-servers",
    "game-operations-and-play",
    "godmode",
    "heartmula",
    "icloud-findmy",
    "imsg",
    "macos-app-installation",
    "macos-computer-use",
    "media-search-and-playback",
    "minecraft-modpack-server",
    "mlops-model-engineering",
    "mlops-model-lifecycle",
    "obliteratus",
    "petdex",
    "pixel-art",
    "pokemon-player",
    "programmatic-visual-media",
    "raster-image-compositing",
    "segment-anything-model",
    "smart-home-control",
    "smart-home-lighting-control",
    "spotify",
    "third-party-skill-installation",
    "unsloth",
    "visual-artifact-generation",
    "yuanbao",
}


def metadata(skill_dir: pathlib.Path, root: pathlib.Path, source: str) -> dict[str, Any]:
    skill_file = skill_dir / "SKILL.md"
    text = skill_file.read_text(encoding="utf-8", errors="replace")
    match = NAME_PATTERN.search(text[:8000])
    relative = skill_dir.relative_to(root)
    return {
        "name": match.group(1).strip() if match else skill_dir.name,
        "source": source,
        "source_path": str(skill_dir),
        "relative_path": str(relative),
        "archived": ".archive" in relative.parts,
    }


def source_skills(sources: list[tuple[str, pathlib.Path]]) -> dict[str, dict[str, Any]]:
    selected: dict[str, dict[str, Any]] = {}
    for source, root in sources:
        if not root.is_dir():
            continue
        for skill_file in sorted(root.rglob("SKILL.md")):
            record = metadata(skill_file.parent, root, source)
            current = selected.get(record["name"])
            if current is None or (current["archived"] and not record["archived"]):
                selected[record["name"]] = record
    return selected


def existing_names(root: pathlib.Path) -> set[str]:
    names: set[str] = set()
    if not root.is_dir():
        return names
    for path in root.rglob("SKILL.md"):
        text = path.read_text(encoding="utf-8", errors="replace")
        match = NAME_PATTERN.search(text[:8000])
        names.add(match.group(1).strip() if match else path.parent.name)
    return names


def slug(value: str) -> str:
    normalized = re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-")
    digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:8]
    return f"{normalized or 'skill'}-{digest}"


def directory_hash(root: pathlib.Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(item for item in root.rglob("*") if item.is_file()):
        digest.update(str(path.relative_to(root)).encode("utf-8"))
        digest.update(path.read_bytes())
    return digest.hexdigest()


def copy_skill(source: pathlib.Path, destination: pathlib.Path) -> None:
    if any(path.is_symlink() for path in source.rglob("*")):
        raise ValueError(f"refusing symlinked skill: {source}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        staged = pathlib.Path(temporary) / destination.name
        shutil.copytree(source, staged)
        for path in staged.rglob("*"):
            if not path.is_file():
                continue
            try:
                text = path.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue
            rewritten = text.replace(
                "/home/hermes/clawd/bin/hawala-sql-read",
                "/opt/data/bin/hawala-sql-read",
            )
            if destination.name.startswith("sentry-observability-"):
                rewritten = re.sub(r"(?<![/\w-])sentry-cli(?![\w-])", "/opt/data/bin/sentry-cli", rewritten)
            if rewritten != text:
                path.write_text(rewritten, encoding="utf-8")
        if destination.exists():
            shutil.rmtree(destination)
        staged.rename(destination)


def migration_destination(
    name: str,
    record: dict[str, Any],
    *,
    already_present: set[str],
    company_root: pathlib.Path,
    archive_root: pathlib.Path,
) -> tuple[str, pathlib.Path | None]:
    """Classify one source, with quarantine taking precedence over presence."""
    if name in QUARANTINE_NAMES or (
        record["archived"] and name not in FORCE_ENABLE_ARCHIVED
    ):
        return "preserved-disabled", archive_root / slug(name)
    if name in already_present:
        return "already-present", None
    return "enabled", company_root / "legacy-restored" / slug(name)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", action="append", nargs=2, metavar=("NAME", "SKILLS_DIR"), required=True)
    parser.add_argument("--company-skills", required=True)
    parser.add_argument("--archive-root", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()

    sources = [(name, pathlib.Path(path)) for name, path in args.source]
    company_root = pathlib.Path(args.company_skills)
    archive_root = pathlib.Path(args.archive_root)
    selected = source_skills(sources)
    already_present = existing_names(company_root)
    results: list[dict[str, Any]] = []

    for name in sorted(selected):
        record = selected[name]
        status, destination = migration_destination(
            name,
            record,
            already_present=already_present,
            company_root=company_root,
            archive_root=archive_root,
        )
        if args.apply and destination is not None:
            copy_skill(pathlib.Path(record["source_path"]), destination)
        result = {**record, "status": status, "destination": str(destination) if destination else None}
        if args.apply and destination is not None:
            result["sha256"] = directory_hash(destination)
        results.append(result)

    report = {
        "apply": args.apply,
        "source_unique_skills": len(selected),
        "already_present": sum(item["status"] == "already-present" for item in results),
        "enabled": sum(item["status"] == "enabled" for item in results),
        "preserved_disabled": sum(item["status"] == "preserved-disabled" for item in results),
        "skills": results,
    }
    output = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.apply:
        manifest = pathlib.Path(args.manifest)
        manifest.parent.mkdir(parents=True, exist_ok=True)
        manifest.write_text(output, encoding="utf-8")
    print(output, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
