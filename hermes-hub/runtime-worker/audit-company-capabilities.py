#!/usr/bin/env python3
"""Compare legacy Hermes skill/config capabilities with a Company runtime."""

from __future__ import annotations

import argparse
import json
import pathlib
import re
from typing import Any


NAME_PATTERN = re.compile(r"(?m)^name:\s*[\"']?([^\n\"']+)")
DESCRIPTION_PATTERN = re.compile(r"(?m)^description:\s*[\"']?([^\n\"']+)")


def skill_record(path: pathlib.Path, root: pathlib.Path, source: str) -> dict[str, Any]:
    text = path.read_text(encoding="utf-8", errors="replace")
    name_match = NAME_PATTERN.search(text[:8000])
    description_match = DESCRIPTION_PATTERN.search(text[:8000])
    relative = path.parent.relative_to(root)
    return {
        "name": name_match.group(1).strip() if name_match else path.parent.name,
        "description": description_match.group(1).strip() if description_match else "",
        "source": source,
        "path": str(path.parent),
        "relative_path": str(relative),
        "archived": ".archive" in relative.parts,
    }


def scan_skills(root: pathlib.Path, source: str) -> list[dict[str, Any]]:
    if not root.is_dir():
        return []
    return [skill_record(path, root, source) for path in sorted(root.rglob("SKILL.md"))]


def mcp_names(config_path: pathlib.Path) -> list[str]:
    if not config_path.is_file():
        return []
    try:
        import yaml

        document = yaml.safe_load(config_path.read_text(encoding="utf-8")) or {}
    except Exception:
        return []
    servers = document.get("mcp_servers", {})
    return sorted(str(name) for name in servers) if isinstance(servers, dict) else []


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", action="append", nargs=2, metavar=("NAME", "SKILLS_DIR"), required=True)
    parser.add_argument("--source-config", action="append", nargs=2, metavar=("NAME", "CONFIG"), default=[])
    parser.add_argument("--company-skills", required=True)
    parser.add_argument("--company-config", required=True)
    args = parser.parse_args()

    source_records: list[dict[str, Any]] = []
    for name, directory in args.source:
        source_records.extend(scan_skills(pathlib.Path(directory), name))
    company_records = scan_skills(pathlib.Path(args.company_skills), "company")
    company_names = {record["name"] for record in company_records}

    missing_by_name: dict[str, dict[str, Any]] = {}
    for record in source_records:
        if record["name"] not in company_names:
            entry = missing_by_name.setdefault(record["name"], {"name": record["name"], "copies": []})
            entry["copies"].append(record)

    source_mcps = {
        name: mcp_names(pathlib.Path(config))
        for name, config in args.source_config
    }
    company_mcps = mcp_names(pathlib.Path(args.company_config))
    all_source_mcps = sorted({item for names in source_mcps.values() for item in names})

    report = {
        "source_skill_copies": len(source_records),
        "source_unique_skills": len({record["name"] for record in source_records}),
        "company_skill_copies": len(company_records),
        "company_unique_skills": len(company_names),
        "missing_unique_skills": len(missing_by_name),
        "missing_skills": [missing_by_name[name] for name in sorted(missing_by_name)],
        "source_mcp_servers": source_mcps,
        "company_mcp_servers": company_mcps,
        "missing_mcp_servers": sorted(set(all_source_mcps) - set(company_mcps)),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
