"""Two-stage import pipeline: archive (fast, deterministic) then distill (LLM).

Progress is emitted as JSON lines on stdout and mirrored to <job_dir>/progress.json
so the runtime worker can relay it to the personal_import_jobs row.
"""

from __future__ import annotations

import json
import pathlib
import sys
import tempfile
import zipfile

from . import ARCHIVE_DB
from . import archive as archive_mod
from . import normalize
from .secretfilter import scrub


class Progress:
    def __init__(self, job_dir: pathlib.Path | None) -> None:
        self.job_dir = job_dir
        self.state: dict = {}
        if job_dir:
            job_dir.mkdir(parents=True, exist_ok=True)

    def emit(self, **fields) -> None:
        self.state.update(fields)
        line = json.dumps(self.state, ensure_ascii=False)
        print(line, flush=True)
        if self.job_dir:
            (self.job_dir / "progress.json").write_text(line, encoding="utf-8")


def prepare_input(input_path: pathlib.Path, work_dir: pathlib.Path) -> pathlib.Path:
    """Return a directory tree for the export; zips are extracted first."""
    if input_path.is_dir():
        return input_path
    if input_path.suffix.lower() == ".zip":
        target = work_dir / input_path.stem
        target.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(input_path) as zf:
            for info in zf.infolist():
                name = info.filename
                if name.startswith("__MACOSX/") or name.endswith(".DS_Store"):
                    continue
                dest = target / name
                if not dest.resolve().is_relative_to(target.resolve()):
                    continue  # zip-slip guard
                zf.extract(info, target)
        return target
    if input_path.suffix.lower() in (".jsonl", ".json", ".html"):
        return input_path.parent
    raise ValueError(f"unsupported input: {input_path}")


def stage_archive(
    input_paths: list[pathlib.Path],
    data_dir: pathlib.Path,
    source: str = "auto",
    progress: Progress | None = None,
) -> dict:
    progress = progress or Progress(None)
    conn = archive_mod.connect(data_dir / ARCHIVE_DB)
    counts = {"new": 0, "updated": 0, "unchanged": 0, "redacted_messages": 0}
    detected: list[str] = []
    with tempfile.TemporaryDirectory(dir=str(data_dir)) as tmp:
        for input_path in input_paths:
            root = prepare_input(input_path, pathlib.Path(tmp))
            detected_source = source if source != "auto" else normalize.sniff(root)
            detected.append(detected_source)
            progress.emit(stage="archiving", source=detected_source, input=input_path.name)
            for conv in normalize.iter_conversations(root, detected_source):
                redactions: list[str] = []
                for msg in conv["messages"]:
                    msg["text"], found = scrub(msg["text"])
                    if found:
                        redactions.extend(found)
                        counts["redacted_messages"] += 1
                outcome = archive_mod.upsert_conversation(conn, conv, redactions)
                counts[outcome] += 1
                if (counts["new"] + counts["updated"] + counts["unchanged"]) % 50 == 0:
                    progress.emit(stage="archiving", **counts)
            conn.commit()
    summary = archive_mod.stats(conn)
    progress.emit(stage="archived", sources=detected, **counts,
                  approx_tokens=summary["approx_tokens"])
    conn.close()
    return {"counts": counts, "stats": summary, "sources": detected}


def main_archive(argv: list[str]) -> int:
    import argparse

    parser = argparse.ArgumentParser(prog="personal_import archive")
    parser.add_argument("inputs", nargs="+", type=pathlib.Path)
    parser.add_argument("--data-dir", type=pathlib.Path, required=True)
    parser.add_argument("--source", default="auto")
    parser.add_argument("--job-dir", type=pathlib.Path, default=None)
    args = parser.parse_args(argv)
    args.data_dir.mkdir(parents=True, exist_ok=True)
    try:
        result = stage_archive(args.inputs, args.data_dir, args.source, Progress(args.job_dir))
    except ValueError as exc:
        # A clean, single-line message instead of a raw traceback: the worker
        # surfaces the stderr tail in the job row, and users need to know which
        # export shape to upload, not where sniff failed.
        print(str(exc), file=sys.stderr)
        return 2
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    print()
    return 0
