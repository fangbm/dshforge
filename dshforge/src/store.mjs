// dshforge account store + sessions.
// One JSON file holds admins and tenants ({role: 'admin'|'tenant'}), scrypt
// password hashes, mtime-guarded reload so CLI changes apply without restart.
// Sessions are HMAC-signed cookies whose subject is the account name.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1 };
const NAME_RE = /^[a-z0-9_][a-z0-9_-]{1,26}$/; // 2..27 chars

export function validName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

export class Store {
  constructor(file, cookieName, sessionTtlMs) {
    this.file = file;
    this.cookieName = cookieName;
    this.sessionTtlMs = sessionTtlMs;
    this._mtime = 0;
    this.data = { users: {} };
    this._load();
    try { this._mtime = fs.statSync(file).mtimeMs; } catch { /* absent */ }

    const secretPath = path.join(path.dirname(file), 'cookie-secret');
    try {
      this.SECRET = fs.readFileSync(secretPath);
    } catch {
      this.SECRET = crypto.randomBytes(32);
      fs.mkdirSync(path.dirname(secretPath), { recursive: true });
      fs.writeFileSync(secretPath, this.SECRET, { mode: 0o600 });
    }
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.users instanceof Object) this.data = parsed;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
    try { this._mtime = fs.statSync(this.file).mtimeMs; } catch { /* absent */ }
  }

  reload() {
    try {
      this._load();
      this._mtime = fs.statSync(this.file).mtimeMs;
    } catch { /* keep snapshot */ }
  }

  maybeReload() {
    try {
      if (fs.statSync(this.file).mtimeMs !== this._mtime) this.reload();
    } catch { /* keep snapshot */ }
  }

  get(name) { return this.data.users[name] ?? null; }

  list(role) {
    return Object.entries(this.data.users)
      .filter(([, u]) => !role || u.role === role)
      .map(([name, u]) => ({ name, ...u }));
  }

  hash(password) {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(String(password), salt, 32, SCRYPT);
    return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
  }

  setPassword(name, password) {
    const rec = this.get(name);
    if (!rec) throw new Error(`no such account: ${name}`);
    rec.hash = this.hash(password);
    this.save();
  }

  create(name, { role, password }) {
    if (!validName(name)) throw new Error('bad name');
    if (this.get(name)) throw new Error(`account exists: ${name}`);
    this.data.users[name] = {
      role,
      hash: this.hash(password),
      created: Date.now(),
      disabled: false,
    };
    this.save();
    return this.get(name);
  }

  remove(name) {
    if (!this.get(name)) throw new Error(`no such account: ${name}`);
    delete this.data.users[name];
    this.save();
  }

  verify(name, password) {
    this.maybeReload();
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

  // ---- sessions -----------------------------------------------------------

  _sign(user, exp) {
    return crypto.createHmac('sha256', this.SECRET).update(`${user}.${exp}`).digest('base64url');
  }

  makeCookie(user) {
    const exp = Date.now() + this.sessionTtlMs;
    return `${user}.${exp}.${this._sign(user, exp)}`;
  }

  setCookieHeader(user) {
    return `${this.cookieName}=${this.makeCookie(user)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(this.sessionTtlMs / 1000)}`;
  }

  clearCookieHeader() {
    return `${this.cookieName}=; Path=/; HttpOnly; Max-Age=0`;
  }

  sessionUser(req) {
    const raw = req.headers.cookie ?? '';
    let val = null;
    for (const part of raw.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === this.cookieName) val = rest.join('=');
    }
    if (!val) return null;
    const m = /^(.+)\.(\d+)\.(.+)$/.exec(val);
    if (!m) return null;
    const [, user, expStr, sig] = m;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < Date.now()) return null;
    const expect = this._sign(user, exp);
    const a = Buffer.from(sig), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return user;
  }

  activeUser(req) {
    const user = this.sessionUser(req);
    if (!user) return null;
    this.maybeReload();
    const rec = this.get(user);
    if (!rec || rec.disabled) return null; // revoked -> session dead immediately
    return { name: user, role: rec.role };
  }
}

// Login rate limiting per IP (5 failures -> 60s lockout).
const ATTEMPTS = new Map();
export function rateLimited(ip) {
  const now = Date.now();
  const rec = ATTEMPTS.get(ip);
  if (!rec) return false;
  if (rec.until > now) return true;
  if (rec.until !== 0 && rec.until <= now) ATTEMPTS.delete(ip);
  return false;
}
export function recordFailure(ip) {
  const rec = ATTEMPTS.get(ip) ?? { count: 0, until: 0 };
  rec.count += 1;
  if (rec.count >= 5) { rec.until = Date.now() + 60_000; rec.count = 0; }
  ATTEMPTS.set(ip, rec);
}
