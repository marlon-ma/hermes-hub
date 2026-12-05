#!/usr/bin/env python3
"""Compare local migration files against the Supabase migration ledger.

This is the reliable replacement for `supabase migration list`, which fails on
this network with LegacyDbConfigIpv6Error (see docs/AGENT_ACCESS.md §1.5).

Sources, in order:
  1. live ledger via the Management API — needs a Hawala PAT from
     SUPABASE_ACCESS_TOKEN or the macOS keychain ("Supabase CLI", accounts
     "supabase" then "hawala");
  2. the repo snapshot at <migrations-dir>/.remote-ledger — the no-token path.
     release.sh rewrites it after every successful deploy (applied = local
     minus the deferred carve-out), so it tracks reality as long as deploys
     happen through release.sh.

Exit 0 = parity OK (outside the explicit defer list). Exit 1 = drift or an
unreadable ledger. Prints the same shape of output release.sh used to produce
so deploy logs stay greppable.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

# Supabase accepts 8-digit legacy versions (e.g. 20260808_*) and the modern
# 14-digit ones (20260808000000_*); both appear in this repo and in the live
# ledger, so compare the version prefixes as written.
VERSION_RE = re.compile(r"^(\d{8,14})_.*\.sql$")
KEYCHAIN_SERVICE = "Supabase CLI"
KEYCHAIN_ACCOUNTS = ("supabase", "hawala")  # actual item today is "supabase"
API = "https://api.supabase.com/v1/projects/{ref}/database/query"


def log(msg):
    print(f"release: {msg}")


def keychain_token():
    """Read the Supabase PAT from the macOS keychain, if present.

    On Linux droplets (the actual deploy host) there is no keychain and
    /usr/bin/security does not exist; fall back to the no-PAT snapshot path
    instead of crashing the release. Any unexpected failure is treated the
    same way — the caller's env-var and snapshot fallbacks decide.
    """
    for acct in KEYCHAIN_ACCOUNTS:
        try:
            proc = subprocess.run(
                [
                    "/usr/bin/security",
                    "find-generic-password",
                    "-s",
                    KEYCHAIN_SERVICE,
                    "-a",
                    acct,
                    "-w",
                ],
                capture_output=True,
                text=True,
            )
        except FileNotFoundError:
            # macOS-only binary; this is a Linux host — no keychain to read.
            return None
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip()
    return None


def local_versions(migrations_dir):
    versions = set()
    try:
        names = os.listdir(migrations_dir)
    except FileNotFoundError:
        print(f"release: ABORT: migrations dir not found: {migrations_dir}", file=sys.stderr)
        sys.exit(1)
    for name in names:
        match = VERSION_RE.match(name)
        if match:
            versions.add(match.group(1))
    return versions


def fetch_remote_versions(project_ref, token):
    query = {
        "query": (
            "select version from supabase_migrations.schema_migrations "
            "order by version;"
        )
    }
    req = urllib.request.Request(
        API.format(ref=project_ref),
        data=json.dumps(query).encode(),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "SupabaseCLI/2.112.0",  # Cloudflare 1010 without it
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            rows = json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        body = exc.read().decode(errors="replace")[:300]
        print(
            f"release: ABORT: Management API {exc.code} for project {project_ref}: {body}",
            file=sys.stderr,
        )
        sys.exit(1)
    except (urllib.error.URLError, TimeoutError) as exc:
        print(
            f"release: ABORT: could not reach Supabase Management API: {exc}",
            file=sys.stderr,
        )
        sys.exit(1)

    versions = set()
    if isinstance(rows, list):
        for row in rows:
            if isinstance(row, dict) and row.get("version"):
                versions.add(str(row["version"]))
            elif isinstance(row, str):
                versions.add(row)
    return versions


def read_ledger_file(path):
    versions = set()
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if line:
                versions.add(line)
    return versions


def snapshot_path(migrations_dir):
    return os.path.join(migrations_dir, ".remote-ledger")


def main():
    parser = argparse.ArgumentParser(
        description=(
            "Migration-ledger parity check: live via the Supabase Management "
            "API when a PAT is available, else the repo .remote-ledger snapshot."
        )
    )
    parser.add_argument("--migrations-dir", required=True)
    parser.add_argument("--project-ref", required=True)
    parser.add_argument(
        "--defer",
        nargs="*",
        default=[],
        help="versions intentionally not applied yet (documented carve-out)",
    )
    parser.add_argument(
        "--ledger-file",
        help=argparse.SUPPRESS,  # test/dry-run only: read remote versions from a file
    )
    args = parser.parse_args()

    local = local_versions(args.migrations_dir)
    if args.ledger_file:
        remote = read_ledger_file(args.ledger_file)
    else:
        # An explicitly empty SUPABASE_ACCESS_TOKEN opts out of the macOS
        # keychain lookup (which can hang on a locked-keychain auth prompt)
        # and falls back to the repo snapshot — the same no-PAT path that
        # already exists for hosts without the keychain.
        token = os.environ.get("SUPABASE_ACCESS_TOKEN")
        if token is None:
            token = keychain_token()
        if token:
            remote = fetch_remote_versions(args.project_ref, token)
            log("  live ledger via Management API")
        else:
            snapshot = snapshot_path(args.migrations_dir)
            remote = read_ledger_file(snapshot)
            if remote is None:
                print(
                    "release: ABORT: no Supabase PAT available and no ledger snapshot "
                    f"at {snapshot} — set SUPABASE_ACCESS_TOKEN, fix the keychain item, "
                    "or run a deploy through release.sh once to create the snapshot",
                    file=sys.stderr,
                )
                sys.exit(1)
            log(
                f"  no PAT available — using repo snapshot {os.path.basename(snapshot)} "
                "(refreshed after every successful release.sh deploy)"
            )

    deferred = {v for v in args.defer if v in (local - remote)}
    missing_remote_all = local - remote
    missing_remote = missing_remote_all - deferred
    missing_local = remote - local

    if deferred:
        log(
            "  deferred (by design, not applied yet — see each file's header): "
            + " ".join(sorted(deferred))
        )
    if missing_remote:
        log("  in repo but NOT applied remotely:")
        for version in sorted(missing_remote):
            log(f"    {version}")
    if missing_local:
        log("  applied remotely but NOT in repo:")
        for version in sorted(missing_local):
            log(f"    {version}")

    if missing_remote or missing_local:
        print(
            "release: ABORT: migration ledger drift — resolve before deploy "
            "(this 500'd /connections on 2026-08-06)",
            file=sys.stderr,
        )
        sys.exit(1)

    log("  ledger parity OK")
    sys.exit(0)


if __name__ == "__main__":
    main()
