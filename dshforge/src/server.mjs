// dshforge — multi-tenant gateway for DeepSeek Harness (dsh).
//   auth      hub-managed accounts (admins + tenants), scrypt + HMAC cookies
//   tenants   one systemd-nspawn machine each (see driver.mjs)
//   proxy     HTTP+WS by session cookie; loopback trust-fence rewrite
//   web       React SPA served from web/dist (login + admin console)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { CFG, ensureDirs } from './config.mjs';
import { store, listTenants, startTenant, stopTenant, isTenantRunning, backends, touchTenant as touch, reapOrphans, startCuller } from './tenants.mjs';
import { createProxy, fenceHeaders } from './proxy.mjs';
import { handleApi } from './admin.mjs';
import { rateLimited, recordFailure } from './store.mjs';

ensureDirs();
reapOrphans();
const proxy = createProxy();

function sendHtml(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

// ---------------------------------------------------------- static web UI ----

const WEB_DIST = process.env.DSHFORGE_WEB ?? '/opt/dshforge/web/dist';
const staticCache = new Map(); // rel path -> {mtimeMs, buf}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
};

function serveStatic(res, rel) {
  const abs = path.join(WEB_DIST, rel);
  if (!abs.startsWith(WEB_DIST)) return false; // traversal guard
  try {
    const mtime = fs.statSync(abs).mtimeMs;
    let entry = staticCache.get(rel);
    if (!entry || entry.mtimeMs !== mtime) {
      entry = { mtimeMs: mtime, buf: fs.readFileSync(abs) };
      staticCache.set(rel, entry);
    }
    const type = MIME[path.extname(abs)] ?? 'application/octet-stream';
    const immutable = rel.startsWith('assets/');
    res.writeHead(200, {
      'content-type': type,
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(entry.buf);
    return true;
  } catch {
    return false;
  }
}

// Fallback only — the real login UI is the React app in web/dist.
const LOGIN_FALLBACK = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>dshforge</title>
<style>body{font-family:system-ui;background:#f7f7f8;color:#18181b;display:flex;
align-items:center;justify-content:center;height:100vh;margin:0}
form{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:32px;width:340px}
input{width:100%;padding:8px 12px;border:1px solid #d4d4d8;border-radius:8px;font-size:14px;
margin-bottom:12px;box-sizing:border-box}button{width:100%;padding:9px;border:0;border-radius:8px;
background:#18181b;color:#fff;font-size:14px;cursor:pointer}p{color:#71717a;font-size:13px}</style></head>
<body><form method="post" action="/hub/login"><h1 style="font-size:16px">DeepSeek Harness</h1>
<p>登录你的独立工作区</p><input name="username" placeholder="用户名" required autofocus>
<input name="password" type="password" placeholder="密码" required>
<button>登录</button></form></body></html>`;

const loginPage = () => LOGIN_FALLBACK;

const STARTING_PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="2"><title>starting…</title>
<style>body{font-family:system-ui;background:#f7f7f8;display:flex;align-items:center;
justify-content:center;height:100vh;margin:0}
.card{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:28px 36px;text-align:center}
.dot{width:8px;height:8px;border-radius:50%;background:#2563eb;display:inline-block;
margin:0 10px 14px;animation:pulse 1s ease-in-out infinite}
.dot:nth-child(2){animation-delay:.18s}.dot:nth-child(3){animation-delay:.36s}
@keyframes pulse{0%,100%{opacity:.25;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}
p{color:#71717a;font-size:13px;margin:0}</style></head>
<body><div class="card"><div><span class="dot"></span><span class="dot"></span><span class="dot"></span></div>
<p>正在启动你的独立实例，首次约需 30 秒…</p></div></body></html>`;

function clientIp(req) {
  return req.socket.remoteAddress ?? '?';
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

async function handleLogin(req, res) {
  const ip = clientIp(req);
  if (rateLimited(ip)) {
    res.writeHead(429);
    res.end();
    return;
  }
  const params = new URLSearchParams(await readBody(req));
  const username = params.get('username') ?? '';
  const password = params.get('password') ?? '';
  if (!username || !password) {
    res.writeHead(401);
    res.end();
    return;
  }
  if (!store.verify(username, password)) {
    recordFailure(ip);
    res.writeHead(401);
    res.end();
    return;
  }
  res.writeHead(303, {
    'set-cookie': store.setCookieHeader(username),
    location: '/',
  });
  res.end();
}

async function route(req, res) {
  const url = new URL(req.url, 'http://x');

  if (url.pathname === '/hub/login' && req.method === 'GET') {
    if (!serveStatic(res, 'login.html')) sendHtml(res, 200, loginPage());
    return;
  }
  if (url.pathname === '/hub/login' && req.method === 'POST') {
    await handleLogin(req, res);
    return;
  }
  if (url.pathname === '/hub/me' && req.method === 'GET') {
    const u = store.activeUser(req);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(u ? { name: u.name, role: u.role } : { anonymous: true }));
    return;
  }
  // Bundled SPA assets are public (hashed filenames); everything else gates.
  if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
    if (serveStatic(res, url.pathname.slice(1))) return;
  }
  if (url.pathname === '/hub/logout') {
    res.writeHead(303, { 'set-cookie': store.clearCookieHeader(), location: '/hub/login' });
    res.end();
    return;
  }

  // ---- tenant self-service (vm-token; only reachable from the guest net) --
  if (url.pathname.startsWith('/internal/')) {
    const ra = String(req.socket.remoteAddress || '');
    if (!ra.startsWith('10.66.0.')) { res.writeHead(403); res.end(); return; }
    let body = {};
    if (req.method === 'POST') {
      body = await new Promise((resolve) => {
        let t = '';
        req.on('data', (c) => { t += c; if (t.length > 16384) req.destroy(); });
        req.on('end', () => { try { resolve(JSON.parse(t || '{}')); } catch { resolve({}); } });
        req.on('error', () => resolve({}));
      });
    }
    const tenant = String(body.tenant ?? url.searchParams.get('tenant') ?? '').replace(/[^a-z0-9_-]/gi, '');
    const token = String(body.token ?? url.searchParams.get('token') ?? '');
    let expect = '';
    try { expect = fs.readFileSync(path.join(CFG.tenantDir, tenant, 'vm-token'), 'utf8').trim(); } catch { /* absent */ }
    if (!tenant || !expect || token !== expect) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const j = (o, c = 200) => {
      res.writeHead(c, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(o));
    };
    const backupsDir = path.join(path.dirname(CFG.dataDir), 'backups', tenant);
    switch (url.pathname) {
      case '/internal/vm/hibernate': {
        await stopTenant(tenant);
        return j({ ok: true, note: 'VM 已休眠，下次访问自动恢复' });
      }
      case '/internal/password': {
        if (!store.verify(tenant, String(body.old ?? ''))) return j({ error: '旧密码不正确' }, 403);
        const next = String(body.next ?? '');
        if (next.length < 6) return j({ error: '新密码至少 6 位' }, 400);
        store.setPassword(tenant, next);
        return j({ ok: true, note: '密码已更新' });
      }
      case '/internal/backups': {
        let list = [];
        try {
          list = fs.readdirSync(backupsDir)
            .filter((f) => f.startsWith('home-') && f.endsWith('.qcow2'))
            .map((f) => ({
              date: f.slice(5, -6),
              mb: Math.round(fs.statSync(path.join(backupsDir, f)).size / 1048576),
            }))
            .sort((a, b) => (a.date < b.date ? 1 : -1));
        } catch { /* no backups yet */ }
        return j({ backups: list });
      }
      case '/internal/restore': {
        const date = String(body.date ?? '').replace(/[^0-9-]/g, '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return j({ error: '无效日期' }, 400);
        const src = path.join(backupsDir, `home-${date}.qcow2`);
        if (!fs.existsSync(src)) return j({ error: '该日期无备份' }, 404);
        await stopTenant(tenant);
        fs.copyFileSync(src, path.join(CFG.tenantDir, tenant, 'home.qcow2'));
        return j({ ok: true, note: `已恢复到 ${date} 的备份；工作区已停止，重新打开即以恢复后的数据启动` });
      }
      default:
        return j({ error: 'unknown internal endpoint' }, 404);
    }
  }

  const user = store.activeUser(req);
  if (!user) {
    res.writeHead(303, { location: '/hub/login' });
    res.end();
    return;
  }

  // Admin plane.
  if (user.role === 'admin') {
    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      if (!serveStatic(res, 'admin.html')) {
        sendHtml(res, 200, '<p>dshforge: web/dist 缺失，管理台不可用。</p>');
      }
      return;
    }
    if (await handleApi(req, res, url)) return;
    if (url.pathname.startsWith('/admin')) {
      res.writeHead(303, { location: '/admin' });
      res.end();
      return;
    }
    sendHtml(res, 403, '<pre>dshforge: 管理员账号不绑定工作区。请在管理台创建租户后用租户账号登录。</pre>');
    return;
  }

  // Tenants have no business under /admin.
  if (url.pathname.startsWith('/admin')) {
    res.writeHead(303, { location: '/' });
    res.end();
    return;
  }

  // Tenant plane: ensure machine running, then proxy.
  const tenant = listTenants().find((t) => t.name === user.name);
  if (!tenant) {
    sendHtml(res, 403, '<pre>dshforge: 租户数据缺失，请联系管理员。</pre>');
    return;
  }

  const existing = backends.get(user.name);
  if (existing?.starting) {
    sendHtml(res, 200, STARTING_PAGE);
    return;
  }

  try {
    const backend = await startTenant(user.name);
    touch(user.name);

    fenceHeaders(req);
    req.headers['accept-encoding'] = 'identity'; // HTML rewrite needs plain text
    proxy.web(req, res, { target: `http://${backend.meta.ip}:${CFG.relayPort}` });
  } catch (err) {
    console.error(`[hub] spawn failed for ${user.name}:`, err.message);
    sendHtml(res, 503, `<pre>dshforge: 无法启动你的实例\n${err.message}</pre>`);
    return;
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    console.error('[hub] handler error:', err);
    if (!res.headersSent) res.writeHead(500);
    res.end('dshforge: internal error');
  });
});

server.on('upgrade', async (req, socket, head) => {
  const user = store.activeUser(req);
  if (!user || user.role !== 'tenant') {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  let be = backends.get(user.name);
  if (!be || !isTenantRunning(user.name)) {
    try { await startTenant(user.name); be = backends.get(user.name); }
    catch { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); socket.destroy(); return; }
  }
  touch(user.name);
  fenceHeaders(req);
  proxy.ws(req, socket, head, { target: `http://${be.meta.ip}:${CFG.relayPort}` });
});

server.listen(CFG.hubPort, CFG.hubHost, () => {
  console.log(`[hub] dshforge listening on ${CFG.hubHost}:${CFG.hubPort}`);
  console.log(`[hub] base image: ${CFG.baseDir}`);
  console.log(`[hub] root strategy: ${CFG.rootStrategy} | limits: ${CFG.memoryMax} cpu=${CFG.cpuQuota} tasks=${CFG.tasksMax}`);
  console.log(CFG.idleCullMs === 0
    ? '[hub] idle culling DISABLED'
    : `[hub] idle cull after ${Math.round(CFG.idleCullMs / 60000)} min`);
  startCuller();
});
