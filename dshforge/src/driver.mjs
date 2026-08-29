// dshforge virtualization driver: one systemd-nspawn machine per tenant.
//
// Machine layout:
//   root   — shared read-only base (overlay upper per tenant) or full copy,
//            depending on ROOT_STRATEGY (auto probes overlay support once).
//   home   — bind-mounted per-tenant dir (/home/tenant): sessions, keys, data.
//   net    --network-veth enslaved to br-hub; static <subnet>.<ip> on host0;
//            outbound NAT'd on the host; inbound only via the hub proxy.
//   proc   — dsh web binds 127.0.0.1:<dshPort> (upstream refuses other binds),
//            socat relays 0.0.0.0:<relayPort> -> loopback so the hub can
//            reach it over veth while dsh keeps its loopback trust fence.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

import { CFG } from './config.mjs';

/** @type {Map<string, Backend>} */
export const backends = new Map(); // tenant -> Backend

class Backend {
  constructor(name, meta) {
    this.name = name;
    this.meta = meta;
    this.child = null;
    this.starting = false;
    this.lastActivity = Date.now();
  }
}

function tenantPath(name, sub) {
  return path.join(CFG.tenantDir, name, sub);
}

function metaFile(name) {
  return path.join(CFG.tenantDir, name, 'meta.json');
}

export function readMeta(name) {
  try {
    const m = JSON.parse(fs.readFileSync(metaFile(name), 'utf8'));
    if (m && Number.isInteger(m.idx) && typeof m.ip === 'string') return m;
    return null;
  } catch {
    return null;
  }
}

function nextIdx() {
  let max = 0;
  for (const dir of safeList(CFG.tenantDir)) {
    const m = readMeta(dir);
    if (m && Number.isInteger(m.idx)) max = Math.max(max, m.idx);
  }
  return max + 1;
}

function safeList(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

export function provision(name) {
  let meta = readMeta(name);
  if (meta) return meta;

  const idx = nextIdx();
  const ip = allocIp();
  if (!ip) throw new Error('tenant IP pool exhausted');

  for (const sub of ['upper', 'home']) {
    fs.mkdirSync(tenantPath(name, sub), { recursive: true });
  }
  // Seed the home dir with the image's skel so first login looks normal, and
  // hand ownership to the in-container tenant user (uid/gid 1000).
  try {
    fs.cpSync(path.join(CFG.baseDir, 'etc', 'skel'), tenantPath(name, 'home'),
      { recursive: true, verbatimSymlinks: true });
  } catch { /* empty skel fine */ }
  try {
    execFileSync('chown', ['-R', '1000:1000', tenantPath(name, 'home')], { timeout: 15_000 });
  } catch (err) {
    console.warn(`[driver] chown home failed: ${err.message}`);
  }

  meta = { name, idx, ip, strategy: CFG.rootStrategy, createdAt: Date.now(), machine: `d${idx}` };
  fs.writeFileSync(metaFile(name), JSON.stringify(meta, null, 2), { mode: 0o600 });
  console.log(`[driver] provisioned ${name} -> machine ${meta.machine} ip ${ip}`);
  return meta;
}

function allocIp() {
  const taken = new Set();
  for (const dir of safeList(CFG.tenantDir)) {
    const m = readMeta(dir);
    if (m?.ip) taken.add(m.ip);
  }
  for (let n = CFG.ipFrom; n <= CFG.ipTo; n++) {
    const ip = `${CFG.subnet}.${n}`;
    if (!taken.has(ip)) return ip;
  }
  return null;
}

let overlayCapable = null; // null = unknown, true/false after probe
function probeOverlay() {
  if (overlayCapable !== null) return overlayCapable;
  const upper = '/var/lib/dshforge/.overlay-probe';
  try {
    fs.rmSync(upper, { recursive: true, force: true });
    fs.mkdirSync(upper, { recursive: true });
    execFileSync('systemd-nspawn', [
      '--quiet', '--directory=/nonexistent-ignore',
      `--overlay=${CFG.baseDir}:${upper}:/mnt`,
      'true',
    ], { timeout: 20_000, stdio: 'ignore' });
    overlayCapable = false; // arg parsing OK but we did not boot; real check below
  } catch {
    // Fall through to the definitive runtime check during first start.
  }
  // Definitive: boot a throwaway machine using the overlay as its root.
  try {
    fs.rmSync(upper, { recursive: true, force: true });
    fs.mkdirSync(upper, { recursive: true });
    execFileSync('systemd-nspawn', [
      '--quiet', `--overlay=${CFG.baseDir}:${upper}:/`,
      '--resolv-conf=off', '--network-veth=off',
      '/bin/true',
    ], { timeout: 30_000, stdio: 'ignore' });
    overlayCapable = true;
  } catch (err) {
    console.warn(`[driver] overlay not usable (${err.message}); falling back to copy mode`);
    overlayCapable = false;
  } finally {
    fs.rmSync(upper, { recursive: true, force: true });
  }
  return overlayCapable;
}

async function materializeRoot(name, meta) {
  const strategy = meta.strategy === 'auto'
    ? (probeOverlay() ? 'overlay' : 'copy')
    : meta.strategy;
  if (strategy === 'copy' && !fs.existsSync(tenantPath(name, 'root'))) {
    console.log(`[driver] copying base image for ${name} ...`);
    await execFileP('cp', ['-a', `${CFG.baseDir}`, tenantPath(name, 'root')]);
  }
  return strategy;
}

function nspawnArgs(meta, strategy) {
  const args = [
    '--quiet',
    `--machine=${meta.machine}`,
    // Standalone veth (no bridge): the host side is configured point-to-point,
    // forcing tenant<->tenant traffic through host L3 where isolation rules live.
    '--network-veth',
    '--resolv-conf=off',
    `--bind=${tenantPath(meta.name, 'home')}:/home/tenant`,
    `--property=MemoryMax=${CFG.memoryMax}`,
    `--property=CPUQuota=${CFG.cpuQuota}`,
    `--property=TasksMax=${CFG.tasksMax}`,
  ];
  if (strategy === 'overlay') {
    args.push(`--overlay=${CFG.baseDir}:${tenantPath(meta.name, 'upper')}:/`);
  } else {
    args.push(`--directory=${tenantPath(meta.name, 'root')}`);
  }
  args.push('/bin/bash', '-c', innerScriptBody(meta));
  return args;
}

function innerScriptBody(meta) {
  return [
    'set -e',
    'ip link set lo up',
    `ip addr add ${meta.ip}/32 dev host0`,
    'ip link set host0 up',
    `ip route add ${CFG.subnet}.1/32 dev host0`,
    `ip route add default via ${CFG.subnet}.1`,
    `setpriv --reuid=tenant --regid=tenant --init-groups env HOME=/home/tenant LANG=C.UTF-8 ` +
      `/usr/local/bin/node /usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js ` +
      `--profile web --host 127.0.0.1 --port ${CFG.dshPort} --no-open > /tmp/dsh-web.log 2>&1 &`,
    `for i in $(seq 180); do grep -q "listening\\|ready\\|http://" /tmp/dsh-web.log 2>/dev/null && break; ss -tln | grep -q ":${CFG.dshPort} " && break; sleep 0.5; done`,
    `exec socat TCP-LISTEN:${CFG.relayPort},bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:${CFG.dshPort}`,
  ].join('\n');
}

// Host-side half of the point-to-point link: <subnet>.1 peer <tenant-ip>.
// The host-side veth appears asynchronously after spawn — poll briefly.
// NOTE: systemd names it ve-<machine> for standalone --network-veth
// (vb-<machine> when enslaved via --network-bridge); accept both.
async function wireHostSide(meta) {
  const candidates = [`vb-${meta.machine}`, `ve-${meta.machine}`];
  let dev = null;
  for (let i = 0; i < 40 && !dev; i++) {
    for (const c of candidates) {
      try { fs.statSync(`/sys/class/net/${c}`); dev = c; break; } catch { /* next */ }
    }
    if (!dev) await new Promise((r) => setTimeout(r, 250));
  }
  if (!dev) throw new Error(`veth device (${candidates.join(' or ')}) never appeared`);
  try {
    await execFileP('ip', ['addr', 'add', `${CFG.subnet}.1`, 'peer', meta.ip, 'dev', dev]);
  } catch {
    return; // "File exists" -> already wired
  }
  try { execFileSync('ip', ['link', 'set', dev, 'up']); } catch {}
}

function logStreamFor(name) {
  const file = path.join(CFG.dataDir, 'logs', `${name}.log`);
  try {
    const s = fs.createWriteStream(file, { flags: 'a' });
    s.on('error', () => {});
    return s;
  } catch {
    return 'ignore';
  }
}

function waitTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    (function tryOnce() {
      const sock = net.connect(port, host);
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`machine ${host}:${port} did not come up within ${timeoutMs}ms`));
        else setTimeout(tryOnce, 400);
      });
    })();
  });
}

export async function start(name) {
  let be = backends.get(name);
  if (be?.child && be.child.exitCode === null) return be;
  if (be?.starting) return be;

  const meta = readMeta(name);
  if (!meta) throw new Error(`tenant not provisioned: ${name}`);

  be = new Backend(name, meta);
  be.starting = true;
  backends.set(name, be);

  const strategy = await materializeRoot(name, meta);
  const child = spawn('systemd-nspawn', nspawnArgs(meta, strategy), {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await wireHostSide(meta);
  be.child = child;

  const log = logStreamFor(name);
  if (log !== 'ignore') {
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
  }

  child.once('exit', (code, signal) => {
    console.log(`[driver] machine for ${name} exited (code=${code} signal=${signal})`);
    if (backends.get(name) === be) backends.delete(name);
  });

  console.log(`[driver] starting machine ${meta.machine} for ${name} at ${meta.ip}:${CFG.relayPort} (${strategy})`);
  await waitTcp(meta.ip, CFG.relayPort, CFG.spawnTimeoutMs).finally(() => { be.starting = false; });
  return be;
}

export async function stop(name) {
  const be = backends.get(name);
  if (!be) return;
  const meta = readMeta(name);
  try {
    execFileSync('machinectl', ['terminate', meta.machine], { timeout: 10_000, stdio: 'ignore' });
  } catch { /* already gone */ }
  setTimeout(() => { try { be.child?.kill('SIGKILL'); } catch {} }, 8000).unref();
  backends.delete(name);
}

export function isRunning(name) {
  const be = backends.get(name);
  return !!(be?.child && be.child.exitCode === null);
}

export function touch(name) {
  const be = backends.get(name);
  if (be) be.lastActivity = Date.now();
}

export function purge(name) {
  const meta = readMeta(name);
  if (meta) {
    try { execFileSync('machinectl', ['terminate', meta.machine], { timeout: 10_000, stdio: 'ignore' }); }
    catch { /* not running */ }
    backends.delete(name);
  }
  fs.rmSync(path.join(CFG.tenantDir, name), { recursive: true, force: true });
  console.log(`[driver] purged ${name}`);
}

// On hub boot, kill leftover machines from a previous run — sessions are
// reattached on demand by spawning fresh ones; state lives in the home bind.
export function reapOrphans() {
  let out = '';
  try {
    out = execFileSync('machinectl', ['list', '--no-legend'], { timeout: 10_000 }).toString();
  } catch { return; }
  for (const line of out.split('\n')) {
    const machine = line.trim().split(/\s+/)[0];
    if (machine && /^d\d+$/.test(machine)) {
      try { execFileSync('machinectl', ['terminate', machine], { timeout: 10_000, stdio: 'ignore' }); } catch {}
      console.log(`[driver] reaped orphan machine ${machine}`);
    }
  }
}

// Idle culler.
export function startCuller() {
  if (CFG.idleCullMs === 0) return;
  setInterval(() => {
    const now = Date.now();
    for (const [name, be] of backends) {
      if (now - be.lastActivity > CFG.idleCullMs) {
        console.log(`[driver] idle culling ${name}`);
        void stop(name);
      }
    }
  }, 60_000).unref();
}
