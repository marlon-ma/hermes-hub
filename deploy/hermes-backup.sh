#!/usr/bin/env bash
# Nightly consistent snapshot of every Hermes runtime home + the run ledger.
#
# Runs as root (the runtime volumes are 0700 subuid-owned — host uid 109999 —
# so the hermes user cannot read another employee's state; the timer is root).
# Driven by hermes-backup.timer (OnCalendar 03:30 America/New_York, Persistent).
#
# What it does, per DEPLOYMENT_HANDOFF §13:
#   - For each home under /home/hermes/runtimes/data/*, invoke the (generalized)
#     runtime_storage_snapshot.py which snapshots state.db + kanban.db + every
#     profiles/*/state.db via SQLite's online backup API (safe during writes),
#     plus SOUL.md / config.yaml / memories / sessions for the home and each profile.
#   - Retains 7 daily + 4 weekly snapshots on-disk (pruned below).
#   - Is DOCUMENTED to pipe the whole snapshot tree off-site with restic (see the
#     offsite_restic note at the bottom). This script never embeds a secret; the
#     restic repo password lives only in /root/.hermes-backup.env (0600 root).
#
# Deliberately NOT backed up: /home/hermes/runtimes/cron-outbox — it is a display
# cache only (DEPLOYMENT_HANDOFF §4: 不需要备份).
#
# This is a staged artifact. Install with:
#   install -m 0700 deploy/hermes-backup.sh /usr/local/sbin/hermes-backup.sh
# It performs irreversible production I/O; the owner runs it on the droplet.
set -euo pipefail

DATA_ROOT="${HERMES_DATA_ROOT:-/home/hermes/runtimes/data}"
BACKUP_ROOT="${HERMES_BACKUP_ROOT:-/home/hermes/runtimes/backups/scheduled}"
SNAPSHOT_TOOL="${HERMES_SNAPSHOT_TOOL:-/home/hermes/.local/lib/hermes-hub/runtime_storage_snapshot.py}"
KEEP_DAILY="${HERMES_BACKUP_KEEP_DAILY:-7}"
KEEP_WEEKLY="${HERMES_BACKUP_KEEP_WEEKLY:-4}"

log() { printf 'hermes-backup: %s\n' "$*"; }
fail() { printf 'hermes-backup: ERROR: %s\n' "$*" >&2; exit 1; }

[ -d "$DATA_ROOT" ] || fail "data root not found: $DATA_ROOT"
[ -f "$SNAPSHOT_TOOL" ] || fail "snapshot tool not found: $SNAPSHOT_TOOL (install runtime_storage_snapshot.py)"

stamp="$(date -u +%Y-%m-%dT%H%M%SZ)"
target_root="${BACKUP_ROOT}/${stamp}"
install -d -m 0700 "$target_root"

total_files=0
total_bytes=0
homes=0

for home in "$DATA_ROOT"/*/; do
  [ -d "$home" ] || continue
  name="$(basename "$home")"
  # A runtime mid-provisioning has no state.db yet — skip it rather than emit an
  # empty snapshot dir the destination-exists guard would later trip over.
  if [ ! -f "${home}state.db" ] && [ ! -d "${home}profiles" ]; then
    log "skip ${name}: no state.db and no profiles (provisioning in flight?)"
    continue
  fi
  dest="${target_root}/${name}"
  # runtime_storage_snapshot.py prints a JSON summary {file_count, snapshot_bytes};
  # capture it so the digest and the on-call digest can report totals.
  if summary="$(python3 "$SNAPSHOT_TOOL" --source "$home" --destination "$dest" 2>&1)"; then
    files="$(printf '%s' "$summary" | sed -n 's/.*"file_count": *\([0-9]*\).*/\1/p')"
    bytes="$(printf '%s' "$summary" | sed -n 's/.*"snapshot_bytes": *\([0-9]*\).*/\1/p')"
    total_files=$((total_files + ${files:-0}))
    total_bytes=$((total_bytes + ${bytes:-0}))
    homes=$((homes + 1))
    log "snapshotted ${name}: ${files:-0} files, ${bytes:-0} bytes"
  else
    # A disk-full or permission failure must be loud, not silent. Fail the whole
    # run so systemd marks the unit failed and OnFailure fires the Slack alert.
    fail "snapshot failed for ${name}: ${summary}"
  fi
done

[ "$homes" -gt 0 ] || fail "no runtime homes were snapshotted under $DATA_ROOT"

# Record a numbers-only manifest at the snapshot root so the ops digest can read
# "last backup" age/size without touching Supabase (no message bodies leave the box).
cat > "${target_root}/BACKUP.json" <<JSON
{
  "stamp": "${stamp}",
  "homes": ${homes},
  "file_count": ${total_files},
  "snapshot_bytes": ${total_bytes},
  "finished_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON
chmod 0600 "${target_root}/BACKUP.json"
log "snapshot complete: ${homes} homes, ${total_files} files, ${total_bytes} bytes -> ${target_root}"

# --- Retention: keep the newest KEEP_DAILY, plus KEEP_WEEKLY additional distinct ISO weeks ---
prune_snapshots() {
  local -a all=()
  local d
  while IFS= read -r d; do
    [ -n "$d" ] && all+=("$d")
  done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort -r)

  declare -A keep=()
  local i=0
  for d in "${all[@]}"; do
    i=$((i + 1))
    if [ "$i" -le "$KEEP_DAILY" ]; then
      keep["$d"]=1
    fi
  done

  declare -A weeks=()
  local weekly_kept=0 datepart wk
  for d in "${all[@]}"; do
    [ -n "${keep[$d]:-}" ] && continue
    [ "$weekly_kept" -ge "$KEEP_WEEKLY" ] && break
    datepart="${d%%T*}"
    wk="$(date -u -d "$datepart" +%G-%V 2>/dev/null || true)"
    [ -n "$wk" ] || continue
    if [ -z "${weeks[$wk]:-}" ]; then
      weeks["$wk"]=1
      keep["$d"]=1
      weekly_kept=$((weekly_kept + 1))
    fi
  done

  for d in "${all[@]}"; do
    [ -n "${keep[$d]:-}" ] && continue
    log "prune ${d}"
    rm -rf -- "${BACKUP_ROOT:?}/${d}"
  done
}
prune_snapshots

# --- OFF-SITE (documented, not run here): restic to a DigitalOcean Spaces bucket ---
# Different failure domain from the one 77GB virtual disk. restic encrypts client-side
# (satisfies 加密备份). The repo password + Spaces keys live ONLY in the 0600 env file;
# nothing sensitive is embedded in this script. To enable, uncomment and set up
# /root/.hermes-backup.env (RESTIC_REPOSITORY, RESTIC_PASSWORD, AWS_ACCESS_KEY_ID,
# AWS_SECRET_ACCESS_KEY) then call offsite_restic at the end of a successful run.
#
# offsite_restic() {
#   set -a; . /root/.hermes-backup.env; set +a
#   restic backup \
#     "${BACKUP_ROOT}" \
#     /home/hermes/runtimes/secrets \
#     /home/hermes/.config/hermes-hub \
#     /etc/caddy/Caddyfile \
#     /etc/systemd/system/hermes-*.service
#   restic forget --keep-daily 7 --keep-weekly 4 --prune
# }
# offsite_restic

exit 0
