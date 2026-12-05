"""Container-side entry point for the stages that need a model or the filesystem.

    python3 -m job_hunt judge         --input job.json --output verdicts.json
    python3 -m job_hunt plan-form     --input form.json --output plan.json
    python3 -m job_hunt render-resume --input resume.json --output resume.pdf
    python3 -m job_hunt read-resume   --file resume.docx --output resume.json

The worker owns Supabase; this owns the model and the files. Every command
takes a JSON file in and writes a JSON (or binary) file out, so nothing here
needs a credential on its argv and the worker can run it over `docker exec`
without a shell.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import pathlib
import sys

from . import answers as answers_module
from . import judge as judge_module
from . import resume as resume_module


def _engine(name: str | None):
    """Build a model engine, reusing the importer's so both features route
    through the same gateway configuration."""
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent))
    from personal_import.engines import make_engine

    return make_engine(name or os.environ.get("HERMES_JOB_HUNT_ENGINE", "openai"))


def _read(path: str) -> dict:
    return json.loads(pathlib.Path(path).read_text("utf-8"))


def _write(path: str, payload: dict) -> None:
    target = pathlib.Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")


def _progress(path: str | None):
    if not path:
        return None

    def report(done: int, total: int) -> None:
        try:
            pathlib.Path(path).write_text(
                json.dumps({"stage": "judge", "done": done, "total": total}), "utf-8"
            )
        except OSError:
            pass

    return report


def cmd_judge(args) -> int:
    payload = _read(args.input)
    verdicts = judge_module.judge(
        _engine(args.engine),
        payload.get("base_resume") or "",
        payload.get("candidates") or [],
        int(payload.get("score_threshold") or 70),
        payload.get("cover_letter_notes"),
        on_progress=_progress(args.progress),
    )
    _write(args.output, {"verdicts": [vars(verdict) for verdict in verdicts]})
    return 0


def cmd_plan_form(args) -> int:
    payload = _read(args.input)
    try:
        plan = answers_module.plan_form(
            _engine(args.engine),
            payload.get("html") or "",
            payload.get("ats_vendor") or "",
            payload.get("profile") or {},
        )
    except answers_module.FormError as error:
        _write(args.output, {"error": str(error)})
        return 0
    plan["blocking"] = answers_module.blocking_questions(plan)
    _write(args.output, plan)
    return 0


def cmd_render_resume(args) -> int:
    payload = _read(args.input)
    pdf = resume_module.markdown_to_pdf(payload.get("markdown") or "")
    pathlib.Path(args.output).write_bytes(pdf)
    # The worker reads the file back over `docker exec cat`, which is text, so
    # the base64 sidecar saves it a second round trip through a binary channel.
    if args.base64_output:
        _write(args.base64_output, {
            "filename": payload.get("filename") or "resume.pdf",
            "content_base64": base64.b64encode(pdf).decode("ascii"),
            "bytes": len(pdf),
        })
    return 0


def cmd_read_resume(args) -> int:
    try:
        text = resume_module.to_markdown(pathlib.Path(args.file))
    except resume_module.ConversionError as error:
        _write(args.output, {"error": str(error)})
        return 0
    _write(args.output, {"markdown": text})
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="job_hunt")
    parser.add_argument("--engine", default=None, help="anthropic, openai, or mock")
    sub = parser.add_subparsers(dest="command", required=True)

    judge_parser = sub.add_parser("judge", help="score and tailor")
    judge_parser.add_argument("--input", required=True)
    judge_parser.add_argument("--output", required=True)
    judge_parser.add_argument("--progress")
    judge_parser.set_defaults(run=cmd_judge)

    form_parser = sub.add_parser("plan-form", help="turn form markup into steps")
    form_parser.add_argument("--input", required=True)
    form_parser.add_argument("--output", required=True)
    form_parser.set_defaults(run=cmd_plan_form)

    render_parser = sub.add_parser("render-resume", help="markdown to PDF")
    render_parser.add_argument("--input", required=True)
    render_parser.add_argument("--output", required=True)
    render_parser.add_argument("--base64-output")
    render_parser.set_defaults(run=cmd_render_resume)

    read_parser = sub.add_parser("read-resume", help="uploaded file to markdown")
    read_parser.add_argument("--file", required=True)
    read_parser.add_argument("--output", required=True)
    read_parser.set_defaults(run=cmd_read_resume)

    args = parser.parse_args(argv)
    return args.run(args)


if __name__ == "__main__":
    raise SystemExit(main())
