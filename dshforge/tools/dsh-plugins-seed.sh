#!/bin/bash
# One-shot bootstrap for a tenant's dsh web profile.
set +e

LOG=/home/tenant/plugins-seed.log
D=/home/tenant/.dsh/profiles/web
F=$D/cordis.patch.yml
restart_needed=0

for i in $(seq 240); do [ -f "$D/package.json" ] && break; sleep 1; done
# The relay's ExecStartPre gate holds port 8081 closed until this marker
# exists AND dsh listens — first-ever connects then land on a fully seeded
# backend instead of a vanilla one that gets restarted mid-session.
[ -f "$D/package.json" ] || { touch /home/tenant/.seed-stable; exit 0; }

PID=$(pgrep -f "profile web" | head -1)
[ -n "$PID" ] && tr '\0' '\n' < /proc/$PID/environ | grep '_proxy=' | sed 's/^/export /' > /tmp/e.s && . /tmp/e.s
# dsh / internal endpoints 的自助服务令牌：内核 cmdline 携带（hub 注入）
VMTOK=$(sed -n 's/.*vmtok=\([^ ]*\).*/\1/p' /proc/cmdline)
[ -n "$VMTOK" ] && printf '%s' "$VMTOK" > /home/tenant/.dshfp-token && chown tenant:tenant /home/tenant/.dshfp-token && chmod 600 /home/tenant/.dshfp-token
# dsh may expose only http_proxy (or an empty https_proxy) to the profile
# process. pnpm fetches the registry over HTTPS, so an explicit empty value
# otherwise bypasses the working host proxy and causes transient DNS failures.
if [ -z "${https_proxy:-}" ] && [ -n "${http_proxy:-}" ]; then https_proxy="$http_proxy"; fi
if [ -z "${http_proxy:-}" ] && [ -n "${https_proxy:-}" ]; then http_proxy="$https_proxy"; fi

# Operator-provided defaults (API key, model settings): files dropped in
# /var/lib/dshforge/tenant-defaults/ on the host are copied to tenants that
# lack them. Never overwrites tenant-owned edits.
for f in credentials.yaml settings.yaml; do
  [ -f "/var/lib/dshforge/tenant-defaults/$f" ] || continue
  [ -f "/home/tenant/.dsh/$f" ] || install -o tenant -g tenant -m 600 "/var/lib/dshforge/tenant-defaults/$f" "/home/tenant/.dsh/$f"
done

miss=""
# These versions are the known-good web bundle used by the original tenant.
# Later caret upgrades of dsh-web-all/dsh-context/dshmarket can drift ahead of
# the bundled dsh client runtime and leave the page with only isolated widgets.
for p in dshmarket dsh-vision-router dsh-context @linxin666/dsh-web-all @linxin666/dsh-client-ui-aionui-panel dsh-whale-widget; do
  grep -q "\"$p\"" "$D/package.json" || miss="$miss $p"
done
echo "$(date +%T) miss=[$miss]" >> "$LOG"

# pnpm ignores *_proxy environment variables; without an .npmrc its tarball
# fetches resolve DNS themselves and die with EAI_AGAIN (guest UDP/53 is
# swallowed upstream). Proxy is remote-resolved by mihomo, so .npmrc is the
# only reliable transport. Registry pin avoids the foreign route entirely.
if [ -n "${http_proxy:-}" ]; then
  printf 'registry=https://registry.npmmirror.com\nproxy=%s\nhttps-proxy=%s\nstore-dir=/home/tenant/.pnpm-store/v10\n' "$http_proxy" "${https_proxy:-$http_proxy}" > "$D/.npmrc"
else
  printf 'registry=https://registry.npmmirror.com\nstore-dir=/home/tenant/.pnpm-store/v10\n' > "$D/.npmrc"
fi
chown tenant:tenant "$D/.npmrc"

if [ -n "$miss" ]; then
  # `pnpm add` alone only installs the packages — dsh does not scan
  # node_modules at boot, so the plugins never register into the profile's
  # patch layer and the page stays vanilla. `dsh plugin add` both installs
  # and registers; pnpm inside inherits this .npmrc for the proxy.
  sudo -u tenant env HOME=/home/tenant PATH=/usr/local/bin:/usr/bin:/bin NODE_USE_ENV_PROXY=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 bash -c "cd \"$D\" && timeout 480 dsh plugin --profile web add dshmarket@1.33.0 dsh-vision-router@2.0.1 dsh-context@0.34.0 @linxin666/dsh-web-all@0.3.5 @linxin666/dsh-client-ui-aionui-panel@0.3.5 dsh-whale-widget@0.2.10" >> "$LOG" 2>&1
  restart_needed=1
fi

# dshforge workspace panel: local bundle baked into the image at /opt —
# link install, no network needed. (Floating status card + safe restart.)
grep -q '"dshforge-workspace-panel"' "$D/package.json" || {
  sudo -u tenant env HOME=/home/tenant PATH=/usr/local/bin:/usr/bin:/bin bash -c "cd \"$D\" && timeout 120 dsh plugin --profile web add link:/opt/dshforge-workspace-panel" >> "$LOG" 2>&1
  restart_needed=1
}

# The mobile-remote plugin enforces a device-pairing gate that assumes a
# single-user localhost deployment; behind the multi-tenant hub every browser
# would be locked out. Remove it wherever it reappears (it comes back as a
# nested dependency of dsh-web-all even after a top-level uninstall).
if sudo -u tenant grep -q '"@linxin666/dsh-remote-web-ui"' "$D/package.json"; then
  sudo -u tenant env HOME=/home/tenant PATH=/usr/local/bin:/usr/bin:/bin bash -c "cd \"$D\" && timeout 120 pnpm remove @linxin666/dsh-remote-web-ui" >> "$LOG" 2>&1
  restart_needed=1
fi

[ -f "$F" ] || printf '[]\n' > "$F"
if ! grep -q "web-ui-remote-web-ui" "$F"; then
  # dsh writes a commented `[]` stub. Leaving it in place and appending a
  # second sequence makes the overlay invalid YAML and prevents dsh booting.
  sed -i '/^[[:space:]]*\[\][[:space:]]*$/d' "$F"
  {
    echo
    echo '- id: web-ui-remote-web-ui'
    echo "  name: '@linxin666/dsh-remote-web-ui'"
    echo '  disabled: true'
  } >> "$F"
  restart_needed=1
fi

[ "$restart_needed" = 1 ] && systemctl try-restart dsh

touch /home/tenant/.seed-stable
echo "$(date +%T) seed-done" >> "$LOG"
