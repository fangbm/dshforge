// dshforge-workspace-panel — host half.
// Runs inside the tenant's dsh process (tenant uid, NOPASSWD sudo): serves
// the workspace status snapshot, guarded ops (cleanup / proxy mode /
// restart), and tenant-self-service calls forwarded to the hub with the
// per-tenant vm-token (password change, backups, VM hibernate).
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import dnsPromises from 'node:dns'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'

const name = 'dshforge-workspace-panel'
const inject = ['webServer']

// browser half is served over tapIndex + our own route (dsh's bundle-client
// pipeline only accepts SDK-built packages, so we self-serve).
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))
const WIDGET_JS = () => fs.readFileSync(path.join(LIB_DIR, 'client.js'), 'utf8')

const HUB = 'http://10.66.0.1:3080'
const TOKEN_FILE = '/home/tenant/.dshfp-token'

const run = (cmd, args, timeout = 6000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout }, (err, stdout) => resolve(err ? '' : String(stdout)))
})

const readJson = (req) => new Promise((resolve) => {
  let t = ''
  req.on('data', (c) => { t += c; if (t.length > 16384) req.destroy() })
  req.on('end', () => { try { resolve(JSON.parse(t || '{}')) } catch { resolve({}) } })
  req.on('error', () => resolve({}))
})

function apply(ctx) {
  const disposers = []
  const json = (res, obj, code = 200) => {
    const b = Buffer.from(JSON.stringify(obj))
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': String(b.length),
    })
    res.end(b)
  }

  // ---------- status ----------
  let cpuPrev = null
  const cpuSample = () => new Promise((resolve) => {
    fs.readFile('/proc/stat', 'utf8', (e, t1) => {
      if (e) return resolve(null)
      const p = t1.split('\n')[0].trim().split(/\s+/).slice(1).map(Number)
      setTimeout(() => {
        fs.readFile('/proc/stat', 'utf8', (e2, t2) => {
          if (e2) return resolve(null)
          const q = t2.split('\n')[0].trim().split(/\s+/).slice(1).map(Number)
          const d = q.map((v, i) => v - (p[i] ?? 0))
          const tot = d.reduce((a, b) => a + b, 0) || 1
          resolve(Math.round(((tot - d[3]) / tot) * 100))
        })
      }, 220)
    })
  })

  let netPrev = null
  const netSample = () => new Promise((resolve) => {
    fs.readFile('/proc/net/dev', 'utf8', (e, t) => {
      if (e) return resolve(null)
      const now = Date.now()
      let rx = 0, tx = 0
      for (const line of t.split('\n').slice(2)) {
        const [name, rest] = line.split(':')
        if (!rest || name.trim() === 'lo') continue
        const f = rest.trim().split(/\s+/)
        rx += Number(f[0]); tx += Number(f[8])
      }
      const cur = { rx, tx, at: now }
      const prev = netPrev
      netPrev = cur
      if (!prev) return resolve({ rxRate: null, txRate: null, rxTotal: rx, txTotal: tx })
      const dt = Math.max((now - prev.at) / 1000, 0.001)
      resolve({
        rxRate: Math.round((rx - prev.rx) / dt),
        txRate: Math.round((tx - prev.tx) / dt),
        rxTotal: rx, txTotal: tx,
      })
    })
  })

  const sessionsInfo = () => new Promise((resolve) => {
    const dir = '/home/tenant/.dsh/sessions'
    fs.readdir(dir, (e, list) => {
      if (e) return resolve({ count: 0, lastActive: null })
      let latest = 0
      let pending = list.length
      if (!pending) return resolve({ count: 0, lastActive: null })
      for (const f of list) {
        fs.stat(dir + '/' + f, (e2, st) => {
          if (!e2 && st.mtimeMs > latest) latest = st.mtimeMs
          if (--pending === 0) resolve({ count: list.length, lastActive: latest ? new Date(latest).toISOString() : null })
        })
      }
    })
  })

  async function buildStatus(req) {
    const cpu = await cpuSample()
    const net = await netSample()
    const sess = await sessionsInfo()
    let dfLine = ''
    try { dfLine = (await run('df', ['-h', '/home/tenant'])).trim().split('\n').pop() } catch {}
    const dfParts = dfLine.split(/\s+/)
    const diskPct = parseInt((dfParts[4] ?? '0'), 10) || 0
    let dshVersion = ''
    try { dshVersion = JSON.parse(fs.readFileSync('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json', 'utf8')).version } catch {}
    // connectivity (parallel, short timeouts) — via bash/getent: the dsh
    // process wraps node builtins, so net/dns modules are unreliable here.
    const tcp = (host, port) => run('bash', ['-c', `timeout 2 bash -c ">/dev/tcp/${host}/${port}" && echo ok`]).then((o) => o.includes('ok'))
    const dnsOk = await run('sh', ['-c', 'getent hosts api.deepseek.com >/dev/null 2>&1 && echo ok']).then((o) => o.includes('ok'))
    const proxyOk = await tcp('10.66.0.1', 7890)
    const apiOk = await new Promise((r) => {
      execFile('curl', ['-m5', '-o', '/dev/null', '-sS', '-w', '%{http_code}', 'https://api.deepseek.com'], (e, stdout) => {
        r(!e && Number(stdout) > 0)
      })
    })
    const directMode = fs.existsSync('/home/tenant/.dshfp-direct')
    return {
      time: new Date().toISOString(),
      hostname: os.hostname(),
      uptimeHours: Math.round(os.uptime() / 360) / 10,
      cpuPercent: cpu,
      memUsedMb: Math.round((os.totalmem() - os.freemem()) / 1048576),
      memTotalMb: Math.round(os.totalmem() / 1048576),
      load1: Math.round(os.loadavg()[0] * 100) / 100,
      net,
      homeDisk: dfLine.trim(),
      diskPercent: diskPct,
      sessions: sess,
      dshVersion,
      kernel: os.release(),
      proxyEnabled: !directMode,
      net_ok: { dns: dnsOk, proxy: proxyOk, api: apiOk },
      dshRestarts: parseInt((await run('systemctl', ['show', 'dsh', '-p', 'NRestarts', '--value'])).trim(), 10) || 0,
      seeded: fs.existsSync('/home/tenant/.seed-stable'),
      seedLog: (await run('sh', ['-c', 'tail -n 3 /home/tenant/plugins-seed.log 2>/dev/null || true'])).trim(),
    }
  }

  // ---------- forwarding to hub (vm-token self-service) ----------
  function vmtok() {
    try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim() } catch { return '' }
  }
  function tenantName() {
    // kernel cmdline carries tenant=<name> (added by the hub driver)
    try {
      const m = /(?:^|\s)tenant=([^\s]+)/.exec(fs.readFileSync('/proc/cmdline', 'utf8'))
      return m ? m[1] : ''
    } catch { return '' }
  }
  function hubForward(path, body) {
    return new Promise((resolve) => {
      const payload = JSON.stringify({ tenant: tenantName(), token: vmtok(), ...body })
      const req = [
        `POST ${path} HTTP/1.1`,
        'Host: 10.66.0.1:3080',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(payload)}`,
        'Connection: close',
        '', payload,
      ].join('\r\n')
      const s = net.connect({ host: '10.66.0.1', port: 3080, timeout: 25000 }, () => s.write(req))
      let buf = ''
      s.on('data', (d) => { buf += d.toString() })
      const fin = () => {
        s.destroy()
        const idx = buf.indexOf('\r\n\r\n')
        const text = idx >= 0 ? buf.slice(idx + 4) : buf
        try { resolve(JSON.parse(text)) } catch { resolve({ error: 'bad gateway payload' }) }
      }
      s.on('close', fin)
      s.on('timeout', () => { s.destroy(); resolve({ error: 'hub timeout' }) })
      s.on('error', (e) => resolve({ error: String(e.message) }))
    })
  }

  // ---------- routes ----------
  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/status',
    handler: async (req, res) => {
      try { json(res, await buildStatus(req)) } catch (e) { json(res, { error: String(e && e.message) }, 500) }
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/cleanup',
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, { error: 'POST only' }, 405)
      const body = []
      const before = await run('sh', ['-c', "df -k /home/tenant | tail -1 | awk '{print $3}'"])
      const jobs = [
        ['pnpm', ['store', 'prune']],
        ['sh', ['-c', 'journalctl --vacuum-size=20M >/dev/null 2>&1; true']],
        ['sh', ['-c', 'find /home/tenant/.npm/_logs -mtime +3 -delete 2>/dev/null; true']],
        ['sh', ['-c', 'find /tmp -maxdepth 1 -name "*.dshfp*" -mtime +1 -delete 2>/dev/null; true']],
      ]
      for (const [cmd, args] of jobs) await new Promise((r) => execFile(cmd, args, { timeout: 60_000 }, () => r()))
      // detached tenant-side cache prune (pnpm as tenant)
      await new Promise((r) => execFile('sudo', ['-u', 'tenant', 'env', 'HOME=/home/tenant', 'PATH=/usr/local/bin:/usr/bin:/bin', 'pnpm', 'store', 'prune'], { timeout: 120_000 }, () => r()))
      const after = await run('sh', ['-c', "df -k /home/tenant | tail -1 | awk '{print $3}'"])
      const freedMb = Math.max(0, Math.round((Number(before) - Number(after)) / 1024))
      json(res, { ok: true, freedMb })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/proxy',
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, { error: 'POST only' }, 405)
      let body = {}
      body = await readJson(req)
      const mode = body.mode === 'direct' ? 'direct' : 'proxy'
      const marker = '/home/tenant/.dshfp-direct'
      if (mode === 'direct') fs.writeFileSync(marker, '1')
      else fs.rmSync(marker, { force: true })
      // profile .npmrc follows (pnpm-level proxy)
      const npmrc = '/home/tenant/.dsh/profiles/web/.npmrc'
      try {
        let t = fs.readFileSync(npmrc, 'utf8')
        t = mode === 'direct'
          ? t.replace(/^proxy=.*$/m, '').replace(/^https-proxy=.*$/m, '')
          : t.replace(/^(registry=.*)$/m, '$1\nproxy=http://10.66.0.1:7890\nhttps-proxy=http://10.66.0.1:7890')
        fs.writeFileSync(npmrc, t)
        execFile('chown', ['-h', 'tenant:tenant', npmrc], () => {})
      } catch {}
      json(res, { ok: true, mode, note: '重启 dsh 后对全部组件生效' })
    },
  }))

  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/restart',
    handler: async (req, res) => {
      if (req.method !== 'POST') return json(res, { error: 'POST only' }, 405)
      json(res, { ok: true, note: 'dsh restarting; reload this page in ~10s' })
      setTimeout(() => execFile('systemctl', ['restart', 'dsh'], { timeout: 20_000 }, () => {}), 300)
    },
  }))

  // browser half: self-served over tapIndex + this route
  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/client.js',
    handler: (req, res) => {
      const b = Buffer.from(WIDGET_JS())
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': String(b.length) })
      res.end(b)
    },
  }))

  disposers.push(ctx.webServer.tapIndex((html) => {
    if (html.indexOf('/dshforge-panel/client.js') !== -1) return html
    const tag = '<script defer src="/dshforge-panel/client.js"></script>'
    if (html.indexOf('</body>') !== -1) return html.replace('</body>', tag + '</body>')
    return html + tag
  }))

  // tenant self-service: forwarded to the hub with the vm-token
  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/hub/hibernate',
    handler: async (req, res) => json(res, await hubForward('/internal/vm/hibernate', {})),
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/hub/password',
    handler: async (req, res) => {
      let body = {}
      body = await readJson(req)
      json(res, await hubForward('/internal/password', { old: String(body.old ?? ''), next: String(body.next ?? '') }))
    },
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/hub/backups',
    handler: async (req, res) => json(res, await hubForward('/internal/backups', {})),
  }))
  disposers.push(ctx.webServer.register({
    kind: 'exact', path: '/dshforge-panel/hub/restore',
    handler: async (req, res) => {
      let body = {}
      body = await readJson(req)
      json(res, await hubForward('/internal/restore', { date: String(body.date ?? '') }))
    },
  }))

  ctx.effect(() => () => {
    for (const d of disposers) {
      try { d() } catch {}
    }
  })
}

export { name, inject, apply }
