#!/usr/bin/env bash
# Install the Hermes ops bridge on the droplet (run as root on the host).
#
#   bash install-ops-bridge.sh \
#       --runtime-dir /home/hermes/runtimes/data/<runtime-id> \
#       [--project-ref <supabase-project-ref>] \
#       [--github-token <token>]
#
# Idempotent. Creates:
#   /opt/hermes-ops/hermes_ops_bridge.py        the service
#   /etc/systemd/system/hermes-ops-bridge.service
#   /home/hermes/.config/hermes-hub/ops-bridge.env   token + repo + socket
#   /home/hermes/hermes-ops/repo                fresh checkout of the repo
#   /root/.ssh/hermes_ops_deploy                localhost deploy key for release.sh
#   <runtime-dir>/.hub/hermes-ops               agent-side client
#   <runtime-dir>/.hub/ops-token                client token (0600)
#   <runtime-dir>/skills/hawala/ops/SKILL.md    agent skill doc
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_URL="${HERMES_OPS_REPO_URL:-https://github.com/your-org/hermes.git}"
OPS_REPO="${HERMES_OPS_REPO:-/home/hermes/hermes-ops/repo}"
ENV_FILE="/home/hermes/.config/hermes-hub/ops-bridge.env"
SERVICE_FILE="/etc/systemd/system/hermes-ops-bridge.service"
AUDIT_DIR="/var/log/hermes-ops"

RUNTIME_DIR=""
PROJECT_REF=""
GITHUB_TOKEN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --runtime-dir) RUNTIME_DIR="${2:-}"; shift 2 ;;
    --runtime-dir=*) RUNTIME_DIR="${1#--runtime-dir=}"; shift ;;
    --project-ref) PROJECT_REF="${2:-}"; shift 2 ;;
    --project-ref=*) PROJECT_REF="${1#--project-ref=}"; shift ;;
    --github-token) GITHUB_TOKEN="${2:-}"; shift 2 ;;
    --github-token=*) GITHUB_TOKEN="${1#--github-token=}"; shift ;;
    *) printf 'install-ops-bridge: unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done
[ -n "$RUNTIME_DIR" ] || { echo "install-ops-bridge: --runtime-dir is required" >&2; exit 2; }

log() { printf 'ops-bridge: %s\n' "$*"; }
abort() { printf 'ops-bridge: ABORT: %s\n' "$*" >&2; exit 1; }

# --- 1. Service payload ------------------------------------------------------
install -d -m 0700 /opt/hermes-ops
install -m 0700 "${SCRIPT_DIR}/hermes_ops_bridge.py" /opt/hermes-ops/hermes_ops_bridge.py

# --- 2. Env: token (generate unless one exists), repo, socket, audit ---------
install -d -m 0700 "$(dirname "$ENV_FILE")"
if [ -f "$ENV_FILE" ] && grep -q '^HERMES_OPS_TOKEN=' "$ENV_FILE"; then
  OPS_TOKEN="$(sed -nE 's/^HERMES_OPS_TOKEN=(.*)$/\1/p' "$ENV_FILE" | head -1)"
else
  OPS_TOKEN="$(openssl rand -hex 32)"
fi
if [ -n "$GITHUB_TOKEN" ]; then
  printf 'GITHUB_TOKEN=%s\n' "$GITHUB_TOKEN" > "${ENV_FILE}.github"
elif [ -f "${RUNTIME_DIR}/.hub/github-token" ] && [ -s "${RUNTIME_DIR}/.hub/github-token" ]; then
  # The personal GitHub CLI token already lives in this runtime (the agent can
  # read it itself), so reusing it for repo pushes adds no new exposure. The
  # owner can replace it with a scoped PAT later via ops-bridge.env.
  log "reusing the runtime's existing github-token for repo pushes"
  printf 'GITHUB_TOKEN=%s\n' "$(cat "${RUNTIME_DIR}/.hub/github-token")" > "${ENV_FILE}.github"
fi
{
  printf 'HERMES_OPS_TOKEN=%s\n' "$OPS_TOKEN"
  printf 'HERMES_OPS_REPO=%s\n' "$OPS_REPO"
  printf 'HERMES_OPS_AUDIT=%s/audit.jsonl\n' "$AUDIT_DIR"
  printf 'HERMES_OPS_SOCKET=%s/.hub/hermes-ops.sock\n' "$RUNTIME_DIR"
  if [ -f "${ENV_FILE}.github" ]; then
    cat "${ENV_FILE}.github"
  fi
} > "$ENV_FILE.tmp"
mv -f "$ENV_FILE.tmp" "$ENV_FILE"
chmod 0600 "$ENV_FILE"
rm -f "${ENV_FILE}.github"
OPS_GITHUB_TOKEN="$(sed -nE 's/^GITHUB_TOKEN=(.*)$/\1/p' "$ENV_FILE" | head -1)"

# --- 3. Repo checkout --------------------------------------------------------
install -d -m 0700 /home/hermes/hermes-ops
if [ -n "$OPS_GITHUB_TOKEN" ]; then
  # Credential helper script (root-only): never in argv, never in .git/config.
  printf '#!/usr/bin/env bash\nprintf "username=x-access-token\\npassword=%s\\n"\n' "$OPS_GITHUB_TOKEN" \
    > /home/hermes/hermes-ops/git-credential.sh
  chmod 0700 /home/hermes/hermes-ops/git-credential.sh
fi
if [ ! -d "$OPS_REPO/.git" ]; then
  log "cloning $REPO_URL"
  if [ -n "$OPS_GITHUB_TOKEN" ]; then
    # The repo is private; the helper script above authenticates the clone.
    git -c credential.helper="/home/hermes/hermes-ops/git-credential.sh" \
      clone "$REPO_URL" "$OPS_REPO"
  else
    git clone "$REPO_URL" "$OPS_REPO"
  fi
fi
if [ -n "$OPS_GITHUB_TOKEN" ]; then
  git -C "$OPS_REPO" config credential.helper /home/hermes/hermes-ops/git-credential.sh
fi
git -C "$OPS_REPO" fetch origin main
git -C "$OPS_REPO" reset --hard origin/main
if [ -n "$PROJECT_REF" ]; then
  install -d -m 0700 "$OPS_REPO/hermes-hub/supabase/.temp"
  printf '%s\n' "$PROJECT_REF" > "$OPS_REPO/hermes-hub/supabase/.temp/project-ref"
  chmod 0600 "$OPS_REPO/hermes-hub/supabase/.temp/project-ref"
fi

# --- 4. Localhost deploy key so release.sh (root@localhost) works ------------
install -d -m 0700 /root/.ssh
if [ ! -f /root/.ssh/hermes_ops_deploy ]; then
  ssh-keygen -t ed25519 -N "" -C "hermes-ops-bridge" -f /root/.ssh/hermes_ops_deploy >/dev/null
  mkdir -p /root/.ssh/authorized_keys.d 2>/dev/null || true
  grep -qF "hermes-ops-bridge" /root/.ssh/authorized_keys 2>/dev/null \
    || cat /root/.ssh/hermes_ops_deploy.pub >> /root/.ssh/authorized_keys
  chmod 0600 /root/.ssh/authorized_keys
fi
touch /root/.ssh/config
grep -q "Host localhost" /root/.ssh/config 2>/dev/null \
  || printf 'Host localhost\n  HostName 127.0.0.1\n  User root\n  IdentityFile /root/.ssh/hermes_ops_deploy\n  StrictHostKeyChecking accept-new\n' >> /root/.ssh/config

# --- 5. Audit dir + service --------------------------------------------------
install -d -m 0700 "$AUDIT_DIR"
install -m 0644 "${SCRIPT_DIR}/hermes-ops-bridge.service" "$SERVICE_FILE"
systemctl daemon-reload
systemctl enable hermes-ops-bridge.service
systemctl restart hermes-ops-bridge.service

# --- 6. Agent-side client + token + skill ------------------------------------
RUNTIME_HUB="${RUNTIME_DIR}/.hub"
install -d -m 0700 "$RUNTIME_HUB"
install -m 0755 "${SCRIPT_DIR}/hermes-ops-client.py" "$RUNTIME_HUB/hermes-ops"
printf '%s\n' "$OPS_TOKEN" > "$RUNTIME_HUB/ops-token"
# The runtime user reads the token as uid 10000 inside the container; make the
# owner match a file the Agent already reads (github-token has the right
# userns-remapped owner), so the Agent process can read it.
chown --reference="$RUNTIME_HUB/github-token" "$RUNTIME_HUB/ops-token" 2>/dev/null \
  || chown 10000:10000 "$RUNTIME_HUB/ops-token"
chmod 0600 "$RUNTIME_HUB/ops-token"
SKILL_DIR="${RUNTIME_DIR}/skills/hawala/ops"
install -d -m 0755 "$SKILL_DIR"
if [ -f "$OPS_REPO/hermes-hub/runtime-worker/skills/hawala/ops/SKILL.md" ]; then
  install -m 0644 "$OPS_REPO/hermes-hub/runtime-worker/skills/hawala/ops/SKILL.md" "$SKILL_DIR/SKILL.md"
elif [ -f "${SCRIPT_DIR}/SKILL.md" ]; then
  install -m 0644 "${SCRIPT_DIR}/SKILL.md" "$SKILL_DIR/SKILL.md"
else
  abort "ops skill not found (checked checkout and script dir)"
fi

# --- 7. Smoke test -----------------------------------------------------------
sleep 1
HEALTH="$(HERMES_OPS_SOCKET="${RUNTIME_DIR}/.hub/hermes-ops.sock" \
  HERMES_OPS_TOKEN_FILE="${RUNTIME_HUB}/ops-token" \
  python3 "$RUNTIME_HUB/hermes-ops" health 2>&1 || true)"
case "$HEALTH" in
  *'"ok": true'*) log "smoke test passed" ;;
  *) abort "smoke test failed: $HEALTH" ;;
esac

log "installed. agent command: /opt/data/.hub/hermes-ops health"
