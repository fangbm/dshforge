#!/usr/bin/env bash
# dshforge — build the shared read-only base filesystem for tenant containers.
# Usage: sudo ./build-basefs.sh [/path/to/node-vXX-linux-x64.tar.xz]
set -euo pipefail

BASE=/var/lib/dshforge/base
NODE_TARBALL="${1:-/tmp/node24.tar.xz}"
SUITE="$(grep ^VERSION_CODENAME /etc/os-release | cut -d= -f2)"

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
[ -f "$NODE_TARBALL" ] || { echo "node tarball missing: $NODE_TARBALL"; exit 1; }

echo "[basefs] debootstrap suite=$SUITE -> $BASE"
if [ ! -e "/usr/share/debootstrap/scripts/$SUITE" ]; then
  ln -sf gutsy "/usr/share/debootstrap/scripts/$SUITE"
fi
rm -rf "$BASE"
mkdir -p "$(dirname "$BASE")"
debootstrap --variant=minbase \
  --include=ca-certificates,git,curl,openssh-client,vim-tiny,jq,less,procps,xz-utils,socat,iproute2 \
  "$SUITE" "$BASE"

# resolv.conf must be a PLAIN FILE: debootstrap copies the host's symlink to
# the resolved stub, which does not exist inside containers.
rm -f "$BASE/etc/resolv.conf"
printf "nameserver 223.5.5.5\nnameserver 8.8.8.8\n" > "$BASE/etc/resolv.conf"
rm -f "$BASE/run/systemd/resolve/stub-resolv.conf"

# Reuse the host's apt sources so tenants can install packages.
for src in /etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list; do
  [ -f "$src" ] && cp "$src" "$BASE/etc/apt/sources.list.d/$(basename "$src")" || true
done

echo "[basefs] provisioning node + dsh inside base"
systemd-nspawn --quiet -D "$BASE" --bind="$NODE_TARBALL:/mnt/node.tar.xz" \
  bash -c '
    set -euo pipefail
    tar -xJf /mnt/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner
    node -v
    export HOME=/root DEBIAN_FRONTEND=noninteractive
    npm i -g @deepseek-ai/dsh --no-audit --no-fund 2>&1 | tail -2
    node /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js --version
    id tenant >/dev/null 2>&1 || useradd -m -s /bin/bash -u 1000 tenant
    grep -q "LANG=" /etc/environment 2>/dev/null || echo "LANG=C.UTF-8" >> /etc/environment
  '

echo "[basefs] OK size=$(du -sh "$BASE" | cut -f1)"
