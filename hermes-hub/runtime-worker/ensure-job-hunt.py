#!/usr/bin/env python3
"""Give a Personal runtime the agent Job Hunt applies as.

Submitting an application means driving a browser: opening the company's form,
filling it, attaching a resume, clicking submit. In Hermes that capability
hangs off an agent installation and its browser policy, so Job Hunt needs one
of its own rather than borrowing another agent's.

For runtimes whose owners are on the Job Hunt allowlist, this registers a
`job-hunt` agent definition whose manifest carries the
`browser` toolset and the ATS domains, which is what
`register_runtime_agent_definition` turns into an enabled browser policy. Run
it once per runtime; running it again is a no-op.

    python3 ensure-job-hunt.py --runtime <uuid>
    python3 ensure-job-hunt.py --all        # eligible runtimes this worker serves

Reads the worker's own Supabase credentials from the environment, the same as
hermes_runtime_worker.py. Nothing is passed on the command line.
"""

from __future__ import annotations

import argparse
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from hermes_runtime_worker import HermesRuntime, SupabaseBridge  # noqa: E402
from job_hunt.browser import ATS_DOMAINS  # noqa: E402

SLUG = "job-hunt"
NAME = "Job Hunt"
DESCRIPTION = "Applies to jobs on your behalf, through the company's own application form."
INSTRUCTIONS = """You submit job applications on your owner's behalf.

You are driven by the Job Hunt pipeline, not by conversation: it hands you a
posting's apply URL, a tailored resume, and the owner's answers to the standard
application questions, and you fill the form and submit it.

Two rules govern everything you do:

  * Never answer a question the owner has not answered. A required question
    with no answer on file stops the application; it is not something to
    estimate, infer from the resume, or leave blank and hope.
  * Never accept terms, consent, or marketing checkboxes the owner has not
    explicitly agreed to.

Capture the confirmation screen after submitting. It is the only proof the
owner has that an application they never individually approved actually went
out, and to whom.
"""


def manifest() -> dict:
    return {
        "schema_version": 1,
        "slug": SLUG,
        # register_runtime_agent_definition only accepts absolute paths inside
        # the runtime skills tree (/opt/data/skills/... or a profile's skills/).
        # A relative "hawala/browser" is rejected with 23514 (seen 2026-09-04).
        "skill_path": "/opt/data/skills/hawala/browser/SKILL.md",
        # `browser` is what makes the registration create an enabled browser
        # policy at the action level a file upload needs.
        "toolsets": ["browser", "hermes-cli"],
        "cron": None,
        # The pipeline only ever visits these. The Hub narrows the stored
        # policy to this list when the owner saves their Job Hunt setup.
        "allowed_domains": ATS_DOMAINS,
        "surfaces": ["dashboard"],
    }


def ensure(bridge: SupabaseBridge, runtime_id: str) -> str | None:
    try:
        enabled = bridge.rest(
            "rpc/runtime_job_hunt_enabled",
            method="POST",
            payload={"target_runtime_id": runtime_id},
        )
    except Exception:  # noqa: BLE001 - fail closed without logging RPC credentials
        raise RuntimeError("Could not verify Job Hunt eligibility") from None
    if not isinstance(enabled, bool):
        raise RuntimeError("The Hub returned an invalid Job Hunt eligibility response")
    if not enabled:
        return None

    bridge.rest(
        "rpc/grant_runtime_worker_registrar",
        method="POST",
        payload={"target_runtime_id": runtime_id},
    )
    result = bridge.rest(
        "rpc/register_runtime_agent_definition",
        method="POST",
        payload={
            "target_runtime_id": runtime_id,
            "target_slug": SLUG,
            "target_name": NAME,
            "target_description": DESCRIPTION,
            "target_instructions": INSTRUCTIONS,
            "target_manifest": manifest(),
            "target_profile": None,
        },
    )
    if not isinstance(result, dict) or "installation_id" not in result:
        raise RuntimeError(f"The Hub did not confirm the registration: {result!r}")
    return str(result["installation_id"])


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Provision the Job Hunt agent for a Personal runtime.")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--runtime", help="Runtime UUID.")
    group.add_argument("--all", action="store_true", help="Every runtime this worker serves.")
    args = parser.parse_args(argv)

    runtime = HermesRuntime()
    bridge = SupabaseBridge(runtime.runtime_ids)
    targets = runtime.runtime_ids if args.all else [args.runtime]

    failures = 0
    for runtime_id in targets:
        try:
            installation_id = ensure(bridge, runtime_id)
            if installation_id is None:
                print(f"job_hunt_skipped runtime={runtime_id} reason=not_enabled")
            else:
                print(f"job_hunt_ready runtime={runtime_id} installation={installation_id}")
        except Exception as error:  # noqa: BLE001 - one runtime must not stop the sweep
            failures += 1
            print(f"job_hunt_failed runtime={runtime_id} {type(error).__name__}: {error}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
