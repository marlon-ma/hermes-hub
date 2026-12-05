#!/usr/bin/env bash
# One-command Hermes Hub deploy: SSH preflight -> local gates -> release.sh.
#
# This is the wrapper for people who do not want to remember the ritual:
#   ssh-add --apple-load-keychain ~/.ssh/hermes_digitalocean
#   pnpm typecheck && pnpm lint
#   deploy/release.sh --target staging|prod
#
# It does NOT weaken release.sh's gates (migration parity, env-before-build,
# post-deploy proof) — it only adds the boring setup around them and stops
# early with an actionable message when the environment is not ready.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/.." && pwd)"
hub_dir="${repo_root}/hermes-hub"

DROPLET="${HERMES_DROPLET:-root@203.0.113.10}"
SSH_KEY="${HERMES_SSH_KEY:-$HOME/.ssh/hermes_digitalocean}"
UFW_ALLOWED_IP="203.0.113.20"   # the only source UFW lets through port 22

TARGET=""
SKIP_CHECKS=0
ALLOW_DIRTY=0
DRY_RUN=0
NO_OFFICE3D=0
FORCE_OFFICE3D=0
PROJECT_REF="${HERMES_SUPABASE_PROJECT_REF:-}"

usage() {
  cat <<'EOF'
usage: deploy-hub.sh [staging|prod] [options]

One-command deploy for Hermes Hub:
  1. SSH preflight — loads the hermes DigitalOcean key, verifies connectivity,
     and checks the outbound IP against the UFW allowlist.
  2. Local gates — pnpm typecheck + pnpm lint (skippable only with --skip-checks).
  3. release.sh --target <target> — migration ledger parity, remote build with
     env sourced, atomic flip, restart, post-deploy smoke.

options:
  --skip-checks      skip typecheck/lint (emergencies only)
  --allow-dirty      allow deploying with uncommitted changes (prod only)
  --project-ref REF  Supabase project ref to pin (default: currently linked ref)
  --no-office3d      never rebuild the office3d (claw3d) release tree
  --force-office3d   rebuild office3d even when the claw3d tree is unchanged
  --dry-run          print the release command without running it
  -h, --help         show this help

after a staging release, release.sh rebuilds the office3d tree when
hermes-hub/claw3d or hermes-hub/infra/hub changed since the last recorded
deploy, then this wrapper runs deploy/smoke-office-unification.sh on the
droplet (bridge reads, task round-trip, service + health assertions).

env overrides: HERMES_DROPLET, HERMES_SSH_KEY, HERMES_SUPABASE_PROJECT_REF
EOF
}

log()  { printf 'deploy-hub: %s\n' "$*"; }
warn() { printf 'deploy-hub: WARN: %s\n' "$*" >&2; }
abort() { printf 'deploy-hub: ABORT: %s\n' "$*" >&2; exit 1; }

# --- argument parsing -------------------------------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    staging|prod) [ -n "$TARGET" ] && abort "target given twice: $TARGET and $1"; TARGET="$1"; shift ;;
    --skip-checks) SKIP_CHECKS=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --no-office3d) NO_OFFICE3D=1; shift ;;
    --force-office3d) FORCE_OFFICE3D=1; shift ;;
    --project-ref) PROJECT_REF="${2:-}"; [ -n "$PROJECT_REF" ] || abort "--project-ref needs a value"; shift 2 ;;
    --project-ref=*) PROJECT_REF="${1#--project-ref=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) abort "unknown argument: $1 (see --help)" ;;
  esac
done
if [ -z "$TARGET" ]; then
  warn "no target given; defaulting to staging (same paths as release.sh's legacy default)"
  TARGET="staging"
fi
if [ "$NO_OFFICE3D" -eq 1 ] && [ "$FORCE_OFFICE3D" -eq 1 ]; then
  abort "--no-office3d conflicts with --force-office3d"
fi

[ -d "$hub_dir" ] || abort "hub dir not found: $hub_dir"
[ -f "$SSH_KEY" ] || abort "SSH key not found: $SSH_KEY"

# --- 1. SSH preflight --------------------------------------------------------
# Prefer an existing agent that already holds the hermes key (the shared
# /tmp/hermes-ssh-agent.sock is what previous tooling leaves behind); otherwise
# start a fresh agent and load the key from the macOS keychain.
agent_sock=""
has_hermes_key() {
  ssh-add -l 2>/dev/null | grep -qiE 'hermes'
}
if [ -n "${SSH_AUTH_SOCK:-}" ] && [ -S "$SSH_AUTH_SOCK" ] && SSH_AUTH_SOCK="$SSH_AUTH_SOCK" has_hermes_key; then
  agent_sock="$SSH_AUTH_SOCK"
elif [ -S /tmp/hermes-ssh-agent.sock ] && SSH_AUTH_SOCK=/tmp/hermes-ssh-agent.sock has_hermes_key; then
  agent_sock=/tmp/hermes-ssh-agent.sock
fi
if [ -z "$agent_sock" ]; then
  log "starting ssh-agent and loading $SSH_KEY (passphrase from keychain)"
  eval "$(ssh-agent -s)" >/dev/null 2>&1
  ssh-add --apple-load-keychain "$SSH_KEY" >/dev/null 2>&1 \
    || abort "could not load $SSH_KEY — try: ssh-add --apple-load-keychain $SSH_KEY"
  agent_sock="${SSH_AUTH_SOCK:-}"
  SSH_AUTH_SOCK="$agent_sock" has_hermes_key || abort "ssh-agent is up but the hermes key is not loaded"
fi
export SSH_AUTH_SOCK="$agent_sock"
log "SSH key loaded (agent $agent_sock)"

if ! ssh -o BatchMode=yes -o ConnectTimeout=8 "$DROPLET" true 2>/dev/null; then
  ip="$(curl -s --max-time 5 https://api.ipify.org || true)"
  warn "cannot reach $DROPLET"
  if [ -n "$ip" ] && [ "$ip" != "$UFW_ALLOWED_IP" ]; then
    warn "your outbound IP is $ip but UFW only allows $UFW_ALLOWED_IP on :22 —"
    warn "update the DO firewall before retrying (docs/AGENT_ACCESS.md §1)"
  else
    warn "key is loaded but SSH failed — check the agent socket and DO console (docs/AGENT_ACCESS.md §1)"
  fi
  abort "SSH preflight failed"
fi
log "SSH connectivity OK ($DROPLET)"

# --- 2. local gates ----------------------------------------------------------
if [ "$DRY_RUN" -ne 1 ] && [ "$SKIP_CHECKS" -ne 1 ]; then
  log "gate: pnpm typecheck"
  (cd "$hub_dir" && pnpm typecheck)
  log "gate: pnpm lint"
  (cd "$hub_dir" && pnpm lint)
elif [ "$SKIP_CHECKS" -eq 1 ]; then
  warn "--skip-checks: typecheck/lint skipped (emergency path only)"
fi

dirty_count="$(git -C "$repo_root" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
if [ "${dirty_count:-0}" -gt 0 ]; then
  if [ "$TARGET" = prod ] && [ "$ALLOW_DIRTY" -ne 1 ]; then
    abort "worktree has ${dirty_count} uncommitted change(s); prod deploy requires --allow-dirty (release.sh ships the working tree as-is)"
  fi
  warn "worktree has ${dirty_count} uncommitted change(s) — release.sh ships the working tree, not HEAD"
fi

# --- project ref pin ---------------------------------------------------------
if [ -z "$PROJECT_REF" ]; then
  PROJECT_REF="$(cat "${hub_dir}/supabase/.temp/project-ref" 2>/dev/null || true)"
fi
[ -n "$PROJECT_REF" ] || abort "could not determine Supabase project ref — run: (cd hermes-hub && supabase link --project-ref <ref>) or pass --project-ref"
log "pinning Supabase project ref: $PROJECT_REF"

# --- 3. release --------------------------------------------------------------
release_cmd=( "${script_dir}/release.sh" --target "$TARGET" )
[ "$NO_OFFICE3D" -eq 1 ] && release_cmd+=( --no-office3d )
[ "$FORCE_OFFICE3D" -eq 1 ] && release_cmd+=( --force-office3d )
if [ "$DRY_RUN" -eq 1 ]; then
  log "dry-run — would run:"
  printf '  HERMES_SUPABASE_PROJECT_REF=%s %s\n' "$PROJECT_REF" "${release_cmd[*]}"
  exit 0
fi

HERMES_SUPABASE_PROJECT_REF="$PROJECT_REF" "${release_cmd[@]}"

# --- 4. office unification smoke ---------------------------------------------
# release.sh already handled the conditional office3d rebuild + its health
# gate; this proves the whole unified surface end to end ON the droplet:
# bridge reads, a task create+delete round-trip, the four office services,
# and the office3d health URL. Staging only — the office stack lives there.
if [ "$TARGET" = "staging" ]; then
  smoke_local="${script_dir}/smoke-office-unification.sh"
  [ -f "$smoke_local" ] || abort "office smoke script not found: $smoke_local"
  log "post-deploy: office unification smoke (bridge + round-trip + services + health)"
  smoke_remote="$(ssh "$DROPLET" 'mktemp /root/hermes-office-smoke.XXXXXX' </dev/null)" \
    || abort "could not create a remote temp file for the office smoke"
  case "$smoke_remote" in
    /root/hermes-office-smoke.*) ;;
    *) abort "unexpected remote temp path for the office smoke: $smoke_remote" ;;
  esac
  smoke_remote_q="$(printf '%q' "$smoke_remote")"
  ssh "$DROPLET" "cat > ${smoke_remote_q} && chmod 0700 ${smoke_remote_q}" < "$smoke_local" \
    || abort "could not stage the office smoke script on the droplet"
  smoke_rc=0
  ssh "$DROPLET" "bash ${smoke_remote_q} </dev/null; rc=\$?; rm -f -- ${smoke_remote_q}; exit \$rc" \
    </dev/null || smoke_rc=$?
  [ "$smoke_rc" -eq 0 ] || abort "office unification smoke FAILED (rc=${smoke_rc}) — the deploy is live but the office surface is broken; see the FAIL lines above"
  log "office unification smoke OK"
fi

# --- 5. done -----------------------------------------------------------------
case "$TARGET" in
  staging) site="https://hermes-test.example.com"; service="hermes-hub-test" ;;
  prod)    site="https://hermes.example.com";        service="hermes-hub" ;;
esac
log "deploy complete"
echo
echo "  site:    $site"
echo "  verify:  curl -fsSI $site"
echo "  journal: ssh $DROPLET 'journalctl -u $service -n 30 --no-pager'"
