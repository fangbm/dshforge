// dshforge HTTP+WS proxy: routes by session cookie to the tenant machine.
// Trust model (same split as JupyterHub / upstream dsh-hub): the hub owns
// authentication; the per-tenant dsh keeps its loopback trust fence and we
// present as a loopback same-origin client by rewriting Host/Origin to
// 127.0.0.1:<relayPort> before proxying.
import httpProxy from 'http-proxy';

import { CFG } from './config.mjs';

// Browsers only expose crypto.randomUUID() in secure contexts; bare-HTTP LAN
// pages need this polyfill injected into every proxied HTML document.
const RANDOM_UUID_POLYFILL = `<script>(function(){
if (typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function')return;
function uuid4(){
  var b=crypto.getRandomValues(new Uint8Array(16));
  b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;
  var s='';for(var i=0;i<16;i++)s=''+s+b[i].toString(16).padStart(2,'0');
  return s.slice(0,8)+'-'+s.slice(8,12)+'-'+s.slice(12,16)+'-'+s.slice(16,20)+'-'+s.slice(20);
}
try{Object.defineProperty(crypto,'randomUUID',{value:uuid4,writable:true,configurable:true});}
catch(e){try{crypto.randomUUID=uuid4;}catch(e2){}}
})();</script>`;

// dsh gates its settings plane on connection.isLoopback derived from
// location.hostname; rewrite the served connection bundle in flight so a
// hub-fronted page counts as loopback. Fails loud when upstream renames it.
const CONNECTION_LOOPBACK_PATCH = /isLoopback:[^,\n]*isLoopbackHostname\([^)]*\)/;
const patchedJsCache = new Map();
let loopbackPatchMissing = false;

export function createProxy() {
  const proxy = httpProxy.createProxyServer({
    ws: true,
    changeOrigin: false, // we rewrite Host ourselves (loopback authority)
    proxyTimeout: 120_000,
    selfHandleResponse: true,
  });

  // The loopback authority the backend expects to see.
  proxy.on('proxyReq', (proxyReq) => {
    proxyReq.setHeader('host', `127.0.0.1:${CFG.relayPort}`);
    const existing = proxyReq.getHeader('origin');
    if (existing !== undefined && existing !== null) {
      proxyReq.setHeader('origin', `http://127.0.0.1:${CFG.relayPort}`);
    }
  });

  proxy.on('proxyRes', (proxyRes, req, res) => {
    const ct = String(proxyRes.headers['content-type'] ?? '');
    const url = String(req.url ?? '');

    if (/^\/plugins\/.+\.js(\?|$)/.test(url)) {
      const chunks = [];
      proxyRes.on('data', (c) => chunks.push(c));
      proxyRes.on('error', () => res.destroy());
      proxyRes.on('end', () => {
        const headers = { ...proxyRes.headers };
        const cacheKey = `${url}|${String(headers.etag ?? '')}`;
        let body = patchedJsCache.get(cacheKey);
        if (body === undefined) {
          let js = Buffer.concat(chunks).toString('utf-8');
          if (CONNECTION_LOOPBACK_PATCH.test(js)) {
            js = js.replace(CONNECTION_LOOPBACK_PATCH, 'isLoopback: true');
            console.log(`[proxy] patched connection isLoopback gate in ${url.split('?')[0]}`);
          } else if (/isLoopback/.test(js) && !loopbackPatchMissing) {
            loopbackPatchMissing = true;
            console.warn(`[proxy] WARNING: ${url.split('?')[0]} mentions isLoopback but the pattern did not match; settings page will report unavailable until CONNECTION_LOOPBACK_PATCH is updated.`);
          }
          body = Buffer.from(js, 'utf-8');
          if (patchedJsCache.size > 64) patchedJsCache.clear();
          patchedJsCache.set(cacheKey, body);
        }
        delete headers['content-length'];
        delete headers['content-encoding'];
        // Every client bundle participates in dsh's in-page module table.
        // A partially refreshed set can leave a plugin requiring a factory
        // registered by an older page.  The hub is a tenant router rather than
        // an asset CDN, so never let an intermediary or browser reuse it.
        headers['cache-control'] = 'no-store';
        res.writeHead(proxyRes.statusCode, headers);
        res.end(body);
      });
      return;
    }

    if (!/text\/html/i.test(ct)) {
      res.writeHead(proxyRes.statusCode, proxyRes.headers);
      proxyRes.pipe(res);
      return;
    }
    const chunks = [];
    proxyRes.on('data', (c) => chunks.push(c));
    proxyRes.on('error', () => res.destroy());
    proxyRes.on('end', () => {
      const headers = { ...proxyRes.headers };
      delete headers['content-length'];
      delete headers['content-encoding'];
      headers['cache-control'] = 'no-store';
      res.writeHead(proxyRes.statusCode, headers);
      const html = Buffer.concat(chunks).toString('utf-8');
      const injected = /<head[^>]*>/i.test(html)
        ? html.replace(/<head[^>]*>/i, (m) => m + RANDOM_UUID_POLYFILL)
        : RANDOM_UUID_POLYFILL + html;
      res.end(Buffer.from(injected, 'utf-8'));
    });
  });

  proxy.on('error', (err, req, res) => {
    console.error('[proxy] error:', err.message);
    if (res?.writeHead) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      try { res.end('dshforge: backend unavailable\n'); } catch {}
    } else if (res?.destroy) {
      res.destroy();
    }
  });

  return proxy;
}

// Rewrite auth-relevant request headers for the loopback trust fence.
export function fenceHeaders(req, port = CFG.relayPort) {
  const authority = `127.0.0.1:${port}`;
  req.headers.host = authority;
  if (req.headers.origin !== undefined) req.headers.origin = `http://${authority}`;
}
