#!/usr/bin/env bash
# dshforge — build the golden VM image for KVM tenants.
# Produces:
#   /var/lib/dshforge/vm/base.qcow2   8G sparse qcow2, bootable rootfs
#   /var/lib/dshforge/vm/vmlinuz      kernel for direct boot (linux-virtual)
#   /var/lib/dshforge/vm/initrd.img   matching initramfs (virtio included)
set -euo pipefail

BASEDIR=/var/lib/dshforge/vm
RAW=$BASEDIR/base.raw
QCOW=$BASEDIR/base.qcow2
MNT=$BASEDIR/mnt
SIZE=8G
NODE_TARBALL="${1:-/tmp/node24.tar.xz}"
SUITE="$(grep ^VERSION_CODENAME /etc/os-release | cut -d= -f2)"

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
[ -f "$NODE_TARBALL" ] || { echo "node tarball missing: $NODE_TARBALL"; exit 1; }

mkdir -p "$BASEDIR" "$MNT"

echo "[vm] debootstrap $SUITE -> raw disk"
rm -f "$RAW"
truncate -s "$SIZE" "$RAW"
echo "type=83" | sfdisk --quiet "$RAW"
LOOP=$(losetup --find --show -P "$RAW")
trap 'umount "$MNT" 2>/dev/null || true; losetup -d "$LOOP" 2>/dev/null || true' EXIT

mkfs.ext4 -F -L rootfs -E lazy_itable_init=0,lazy_journal_init=0 "${LOOP}p1"
mount "${LOOP}p1" "$MNT"

if [ ! -e "/usr/share/debootstrap/scripts/$SUITE" ]; then
  ln -sf gutsy "/usr/share/debootstrap/scripts/$SUITE"
fi
debootstrap --variant=minbase \
  --include=systemd,systemd-sysv,dbus,sudo,socat,iproute2,ca-certificates,git,curl,openssh-client,vim-tiny,jq,less,procps,xz-utils \
  "$SUITE" "$MNT"

echo "[vm] guest configuration"
printf '/dev/vda1 / ext4 defaults 0 0\n/dev/vdb /home/tenant ext4 defaults,nofail 0 0\n' > "$MNT/etc/fstab"
# udev: minbase lacks it; without udevd no .device units ever activate and
# every fstab/getty unit times out. Copy the host's (same series).
mkdir -p "$MNT/usr/lib/systemd" "$MNT/usr/lib/udev" "$MNT/etc/udev/rules.d"
cp -a /usr/lib/systemd/systemd-udevd "$MNT/usr/lib/systemd/"
# udevd 是指向 /bin/udevadm 的符号链接，本体必须存在
mkdir -p "$MNT/bin"
cp /usr/bin/udevadm "$MNT/bin/udevadm"
# udevadm 链接了 libudev.so.1，缺失会导致 udevd 无法启动
mkdir -p "$MNT/usr/lib/x86_64-linux-gnu"
cp -a /usr/lib/x86_64-linux-gnu/libudev.so.1* "$MNT/usr/lib/x86_64-linux-gnu/" 2>/dev/null || true
# udevd 的单元文件在 Ubuntu 里属于独立 udev 包，minbase 没有 —— 从宿主拷贝。
# trigger 必须带上：内核的 uevent 在 udevd 绑定 netlink 前就发出并丢失，
# 没有 trigger 重放的话所有 .device 单元永不激活（fstab 挂载/guest 服务全超时）。
for u in systemd-udevd.service systemd-udev-trigger.service systemd-udevd-control.socket systemd-udevd-kernel.socket; do
  cp "/usr/lib/systemd/system/$u" "$MNT/usr/lib/systemd/system/" 2>/dev/null || echo "缺单元: $u"
done
# 一切所需驱动均已内建，模块加载服务无用且会因缺配置失败
ln -sf /dev/null "$MNT/etc/systemd/system/systemd-modules-load.service"
cp /usr/lib/udev/. "$MNT/usr/lib/udev/" 2>/dev/null || true
cp -a /lib/udev/. "$MNT/lib/udev/" 2>/dev/null || true
ln -sf /usr/lib/systemd/system/systemd-udevd-control.socket "$MNT/etc/systemd/system/sysinit.target.wants/systemd-udevd-control.socket"
ln -sf /usr/lib/systemd/system/systemd-udevd-kernel.socket "$MNT/etc/systemd/system/sysinit.target.wants/systemd-udevd-kernel.socket"
ln -sf /usr/lib/systemd/system/systemd-udevd.service "$MNT/etc/systemd/system/sysinit.target.wants/systemd-udevd.service"
ln -sf /usr/lib/systemd/system/systemd-udev-trigger.service "$MNT/etc/systemd/system/sysinit.target.wants/systemd-udev-trigger.service"
ln -sf /usr/lib/systemd/system/systemd-modules-load.service "$MNT/etc/systemd/system/sysinit.target.wants/systemd-modules-load.service"
# kmod binary so udev can modprobe (modules tree is copied below)
cp /bin/kmod "$MNT/bin/kmod" 2>/dev/null || cp /usr/bin/kmod "$MNT/bin/kmod" 2>/dev/null || true
for t in lsmod modprobe insmod rmmod depmod; do ln -sf kmod "$MNT/bin/$t" 2>/dev/null || true; done
mkdir -p "$MNT/etc/systemd/network"
# 静态公网 DNS；必须同时屏蔽 systemd-resolved —— 它开机后会把 resolv.conf
# 替换成 127.0.0.53 stub，而镜像无 DHCP/无上游配置，届时一切域名解析失败。
# usevc：glibc DNS 强制走 TCP —— 上游会吞 UDP/53（症状为 EAI_AGAIN）。
printf 'nameserver 223.5.5.5\nnameserver 8.8.8.8\noptions usevc\n' > "$MNT/etc/resolv.conf"
ln -sf /dev/null "$MNT/etc/systemd/system/systemd-resolved.service"
echo dsh-vm > "$MNT/etc/hostname"
chroot "$MNT" useradd -m -s /bin/bash -u 1000 tenant 2>/dev/null || true
# tenant 入 sudo 组（安装器默认 %sudo 规则允许组成员经密码提权）
chroot "$MNT" usermod -aG sudo tenant 2>/dev/null || true
# dsh 代理在租户身份下工作，无法响应交互式密码提问；租户本就独占整台
# 沙箱 VM，故对该用户放开免密 sudo，保证自动化流程不被密码提示卡住。
mkdir -p "$MNT/etc/sudoers.d"
printf 'tenant ALL=(ALL:ALL) NOPASSWD:ALL\n' > "$MNT/etc/sudoers.d/tenant"
chmod 440 "$MNT/etc/sudoers.d/tenant"
chroot "$MNT" visudo -cf /etc/sudoers.d/tenant >/dev/null || { echo "sudoers 语法错误"; exit 1; }
# sudo 默认 env_reset 会丢掉代理变量；不保留的话提权后的 apt/git 会悄悄回退直连
printf 'Defaults env_keep += "http_proxy https_proxy HTTP_PROXY HTTPS_PROXY no_proxy NO_PROXY"\n' > "$MNT/etc/sudoers.d/81-proxy-keep"
chmod 440 "$MNT/etc/sudoers.d/81-proxy-keep"
chroot "$MNT" visudo -cf /etc/sudoers.d/81-proxy-keep >/dev/null || { echo "sudoers(env_keep) 语法错误"; exit 1; }
# 登录 shell 与 dsh 子进程保持同一代理语义（同一在线探测守卫）
mkdir -p "$MNT/etc/profile.d"
cat > "$MNT/etc/profile.d/dsh-proxy.sh" <<'EOF'
# 出国流量经宿主机共享 mihomo（不可达时自动回退直连）
if timeout 1 bash -c ">/dev/tcp/10.66.0.1/7890" 2>/dev/null; then
  export http_proxy=http://10.66.0.1:7890 https_proxy=http://10.66.0.1:7890
  export HTTP_PROXY=$http_proxy HTTPS_PROXY=$https_proxy
  export NODE_USE_ENV_PROXY=1
  export no_proxy=localhost,127.0.0.1,10.66.*,192.168.*
fi
EOF
chmod 644 "$MNT/etc/profile.d/dsh-proxy.sh"

echo "[vm] node + dsh inside image (offline: copy from host)"
systemd-nspawn --quiet -D "$MNT" \
  --bind="$NODE_TARBALL:/mnt/node.tar.xz" \
  --bind=/usr/local/lib/node_modules:/host-node-modules \
  bash -c '
  set -euo pipefail
  tar -xJf /mnt/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner
  mkdir -p /usr/local/lib
  cp -a /host-node-modules/. /usr/local/lib/node_modules/
  mkdir -p /usr/local/lib/pnpm
  # pnpm 静态发行版（npm CLI 在最小镜像内不可用；不用 corepack 以免版本漂移——
  # 其 node_modules 版本标记不一致会导致后续 pnpm 拒绝在 profile 内工作）
  curl -fsSL https://registry.npmmirror.com/pnpm/-/pnpm-10.34.5.tgz -o /tmp/p.tgz \
    && tar -xzf /tmp/p.tgz -C /usr/local/lib/pnpm --strip-components=1 \
    && node /usr/local/lib/pnpm/bin/pnpm.cjs -v
  ln -sf ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh
  node -v
  node /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js --version
'
# Kernel strategy: reuse the HOST kernel (virtio+ext4 are BUILT-IN in this
# kernel: CONFIG_VIRTIO_*=y, CONFIG_EXT4_FS=y) -> no initramfs needed at all.
KVER=$(uname -r)
cp "/boot/vmlinuz-$KVER" "$BASEDIR/vmlinuz"
mkdir -p "$MNT/lib/modules"
rm -rf "${MNT:?}/lib/modules/$KVER"
cp -a "/lib/modules/$KVER" "$MNT/lib/modules/"
# modules.dep 已随宿主模块树拷入；镜像内无 kmod 也无妨（仅租户手动 modprobe 时需要）

cat > "$MNT/usr/local/bin/dsh-start.sh" <<'EOF'
#!/bin/bash
set -e
udevadm trigger --action=add 2>/dev/null || true
timeout 10 udevadm settle 2>/dev/null || true
IFACE=$(ls /sys/class/net | grep -v '^lo$' | head -1)
DSIP=$(sed -n 's/.*dsip=\([^ ]*\).*/\1/p' /proc/cmdline)
[ -n "$DSIP" ] || DSIP=10.66.0.10
ip link set lo up
ip link set "$IFACE" up
ip addr replace "$DSIP"/32 dev "$IFACE"
ip route replace 10.66.0.1/32 dev "$IFACE"
ip route replace default via 10.66.0.1 dev "$IFACE"
DBG=/home/tenant/boot-debug.log
{ echo "[$(date +%T)] iface=$IFACE ip=$DSIP"; } >> $DBG 2>&1 || mkdir -p /home/tenant
if ! grep -q " /home/tenant " /proc/mounts 2>/dev/null; then
  mkdir -p /home/tenant
  mount /dev/vdb /home/tenant 2>/dev/null || true
fi
if [ "$(stat -c %u /home/tenant 2>/dev/null || echo 1)" != "1000" ]; then
  cp -a /etc/skel/. /home/tenant/ 2>/dev/null || true
  chown -R 1000:1000 /home/tenant
fi
# first-boot defaults (API key, model settings) staged by the operator on the
# host; present before node starts so even the very first session has a key
for f in credentials.yaml settings.yaml; do
  if [ -f "/var/lib/dshforge/tenant-defaults/$f" ] && [ ! -f "/home/tenant/.dsh/$f" ]; then
    mkdir -p /home/tenant/.dsh
    install -o tenant -g tenant -m 600 "/var/lib/dshforge/tenant-defaults/$f" "/home/tenant/.dsh/$f"
  fi
done
# 自助服务令牌（hub 经内核 cmdline 注入 vmtok；面板经它调用 hub 自助端点）
VMTOK=$(sed -n 's/.*vmtok=\([^ ]*\).*/\1/p' /proc/cmdline)
if [ -n "$VMTOK" ]; then
  mkdir -p /home/tenant/.dsh
  # .dsh must stay tenant-owned — dsh (running as tenant) creates
  # profiles/node_modules inside it and dies with EACCES otherwise.
  chown -R tenant:tenant /home/tenant/.dsh
  printf '%s' "$VMTOK" > /home/tenant/.dshfp-token
  chown tenant:tenant /home/tenant/.dshfp-token && chmod 600 /home/tenant/.dshfp-token
fi
# 面板可将 /home/tenant/.dshfp-direct 标记置位以切换直连模式
if timeout 1 bash -c ">/dev/tcp/10.66.0.1/7890" 2>/dev/null && [ ! -f /home/tenant/.dshfp-direct ]; then
  export http_proxy=http://10.66.0.1:7890 https_proxy=$http_proxy HTTP_PROXY=$http_proxy HTTPS_PROXY=$http_proxy NODE_USE_ENV_PROXY=1
  export no_proxy=localhost,127.0.0.1,10.66.*,192.168.*
fi
mkdir -p /home/tenant
{ echo "[dsh-start] launching node $(date +%T)"; } >> $DBG 2>&1
setpriv --reuid=tenant --regid=tenant --init-groups \
  env HOME=/home/tenant LANG=C.UTF-8 \
  /usr/local/bin/node /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --profile web --host 127.0.0.1 --port 8080 --no-open >> /home/tenant/dsh-web.log 2>&1 &
for i in $(seq 180); do
  ss -tln 2>/dev/null | grep -q ':8080 ' && break
  sleep 0.5
done
{ echo "[dsh-start] node-ready $(date +%T) listen=$(ss -tln | grep -c ':8080 ')"; } >> $DBG 2>&1
# 默认插件与远程件禁用由独立的 dsh-plugins-seed.service 处理，
# 本脚本保持极简，任何失败都不会拖垮启动。
exec sleep infinity
EOF
chmod +x "$MNT/usr/local/bin/dsh-start.sh"

# —— 插件生态运行时：静态 pnpm（npm 受损环境下唯一可靠路径）——
# pnpm.cjs 由构建期从 registry.npmmirror.com 拉取，运行期零网络依赖。
mkdir -p "$MNT/usr/local/lib/pnpm"
cat > "$MNT/usr/local/bin/pnpm" <<'PBIN'
#!/bin/bash
exec /usr/local/bin/node /usr/local/lib/pnpm/bin/pnpm.cjs "$@"
PBIN
chmod 755 "$MNT/usr/local/bin/pnpm"

# —— 默认插件种子服务（独立 oneshot，失败绝不拖垮启动）——
install -m 755 "$(dirname "$0")/dsh-plugins-seed.sh" "$MNT/usr/local/bin/dsh-plugins-seed.sh"

cat > "$MNT/etc/systemd/system/dsh-plugins-seed.service" <<'UEOF'
[Unit]
Description=dsh default plugins bootstrap
After=dsh.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/dsh-plugins-seed.sh
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
UEOF
ln -sf ../dsh-plugins-seed.service "$MNT/etc/systemd/system/multi-user.target.wants/dsh-plugins-seed.service"

mkdir -p "$MNT/etc/systemd/system/multi-user.target.wants"
cat > "$MNT/etc/systemd/system/dsh.service" <<'EOF'
[Unit]
Description=dsh web (loopback)
After=local-fs.target
# 不设 RequiresMountsFor：/home/tenant 由本脚本自挂载，若依赖挂载单元会在
# udev 异常时形成死锁（脚本本身被挡在门外，永远无法执行自愈逻辑）。

[Service]
ExecStart=/usr/local/bin/dsh-start.sh
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF
cat > "$MNT/etc/systemd/system/dsh-relay.service" <<'EOF'
[Unit]
Description=socat relay 0.0.0.0:8081 -> 127.0.0.1:8080

[Service]
# Hold the relay closed until dsh listens AND first-boot plugin seeding has
# settled (marker from dsh-plugins-seed.sh). Otherwise the hub's readiness
# probe succeeds while dsh is still bare/being seeded, and every fresh
# tenant's first session eats a 502 window plus a mid-use restart.
# Fallback after 420s: proceed on dsh alone (self-heal if seeder died).
ExecStartPre=/bin/sh -c 'i=0; while [ $i -lt 420 ]; do [ -f /home/tenant/.seed-stable ] && ss -tln | grep -q ":8080 " && exit 0; sleep 1; i=$((i+1)); done; ss -tln | grep -q ":8080 "'
ExecStart=/usr/bin/socat TCP-LISTEN:8081,bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:8080
Restart=always
RestartSec=2
TimeoutStartSec=600

[Install]
WantedBy=multi-user.target
EOF
ln -sf ../dsh.service "$MNT/etc/systemd/system/multi-user.target.wants/dsh.service"
ln -sf ../dsh-relay.service "$MNT/etc/systemd/system/multi-user.target.wants/dsh-relay.service"
ln -sf /usr/lib/systemd/system/systemd-networkd.service "$MNT/etc/systemd/system/multi-user.target.wants/systemd-networkd.service"

# Serial console root autologin (headless diagnostics).
mkdir -p "$MNT/etc/systemd/system/serial-getty@ttyS0.service.d"
cat > "$MNT/etc/systemd/system/serial-getty@ttyS0.service.d/autologin.conf" <<'EOF'
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin root --keep-baud 115200,38400,9600 ttyS0 vt220
EOF
printf 'root:dshforge\n' | chroot "$MNT" chpasswd
printf 'tenant:dshforge\n' | chroot "$MNT" chpasswd
# 调试SSH已移除：sshd 不离线安装，调试走 ttyS1 程序化控制台

# Boot-time network self-diagnosis -> serial console.
cat > "$MNT/usr/local/bin/net-diag.sh" <<'EOF'
#!/bin/bash
sleep 45
{
  echo "=== NET-DIAG $(date +%T) ==="
  uname -a
  ip -4 addr show
  ip link show
  ip route show
  echo "--- udevd ---"
  pgrep -a systemd-udevd || echo "udevd未运行!"
  echo "--- pci网卡设备 ---"
  ls -l /sys/class/net/
  cat /sys/bus/pci/devices/*/uevent 2>/dev/null | grep -A1 virtio | head -8
  echo "--- ping gateway ---"
  ping -c2 -W2 10.66.0.1 >/dev/null 2>&1 && echo PING_GW_OK || echo PING_GW_FAIL
  echo "--- outbound tcp 53 ---"
  timeout 4 bash -c 'echo > /dev/tcp/223.5.5.5/53' 2>/dev/null && echo TCP53_OK || echo TCP53_FAIL
  echo "--- dmesg virtio/net ---"
  dmesg | grep -iE "virtio_net|ens3|eth0|virtio-net" | head -10
} > /home/tenant/netdiag.txt 2>&1
EOF
chmod +x "$MNT/usr/local/bin/net-diag.sh"
cat > "$MNT/etc/systemd/system/net-diag.service" <<'EOF'
[Unit]
Description=network diagnosis to serial
After=multi-user.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/net-diag.sh

[Install]
WantedBy=multi-user.target
EOF
ln -sf ../net-diag.service "$MNT/etc/systemd/system/multi-user.target.wants/net-diag.service"

# Second serial (ttyS1) with root autologin — programmatic console for the hub
# driver (qemu exposes it as a unix socket).
mkdir -p "$MNT/etc/systemd/system/serial-getty@ttyS1.service.d"
cat > "$MNT/etc/systemd/system/serial-getty@ttyS1.service.d/autologin.conf" <<'EOF'
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin root --keep-baud 115200,38400,9600 ttyS1 vt220
EOF
ln -sf /usr/lib/systemd/system/serial-getty@.service "$MNT/etc/systemd/system/getty.target.wants/serial-getty@ttyS1.service"

sync
umount "$MNT"
losetup -d "$LOOP"
trap - EXIT

echo "[vm] converting to qcow2"
rm -f "$QCOW"
qemu-img convert -O qcow2 "$RAW" "$QCOW"
rm -f "$RAW"

# The hub provisions overlays from DSHFORGE_VM_BASE_IMAGE (base-v2.qcow2).
# Emit both names or post-build hot-patches and new provisions will silently
# operate on different images.
cp -f "$QCOW" "$BASEDIR/base-v2.qcow2"

echo "[vm] OK kernel=$KVER size=$(du -sh "$QCOW" | cut -f1)"
