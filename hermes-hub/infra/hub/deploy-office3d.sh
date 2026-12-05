#!/usr/bin/env bash
# Deploy the vendored Claw3D office to its own release tree.
#
# Why this exists instead of "build in the hub release dir": every hub release
# rsyncs a FRESH directory with node_modules excluded, so a claw3d built inside
# `hermes-hub-test/current/claw3d` is destroyed by the next hub deploy — the
# service keeps running only because its already-open build survives, and dies
# on the next restart with "Could not find the Next.js package". The office3d
# units therefore point at /home/hermes/office3d/current, which this script
# owns and hub releases never touch.
#
# Run on the droplet as root, from a hub release tree that contains claw3d/:
#   /home/hermes/hermes-hub-test/current/infra/hub/deploy-office3d.sh
set -euo pipefail

SOURCE="${OFFICE3D_SOURCE:-}"
if [ -z "$SOURCE" ]; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  SOURCE="$(cd "${script_dir}/../.." && pwd)/claw3d"
fi
ROOT="${OFFICE3D_ROOT:-/home/hermes/office3d}"
BASE_PATH="${NEXT_PUBLIC_BASE_PATH:-/office3d}"
# Which floors the building exposes. Upstream enables a demo Lobby plus one
# floor per backend it supports; in the hub only the Hermes floor has a gateway,
# and the others hand the user an operator connect wizard. Inlined at build
# time, so changing it means redeploying, not restarting.
OFFICE_FLOORS="${NEXT_PUBLIC_OFFICE_FLOORS:-hermes-first}"
# Upstream's setup wizard (prerequisites, dial-your-own-gateway) does not apply
# to the embed and covered the office on first load. "off" suppresses it.
OFFICE_ONBOARDING="${NEXT_PUBLIC_OFFICE_ONBOARDING:-off}"
NODE_BIN="${OFFICE3D_NODE_BIN:-/home/hermes/.hermes/node/bin}"

[ -d "$SOURCE" ] || { echo "deploy-office3d: ABORT: no claw3d source at $SOURCE" >&2; exit 1; }
[ -f "$SOURCE/package.json" ] || { echo "deploy-office3d: ABORT: $SOURCE is not a node package" >&2; exit 1; }

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
release="${ROOT}/releases/${stamp}"
install -d -o hermes -g hermes -m 0755 "${ROOT}/releases"

echo "deploy-office3d: staging ${SOURCE} -> ${release}"
# node_modules/.next are rebuilt here; never copy them in.
rsync -a --delete \
  --exclude node_modules --exclude .next --exclude .git \
  "${SOURCE}/" "${release}/"
chown -R hermes:hermes "${release}"

echo "deploy-office3d: npm ci"
su - hermes -c "cd '${release}' && PATH=\"${NODE_BIN}:\$PATH\" npm ci"

echo "deploy-office3d: build (base=${BASE_PATH} floors=${OFFICE_FLOORS} onboarding=${OFFICE_ONBOARDING})"
# NEXT_PUBLIC_* is inlined at build time — changing either of these means
# rebuilding, not restarting.
su - hermes -c "cd '${release}' && PATH=\"${NODE_BIN}:\$PATH\" NEXT_PUBLIC_BASE_PATH='${BASE_PATH}' NEXT_PUBLIC_OFFICE_FLOORS='${OFFICE_FLOORS}' NEXT_PUBLIC_OFFICE_ONBOARDING='${OFFICE_ONBOARDING}' npm run build"

ln -sfn "${release}" "${ROOT}/current.new"
mv -Tf "${ROOT}/current.new" "${ROOT}/current"
chown -h hermes:hermes "${ROOT}/current"
echo "deploy-office3d: current -> ${release}"

systemctl restart hermes-office-adapter hermes-office3d
for _ in $(seq 1 20); do
  if curl -fsS -m 3 "http://127.0.0.1:3002${BASE_PATH}/api/health" >/dev/null 2>&1; then
    echo "deploy-office3d: healthy"
    break
  fi
  sleep 3
done
curl -fsS -m 5 "http://127.0.0.1:3002${BASE_PATH}/api/health" \
  || { echo "deploy-office3d: ABORT: health check failed" >&2; exit 1; }
echo

# Keep current + 2.
ls -1dt "${ROOT}"/releases/*/ 2>/dev/null | tail -n +4 | while read -r old; do
  [ "$(readlink -f "${ROOT}/current")" = "$(readlink -f "$old")" ] && continue
  echo "deploy-office3d: prune $old"
  rm -rf "$old"
done
echo "deploy-office3d: done (${stamp})"
