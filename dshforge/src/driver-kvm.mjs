// dshforge KVM backend: one qemu micro-VM per tenant.
//   disk   — qcow2 overlay on the shared golden image (root) + private home
//            disk (formatted at provision, mounted /home/tenant by guest fstab)
//   net    — tap device in point-to-point mode: guest <subnet>.<ip>/32,
//            host side 10.66.0.1 peer — same routed model as the nspawn
//            backend, so the existing nft isolation/NAT rules apply as-is.
//   boot   — direct -kernel/-initrd from the golden build (no bootloader).
// Tenant IP is injected via kernel cmdline dsip= so the base image stays
// generic.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

import { CFG } from './config.mjs';
import crypto from 'node:crypto';

const SNAP_TAG = 'dshforge-hibernate';

// Per-tenant VM self-service token (kernel cmdline → guest stages it to
// ~/.dshfp-token for the panel's hub self-service calls). Generated lazily
// here so EVERY start path (hub, liveness recycle, manual) carries it.
function ensureVmtok(name) {
  const p = path.join(CFG.tenantDir, name, 'vm-token');
  try {
    const t = fs.readFileSync(p, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch { /* generate */ }
  const t = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t, { mode: 0o600 });
  } catch { /* best effort */ }
  return t;
}

/** @type {Map<string, Backend>} */
export const backends = new Map();

class Backend {
  constructor(name, meta) {
    this.name = name;
    this.meta = meta;
    this.child = null;
    this.starting = false;
    this.lastActivity = Date.now();
  }
}

function tdir(name, sub) {
  return sub ? path.join(CFG.tenantDir, name, sub) : path.join(CFG.tenantDir, name);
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

function safeList(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function nextIdx() {
  let max = 0;
  for (const d of safeList(CFG.tenantDir)) {
    const m = readMeta(d);
    if (m?.idx) max = Math.max(max, m.idx);
  }
  return max + 1;
}

function allocIp() {
  const taken = new Set();
  for (const d of safeList(CFG.tenantDir)) taken.add(readMeta(d)?.ip);
  for (let n = CFG.ipFrom; n <= CFG.ipTo; n++) {
    const ip = `${CFG.subnet}.${n}`;
    if (!taken.has(ip)) return ip;
  }
  throw new Error('tenant IP pool exhausted');
}

export function provision(name) {
  let meta = readMeta(name);
  if (meta) return meta;

  for (const sub of ['']) fs.mkdirSync(tdir(name, sub), { recursive: true });
  const idx = nextIdx();
  const ip = allocIp();
  const machine = `d${idx}`;

  // root overlay
  execFileSync('qemu-img', [
    'create', '-f', 'qcow2',
    '-b', CFG.vmBaseImage, '-F', 'qcow2',
    tdir(name, 'disk.qcow2'),
  ]);
  // private home disk
  mkfsDataDisk(tdir(name));

  meta = { name, idx, ip, machine, createdAt: Date.now(), backend: 'kvm' };
  fs.writeFileSync(metaFile(name), JSON.stringify(meta, null, 2), { mode: 0o600 });
  console.log(`[kvm] provisioned ${name} -> machine ${machine} ip ${ip}`);
  return meta;
}

function mkfsDataDisk(dir) {
  const raw = path.join(dir, 'home.raw');
  execFileSync('truncate', ['-s', CFG.vmDataSize, raw]);
  execFileSync('mkfs.ext4', ['-F', '-q', '-L', 'tenant-home', raw]);
  const qcow = path.join(dir, 'home.qcow2');
  execFileSync('qemu-img', ['convert', '-O', 'qcow2', raw, qcow]);
  fs.rmSync(raw, { force: true });
}

function waitTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    (function tryOnce() {
      const sock = net.connect(port, host);
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() > deadline) reject(new Error(`VM ${host}:${port} did not come up within ${Math.round(timeoutMs / 1000)}s`));
        else setTimeout(tryOnce, 500);
      });
    })();
  });
}

async function wireHostSide(meta) {
  const dev = `tap${meta.machine}`;
  for (let i = 0; i < 60; i++) {
    try { fs.statSync(`/sys/class/net/${dev}`); break; }
    catch { await new Promise((r) => setTimeout(r, 250)); }
  }
  try { execFileSync('ip', ['addr', 'add', `${CFG.subnet}.1`, 'peer', meta.ip, 'dev', dev]); }
  catch { /* already wired */ }
  try { execFileSync('ip', ['link', 'set', dev, 'up']); } catch {}
}

function logStreamFor(name) {
  try {
    fs.mkdirSync(path.join(CFG.dataDir, 'logs'), { recursive: true });
    const s = fs.createWriteStream(path.join(CFG.dataDir, 'logs', `${name}.log`), { flags: 'a' });
    s.on('error', () => {});
    return s;
  } catch { return 'ignore'; }
}

function scopeActive(meta) {
  try {
    execFileSync('systemctl', ['is-active', '--quiet', `dshforge-vm-${meta.machine}.scope`], {
      stdio: 'ignore', timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function start(name, opts) {
  let be = backends.get(name);
  if (be?.child && be.child.exitCode === null) return be;
  if (be?.starting) return be;

  const meta = readMeta(name);
  if (!meta) throw new Error(`tenant not provisioned: ${name}`);
  const t0 = Date.now();

  // A hub restart clears this process-local map while systemd can still be
  // shutting down (or retaining) the VM scope. Adopt an already-running VM
  // instead of racing a second `systemd-run` with the same unit name.
  if (scopeActive(meta)) {
    be ??= new Backend(name, meta);
    be.starting = true;
    backends.set(name, be);
    try {
      await wireHostSide(meta);
      await waitTcp(meta.ip, CFG.relayPort, CFG.spawnTimeoutMs);
      return be;
    } finally {
      be.starting = false;
    }
  }

  be = new Backend(name, meta);
  be.starting = true;
  backends.set(name, be);

  // systemd-run scope gives each VM its own cgroup with hard limits.
  const scopeUnit = `dshforge-vm-${meta.machine}.scope`;
  const args = [
    '--scope', '--unit', scopeUnit,
    '-p', `MemoryMax=${CFG.memoryMax}`,
    '-p', `CPUQuota=${CFG.cpuQuota}`,
    '-p', `TasksMax=${CFG.tasksMax}`,
    'qemu-system-x86_64',
    '-enable-kvm', '-cpu', 'host', '-machine', 'pc,accel=kvm',
    '-smp', String(CFG.vmSmp), '-m', CFG.vmMem.replace('M', '') + 'M',
    '-drive', `file=${tdir(name, 'disk.qcow2')},if=virtio,format=qcow2`,
    '-drive', `file=${tdir(name, 'home.qcow2')},if=virtio,format=qcow2`,
    '-kernel', path.join(CFG.vmDir, 'vmlinuz'),
    '-device', 'virtio-net-pci,netdev=n0',
    '-netdev', `tap,id=n0,ifname=tap${meta.machine},script=no,downscript=no`,
    '-monitor', `unix:${tdir(name, 'monitor.sock')},server,nowait`,
    '-display', 'none',
    '-serial', `file:${path.join(CFG.dataDir, 'logs', `${name}-serial.log`)}`,
    '-serial', `unix:${tdir(name, 'console.sock')},server,nowait`,
  ];

  console.log(`[kvm] starting VM ${meta.machine} for ${name} at ${meta.ip} (fwd via routed tap)`);
  // Resume from a saved snapshot when one exists (instant restore of the
  // full workspace incl. session state). If the restore fails the child
  // dies immediately; fall back to a fresh boot once.
  const resume = !opts?.freshOnly && hasSaveSnapshot(name);
  if (resume) args.push('-loadvm', SNAP_TAG);
  const vmtok = opts?.vmtok ?? ensureVmtok(name);
  args.push('-append', `root=/dev/vda1 ro console=ttyS0 loglevel=3 fsck.mode=skip dsip=${meta.ip} tenant=${name} vmtok=${vmtok}`);
  const child = spawn('systemd-run', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  be.child = child;

  const log = logStreamFor(name);
  if (log !== 'ignore') {
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
  }

  child.once('exit', (code, signal) => {
    console.log(`[kvm] VM for ${name} exited (code=${code} signal=${signal})`);
    if (backends.get(name) === be) backends.delete(name);
    if (resume && code !== 0 && Date.now() - t0 < 30_000) {
      console.log(`[kvm] loadvm failed for ${name}; deleting snapshot and retrying fresh`);
      deleteSaveSnapshot(name);
      void start(name, { freshOnly: true }).catch((err) =>
        console.error(`[kvm] fresh retry failed for ${name}:`, err.message));
    }
  });

  await wireHostSide(meta);
  await waitTcp(meta.ip, CFG.relayPort, CFG.spawnTimeoutMs).finally(() => { be.starting = false; });
  return be;
}

function hasSaveSnapshot(name) {
  try {
    const out = execFileSync('qemu-img', ['snapshot', '-l', tdir(name, 'disk.qcow2')], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
    }).toString();
    return out.includes(SNAP_TAG);
  } catch {
    return false;
  }
}

function deleteSaveSnapshot(name) {
  try {
    execFileSync('qemu-img', ['snapshot', '-d', SNAP_TAG, tdir(name, 'disk.qcow2')], {
      stdio: 'ignore', timeout: 30_000,
    });
  } catch { /* nothing to clean */ }
}

// Send a monitor command and resolve once the (qemu) prompt returns — for
// synchronous commands like savevm this is the completion signal.
function monitorCommand(meta, cmd, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const sock = net.connect(path.resolve(tdir(meta.name, 'monitor.sock')), () => {
      sock.write(`${cmd}\n`);
      let buf = '';
      const timer = setTimeout(() => { sock.end(); resolve(buf); }, timeoutMs);
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        if (buf.split('(qemu)').length > 2) { clearTimeout(timer); sock.end(); resolve(buf); }
      });
    });
    sock.on('error', () => resolve(null));
  });
}

function powerdownViaMonitor(meta, timeoutMs = 20_000) {
  return monitorCommand(meta, 'system_powerdown', timeoutMs);
}

export async function stop(name) {
  const be = backends.get(name);
  const meta = readMeta(name);
  if (!meta) return;
  if (be?.child && be.child.exitCode === null) {
    // Hibernate: savevm writes the full machine state (RAM included) into
    // the qcow2 snapshot, so the next start resumes instantly with every
    // session intact — and unlike a poweroff there is no filesystem
    // teardown, which also sidesteps the ext4 journal-replay corruption
    // that killed hot-patched overlays in the past. Fall back to a normal
    // ACPI shutdown if the save fails.
    const out = await monitorCommand(meta, 'savevm ' + SNAP_TAG, 120_000);
    if (out && !/Error|error/i.test(out.split('(qemu)').pop() ?? '')) {
      console.log(`[kvm] ${name} hibernated (snapshot ${SNAP_TAG})`);
      setTimeout(() => {
        try { if (be.child.exitCode === null) be.child.kill('SIGKILL'); } catch {}
      }, 2_000).unref();
      await new Promise((r) => {
        if (be.child.exitCode !== null) return r();
        be.child.once('exit', r);
        setTimeout(r, 15_000).unref();
      });
    } else {
      console.log(`[kvm] ${name} savevm failed/timed out; falling back to ACPI powerdown`);
      await powerdownViaMonitor(meta, 35_000);
      setTimeout(() => {
        try { if (be.child.exitCode === null) be.child.kill('SIGKILL'); } catch {}
      }, 5_000).unref();
      await new Promise((r) => {
        if (be.child.exitCode !== null) return r();
        be.child.once('exit', r);
        setTimeout(r, 40_000).unref();
      });
    }
  }
  try { execFileSync('systemctl', ['stop', `dshforge-vm-${meta.machine}.scope`], { stdio: 'ignore', timeout: 45_000 }); }
  catch { /* already gone */ }
  backends.delete(name);
}

export function isRunning(name) {
  const be = backends.get(name);
  if (be?.child && be.child.exitCode === null) return true;
  const meta = readMeta(name);
  return !!meta && scopeActive(meta);
}

export function touch(name) {
  const be = backends.get(name);
  if (be) be.lastActivity = Date.now();
}

export function purge(name) {
  const meta = readMeta(name);
  if (meta?.machine) {
    try { execFileSync('systemctl', ['stop', `dshforge-vm-${meta.machine}.scope`], { stdio: 'ignore', timeout: 20_000 }); }
    catch { /* not running */ }
    backends.delete(name);
  }
  fs.rmSync(path.join(CFG.tenantDir, name), { recursive: true, force: true });
  console.log(`[kvm] purged ${name}`);
}

export function reapOrphans() {
  let out = '';
  try {
    out = execFileSync('systemctl', ['list-units', '--no-legend', '--all', 'dshforge-vm-*'], { timeout: 10_000 }).toString();
  } catch { return; }
  for (const line of out.split('\n')) {
    const unit = line.trim().split(/\s+/)[0];
    if (unit && unit.startsWith('dshforge-vm-')) {
      try { execFileSync('systemctl', ['stop', unit], { stdio: 'ignore', timeout: 30_000 }); } catch {}
      console.log(`[kvm] reaped orphan ${unit}`);
    }
  }
}

export function startCuller() {
  if (CFG.idleCullMs !== 0) {
    setInterval(() => {
      const now = Date.now();
      for (const [name, be] of backends) {
        if (now - be.lastActivity > CFG.idleCullMs) {
          console.log(`[kvm] idle culling ${name}`);
          void stop(name);
        }
      }
    }, 60_000).unref();
  }

  // Liveness self-heal: probe each running VM's relay port from the host.
  // everAlive gating: a VM is only recycle-eligible AFTER its first
  // successful probe — first-boot plugin seeding keeps the relay gate
  // closed for minutes, and probing during that window would recycle the
  // VM mid-seed forever. After that, 3 consecutive misses (qemu wedged,
  // guest stuck) recycle the VM.
  const deadStreak = new Map()
  const everAlive = new Set()
  setInterval(() => {
    for (const [name, be] of backends) {
      if (be.starting || !be.meta) continue
      if (!everAlive.has(name) && deadStreak.has(name) === false) {
        // first observation cycle for this backend: give it a clean slate
        deadStreak.set(name, 0)
      }
      const sock = net.connect(CFG.relayPort, be.meta.ip)
      const fail = () => {
        try { sock.destroy(); } catch {}
        if (!everAlive.has(name)) return // never reachable yet: seeding, wait
        const n = (deadStreak.get(name) ?? 0) + 1
        deadStreak.set(name, n)
        if (n < 3) return
        deadStreak.set(name, 0)
        console.log(`[kvm] ${name} unresponsive x${n}, recycling VM`)
        be.starting = true
        void stop(name)
          .then(() => start(name))
          .catch((err) => console.error(`[kvm] recycle failed for ${name}:`, err.message))
          .finally(() => { if (backends.get(name) === be) be.starting = false; })
      }
      sock.setTimeout(4000, fail)
      sock.once('error', fail)
      sock.once('connect', () => {
        sock.destroy()
        everAlive.add(name)
        deadStreak.set(name, 0)
      })
    }
  }, 60_000).unref()
}

// Run a shell command inside the running VM via its ttyS1 autologin console.
// Returns everything the guest printed between prompts (prompt lines stripped).
export function guestExec(name, cmd, timeoutMs = 25_000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(tdir(name, 'console.sock'));
    let buf = '';
    let phase = 0; // 0 = waiting for first prompt, 1 = command sent
    const done = (err, out) => {
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      err ? reject(err) : resolve(out);
    };
    const timer = setTimeout(() => done(new Error('guest console timeout')), timeoutMs);
    const isPrompt = () => /root@dsh-vm:[^\n]*#\s*$/.test(buf);
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (phase === 0 && isPrompt()) {
        buf = '';
        phase = 1;
        sock.write(cmd + '\n');
      } else if (phase === 1 && isPrompt()) {
        // strip trailing prompt line from output
        const out = buf.replace(/\r?\n?root@dsh-vm:[^\n]*#\s*$/, '');
        done(null, out);
      }
    });
    sock.on('connect', () => {
      // 先发 Ctrl+C 复位可能残留的续行状态（上一次中断的命令会把 shell
      // 停在 > 提示符上，导致主提示符永远不出现、会话整体超时）。
      sock.write('\x03\n');
    });
    sock.on('error', (e) => done(e));
  });
}
