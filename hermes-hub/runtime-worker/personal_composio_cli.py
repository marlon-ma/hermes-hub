#!/usr/bin/env python3
"""Agent-facing Composio app-tools CLI proxy; holds no credential of any kind.

The Agent runs `app_tools.py search --query "list issues"` and the request
travels to the
Personal Tool Gateway, which holds the per-runtime broker token and enforces
the approval loop. This process holds no broker or provider credential and takes
no secret on argv; it does present the inbound gateway bearer
(HERMES_TOOL_GATEWAY_TOKEN, which the Agent already has in its env) so the
gateway can reject callers that are not this runtime's Agent (H1).

Exit codes:
  0  the gateway answered 200 (result JSON on stdout)
  2  bad usage (argument errors)
  3  approval_required (prints a single JSON approval record) or approval_pending
  1  denied / mismatch / expired / policy refusal / any other failure
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request


GATEWAY = os.environ.get("HERMES_PERSONAL_TOOL_GATEWAY", "http://personal-tool-gateway:8788").rstrip("/")
# Per-runtime bearer for the Personal Tool Gateway (H1). Injected into this
# Agent's env by provision-employee-runtimes.py; the gateway rejects a request
# without a matching Authorization: Bearer header (fail closed). This is the
# inbound gateway token, NOT the Composio broker token — that never leaves the
# sidecar.
GATEWAY_TOKEN = os.environ.get("HERMES_TOOL_GATEWAY_TOKEN", "")


def gateway_headers() -> dict[str, str]:
    headers = {"Content-Type": "application/json"}
    if GATEWAY_TOKEN:
        headers["Authorization"] = f"Bearer {GATEWAY_TOKEN}"
    return headers


# The gateway/broker already truncate results to per-tool policy ceilings;
# this is the CLI's own final bound on what can land in conversation context.
OUTPUT_LIMIT_CHARS = 256_000
_READ_LIMIT_BYTES = 2 * 1024 * 1024

# Injectable for tests.
_urlopen = urllib.request.urlopen


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="app_tools.py",
        description="Use connected apps through the Personal Tool Gateway (Composio).",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    search = subparsers.add_parser("search", help="Discover approved tools.")
    search.add_argument("--query", help="Substring to match against toolkit/tool/description.")
    search.add_argument("--toolkit", help="Limit results to one toolkit slug.")

    schema = subparsers.add_parser("schema", help="Inspect one approved tool's input schema.")
    schema.add_argument("--toolkit", required=True)
    schema.add_argument("--tool", required=True)
    schema.add_argument("--version", required=True)

    accounts = subparsers.add_parser("accounts", help="List YOUR connected accounts.")
    accounts.add_argument("--toolkit", help="Limit to one toolkit slug.")

    execute = subparsers.add_parser("execute", help="Run one approved tool against one account.")
    execute.add_argument("--toolkit", required=True)
    execute.add_argument("--tool", required=True)
    execute.add_argument("--version", required=True)
    execute.add_argument("--account", required=True, dest="account",
                         help="Explicit connected_account_id from `accounts`.")
    execute.add_argument("--args-json", default="{}", dest="args_json",
                         help="Tool arguments as a JSON object.")
    execute.add_argument("--proposal", dest="proposal",
                         help="Approval proposal id, after the owner approves.")
    return parser


def request_body(args: argparse.Namespace) -> dict[str, object]:
    if args.command == "search":
        body: dict[str, object] = {}
        if args.query:
            body["query"] = args.query
        if args.toolkit:
            body["toolkit"] = args.toolkit
        return body
    if args.command == "schema":
        return {"toolkit": args.toolkit, "tool": args.tool, "version": args.version}
    if args.command == "accounts":
        return {"toolkit": args.toolkit} if args.toolkit else {}
    try:
        arguments = json.loads(args.args_json)
    except json.JSONDecodeError as error:
        raise ValueError("--args-json must be valid JSON.") from error
    if not isinstance(arguments, dict):
        raise ValueError("--args-json must be a JSON object.")
    body = {
        "toolkit": args.toolkit,
        "tool": args.tool,
        "version": args.version,
        "connected_account_id": args.account,
        "arguments": arguments,
    }
    if args.proposal:
        body["proposal_id"] = args.proposal
    return body


def print_bounded(payload: object) -> None:
    text = json.dumps(payload, indent=2, sort_keys=True)
    if len(text) > OUTPUT_LIMIT_CHARS:
        text = json.dumps({"truncated": True, "total_chars": len(text)})
    sys.stdout.write(text + "\n")


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        body = request_body(args)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        return 2
    data = json.dumps(body, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        f"{GATEWAY}/v1/composio/{args.command}",
        data=data,
        headers=gateway_headers(),
        method="POST",
    )
    try:
        with _urlopen(request, timeout=100) as response:
            payload = json.loads(response.read(_READ_LIMIT_BYTES))
    except urllib.error.HTTPError as error:
        try:
            payload = json.loads(error.read(_READ_LIMIT_BYTES))
        except Exception:
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        code = payload.get("error")
        message = payload.get("message") or code or "Personal Tool Gateway rejected the request."
        if code == "approval_required":
            proposal_id = payload.get("proposal_id")
            if proposal_id:
                # Surface the id so the agent can re-run the IDENTICAL command
                # with `--proposal <id>` once the owner approves it in the Hub.
                # Editing anything changes the digest and the gateway refuses.
                # Terminal tools merge stderr/stdout. Keep this one parseable
                # record so the chat can render the exact approval card.
                print_bounded({"status": "approval_required", "proposal_id": proposal_id})
            else:
                print(str(message)[:2000], file=sys.stderr)
            return 3
        print(str(message)[:2000], file=sys.stderr)
        # Still waiting on the same proposal — retry the same --proposal later.
        if code == "approval_pending":
            return 3
        # denied / mismatch / expired / refused are terminal for this attempt.
        return 1
    except Exception:
        print("Personal Tool Gateway is unavailable.", file=sys.stderr)
        return 1
    print_bounded(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
