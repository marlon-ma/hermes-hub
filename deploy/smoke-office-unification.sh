#!/usr/bin/env bash
# smoke-office-unification.sh — server-side smoke for the unified office stack.
#
# Runs ON the droplet as root, after a hub + office3d deploy (deploy-hub.sh
# stages and runs it automatically for staging):
#   1. resolves the company runtime from runtime-targets.json,
#   2. reads the shared bridge bearer from office3d.env (never echoed, never
#      placed on a command line — curl reads the header from a 0600 temp file),
#   3. GETs the kanban bridge read surface — board/assignees/routines/usage/
#      activity — expecting 200,
#   4. proves the write path with a create+delete task round-trip on /v1/task,
#   5. asserts the four office services are active and the office3d health URL
#      answers.
#
# Manual run:
#   ssh root@203.0.113.10 'bash -s' < deploy/smoke-office-unification.sh
#
# Non-zero exit on any failure.
set -euo pipefail

TARGETS_FILE="${HERMES_RUNTIME_TARGETS_FILE:-/home/hermes/.config/hermes-hub/runtime-targets.json}"
OFFICE_ENV="${HERMES_OFFICE3D_ENV:-/home/hermes/.config/hermes-hub/office3d.env}"
BRIDGE_URL="${HERMES_BRIDGE_URL:-http://127.0.0.1:8788}"
OFFICE_HEALTH_URL="${HERMES_OFFICE3D_HEALTH_URL:-http://127.0.0.1:3002/office3d/api/health}"
SERVICES="${HERMES_OFFICE_SMOKE_SERVICES:-hermes-hub-test hermes-runtime-worker hermes-office-adapter hermes-office3d}"

fail=0
ok()    { printf 'ok    %s\n' "$*"; }
bad()   { printf 'FAIL  %s\n' "$*"; fail=1; }
abort() { printf 'smoke-office: ABORT: %s\n' "$*" >&2; exit 1; }

[ -f "$TARGETS_FILE" ] || abort "runtime targets file not found: $TARGETS_FILE"
[ -f "$OFFICE_ENV" ] || abort "office3d env file not found: $OFFICE_ENV"
command -v curl >/dev/null 2>&1 || abort "curl is required"
command -v python3 >/dev/null 2>&1 || abort "python3 is required"

# --- 1. company runtime ------------------------------------------------------
runtime_id="$(python3 - "$TARGETS_FILE" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    targets = json.load(handle)
if not isinstance(targets, dict):
    sys.exit("runtime targets file is not an object")
company = sorted(
    runtime_id
    for runtime_id, entry in targets.items()
    if isinstance(entry, dict) and entry.get("workspace_mode") == "company"
)
if not company:
    sys.exit("no company runtime in the targets file")
print(company[0])
PY
)" || abort "could not resolve the company runtime from $TARGETS_FILE"
case "$runtime_id" in
  ""|*[!0-9a-f-]*) abort "resolved company runtime id looks invalid" ;;
esac
ok "company runtime resolved (${runtime_id})"

# --- 2. bridge bearer --------------------------------------------------------
bridge_token="$(sed -nE 's/^HERMES_HUB_BRIDGE_TOKEN=//p' "$OFFICE_ENV" | tail -n 1)"
bridge_token="${bridge_token%\"}"; bridge_token="${bridge_token#\"}"
bridge_token="${bridge_token%\'}"; bridge_token="${bridge_token#\'}"
[ -n "$bridge_token" ] || abort "HERMES_HUB_BRIDGE_TOKEN is not set in $OFFICE_ENV"
header_file="$(mktemp)"
trap 'rm -f -- "$header_file"' EXIT
chmod 0600 "$header_file"
printf 'Authorization: Bearer %s\n' "$bridge_token" > "$header_file"

bridge_get() {
  curl -fsS -m 30 -H @"$header_file" -o /dev/null "${BRIDGE_URL}$1"
}
bridge_post() {
  curl -fsS -m 90 -H @"$header_file" -H 'Content-Type: application/json' \
    --data "$2" "${BRIDGE_URL}$1"
}

# --- 3. read surface ---------------------------------------------------------
for endpoint in board assignees routines usage activity; do
  if bridge_get "/v1/${endpoint}?runtime_id=${runtime_id}"; then
    ok "GET /v1/${endpoint} 200"
  else
    bad "GET /v1/${endpoint} did not return 200"
  fi
done

# --- 4. task create+delete round-trip ---------------------------------------
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
create_payload="$(printf '{"runtime_id":"%s","op":"create","title":"Office smoke check %s (auto-deleted)"}' \
  "$runtime_id" "$stamp")"
task_id=""
if create_response="$(bridge_post /v1/task "$create_payload")"; then
  task_id="$(printf '%s' "$create_response" | python3 -c '
import json
import re
import sys

try:
    body = json.load(sys.stdin)
except ValueError:
    sys.exit("create response is not JSON")
if not isinstance(body, dict) or body.get("ok") is not True:
    sys.exit("create response is not ok")
task = body.get("task")
task_id = task.get("id") if isinstance(task, dict) else None
if not isinstance(task_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", task_id):
    sys.exit("create returned no usable task id")
print(task_id)
')" || { task_id=""; bad "POST /v1/task create returned an unusable response"; }
else
  bad "POST /v1/task create failed"
fi
if [ -n "$task_id" ]; then
  ok "POST /v1/task create (${task_id})"
  delete_payload="$(printf '{"runtime_id":"%s","op":"delete","task_id":"%s"}' \
    "$runtime_id" "$task_id")"
  delete_ok=0
  if delete_response="$(bridge_post /v1/task "$delete_payload")"; then
    printf '%s' "$delete_response" | python3 -c '
import json
import sys

try:
    body = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
if not isinstance(body, dict) or body.get("ok") is not True:
    sys.exit(1)
' && delete_ok=1 || true
  fi
  if [ "$delete_ok" -eq 1 ]; then
    ok "POST /v1/task delete (${task_id})"
  else
    bad "POST /v1/task delete failed — remove the smoke card ${task_id} manually"
  fi
fi

# --- 5. services + office3d health -------------------------------------------
for service in $SERVICES; do
  if systemctl is-active --quiet "$service"; then
    ok "$service active"
  else
    bad "$service is not active"
  fi
done

if curl -fsS -m 15 -o /dev/null "$OFFICE_HEALTH_URL"; then
  ok "office3d health (${OFFICE_HEALTH_URL})"
else
  bad "office3d health did not respond (${OFFICE_HEALTH_URL})"
fi

if [ "$fail" -eq 0 ]; then
  echo "OFFICE SMOKE OK — bridge reads, task round-trip, services, and health all pass."
else
  echo "OFFICE SMOKE FAILED — fix the FAIL lines above."
fi
exit "$fail"
