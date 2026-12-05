#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
    echo "Usage: $0 ADMIN_IPV4" >&2
    exit 2
fi

ADMIN_IPV4="$1"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

python3 - "$ADMIN_IPV4" <<'PY'
import ipaddress
import sys

address = ipaddress.ip_address(sys.argv[1])
if address.version != 4:
    raise SystemExit("ADMIN_IPV4 must be an IPv4 address")
PY

SSH_CLIENT_IPV4="${SSH_CONNECTION%% *}"
if [[ "$SSH_CLIENT_IPV4" != "$ADMIN_IPV4" ]]; then
    echo "Refusing to enable UFW: SSH client IPv4 does not match ADMIN_IPV4" >&2
    exit 3
fi

export DEBIAN_FRONTEND=noninteractive

cloud-init status --wait
apt-get update
apt-get -y -o Dpkg::Options::="--force-confold" full-upgrade
apt-get install -y \
    build-essential \
    ca-certificates \
    curl \
    git \
    jq \
    libssl-dev \
    pkg-config \
    postgresql-client \
    python3-pip \
    python3-venv \
    ripgrep \
    rsync \
    sqlite3 \
    ufw \
    unattended-upgrades \
    unzip
apt-get autoremove -y

timedatectl set-timezone America/New_York

if ! id -u hermes >/dev/null 2>&1; then
    useradd --create-home --shell /bin/bash hermes
fi
passwd --lock hermes >/dev/null

install -d -m 0700 -o hermes -g hermes /home/hermes/.ssh
install -m 0600 -o hermes -g hermes \
    /root/.ssh/authorized_keys /home/hermes/.ssh/authorized_keys
install -d -m 0750 -o hermes -g hermes \
    /home/hermes/.hermes \
    /home/hermes/.local \
    /home/hermes/.local/bin \
    /home/hermes/clawd

install -m 0644 "$SCRIPT_DIR/00-hermes-hardening.conf" \
    /etc/ssh/sshd_config.d/00-hermes-hardening.conf
install -d -m 0755 /run/sshd
sshd -t
systemctl reload ssh

install -m 0644 "$SCRIPT_DIR/20auto-upgrades" \
    /etc/apt/apt.conf.d/20auto-upgrades
systemctl enable --now unattended-upgrades.service

if [[ ! -e /swapfile ]]; then
    fallocate -l 2G /swapfile
    chmod 0600 /swapfile
    mkswap /swapfile
fi
install -m 0644 "$SCRIPT_DIR/swapfile.swap" /etc/systemd/system/swapfile.swap
systemctl daemon-reload
systemctl enable --now swapfile.swap

install -m 0644 "$SCRIPT_DIR/99-hermes-sysctl.conf" \
    /etc/sysctl.d/99-hermes.conf
sysctl --system >/dev/null

install -m 0644 "$SCRIPT_DIR/hermes-ufw-rollback.service" \
    /etc/systemd/system/hermes-ufw-rollback.service
install -m 0644 "$SCRIPT_DIR/hermes-ufw-rollback.timer" \
    /etc/systemd/system/hermes-ufw-rollback.timer
systemctl daemon-reload
systemctl restart hermes-ufw-rollback.timer

ufw default deny incoming
ufw default allow outgoing
ufw allow from "$ADMIN_IPV4" to any port 22 proto tcp comment "Hermes admin SSH"
ufw --force enable

systemctl is-active ssh
systemctl is-active unattended-upgrades.service
systemctl is-active hermes-ufw-rollback.timer
ufw status verbose
timedatectl
swapon --show
ss -lntup
