// dshforge tenant facade: combines the account store with the machine driver.
// Everything above driver/store level talks to this module only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { CFG } from './config.mjs';
import { validName } from './store.mjs';

// Virtualization backend is selected by DSHFORGE_BACKEND (kvm | nspawn).
const driver = CFG.backend === 'nspawn'
  ? await import('./driver.mjs')
  : await import('./driver-kvm.mjs');
export const backends = driver.backends;
export const startMachine = driver.start;
export const stopMachine = driver.stop;
export const isTenantRunning = driver.isRunning;
export const touchTenant = driver.touch;
export const reapOrphans = driver.reapOrphans;
export const startCuller = driver.startCuller;
export const guestExec = driver.guestExec;

import { Store } from './store.mjs';

export const store = new Store(
  path.join(CFG.dataDir, 'users.json'),
  CFG.cookieName,
  CFG.sessionTtlMs,
);

function metaOf(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(CFG.tenantDir, name, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function listTenants() {
  return store.list('tenant').map((t) => ({
    name: t.name,
    createdAt: t.createdAt ?? t.created,
    disabled: !!t.disabled,
    ip: metaOf(t.name)?.ip ?? null,
    machine: metaOf(t.name)?.machine ?? null,
    running: driver.isRunning(t.name),
  }));
}

export function createTenant(name, password) {
  if (!validName(name)) throw new Error('租户名需为 2-27 位小写字母/数字/_/-');
  if (password == null || String(password).length < 6) throw new Error('密码至少 6 位');
  const rec = store.create(name, { role: 'tenant', password: String(password) });
  try {
    driver.provision(name);
  } catch (err) {
    store.remove(name); // don't leave a half-created account behind
    throw err;
  }
  void rec;
  return { name };
}

export async function removeTenant(name) {
  const rec = store.get(name);
  if (!rec || rec.role !== 'tenant') throw new Error(`no such tenant: ${name}`);
  store.remove(name); // revokes sessions immediately
  await driver.purge(name);
}

export function setPassword(name, password) {
  // 管理员也要能改密；此前误用 assertTenant 导致对 admin 永远改不动
  assertAccount(name);
  if (password == null || String(password).length < 6) throw new Error('密码至少 6 位');
  store.setPassword(name, String(password));
}

export function setDisabled(name, disabled) {
  assertTenant(name);
  const rec = store.get(name);
  rec.disabled = !!disabled;
  store.save();
  if (rec.disabled) void driver.stop(name);
}

export async function stopTenant(name) {
  assertTenant(name);
  await driver.stop(name);
}

export async function startTenant(name) {
  assertTenant(name);
  // per-tenant VM self-service token: passed to the guest via kernel cmdline
  // (dsh-start stages it to ~/.dshfp-token) and stored host-side for the
  // hub's /internal/* tenant endpoints (hibernate / password / backups).
  const tokenPath = path.join(CFG.tenantDir, name, 'vm-token');
  let vmtok = '';
  try { vmtok = fs.readFileSync(tokenPath, 'utf8').trim(); } catch { /* generate */ }
  if (!vmtok || vmtok.length < 32) {
    vmtok = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, vmtok, { mode: 0o600 });
  }
  return driver.start(name, { vmtok });
}

function assertTenant(name) {
  const rec = assertAccount(name);
  if (rec.role !== 'tenant') throw new Error(`not a tenant: ${name}`);
}

function assertAccount(name) {
  const rec = store.get(name);
  if (!rec) throw new Error(`no such account: ${name}`);
  return rec;
}
