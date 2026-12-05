"""Enable the hawala-memory context engine in this runtime's config.yaml.

Idempotent, minimal edit: sets context.engine and registers the plugin without
disturbing anything else in the file.
"""
import json
import pathlib
import sys

sys.path.insert(0, "/opt/hermes/.venv/lib/python3.13/site-packages")
import yaml  # noqa: E402

path = pathlib.Path("/opt/data/config.yaml")
config = yaml.safe_load(path.read_text(encoding="utf-8")) or {}

context = config.setdefault("context", {})
context["engine"] = "hawala-memory"
if len(sys.argv) > 1 and sys.argv[1].strip():
    # Single-tenant binding: this runtime container serves exactly one person.
    context["actor_id"] = sys.argv[1].strip()
plugins = config.setdefault("plugins", {})
enabled = plugins.setdefault("enabled", [])
if "hawala-memory" not in enabled:
    enabled.append("hawala-memory")
plugins.setdefault("disabled", [])
plugins.setdefault("entries", {}).setdefault("hawala-memory", {"allow_tool_override": False})

backup = path.with_suffix(".yaml.pre-hawala-memory")
if not backup.exists():
    backup.write_text(path.read_text(encoding="utf-8"), encoding="utf-8")
path.write_text(yaml.safe_dump(config, sort_keys=False, allow_unicode=True), encoding="utf-8")
print(json.dumps({"context": config["context"], "plugins": config["plugins"],
                  "backup": str(backup)}, ensure_ascii=False))
