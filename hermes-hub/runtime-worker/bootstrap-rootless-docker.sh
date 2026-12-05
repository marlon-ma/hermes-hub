#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run this bootstrap once as root." >&2
  exit 1
fi

runtime_user="${HERMES_RUNTIME_USER:-hermes}"

if ! id "${runtime_user}" >/dev/null 2>&1; then
  echo "Runtime user '${runtime_user}' does not exist." >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y ca-certificates curl uidmap dbus-user-session slirp4netns fuse-overlayfs

install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc

. /etc/os-release
docker_suite="${UBUNTU_CODENAME:-${VERSION_CODENAME}}"

cat >/etc/apt/sources.list.d/docker.sources <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${docker_suite}
Components: stable
Signed-By: /etc/apt/keyrings/docker.asc
EOF

apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-ce-rootless-extras

# The engine package provides dockerd, but this host intentionally uses the
# per-user rootless daemon instead of the root-owned system service.
systemctl disable --now docker.service docker.socket containerd.service 2>/dev/null || true

# Preserve existing subordinate-ID allocations. Fresh hosts sometimes lack them.
if ! grep -q "^${runtime_user}:" /etc/subuid; then
  usermod --add-subuids 100000-165535 "${runtime_user}"
fi
if ! grep -q "^${runtime_user}:" /etc/subgid; then
  usermod --add-subgids 100000-165535 "${runtime_user}"
fi

# Keep the user's rootless Docker daemon alive after logout and across reboots.
loginctl enable-linger "${runtime_user}"

echo "Rootless Docker prerequisites are ready for ${runtime_user}."
