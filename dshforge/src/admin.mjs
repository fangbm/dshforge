// dshforge admin plane: JSON API + single-page console (role=admin only).
import fs from 'node:fs';
import path from 'node:path';
import { listTenants, createTenant, removeTenant, setPassword, setDisabled, startTenant, stopTenant, backends, guestExec } from './tenants.mjs';
import { CFG } from './config.mjs';

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); }
      catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

// Returns true when the request was handled as admin API.
export async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'admin' || parts[1] !== 'api') return false;

  try {
    // GET /admin/api/tenants
    if (req.method === 'GET' && parts.length === 3) {
      sendJson(res, 200, { tenants: listTenants() });
      return true;
    }

    // POST /admin/api/tenants  {name, password}
    if (req.method === 'POST' && parts.length === 3) {
      const body = await readJson(req);
      createTenant(String(body.name ?? ''), String(body.password ?? ''));
      sendJson(res, 200, { ok: true });
      return true;
    }

    // POST /admin/api/tenants/<name>/<action>
    if (req.method === 'POST' && parts.length === 5) {
      const name = decodeURIComponent(parts[3]);
      const action = parts[4];
      const body = await readJson(req);
      switch (action) {
        case 'passwd': setPassword(name, String(body.password ?? '')); break;
        case 'disable': setDisabled(name, true); break;
        case 'enable': setDisabled(name, false); break;
        case 'stop': await stopTenant(name); break;
        case 'start': await startTenant(name); break;
        default: return bail(res, 404, `unknown action: ${action}`);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    // GET /admin/api/tenants/<name>/details — on-demand deep inspection
    if (req.method === 'GET' && parts.length === 5 && parts[4] === 'details') {
      const name = decodeURIComponent(parts[3]);
      const dir = path.join(CFG.tenantDir, name);
      const disk = {};
      for (const f of ['disk.qcow2', 'home.qcow2']) {
        try { disk[f] = Math.round(fs.statSync(path.join(dir, f)).size / 1048576); } catch { /* absent */ }
      }
      const be = backends.get(name);
      const running = !!(be?.child && be.child.exitCode === null);
      let guest = null;
      if (running) {
        try {
          const out = await guestExec(name, [
            'df -h /home/tenant | tail -1',
            'systemctl show dsh -p NRestarts --value',
            '[ -f /home/tenant/.seed-stable ] && echo seeded || echo seeding',
            'tail -2 /home/tenant/plugins-seed.log 2>/dev/null | tr "\\n" "|"',
          ].join('; '), 20_000);
          guest = out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim();
        } catch (e) { guest = `console error: ${e.message}`; }
      }
      sendJson(res, 200, { name, diskMb: disk, running, guest });
      return true;
    }

    // POST /admin/api/tenants/<name>/credentials {content, restart?}
    if (req.method === 'POST' && parts.length === 5 && parts[4] === 'credentials') {
      const name = decodeURIComponent(parts[3]);
      const body = await readJson(req);
      const content = String(body.content ?? '');
      if (!content.trim() || content.length > 65536) return bail(res, 400, 'invalid content');
      const be = backends.get(name);
      if (!be || be.child?.exitCode !== null) await startTenant(name);
      const b64 = Buffer.from(content, 'utf8').toString('base64');
      const cmd = `echo ${b64} | base64 -d > /home/tenant/.dsh/.credentials.yaml`
        + ' && chown tenant:tenant /home/tenant/.dsh/.credentials.yaml'
        + ' && chmod 600 /home/tenant/.dsh/.credentials.yaml'
        + (body.restart === false ? '' : ' && systemctl try-restart dsh');
      await guestExec(name, cmd, 30_000);
      sendJson(res, 200, { ok: true });
      return true;
    }

    // POST /admin/api/batch {action: start|stop} — every tenant, sequential
    if (req.method === 'POST' && parts.length === 3 && parts[2] === 'batch') {
      const body = await readJson(req);
      const action = body.action === 'stop' ? 'stop' : 'start';
      const results = [];
      for (const t of listTenants()) {
        if (t.disabled) continue;
        try {
          if (action === 'start') { if (!t.running) await startTenant(t.name); }
          else if (t.running) await stopTenant(t.name);
          results.push({ name: t.name, ok: true });
        } catch (e) { results.push({ name: t.name, ok: false, error: e.message }); }
      }
      sendJson(res, 200, { action, results });
      return true;
    }

    // DELETE /admin/api/tenants/<name>
    if (req.method === 'DELETE' && parts.length === 4) {
      await removeTenant(decodeURIComponent(parts[3]));
      sendJson(res, 200, { ok: true });
      return true;
    }
  } catch (err) {
    bail(res, 400, err.message);
    return true;
  }
  return false;
}

function bail(res, status, msg) {
  sendJson(res, status, { error: msg });
  return true;
}

