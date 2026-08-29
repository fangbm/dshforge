// dsh-hub virtual-tenant store: JSON-backed user database with scrypt hashes.
// Tenants are hub-managed accounts; each maps to a LOCKED shadow system user
// (dhb-<name>, nologin, password '!' — can never authenticate via PAM/SSH/su)
// which exists purely as the uid/gid isolation carrier for spawning dsh.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const NAME_RE = /^[a-z0-9_][a-z0-9_-]{1,26}$/; // 2..27 chars, keeps `dhb-<name>` <= 31

export function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

const SCRYPT = { N: 16384, r: 8, p: 1 };

export class UserStore {
  constructor(file) {
    this.file = file;
    this._mtime = 0;
    this.data = { users: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.users) this.data = parsed;
      if (!(this.data.users instanceof Object)) this.data.users = {};
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try { this._mtime = fs.statSync(file).mtimeMs; } catch { /* absent yet */ }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
  }

  // Re-read from disk so tenants created by the CLI (a separate root process)
  // are visible to a long-running hub without a restart.
  reload() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.users instanceof Object) this.data = parsed;
    } catch { /* unreadable -> keep current snapshot */ }
    try { this._mtime = fs.statSync(this.file).mtimeMs; } catch { /* absent */ }
  }

  // Cheap per-request check: only re-read when the file changed on disk.
  maybeReload() {
    try {
      if (fs.statSync(this.file).mtimeMs !== this._mtime) this.reload();
    } catch { /* keep current snapshot */ }
  }

  get(name) {
    return this.data.users[name] ?? null;
  }

  bySysuser(sysuser) {
    for (const rec of Object.values(this.data.users)) {
      if (rec.sysuser === sysuser) return rec;
    }
    return null;
  }

  list() {
    return Object.entries(this.data.users)
      .map(([name, u]) => ({ name, ...u }));
  }

  hash(password) {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(String(password), salt, 32, SCRYPT);
    return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
  }

  verify(name, password) {
    const rec = this.get(name);
    if (!rec || rec.disabled) return false;
    try {
      const [alg, saltB64, keyB64] = String(rec.hash).split('$');
      if (alg !== 'scrypt') return false;
      const salt = Buffer.from(saltB64, 'base64');
      const expect = Buffer.from(keyB64, 'base64');
      const got = crypto.scryptSync(String(password), salt, expect.length, SCRYPT);
      return got.length === expect.length && crypto.timingSafeEqual(got, expect);
    } catch {
      return false;
    }
  }
}

function getentPasswd(user) {
  try {
    const out = execFileSync('getent', ['passwd', user], { timeout: 3000 }).toString().trim();
    if (!out) return null;
    const [name, , uid, gid, , home] = out.split(':');
    if (name !== user) return null;
    return { uid: Number(uid), gid: Number(gid), home };
  } catch {
    return null;
  }
}

// Create the shadow system user for a tenant. Idempotent. The account is born
// with a locked password field ('!') so it can NEVER be used to log in through
// PAM, su or SSH — it only carries uid/gid/home for the spawner and iptables.
export function provisionSysUser(sysname) {
  if (!/^dhb-[a-z0-9_-]{2,27}$/.test(sysname)) throw new Error(`bad sysname: ${sysname}`);
  const existing = getentPasswd(sysname);
  if (existing) return existing;

  const used = new Set();
  const all = execFileSync('getent', ['passwd'], { timeout: 5000 }).toString();
  for (const line of all.split('\n')) {
    const uid = Number(line.split(':')[2]);
    if (Number.isInteger(uid)) used.add(uid);
  }
  let uid = null;
  for (let candidate = 4000; candidate < 60000; candidate++) {
    if (!used.has(candidate)) { uid = candidate; break; }
  }
  if (uid === null) throw new Error('no free uid in 4000..59999');

  execFileSync('useradd', [
    '--create-home',
    '--shell', '/usr/sbin/nologin',
    '--uid', String(uid),
    '--user-group',
    sysname,
  ], { timeout: 10000 });

  // Re-query so gid/home reflect what the OS actually created.
  const info = getentPasswd(sysname);
  if (!info) throw new Error(`failed to provision ${sysname}`);
  console.log(`[tenant] provisioned shadow user ${sysname} (uid ${info.uid}, home ${info.home}, password locked)`);
  return info;
}

export function purgeSysUser(sysname) {
  try { execFileSync('pkill', ['-u', sysname], { timeout: 5000 }); } catch { /* none running */ }
  execFileSync('sleep', ['1']);
  try { execFileSync('userdel', ['--remove', sysname], { timeout: 10000 }); } catch (err) {
    throw new Error(`userdel failed: ${err.message}`);
  }
}
