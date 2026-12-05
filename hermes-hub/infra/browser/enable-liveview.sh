#!/usr/bin/env bash
# One-shot, idempotent: wire the Steel live view to the public internet and
# (re)start the browser stack. Run as root on the droplet, from any directory:
#
#   VIEW_HOST=browser.hermes-test.example.com bash enable-liveview.sh
#
# Prereq: a DNS A record for $VIEW_HOST pointing at this droplet, and the
# repo's infra/browser files synced to $GATEWAY_DIR/infra/browser.
set -euo pipefail

VIEW_HOST="${VIEW_HOST:-browser.hermes-test.example.com}"
GATEWAY_DIR=/home/hermes/browser-gateway
ENV_FILE="$GATEWAY_DIR/browser.env"
HUB_ENV_FILE="${HERMES_HUB_ENV_FILE:-/home/hermes/.config/hermes-hub/hub-test.env}"

# Refuse partial auth wiring before changing the host. Sync browser-liveview/
# alongside infra/browser/ and browser-worker/; no static secret reaches users.
test -f "$GATEWAY_DIR/browser-liveview/gateway.mjs"
python3 - "$ENV_FILE" "$HUB_ENV_FILE" "$VIEW_HOST" <<'PY'
import pathlib, shlex, sys, urllib.parse
def env(path):
    result = {}
    for line in pathlib.Path(path).read_text().splitlines():
        if not line.strip() or line.lstrip().startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        parsed = shlex.split(value)
        result[key.strip()] = parsed[0] if parsed else ''
    return result
browser, hub = env(sys.argv[1]), env(sys.argv[2])
secret = browser.get('BROWSER_LIVEVIEW_SECRET', '')
if len(secret) < 32 or secret != hub.get('BROWSER_LIVEVIEW_SECRET'):
    raise SystemExit('Hub and browser live-view secrets must match and contain at least 32 characters')
if hub.get('BROWSER_PUBLIC_VIEW_BASE_URL', '').rstrip('/') != 'https://' + sys.argv[3]:
    raise SystemExit('Hub BROWSER_PUBLIC_VIEW_BASE_URL must match VIEW_HOST')
origin = urllib.parse.urlsplit(browser.get('BROWSER_HUB_ORIGIN', ''))
if origin.scheme != 'https' or not origin.netloc or origin.username or origin.password:
    raise SystemExit('BROWSER_HUB_ORIGIN must be the authenticated Hub HTTPS origin')
PY

# 1. browser.env: public view base + the domain Steel stamps into its URLs.
sed -i "s|^BROWSER_PUBLIC_VIEW_BASE_URL=.*|BROWSER_PUBLIC_VIEW_BASE_URL=https://$VIEW_HOST|" "$ENV_FILE"
sed -i "s|^STEEL_PUBLIC_DOMAIN=.*|STEEL_PUBLIC_DOMAIN=$VIEW_HOST|" "$ENV_FILE"
grep -E '^(BROWSER_PUBLIC_VIEW_BASE_URL|STEEL_PUBLIC_DOMAIN)=' "$ENV_FILE"

# 2. Caddy site (skipped if already present).
if ! grep -q "^$VIEW_HOST" /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date -u +%Y%m%dT%H%M%SZ)"
  printf '\n%s {\n    reverse_proxy 127.0.0.1:9224\n}\n' "$VIEW_HOST" >> /etc/caddy/Caddyfile
  caddy validate --config /etc/caddy/Caddyfile
  systemctl reload caddy
fi

# 3. The stack: steel + browser-worker + liveview sidecar.
sudo -iu hermes bash -c "cd $GATEWAY_DIR/infra/browser && docker compose --env-file ../../browser.env -f compose.browser.yaml -f compose.liveview.yaml up -d --build"
sleep 5
sudo -iu hermes docker ps --format '{{.Names}}\t{{.Status}}' | grep -Ei 'steel|browser|liveview'
