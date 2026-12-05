#!/usr/bin/env bash
# Gated Hub release — encodes docs/AGENT_ACCESS.md §4 (and DEPLOYMENT_HANDOFF §6)
# so the three hand-won footguns become automatic checks instead of remembered ritual.
# Run from the workstation. Keeps the good rsync+symlink atomic-flip mechanics.
#
# The three gates, all bitten in production on 2026-08-06:
#   (1) migration-ledger parity — local supabase/migrations vs the remote applied
#       ledger; ANY drift ABORTS (unapplied migration once 500'd /connections).
#   (2) env sourced before build — the droplet build runs `set -a; . hub-test.env`
#       because Next inlines NEXT_PUBLIC_* at build time (missing env => dead login).
#   (3) post-deploy proof — the service's ActiveEnterTimestamp must be NEWER than the
#       deployed file mtime ("new code actually running"), then verify-boot.sh.
#
# Also: prune old releases keeping current + 2, and drop the stray rsync dir.
#
# Staged artifact: this drives irreversible production deploys over SSH. The owner
# runs it; nothing here runs in CI or in this worktree.
set -euo pipefail

# Run a remote script from a completed, owner-only file.  Do not regress this
# to `ssh ... bash -s <<EOF`: any child command which reads stdin can consume
# the remainder of that stream and make the remote shell return success before
# the symlink flip/restarts were ever parsed.
_RELEASE_ACTIVE_REMOTE_HOST=""
_RELEASE_ACTIVE_REMOTE_SCRIPT=""
_RELEASE_REMOTE_CONTROL_HOST=""
_RELEASE_REMOTE_CONTROL_DIR=""
_RELEASE_REMOTE_CONTROL_PARENT=""

_release_quote() {
  printf '%q' "$1"
}

_release_remove_remote_script() {
  local host="$1" remote_script="$2" quoted_script
  quoted_script="$(_release_quote "$remote_script")"
  ssh "$host" "rm -f -- ${quoted_script}" </dev/null
}

_release_run_remote_script() {
  local host="$1" remote_script="$2"
  shift 2
  local quoted_script stage_cmd exec_cmd quoted_arg
  local stage_rc=0 run_rc=0 cleanup_rc=0

  quoted_script="$(_release_quote "$remote_script")"
  printf -v stage_cmd '%s\n' \
    'set -euo pipefail' \
    'umask 077' \
    'set -o noclobber' \
    "exec 3>${quoted_script}" \
    'set +o noclobber' \
    'cat >&3' \
    'exec 3>&-' \
    "chmod 0700 ${quoted_script}" \
    "test -s ${quoted_script}"

  _RELEASE_ACTIVE_REMOTE_HOST="$host"
  _RELEASE_ACTIVE_REMOTE_SCRIPT="$remote_script"
  ssh "$host" "$stage_cmd" || stage_rc=$?
  if [ "$stage_rc" -ne 0 ]; then
    _release_remove_remote_script "$host" "$remote_script" || cleanup_rc=$?
    if [ "$cleanup_rc" -eq 0 ]; then
      _RELEASE_ACTIVE_REMOTE_HOST=""
      _RELEASE_ACTIVE_REMOTE_SCRIPT=""
    else
      printf 'release: WARN: could not clean failed remote script stage: %s\n' "$remote_script" >&2
    fi
    return "$stage_rc"
  fi

  exec_cmd="bash ${quoted_script}"
  for quoted_arg in "$@"; do
    quoted_arg="$(_release_quote "$quoted_arg")"
    exec_cmd="${exec_cmd} ${quoted_arg}"
  done
  exec_cmd="${exec_cmd} </dev/null"
  ssh "$host" "$exec_cmd" </dev/null || run_rc=$?
  _release_remove_remote_script "$host" "$remote_script" || cleanup_rc=$?
  if [ "$cleanup_rc" -eq 0 ]; then
    _RELEASE_ACTIVE_REMOTE_HOST=""
    _RELEASE_ACTIVE_REMOTE_SCRIPT=""
  else
    printf 'release: WARN: could not clean remote script: %s\n' "$remote_script" >&2
  fi
  if [ "$run_rc" -ne 0 ]; then
    return "$run_rc"
  fi
  return "$cleanup_rc"
}

_release_rollback_current() {
  local host="$1" rollback_script="$2" remote_base="$3"
  local failed_release="$4" previous_current="$5" hub_service="$6"
  local worker_service="$7" hub_env="$8" worker_env="$9"
  local control_dir="${10}" release_tag="${11}"
  _release_run_remote_script \
    "$host" "$rollback_script" \
    "$remote_base" "$failed_release" "$previous_current" \
    "$hub_service" "$worker_service" "$hub_env" "$worker_env" \
    "$control_dir" "$release_tag" <<'REMOTE_ROLLBACK'
#!/usr/bin/env bash
set -euo pipefail
remote_base="${1:?}"; failed_release="${2:?}"; previous_current="${3:-}"
hub_service="${4:?}"; worker_service="${5:?}"
hub_env="${6:?}"; worker_env="${7:?}"
control_dir="${8:?}"; release_tag="${9:?}"
current_link="${remote_base}/current"
current_target="$(readlink -f "$current_link" 2>/dev/null || true)"

if [ -z "$previous_current" ]; then
  echo "release: ROLLBACK FAILED: no previous current target was captured" >&2
  exit 1
fi
if [ ! -d "$previous_current" ]; then
  echo "release: ROLLBACK FAILED: previous release is missing: $previous_current" >&2
  exit 1
fi
if [ "$current_target" != "$failed_release" ] && [ "$current_target" != "$previous_current" ]; then
  echo "release: ROLLBACK REFUSED: current moved to unexpected target: ${current_target:-missing}" >&2
  exit 1
fi

rollback_next="${remote_base}/current.rollback.$$"
cleanup_rollback_next() { rm -f -- "$rollback_next"; }
trap cleanup_rollback_next EXIT
if [ "$current_target" = "$failed_release" ]; then
  ln -s "$previous_current" "$rollback_next"
  mv -Tf "$rollback_next" "$current_link"
fi

restore_identity() {
  local env_file="$1" key="$2" state_file="$3" original_line value
  [ -f "$state_file" ] || return 2
  if [ -s "$state_file" ]; then
    original_line="$(cat "$state_file")"
    case "$original_line" in
      "${key}="*) value="${original_line#*=}" ;;
      *) echo "release: ROLLBACK FAILED: invalid saved $key identity" >&2; return 1 ;;
    esac
    case "$value" in
      *[!A-Za-z0-9._:-]*) echo "release: ROLLBACK FAILED: unsafe saved $key identity" >&2; return 1 ;;
    esac
    if grep -q "^${key}=" "$env_file"; then
      sed -i "s|^${key}=.*|${key}=${value}|" "$env_file"
    else
      printf '%s=%s\n' "$key" "$value" >> "$env_file"
    fi
  else
    sed -i "/^${key}=/d" "$env_file"
  fi
}
set_identity() {
  local env_file="$1" key="$2" value="$3"
  case "$value" in
    *[!A-Za-z0-9._:-]*) echo "release: ROLLBACK FAILED: unsafe current $key identity" >&2; return 1 ;;
  esac
  if grep -q "^${key}=" "$env_file"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$env_file"
  else
    printf '%s=%s\n' "$key" "$value" >> "$env_file"
  fi
}
hub_identity_state="${control_dir}/hub-release.before"
worker_identity_state="${control_dir}/worker-release.before"
worker_install_started="${control_dir}/worker-install.started"
worker_install_completed="${control_dir}/worker-install.completed"
if [ -f "$hub_identity_state" ]; then
  restore_identity "$hub_env" SENTRY_RELEASE "$hub_identity_state"
elif [ "$current_target" = "$failed_release" ]; then
  echo "release: ROLLBACK FAILED: pre-release Hub identity state is missing" >&2
  exit 1
fi

rollback_state=""
if [ ! -f "$worker_install_started" ]; then
  if [ "$current_target" = "$failed_release" ]; then
    echo "release: ROLLBACK FAILED: Hub was flipped without a worker-install marker" >&2
    exit 1
  fi
  restore_identity "$worker_env" HERMES_RELEASE "$worker_identity_state"
  rollback_state="pre-worker"
elif [ ! -f "$worker_install_completed" ]; then
  [ "$(cat "$worker_install_started")" = "$release_tag" ] || {
    echo "release: ROLLBACK FAILED: invalid worker-install.started marker" >&2
    exit 1
  }
  # Fixed-path files may now be a mixed set. Keep the new identity honest, do
  # not restart worker/broker from possibly partial disk state, and force an
  # operator to inspect them after the old Hub is restored.
  set_identity "$worker_env" HERMES_RELEASE "$release_tag"
  rollback_state="worker-install-incomplete"
else
  [ "$(cat "$worker_install_started")" = "$release_tag" ] \
    && [ "$(cat "$worker_install_completed")" = "$release_tag" ] || {
      echo "release: ROLLBACK FAILED: invalid worker-install completion markers" >&2
      exit 1
    }
  # The installer restarted worker/broker successfully before writing the
  # completion marker. Preserve their new identity and live processes; the
  # runtime/updater phase is forward-compatible with the previous Hub.
  set_identity "$worker_env" HERMES_RELEASE "$release_tag"
  rollback_state="worker-install-completed"
fi
systemctl daemon-reload
if [ "$rollback_state" = "pre-worker" ]; then
  systemctl restart "$hub_service" "$worker_service" hermes-connection-broker
else
  systemctl restart "$hub_service"
fi
systemctl is-active "$hub_service" "$worker_service" hermes-connection-broker
restored_target="$(readlink -f "$current_link" 2>/dev/null || true)"
if [ "$restored_target" != "$previous_current" ]; then
  echo "release: ROLLBACK FAILED: current is ${restored_target:-missing}, expected $previous_current" >&2
  exit 1
fi
case "$rollback_state" in
  pre-worker)
    echo "release: rollback restored previous Hub/worker identity and restarted Hub/worker/broker"
    ;;
  worker-install-completed)
    echo "release: Hub rolled back; runtime/worker forward-compatible rollout retained"
    ;;
  worker-install-incomplete)
    echo "release: Hub rolled back; worker install was incomplete, worker/broker were NOT restarted" >&2
    echo "release: ROLLBACK INCOMPLETE: manual worker/runtime inspection required" >&2
    exit 2
    ;;
esac
echo "release: rollback current restored to $previous_current"
REMOTE_ROLLBACK
}

# Tests source this file to exercise the transport and rollback functions with
# a local fake SSH endpoint.  A sourced release script must never start a deploy.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  return 0
fi

# --- Target selection (docs/STAGING_RUNBOOK.md) ------------------------------
# --target prod     -> hermes-hub.service (3000), /home/hermes/hermes-hub, hub.env
# --target staging  -> hermes-hub-test.service (3001), /home/hermes/hermes-hub-test,
#                      hub-test.env (today's single-env stack; becomes staging at
#                      cutover per DEPLOYMENT_HANDOFF §15.4)
# No flag keeps the historical single-env behavior (= staging paths) with a WARN.
# Every value below still honors its HERMES_* env override.
TARGET=""
# Office3D (claw3d) release policy: "auto" rebuilds the office tree only when
# the claw3d/infra sources changed since the previously recorded deploy;
# --force-office3d always rebuilds, --no-office3d never does.
OFFICE3D_MODE="auto"
while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="${2:-}"; shift 2 ;;
    --target=*) TARGET="${1#--target=}"; shift ;;
    --no-office3d)
      [ "$OFFICE3D_MODE" = "force" ] \
        && { printf 'release: --no-office3d conflicts with --force-office3d\n' >&2; exit 2; }
      OFFICE3D_MODE="skip"; shift ;;
    --force-office3d)
      [ "$OFFICE3D_MODE" = "skip" ] \
        && { printf 'release: --force-office3d conflicts with --no-office3d\n' >&2; exit 2; }
      OFFICE3D_MODE="force"; shift ;;
    *) printf 'release: unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done
case "$TARGET" in
  prod)
    default_base="/home/hermes/hermes-hub"
    default_hub_env="/home/hermes/.config/hermes-hub/hub.env"
    default_hub_service="hermes-hub"
    default_hub_base_url="http://127.0.0.1:3000"
    ;;
  staging)
    default_base="/home/hermes/hermes-hub-test"
    default_hub_env="/home/hermes/.config/hermes-hub/hub-test.env"
    default_hub_service="hermes-hub-test"
    default_hub_base_url="http://127.0.0.1:3001"
    ;;
  "")
    printf 'release: WARN: no --target given; defaulting to the legacy single-env stack (staging paths)\n' >&2
    default_base="/home/hermes/hermes-hub-test"
    default_hub_env="/home/hermes/.config/hermes-hub/hub-test.env"
    default_hub_service="hermes-hub-test"
    default_hub_base_url="http://127.0.0.1:3001"
    ;;
  *) printf 'release: ABORT: --target must be staging or prod (got %s)\n' "$TARGET" >&2; exit 2 ;;
esac

# --- Config (no secrets; the droplet address is already documented in the handoff) ---
DROPLET="${HERMES_DROPLET:-root@203.0.113.10}"
REMOTE_BASE="${HERMES_REMOTE_BASE:-$default_base}"
HUB_ENV="${HERMES_HUB_ENV:-$default_hub_env}"
WORKER_ENV="${HERMES_WORKER_ENV:-/home/hermes/.config/hermes-hub/runtime-worker.env}"
KEEP_RELEASES="${HERMES_KEEP_RELEASES:-3}"   # current + 2 previous
HUB_SERVICE="${HERMES_HUB_SERVICE:-$default_hub_service}"
HUB_BASE_URL="${HERMES_HUB_BASE_URL:-$default_hub_base_url}"
WORKER_SERVICE="${HERMES_WORKER_SERVICE:-hermes-runtime-worker}"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/.." && pwd)"
hub_dir="${repo_root}/hermes-hub"
migrations_dir="${hub_dir}/supabase/migrations"
upstream_updater_source="${repo_root}/deploy/hermes-upstream-update"
verify_boot_source="${repo_root}/deploy/verify-boot.sh"

log()  { printf 'release: %s\n' "$*"; }
abort() { printf 'release: ABORT: %s\n' "$*" >&2; exit 1; }

# Gate 3 always requests an authenticated chat. The bridge service account has
# intentionally zero memberships, so an empty email can only fail after a full
# build/flip. Require a real employee before touching the droplet.
[ -n "${HERMES_SMOKE_EMAIL:-}" ] \
  || abort "HERMES_SMOKE_EMAIL is required for the authenticated --chat smoke test"
[ -f "$upstream_updater_source" ] && [ ! -L "$upstream_updater_source" ] && [ -x "$upstream_updater_source" ] \
  || abort "runtime updater must be a regular executable file: $upstream_updater_source"
[ -f "$verify_boot_source" ] && [ ! -L "$verify_boot_source" ] \
  || abort "boot assertion must be a regular file: $verify_boot_source"

# --- Single-flight: per-host serialization. flock(1) is a Linux util-linux
# binary and is not present on macOS, so use an atomic mkdir lock directory.
# If a stale lock survives a SIGKILL, remove the directory manually.
LOCK_DIR="${TMPDIR:-/tmp}/hermes-release.lock.d"
mkdir "$LOCK_DIR" 2>/dev/null || abort "another release.sh is already running (if stale: rmdir $LOCK_DIR)"
release_exit_cleanup() {
  local status=$? quoted_control quoted_control_parent control_leaf
  trap - EXIT
  if [ -n "$_RELEASE_ACTIVE_REMOTE_HOST" ] && [ -n "$_RELEASE_ACTIVE_REMOTE_SCRIPT" ]; then
    _release_remove_remote_script \
      "$_RELEASE_ACTIVE_REMOTE_HOST" "$_RELEASE_ACTIVE_REMOTE_SCRIPT" \
      >/dev/null 2>&1 || true
  fi
  if [ -n "$_RELEASE_REMOTE_CONTROL_HOST" ] && [ -n "$_RELEASE_REMOTE_CONTROL_DIR" ]; then
    case "$_RELEASE_REMOTE_CONTROL_DIR" in
      "${_RELEASE_REMOTE_CONTROL_PARENT}/"*)
        control_leaf="${_RELEASE_REMOTE_CONTROL_DIR#${_RELEASE_REMOTE_CONTROL_PARENT}/}"
        case "$control_leaf" in
          ""|*/*|*[!A-Za-z0-9._:-]*) ;;
          *)
            quoted_control="$(_release_quote "$_RELEASE_REMOTE_CONTROL_DIR")"
            quoted_control_parent="$(_release_quote "$_RELEASE_REMOTE_CONTROL_PARENT")"
            ssh "$_RELEASE_REMOTE_CONTROL_HOST" \
              "rm -rf -- ${quoted_control}; rmdir -- ${quoted_control_parent} 2>/dev/null || true" \
              </dev/null >/dev/null 2>&1 || true
            ;;
        esac
        ;;
    esac
  fi
  rmdir "$LOCK_DIR" 2>/dev/null || true
  exit "$status"
}
trap release_exit_cleanup EXIT

[ -d "$hub_dir" ] || abort "hub dir not found: $hub_dir"
[ -d "$migrations_dir" ] || abort "migrations dir not found: $migrations_dir"

git_sha="$(git -C "$repo_root" rev-parse --short HEAD 2>/dev/null || echo unknown)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
release_dir="${REMOTE_BASE}/releases/${stamp}"
# Release identity for error tracking: release.sh is the single writer of
# SENTRY_RELEASE (hub env) and HERMES_RELEASE (worker env) — see .env.example.
release_tag="${stamp}-${git_sha}"

# Staging and prod are DIFFERENT Supabase projects; gate 1 diffs against
# whichever project is currently linked. When the expected ref is pinned
# (HERMES_SUPABASE_PROJECT_REF, see docs/STAGING_RUNBOOK.md), refuse to deploy
# against the wrong one.
if [ -n "${HERMES_SUPABASE_PROJECT_REF:-}" ]; then
  linked_ref="$(cat "${hub_dir}/supabase/.temp/project-ref" 2>/dev/null || true)"
  [ "$linked_ref" = "$HERMES_SUPABASE_PROJECT_REF" ] \
    || abort "linked supabase project is '${linked_ref:-none}' but HERMES_SUPABASE_PROJECT_REF=${HERMES_SUPABASE_PROJECT_REF} — run: (cd hermes-hub && supabase link --project-ref ${HERMES_SUPABASE_PROJECT_REF})"
fi

# ---------------------------------------------------------------------------
# GATE 1 (PRE): migration-ledger parity. Local file versions vs remote applied.
#
# DEFERRED_MIGRATION_VERSIONS (S9, 20260807 integration review): migrations
# that are deliberately NOT applied at the same time as the Hub deploy that
# ships them, because the currently-live Hub build still depends on what
# they remove. Each entry here must have a migration file whose own header
# explains the exact runbook step that applies it later — see
# 20260807236000_drop_legacy_tasks_table.sql. This is a one-migration,
# explicitly-listed carve-out, NOT a general escape hatch: every other
# migration is still held to full ledger parity, and an entry here stops
# mattering the moment it actually gets applied (it just shows up in the
# remote ledger like normal and the exception has nothing left to exempt).
# ---------------------------------------------------------------------------
DEFERRED_MIGRATION_VERSIONS="20260807236000"

log "gate 1: migration-ledger parity"
# The checker queries the ledger through the Management API
# (docs/AGENT_ACCESS.md §1.5) — `supabase migration list` fails on this
# network with LegacyDbConfigIpv6Error. The DEFERRED_MIGRATION_VERSIONS
# carve-out above is passed through unchanged (controlled constant; unquoted
# split is intentional).
ledger_check="${script_dir}/check-migration-ledger.py"
[ -f "$ledger_check" ] || abort "migration ledger checker not found: $ledger_check"
project_ref="$(cat "${hub_dir}/supabase/.temp/project-ref" 2>/dev/null || true)"
[ -n "$project_ref" ] || abort "linked supabase project unknown — run: (cd hermes-hub && supabase link --project-ref <ref>)"
python3 "$ledger_check" \
  --migrations-dir "$migrations_dir" \
  --project-ref "$project_ref" \
  --defer $DEFERRED_MIGRATION_VERSIONS

# ---------------------------------------------------------------------------
# rsync the tree to a fresh release dir (documented excludes).
# ---------------------------------------------------------------------------
log "rsync -> ${release_dir}"
quoted_release_dir="$(_release_quote "$release_dir")"
quoted_rsync_release_dir="$(_release_quote "${release_dir}/")"
quoted_rsync_worker_dir="$(_release_quote "${release_dir}/runtime-worker/")"
ssh "$DROPLET" "install -d -o hermes -g hermes -- ${quoted_release_dir}" </dev/null
rsync -az --delete \
  --exclude '.git' \
  --exclude '.env*' \
  --exclude '.netlify' \
  --exclude 'node_modules' \
  --exclude '.next' \
  --exclude '.next-ui' \
  --exclude '.venv' \
  --exclude '__pycache__' \
  --exclude 'test-results' \
  --exclude 'playwright-report' \
  --exclude '*.tsbuildinfo' \
  "${hub_dir}/" "${DROPLET}:${quoted_rsync_release_dir}"
# The updater and reconciler unit are intentionally canonical at repo/deploy
# while releases rsync only hermes-hub/. Stage them explicitly so the worker
# installer cannot retain an older host copy or leave the existing runtime
# fleet on an older reconciliation contract.
rsync -az \
  "$upstream_updater_source" \
  "${repo_root}/deploy/hermes-runtime-reconciler.service" \
  "${DROPLET}:${quoted_rsync_worker_dir}"

# Finish ownership changes before staging any privileged script. Never execute
# a root script below REMOTE_BASE/release_dir: those parents are writable by
# hermes, which could rename/swap a root-owned entry. /run/hermes-release and
# this release's child are both root-owned 0700.
release_control_parent="/run/hermes-release"
release_control_dir="${release_control_parent}/${release_tag}"
sealed_payload_dir="${release_control_dir}/payload"
activation_script="${release_control_dir}/activate.sh"
gate_script="${release_control_dir}/gate-3.sh"
rollback_script="${release_control_dir}/rollback.sh"
quoted_control_dir="$(_release_quote "$release_control_dir")"
quoted_control_parent="$(_release_quote "$release_control_parent")"
quoted_sealed_payload="$(_release_quote "$sealed_payload_dir")"
prepare_remote_cmd="set -euo pipefail
chown -R hermes:hermes -- ${quoted_release_dir}
install -d -o root -g root -m 0700 -- ${quoted_control_parent}
install -d -o root -g root -m 0700 -- ${quoted_control_dir}
install -d -o root -g root -m 0700 -- ${quoted_sealed_payload}/runtime-worker ${quoted_sealed_payload}/infra/runtime ${quoted_sealed_payload}/infra/hub ${quoted_sealed_payload}/agent-plugins ${quoted_sealed_payload}/lib/composio
test \"\$(stat -c %U ${quoted_control_parent})\" = root
test \"\$(stat -c %a ${quoted_control_parent})\" = 700
test \"\$(stat -c %U ${quoted_control_dir})\" = root
test \"\$(stat -c %a ${quoted_control_dir})\" = 700"
ssh "$DROPLET" "$prepare_remote_cmd" </dev/null
_RELEASE_REMOTE_CONTROL_HOST="$DROPLET"
_RELEASE_REMOTE_CONTROL_DIR="$release_control_dir"
_RELEASE_REMOTE_CONTROL_PARENT="$release_control_parent"

# Privileged installation and smoke payloads are transferred independently
# into the root-only control tree. Root must never execute a script from the
# hermes-owned release/build directory (TOCTOU via rename under a writable
# ancestor). The Hub itself still builds and runs from release_dir as hermes.
quoted_sealed_runtime_worker="$(_release_quote "${sealed_payload_dir}/runtime-worker/")"
quoted_sealed_infra_runtime="$(_release_quote "${sealed_payload_dir}/infra/runtime/")"
quoted_sealed_infra_hub="$(_release_quote "${sealed_payload_dir}/infra/hub/")"
# install-runtime-worker.sh also installs the hawala-memory and hawala-jev
# plugins (the provisioner's --hawala-memory / --hawala-jev defaults) and the
# Composio policy catalog (the broker bind-mounts it). All live outside
# runtime-worker/ and infra/runtime/,
# so they have to be sealed too or the installer aborts mid-activation on a
# missing source — which is exactly how the 20260825T185601Z release failed.
quoted_sealed_agent_plugins="$(_release_quote "${sealed_payload_dir}/agent-plugins/")"
quoted_sealed_lib_composio="$(_release_quote "${sealed_payload_dir}/lib/composio/")"
rsync -az --delete \
  "${hub_dir}/runtime-worker/" "${DROPLET}:${quoted_sealed_runtime_worker}"
rsync -az --delete \
  "${hub_dir}/infra/runtime/" "${DROPLET}:${quoted_sealed_infra_runtime}"
rsync -az --delete \
  "${hub_dir}/agent-plugins/" "${DROPLET}:${quoted_sealed_agent_plugins}"
rsync -az \
  "${hub_dir}/lib/composio/policy-catalog.json" "${DROPLET}:${quoted_sealed_lib_composio}"
rsync -az \
  "${hub_dir}/infra/hub/smoke-test.py" "${DROPLET}:${quoted_sealed_infra_hub}"
rsync -az \
  "$upstream_updater_source" \
  "${repo_root}/deploy/hermes-runtime-reconciler.service" \
  "${DROPLET}:${quoted_sealed_runtime_worker}"
# The reboot assertion ships with every release and is installed/refreshed to
# /usr/local/sbin during activation, so Gate 3 never has to WARN about it.
quoted_sealed_root="$(_release_quote "${sealed_payload_dir}/")"
rsync -az \
  "$verify_boot_source" \
  "${DROPLET}:${quoted_sealed_root}"
sealed_installer="$(_release_quote "${sealed_payload_dir}/runtime-worker/install-runtime-worker.sh")"
sealed_updater="$(_release_quote "${sealed_payload_dir}/runtime-worker/hermes-upstream-update")"
sealed_reconciler_unit="$(_release_quote "${sealed_payload_dir}/runtime-worker/hermes-runtime-reconciler.service")"
sealed_smoke="$(_release_quote "${sealed_payload_dir}/infra/hub/smoke-test.py")"
sealed_verify_boot="$(_release_quote "${sealed_payload_dir}/verify-boot.sh")"
seal_remote_cmd="set -euo pipefail
chown -R root:root -- ${quoted_sealed_payload}
chmod -R go-w -- ${quoted_sealed_payload}
for required in ${sealed_installer} ${sealed_updater} ${sealed_reconciler_unit} ${sealed_smoke} ${sealed_verify_boot}; do
  test -f \"\$required\" && test ! -L \"\$required\" \\
    || { echo \"release: ABORT: sealed payload is missing or unsafe: \$required\" >&2; exit 1; }
done
# /run is intentionally mounted noexec.  Validate executable permission bits
# without X_OK, then invoke the root-owned shell installer through /bin/bash.
for executable_source in ${sealed_installer} ${sealed_updater}; do
  mode=\"\$(stat -c %a \"\$executable_source\")\"
  case \"\$mode\" in
    *[1357][0-7][0-7]|*[0-7][1357][0-7]|*[0-7][0-7][1357]) ;;
    *) echo \"release: ABORT: sealed executable has no execute permission bits: \$executable_source\" >&2; exit 1 ;;
  esac
done"
ssh "$DROPLET" "$seal_remote_cmd" </dev/null

quoted_current_link="$(_release_quote "${REMOTE_BASE}/current")"
previous_current="$(ssh "$DROPLET" "readlink -f -- ${quoted_current_link} 2>/dev/null || true" </dev/null)"
case "$previous_current" in
  *$'\n'*) abort "current target contains a newline; refusing unsafe release state" ;;
esac

# Read the last recorded deploy BEFORE this release appends its own row: the
# office3d step after Gate 3 diffs the claw3d/infra tree against the sha that
# was actually live. A missing/unparseable row (fresh stack, sha "unknown")
# degrades to "" and the office3d step then rebuilds rather than guesses.
quoted_deploy_log="$(_release_quote "${REMOTE_BASE}/releases/DEPLOYS.log")"
prev_deployed_sha="$(ssh "$DROPLET" "tail -n 1 -- ${quoted_deploy_log} 2>/dev/null | cut -f2" </dev/null || true)"
case "$prev_deployed_sha" in
  *[!0-9a-f]*) prev_deployed_sha="" ;;
esac

# ---------------------------------------------------------------------------
# GATE 2: build ON the droplet with the env SOURCED FIRST (NEXT_PUBLIC_* inline).
# Then install worker/broker, flip the symlink, restart all three services.
# ---------------------------------------------------------------------------
log "gate 2: build with env sourced, then atomic flip + restart"
activation_rc=0
_release_run_remote_script \
  "$DROPLET" "$activation_script" \
  "$release_dir" "$HUB_ENV" "$REMOTE_BASE" "$HUB_SERVICE" \
  "$WORKER_SERVICE" "$WORKER_ENV" "$release_tag" "$previous_current" \
  "$release_control_dir" "$sealed_payload_dir" \
  <<'REMOTE_ACTIVATION' || activation_rc=$?
#!/usr/bin/env bash
set -euo pipefail
release_dir="$1"; hub_env="$2"; remote_base="$3"; hub_service="$4"
worker_service="$5"; worker_env="$6"; release_tag="$7"; previous_current="${8:-}"
control_dir="${9:?}"
sealed_payload_dir="${10:?}"

# Stamp the release identity into the env files BEFORE the build/source so the
# hub inlines/reads SENTRY_RELEASE and the worker gets HERMES_RELEASE on its
# next start. Idempotent replace-or-append; the env files never enter git.
stamp_env() {
  local file="$1" key="$2" value="$3"
  [ -f "$file" ] || return 0
  if grep -q "^${key}=" "$file"; then
    sed -i "s|^${key}=.*|${key}=${value}|" "$file"
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}
capture_identity() {
  local file="$1" key="$2" state_file="$3"
  if [ -f "$file" ] && grep -q "^${key}=" "$file"; then
    grep "^${key}=" "$file" | tail -n 1 > "$state_file"
  else
    : > "$state_file"
  fi
  chmod 0600 "$state_file"
}
mark_control_state() {
  local state_file="$1" value="$2" next_file="${1}.next"
  printf '%s\n' "$value" > "$next_file"
  chmod 0600 "$next_file"
  mv -f "$next_file" "$state_file"
}
capture_identity "$hub_env" SENTRY_RELEASE "${control_dir}/hub-release.before"
capture_identity "$worker_env" HERMES_RELEASE "${control_dir}/worker-release.before"
stamp_env "$hub_env" SENTRY_RELEASE "$release_tag"
stamp_env "$worker_env" HERMES_RELEASE "$release_tag"
printf '%s\n' "$release_tag" > "${release_dir}/.release-identity"
chmod 0444 "${release_dir}/.release-identity"
# Install/refresh the reboot assertion from the sealed root payload so the
# Gate 3 "verify-boot.sh not installed" WARN can never fire again. Idempotent
# copy + chmod; /run is noexec but install(1) only reads the source there.
install -o root -g root -m 0755 -- "${sealed_payload_dir}/verify-boot.sh" /usr/local/sbin/verify-boot.sh
node_bin="/home/hermes/.hermes/node/bin/corepack"
# corepack's shebang is `#!/usr/bin/env node`; sudo resets PATH, so node's own
# bin dir must ride along or the build dies with "env: 'node': No such file".
node_path="/home/hermes/.hermes/node/bin:/usr/local/bin:/usr/bin:/bin"
cd "$release_dir"
sudo -u hermes -H env PATH="$node_path" "$node_bin" pnpm install --frozen-lockfile
# GATE 2: source the env into the build so NEXT_PUBLIC_* is inlined. `set -a` exports
# every var; sudo --preserve-env carries them into the hermes-owned build.
set -a; . "$hub_env"; set +a
sudo -u hermes -H --preserve-env="$(sed -nE 's/^([A-Za-z_][A-Za-z0-9_]*)=.*/\1/p' "$hub_env" | paste -sd, -)" \
  env PATH="$node_path" "$node_bin" pnpm build
# Worker/broker code from this same checkout. Keep the continuous reconciler
# stopped between its synchronous convergence gate and the runtime image roll:
# otherwise its immediate first cycle can race the updater for container
# restarts. The EXIT trap restores the loop even when a later release gate
# aborts.
resume_runtime_reconciler=1
restore_runtime_reconciler() {
  if [ "$resume_runtime_reconciler" = "1" ]; then
    systemctl start hermes-runtime-reconciler.service >/dev/null 2>&1 || true
  fi
}
trap restore_runtime_reconciler EXIT
mark_control_state "${control_dir}/worker-install.started" "$release_tag"
sudo env HERMES_START_RUNTIME_RECONCILER=0 \
  /bin/bash "${sealed_payload_dir}/runtime-worker/install-runtime-worker.sh"
mark_control_state "${control_dir}/worker-install.completed" "$release_tag"
# Runtime protocol goes first. A Hub build that requires session-chat-v1 must
# never become live while the fleet still has upstream-only images. Keep the
# current upstream revision, apply the release's root-owned patch, canary it,
# roll every live runtime, verify real container inventory, and publish the
# manifest. Any failure aborts before the Hub symlink flip.
sudo /usr/local/sbin/hermes-upstream-update \
  --install --repatch-current --skip-soak --no-notify
systemctl start hermes-runtime-reconciler.service
resume_runtime_reconciler=0
trap - EXIT
current_before="$(readlink -f "${remote_base}/current" 2>/dev/null || true)"
if [ "$current_before" != "$previous_current" ]; then
  echo "release: ABORT: current changed concurrently (expected ${previous_current:-missing}, got ${current_before:-missing})" >&2
  exit 1
fi
ln -sfn "$release_dir" "${remote_base}/current.next"
mv -Tf "${remote_base}/current.next" "${remote_base}/current"
systemctl daemon-reload
systemctl restart "$hub_service" "$worker_service" hermes-connection-broker
# Personal tool-gateway containers load their code from /opt/data/.hub/*.py at
# process start, so a release that stages new gateway code must also restart
# them or the old process keeps running stale logic (2026-08-08: the Gmail
# invalid_grant fix was staged but the Aug-07 process did not load it).
# Rootless docker as the hermes user; non-fatal so zero gateways or a transient
# socket failure cannot turn a successful activation into a rollback under
# pipefail.
gateway_names=""
if ! gateway_names="$(sudo -u hermes env XDG_RUNTIME_DIR=/run/user/1000 \
  DOCKER_HOST=unix:///run/user/1000/docker.sock \
  docker ps --format '{{.Names}}' 2>/dev/null)"; then
  echo "release: WARN: could not enumerate tool gateways" >&2
else
  while IFS= read -r gw; do
    [ -n "$gw" ] || continue
    case "$gw" in
      *tool-gateway*)
        sudo -u hermes env XDG_RUNTIME_DIR=/run/user/1000 \
          DOCKER_HOST=unix:///run/user/1000/docker.sock \
          docker restart "$gw" >/dev/null 2>&1 || echo "release: WARN: could not restart $gw" >&2
        ;;
    esac
  done <<<"$gateway_names"
fi
REMOTE_ACTIVATION
if [ "$activation_rc" -ne 0 ]; then
  log "activation failed (rc=${activation_rc}); rolling current back before abort"
  rollback_rc=0
  _release_rollback_current \
    "$DROPLET" "$rollback_script" "$REMOTE_BASE" "$release_dir" \
    "$previous_current" "$HUB_SERVICE" "$WORKER_SERVICE" \
    "$HUB_ENV" "$WORKER_ENV" "$release_control_dir" "$release_tag" || rollback_rc=$?
  if [ "$rollback_rc" -ne 0 ]; then
    abort "activation failed (rc=${activation_rc}) AND rollback failed (rc=${rollback_rc}); manual recovery required"
  fi
  abort "activation failed (rc=${activation_rc}); Hub rollback completed; see rollback state above"
fi

# ---------------------------------------------------------------------------
# GATE 3 (POST): the deployed code is actually the running code, then boot assert.
# ActiveEnterTimestamp of the worker must be NEWER than its installed file mtime.
# ---------------------------------------------------------------------------
log "gate 3: exact current + Hub/worker release identity + verify-boot"
gate_rc=0
_release_run_remote_script \
  "$DROPLET" "$gate_script" \
  "$HUB_SERVICE" "$WORKER_SERVICE" "$REMOTE_BASE" "$HUB_ENV" \
  "${HERMES_SMOKE_EMAIL:-}" "$release_dir" "$release_tag" \
  "${sealed_payload_dir}/infra/hub/smoke-test.py" "$HUB_BASE_URL" \
  <<'REMOTE_GATE_3' || gate_rc=$?
#!/usr/bin/env bash
set -euo pipefail
hub_service="${1:?}"; worker_service="${2:?}"; remote_base="${3:?}"
hub_env="${4:?}"; smoke_email="${5:-}"; release_dir="${6:?}"; release_tag="${7:?}"
smoke_script="${8:?}"
hub_base_url="${9:?}"
worker_file="/home/hermes/.local/lib/hermes-hub/hermes_runtime_worker.py"
hub_artifact="${release_dir}/.next/BUILD_ID"
identity_file="${release_dir}/.release-identity"

current_target="$(readlink -f "${remote_base}/current" 2>/dev/null || true)"
if [ "$current_target" != "$release_dir" ]; then
  echo "release: ABORT: current is ${current_target:-missing}, expected exactly $release_dir" >&2
  exit 1
fi
if [ ! -f "$identity_file" ] || [ "$(cat "$identity_file")" != "$release_tag" ]; then
  echo "release: ABORT: release identity marker does not equal $release_tag" >&2
  exit 1
fi
systemctl is-active \
  "$hub_service" "$worker_service" hermes-connection-broker \
  hermes-runtime-reconciler
systemctl is-enabled hermes-runtime-reconciler

assert_started_after_artifact() {
  local service="$1" artifact="$2" label="$3" started started_epoch artifact_epoch
  [ -f "$artifact" ] || { echo "release: ABORT: missing $label artifact: $artifact" >&2; exit 1; }
  started="$(systemctl show -p ActiveEnterTimestamp --value "$service")"
  started_epoch="$(date -d "$started" +%s 2>/dev/null || echo 0)"
  artifact_epoch="$(stat -c %Y "$artifact" 2>/dev/null || echo 0)"
  if [ "$started_epoch" -eq 0 ] || [ "$artifact_epoch" -eq 0 ] || [ "$started_epoch" -lt "$artifact_epoch" ]; then
    echo "release: ABORT: $label started ($started) before artifact mtime ($artifact_epoch)" >&2
    exit 1
  fi
}

assert_process_identity() {
  local service="$1" key="$2" value="$3" label="$4" pid process_env
  pid="$(systemctl show -p MainPID --value "$service")"
  case "$pid" in ''|0|*[!0-9]*) echo "release: ABORT: $label has no live MainPID" >&2; exit 1 ;; esac
  process_env="$(tr '\0' '\n' < "/proc/${pid}/environ")"
  if ! grep -Fxq -- "${key}=${value}" <<<"$process_env"; then
    echo "release: ABORT: $label process identity is not ${key}=${value}" >&2
    exit 1
  fi
  printf '%s' "$pid"
}

assert_started_after_artifact "$hub_service" "$hub_artifact" "Hub"
assert_started_after_artifact "$hub_service" "$identity_file" "Hub identity"
assert_started_after_artifact "$worker_service" "$worker_file" "worker"
assert_started_after_artifact "$worker_service" "$identity_file" "worker identity"
hub_pid="$(assert_process_identity "$hub_service" SENTRY_RELEASE "$release_tag" Hub)"
assert_process_identity "$worker_service" HERMES_RELEASE "$release_tag" worker >/dev/null
hub_cwd="$(readlink -f "/proc/${hub_pid}/cwd" 2>/dev/null || true)"
if [ "$hub_cwd" != "$release_dir" ]; then
  echo "release: ABORT: Hub cwd is ${hub_cwd:-missing}, expected $release_dir" >&2
  exit 1
fi
echo "release: exact current and Hub/worker release identity confirmed: $release_tag"

# The authenticated smoke is mandatory and runs only from the sealed root
# payload, never from the hermes-writable release source tree.
if [ ! -f "$smoke_script" ] || [ -L "$smoke_script" ]; then
  echo "release: ABORT: sealed smoke test is missing or unsafe" >&2
  exit 1
fi
python3 "$smoke_script" \
  --base-url "$hub_base_url" \
  --hub-env "$hub_env" \
  --worker-env /home/hermes/.config/hermes-hub/runtime-worker.env \
  --workspace personal --chat \
  --admin-env "$hub_env" --email "$smoke_email" \
  || { echo "release: ABORT: smoke test failed" >&2; exit 1; }

# boot assertion (installed by the reboot-survivability stream); warn if absent
if [ -x /usr/local/sbin/verify-boot.sh ]; then
  /usr/local/sbin/verify-boot.sh || { echo "release: ABORT: verify-boot.sh failed" >&2; exit 1; }
else
  echo "release: WARN: /usr/local/sbin/verify-boot.sh not installed — skipping boot assertion"
fi
REMOTE_GATE_3
if [ "$gate_rc" -ne 0 ]; then
  log "gate 3 failed (rc=${gate_rc}); rolling current back"
  rollback_rc=0
  _release_rollback_current \
    "$DROPLET" "$rollback_script" "$REMOTE_BASE" "$release_dir" \
    "$previous_current" "$HUB_SERVICE" "$WORKER_SERVICE" \
    "$HUB_ENV" "$WORKER_ENV" "$release_control_dir" "$release_tag" || rollback_rc=$?
  if [ "$rollback_rc" -ne 0 ]; then
    abort "gate 3 failed (rc=${gate_rc}) AND rollback failed (rc=${rollback_rc}); manual recovery required"
  fi
  abort "gate 3 failed (rc=${gate_rc}); Hub rollback completed; see rollback state above"
fi

# ---------------------------------------------------------------------------
# Office3D (claw3d) release tree. The office units run from
# /home/hermes/office3d/current, which hub releases never touch, so a hub
# deploy that changed claw3d/ (or the infra/hub deploy script itself) must
# also roll the office tree or the live office keeps serving stale code.
#
# Decision: diff hermes-hub/claw3d + hermes-hub/infra/hub between the sha the
# droplet last recorded in DEPLOYS.log and what this release just shipped.
# release.sh ships the WORKING TREE, not HEAD, so the diff compares the
# recorded sha against the worktree (covers committed and uncommitted edits).
#
# This runs BEFORE record/prune on purpose: an office3d failure aborts loudly
# with the hub release live but unrecorded, so the next deploy still diffs
# from the old sha and retries the office3d rebuild automatically.
# ---------------------------------------------------------------------------
office3d_run=0
office3d_reason=""
if [ "$OFFICE3D_MODE" = "skip" ]; then
  log "office3d: skipped (--no-office3d)"
elif [ "$TARGET" = "prod" ]; then
  log "office3d: skipped (the prod stack has no office3d release tree)"
elif [ "$OFFICE3D_MODE" = "force" ]; then
  office3d_run=1; office3d_reason="--force-office3d"
elif [ -z "$prev_deployed_sha" ]; then
  office3d_run=1; office3d_reason="no previously recorded deploy sha in DEPLOYS.log"
elif ! git -C "$repo_root" cat-file -e "${prev_deployed_sha}^{commit}" 2>/dev/null; then
  office3d_run=1; office3d_reason="previously deployed sha ${prev_deployed_sha} is unknown to this checkout"
elif ! git -C "$repo_root" diff --quiet "$prev_deployed_sha" -- hermes-hub/claw3d hermes-hub/infra/hub; then
  office3d_run=1; office3d_reason="claw3d/infra tree changed since ${prev_deployed_sha}"
else
  log "office3d: unchanged since ${prev_deployed_sha} — skipping rebuild (override: --force-office3d)"
fi
if [ "$office3d_run" -eq 1 ]; then
  log "office3d: deploying (${office3d_reason})"
  quoted_office3d_script="$(_release_quote "${REMOTE_BASE}/current/infra/hub/deploy-office3d.sh")"
  office3d_rc=0
  ssh "$DROPLET" "${quoted_office3d_script} </dev/null" </dev/null || office3d_rc=$?
  if [ "$office3d_rc" -ne 0 ]; then
    abort "office3d deploy/health gate FAILED (rc=${office3d_rc}) — the hub release ${stamp} is live but NOT recorded; fix office3d and re-run the deploy (it will retry office3d automatically, or use --force-office3d)"
  fi
  log "office3d: deployed and healthy"
fi

# ---------------------------------------------------------------------------
# Record + prune only releases proven successful after Gate 3. Failed/unmarked
# staging directories never consume rollback slots and are retained for manual
# inspection/cleanup rather than displacing the previous known-good release.
# ---------------------------------------------------------------------------
log "record deploy + prune releases (keep ${KEEP_RELEASES})"
prune_helper="${script_dir}/prune-successful-releases.py"
[ -f "$prune_helper" ] || abort "release prune helper not found: $prune_helper"
prune_remote_cmd="python3 - \
  --base $(_release_quote "$REMOTE_BASE") \
  --stamp $(_release_quote "$stamp") \
  --git-sha $(_release_quote "$git_sha") \
  --keep $(_release_quote "$KEEP_RELEASES")"
ssh "$DROPLET" "$prune_remote_cmd" < "$prune_helper"

# ---------------------------------------------------------------------------
# Refresh the no-token migration ledger snapshot. After a successful deploy,
# every non-deferred local migration is applied, so the snapshot is exactly
# (local versions - deferred) — no Supabase access needed. GATE 1 falls back
# to this file when no PAT is available (deploy/check-migration-ledger.py).
# ---------------------------------------------------------------------------
log "refresh migration ledger snapshot (${migrations_dir}/.remote-ledger)"
{
  ls "$migrations_dir" | sed -nE 's/^([0-9]+)_.*\.sql$/\1/p' | sort -u
  [ -n "$DEFERRED_MIGRATION_VERSIONS" ] && printf '%s\n' $DEFERRED_MIGRATION_VERSIONS
} | sort | uniq -u > "${migrations_dir}/.remote-ledger"

# Best-effort deploy note to Slack #saad-ops so deploys sit in the same channel as
# failures (correlation for free). No-op when the env/token is absent.
if [ -f /root/.hermes-alert.env ] && [ -x /usr/local/sbin/hermes-alert ]; then
  set -a; . /root/.hermes-alert.env; set +a
  if [ -n "${MY_SAAD_SLACK_BOT_TOKEN:-}" ] && [ -n "${OPS_SLACK_CHANNEL_ID:-}" ]; then
    curl -fsS -X POST https://slack.com/api/chat.postMessage \
      -H "Authorization: Bearer ${MY_SAAD_SLACK_BOT_TOKEN}" \
      -H 'Content-Type: application/json; charset=utf-8' \
      -d "{\"channel\":\"${OPS_SLACK_CHANNEL_ID}\",\"text\":\":package: deploy ${stamp} (${git_sha})\"}" \
      >/dev/null || true
  fi
fi

log "release ${stamp} (${git_sha}) complete"
