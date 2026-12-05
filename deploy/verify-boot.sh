#!/usr/bin/env bash
# verify-boot.sh — assert Hermes survives a reboot.
#
# The Hub unit was found DISABLED in systemd: a DigitalOcean maintenance reboot
# would silently take saad-test offline until a human SSHed in, while every
# other service recovered. Run this after any reboot or deploy — it exits
# non-zero and names what is wrong, so it can gate a release or a cron check.
#
#   ssh root@203.0.113.10 'bash -s' < deploy/verify-boot.sh
#
# It only READS state (systemctl is-enabled, curl). It changes nothing.
set -u

SITE="${HERMES_SITE_URL:-https://hermes-test.example.com}"
fail=0

need_enabled() {
  local unit="$1"
  local state
  state="$(systemctl is-enabled "$unit" 2>/dev/null || true)"
  if [ "$state" != "enabled" ]; then
    echo "FAIL  $unit is '$state' (must be enabled to survive reboot)"
    fail=1
  else
    echo "ok    $unit enabled"
  fi
}

for unit in caddy hermes-hub-test hermes-runtime-worker hermes-connection-broker; do
  need_enabled "$unit"
done

linger="$(loginctl show-user hermes -p Linger --value 2>/dev/null || true)"
if [ "$linger" != "yes" ]; then
  echo "FAIL  hermes linger is '$linger' (rootless containers won't start on boot)"
  fail=1
else
  echo "ok    hermes linger enabled"
fi

if command -v curl >/dev/null 2>&1; then
  if curl -fsS -o /dev/null --max-time 15 "$SITE"; then
    echo "ok    $SITE reachable"
  else
    echo "FAIL  $SITE did not respond"
    fail=1
  fi
fi

if [ "$fail" -eq 0 ]; then
  echo "BOOT OK — the product will come back on its own after a reboot."
else
  echo "BOOT NOT SAFE — fix the FAIL lines above before trusting a reboot."
fi
exit "$fail"
