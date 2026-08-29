// dshforge-workspace-panel — browser half.
// Adds a "dshforge 工作区" tab to dsh's settings navigation. Clicking it
// swaps the dialog's right content area for this plugin's own page (same
// UX as the native 归档管理/Vision Router tabs); clicking any native tab
// hands the area back. Injection rides the hub's tapIndex <script> tag and
// drives plain DOM — no dependency on dsh's client build pipeline.
//
// Visual language mirrors the native settings pages: section = 标题+描述,
// pill-shaped ghost controls with dsh design tokens (--dsw-alias-*), so
// light/dark and typography follow the app automatically.
(function boot() {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true })
    return
  }
  if (window.__dshforgePanelBooted) return
  window.__dshforgePanelBooted = true

  const NAV_LABEL = 'dshforge 工作区'

  const CSS = `
#dshfp-navcell.dshfp-active{filter:brightness(1.3)}
#dshfp-navcell span.dshfp-glyph{margin-right:8px}
#dshfp-page{flex:1;padding:4px 8px;min-width:0}
#dshfp-page .dshfp-head{display:flex;align-items:center;gap:12px;margin-bottom:2px}
#dshfp-page .dshfp-head .dshfp-ico{width:40px;height:40px;border-radius:12px;display:flex;
align-items:center;justify-content:center;font-size:20px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14))}
#dshfp-page .dshfp-head h2{margin:0;font-size:20px;font-weight:700;color:var(--dsw-alias-label-primary,#18181b)}
#dshfp-page .dshfp-desc{opacity:.75;margin:2px 0 0 52px;font-size:13px;color:var(--dsw-alias-label-tertiary,#71717a)}
#dshfp-page h4.dshfp-sec{margin:26px 0 6px;font-size:14px;font-weight:600;
color:var(--dsw-alias-label-primary,#18181b)}
#dshfp-page .dshfp-body{margin-top:16px}
#dshfp-page .dshfp-row{display:flex;justify-content:space-between;align-items:center;gap:14px;padding:9px 0}
#dshfp-page .dshfp-k{color:var(--dsw-alias-label-secondary,#52525b);flex:none;font-size:13px}
#dshfp-page .dshfp-v{text-align:right;word-break:break-all;color:var(--dsw-alias-label-primary,#18181b);font-size:13px}
#dshfp-page .ok{color:var(--dsw-alias-state-ok,#22c55e)}
#dshfp-page .bad{color:var(--dsw-alias-state-error,#ef4444)}
#dshfp-page .warn{color:var(--dsw-alias-state-warn,#f59e0b)}
#dshfp-page .dshfp-log{margin-top:10px;padding:10px 12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));
border-radius:12px;font:11.5px/1.7 ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#52525b);
white-space:pre-wrap;word-break:break-all;max-height:150px;overflow:auto}
#dshfp-page .dshfp-pill{appearance:none;display:inline-flex;align-items:center;gap:8px;height:36px;
padding:0 16px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));border-radius:999px;
background:transparent;color:var(--dsw-alias-label-primary,#18181b);font:inherit;font-size:13px;
cursor:pointer;transition:border-color .15s,background .15s}
#dshfp-page .dshfp-pill:hover{border-color:var(--dsw-alias-label-dimmed,#8a8a8a);
background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06))}
#dshfp-page .dshfp-pill:disabled{opacity:.45;cursor:default}
#dshfp-page .dshfp-pill.danger{color:var(--dsw-alias-state-error,#dc2626);border-color:currentColor}
#dshfp-page .dshfp-pill.danger:hover{background:rgba(220,38,38,.07);border-color:var(--dsw-alias-state-error,#dc2626)}
#dshfp-page .dshfp-pill .chev{opacity:.5;font-size:11px}
#dshfp-page input.dshfp-in{appearance:none;height:38px;padding:0 16px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.4));
border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary,#18181b);font:inherit;font-size:13px;
width:100%;max-width:420px;box-sizing:border-box;margin:5px 0}
#dshfp-page input.dshfp-in:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#2563eb)}
#dshfp-page .dshfp-note{font-size:12px;color:var(--dsw-alias-label-tertiary,#71717a);margin-top:6px;min-height:1em}
#dshfp-page .dshfp-ops{display:flex;flex-wrap:wrap;gap:10px}
#dshfp-page .dshfp-ops .dshfp-note{flex-basis:100%;margin-top:0}
`

  let pageDiv = null
  let nativeContent = null
  let navCell = null

  const dot = (ok, t) => `<span class="${ok ? 'ok' : 'bad'}">● ${t}</span>`
  const fmtMb = (v) => (v >= 1024 ? (v / 1024).toFixed(1) + ' GB' : v + ' MB')
  const fmtRate = (v) => (v == null ? '--' : v >= 1048576 ? (v / 1048576).toFixed(1) + ' MB/s' : v >= 1024 ? (v / 1024).toFixed(0) + ' KB/s' : v + ' B/s')
  const esc = (t) => String(t ?? '').replace(/</g, '&lt;')

  function findParts() {
    const navBtn = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '通用设置',
    )
    if (!navBtn) return null
    const navList = navBtn.parentElement
    if (!navList) return null
    const nav = navList.parentElement
    const content = nav ? nav.nextElementSibling : null
    if (!content) return null
    return { navBtn, navList, nav, content }
  }

  function findNativeContentRoot(parts) {
    // content children: [header(打开配置文件/✕), options wrapper(各条目)]
    // taking over hides only the options wrapper; the header stays.
    const kids = [...parts.content.children].filter((k) => k !== pageDiv)
    return kids[1] || kids[0] || null
  }

  function setActiveClasses(parts, mine) {
    for (const b of parts.navList.querySelectorAll('button')) {
      if (b === navCell) continue
      if (mine) b.classList.remove(...[...b.classList].filter((c) => /active/i.test(c)))
    }
    if (navCell) {
      if (mine) navCell.classList.add('dshfp-active')
      else navCell.classList.remove('dshfp-active')
    }
  }

  // ---------------- rendering ----------------
  function renderStatus(el, s) {
    if (s.error) { el.innerHTML = `<div style="opacity:.7">状态加载失败: ${esc(s.error)}</div>`; return }
    const cpuCls = (s.cpuPercent ?? 0) > 85 ? 'bad' : (s.cpuPercent ?? 0) > 60 ? 'warn' : ''
    const diskCls = (s.diskPercent ?? 0) > 85 ? 'bad' : (s.diskPercent ?? 0) > 70 ? 'warn' : ''
    const df = String(s.homeDisk || '').split(/\s+/)
    el.innerHTML = `
<h4 class="dshfp-sec">运行状态</h4>
<div class="dshfp-row"><span class="dshfp-k">CPU</span><span class="dshfp-v ${cpuCls}">${s.cpuPercent == null ? '--' : s.cpuPercent + '%'}</span></div>
<div class="dshfp-row"><span class="dshfp-k">内存</span><span class="dshfp-v">${s.memUsedMb} / ${fmtMb(s.memTotalMb)}</span></div>
<div class="dshfp-row"><span class="dshfp-k">负载(1m)</span><span class="dshfp-v">${s.load1}</span></div>
<div class="dshfp-row"><span class="dshfp-k">数据盘<span class="${diskCls}">${(s.diskPercent ?? 0) > 80 ? ' ⚠ 接近满额' : ''}</span></span><span class="dshfp-v">${df[0] || ''} 已用 ${df[2] || '?'} / 共 ${df[1] || '?'}（${s.diskPercent}%）</span></div>
<div class="dshfp-row"><span class="dshfp-k">网络</span><span class="dshfp-v">↓ ${fmtRate(s.net?.rxRate)} · ↑ ${fmtRate(s.net?.txRate)}</span></div>
<div class="dshfp-row"><span class="dshfp-k">会话</span><span class="dshfp-v">${s.sessions?.count ?? 0} 个${s.sessions?.lastActive ? ' · 最近 ' + new Date(s.sessions.lastActive).toLocaleString() : ''}</span></div>
<h4 class="dshfp-sec">连通性</h4>
<div class="dshfp-row"><span class="dshfp-k">模型 API</span><span class="dshfp-v">${dot(!!s.net_ok?.api, s.net_ok?.api ? '可达' : '不可达')}</span></div>
<div class="dshfp-row"><span class="dshfp-k">代理(mihomo)</span><span class="dshfp-v">${dot(!!s.net_ok?.proxy, s.net_ok?.proxy ? '可达' : '不可达')}</span></div>
<div class="dshfp-row"><span class="dshfp-k">DNS</span><span class="dshfp-v">${dot(!!s.net_ok?.dns, s.net_ok?.dns ? '正常' : '异常')}</span></div>
<div class="dshfp-row"><span class="dshfp-k">代理模式</span><span class="dshfp-v">${s.proxyEnabled ? '经 mihomo' : '直连'}</span></div>
<h4 class="dshfp-sec">插件</h4>
<div class="dshfp-row"><span class="dshfp-k">dsh 版本</span><span class="dshfp-v">${esc(s.dshVersion)}</span></div>
<div class="dshfp-row"><span class="dshfp-k">dsh 重启次数</span><span class="dshfp-v">${s.dshRestarts}</span></div>
<div class="dshfp-row"><span class="dshfp-k">插件状态</span><span class="dshfp-v">${s.seeded ? '✅ 已就绪' : '⏳ 配置中'}</span></div>
${s.seedLog ? `<h4 class="dshfp-sec">种子日志</h4><div class="dshfp-log">${esc(s.seedLog)}</div>` : ''}`
  }

  function renderOps(el, s) {
    el.innerHTML = `
<div class="dshfp-ops">
<button class="dshfp-pill" data-act="cleanup">一键清理 <span class="chev">pnpm 缓存 · 旧日志</span></button>
<button class="dshfp-pill" data-act="proxy"><span class="chev">代理模式</span> ${s.proxyEnabled ? '经 mihomo' : '直连'} <span class="chev">⌄ 切换</span></button>
<button class="dshfp-pill danger" data-act="restart">重启 dsh <span class="chev">会话短暂中断</span></button>
<button class="dshfp-pill" data-act="hibernate">休眠 <span class="chev">下次访问秒级恢复</span></button>
</div>
<span class="dshfp-note" data-note="op"></span>`
    el.querySelector('[data-act="cleanup"]').onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true; b.dataset.old = b.textContent; b.textContent = '清理中…'
      const r = await post('/dshforge-panel/cleanup', {})
      b.disabled = false; b.textContent = '一键清理'
      const note = el.querySelector('[data-note="op"]')
      note.textContent = r.ok ? `已释放约 ${r.freedMb} MB` : (r.error || '失败')
      loadStatus()
    }
    el.querySelector('[data-act="proxy"]').onclick = async () => {
      if (!confirm('切换代理模式并重启 dsh？')) return
      await post('/dshforge-panel/proxy', { mode: s.proxyEnabled ? 'direct' : 'proxy' })
      await post('/dshforge-panel/restart', {})
      setTimeout(() => location.reload(), 8000)
    }
    el.querySelector('[data-act="restart"]').onclick = async () => {
      if (!confirm('确定重启 dsh？页面会短暂中断。')) return
      await op(el, 'restart', '重启中…')
      setTimeout(() => location.reload(), 8000)
    }
    el.querySelector('[data-act="hibernate"]').onclick = async () => {
      if (!confirm('确定休眠？工作区将关闭，下次打开自动秒级恢复（会话保留）。')) return
      await op(el, 'hibernate', '休眠中…')
      const note = el.querySelector('[data-note="op"]')
      if (note) note.textContent = '已休眠。刷新页面即可恢复。'
    }
  }

  function renderSelf(el) {
    el.innerHTML = `
<div style="max-width:440px">
  <div style="font-weight:600;margin-bottom:4px;color:var(--dsw-alias-label-primary,#18181b)">修改登录密码</div>
  <input class="dshfp-in" id="dshfp-pw-old" type="password" placeholder="当前密码">
  <input class="dshfp-in" id="dshfp-pw-a" type="password" placeholder="新密码（至少 6 位）">
  <input class="dshfp-in" id="dshfp-pw-b" type="password" placeholder="重复新密码">
  <button class="dshfp-pill" id="dshfp-pw-go">更新密码</button>
  <span class="dshfp-note" data-note="pw"></span>
</div>
<h4 class="dshfp-sec">我的备份（每日 03:30 自动创建，保留 7 天）</h4>
<div id="dshfp-bk"><div style="opacity:.6">加载中…</div></div>`
    el.querySelector('#dshfp-pw-go').onclick = async () => {
      const old = el.querySelector('#dshfp-pw-old').value
      const a = el.querySelector('#dshfp-pw-a').value
      const b = el.querySelector('#dshfp-pw-b').value
      const note = el.querySelector('[data-note="pw"]')
      if (a !== b) { note.textContent = '两次输入的新密码不一致'; return }
      const r = await post('/dshforge-panel/hub/password', { old, next: a })
      note.textContent = r.ok ? '✔ 密码已更新（当前登录保持）' : (r.error || '失败')
      if (r.ok) {
        el.querySelector('#dshfp-pw-old').value = ''
        el.querySelector('#dshfp-pw-a').value = ''
        el.querySelector('#dshfp-pw-b').value = ''
      }
    }
    post('/dshforge-panel/hub/backups', {}).then((r) => {
      const box = el.querySelector('#dshfp-bk')
      if (!box) return
      if (!r.backups) { box.textContent = '备份列表暂不可用'; return }
      if (!r.backups.length) { box.textContent = '暂无备份（今晚 03:30 起每日创建）'; return }
      box.innerHTML = r.backups.map((x) => `
<div class="dshfp-row"><span class="dshfp-k">${x.date}（${x.mb} MB）</span><span class="dshfp-v"><button class="dshfp-pill danger" style="height:30px;padding:0 14px;font-size:12px" data-date="${x.date}">恢复</button></span></div>`).join('')
      box.querySelectorAll('button[data-date]').forEach((btn) => {
        btn.onclick = async () => {
          if (!confirm(`确定把工作区数据恢复到 ${btn.dataset.date} 的备份？\n当前数据将被覆盖，工作区会先停止。`)) return
          btn.disabled = true; btn.textContent = '恢复中…'
          const rr = await post('/dshforge-panel/hub/restore', { date: btn.dataset.date })
          alert(rr.ok ? rr.note : (rr.error || '恢复失败'))
          if (rr.ok) location.reload()
        }
      })
    }).catch(() => { const box = el.querySelector('#dshfp-bk'); if (box) box.textContent = '备份列表加载失败' })
  }

  // ---------------- plumbing ----------------
  const post = (path, body) => fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).then((r) => r.json()).catch((e) => ({ error: String(e) }))

  async function op(el, act, busyText) {
    const b = el.querySelector(`[data-act="${act}"]`)
    if (b) { b.disabled = true; b.dataset.old = b.textContent; b.textContent = busyText }
    const r = await post('/dshforge-panel/' + act, {})
    if (!r.ok && b) { b.disabled = false; b.textContent = b.dataset.old }
    return r
  }

  function loadStatus() {
    const st = document.querySelector('#dshfp-status')
    const ops = document.querySelector('#dshfp-ops')
    const self = document.querySelector('#dshfp-self')
    if (!st) return
    fetch('/dshforge-panel/status', { cache: 'no-store' })
      .then((r) => r.json()).then((s) => {
        renderStatus(st, s)
        if (ops && !ops.dataset.done) { ops.dataset.done = '1'; renderOps(ops, s) }
        if (self && !self.dataset.done) { self.dataset.done = '1'; renderSelf(self) }
      })
      .catch((e) => { st.textContent = '状态加载失败: ' + e })
  }

  function buildPage() {
    pageDiv = document.createElement('div')
    pageDiv.id = 'dshfp-page'
    pageDiv.style.display = 'none'
    pageDiv.innerHTML = `
<div class="dshfp-head"><span class="dshfp-ico">🛠</span><h2>dshforge 工作区</h2></div>
<p class="dshfp-desc">沙箱虚拟机的实时状态与快捷操作（仅本机可见）</p>
<div class="dshfp-body">
<div id="dshfp-status"><div class="dshfp-row"><span class="dshfp-k">加载中…</span></div></div>
<h4 class="dshfp-sec">快捷操作</h4>
<div id="dshfp-ops"></div>
<h4 class="dshfp-sec">账号与数据</h4>
<div id="dshfp-self"></div>
</div>`
    return pageDiv
  }

  function showMyPage(parts) {
    if (!nativeContent || !nativeContent.isConnected) nativeContent = findNativeContentRoot(parts)
    if (nativeContent) nativeContent.style.display = 'none'
    if (pageDiv) pageDiv.style.display = 'block'
    setActiveClasses(parts, true)
    // refresh through the CURRENT build's hook (pageDiv may have been
    // rebuilt; a stale closure would fill a detached node)
    if (pageDiv && pageDiv._refresh) pageDiv._refresh()
  }

  function showNativePage(parts) {
    if (nativeContent) nativeContent.style.display = ''
    if (pageDiv) pageDiv.style.display = 'none'
    setActiveClasses(parts, false)
  }

  function mountNavEntry(parts) {
    if (navCell && navCell.isConnected) return
    const ref = parts.navList.querySelector('button')
    navCell = ref ? ref.cloneNode(true) : document.createElement('button')
    navCell.id = 'dshfp-navcell'
    navCell.classList.remove(...[...navCell.classList].filter((c) => /active/i.test(c)))
    const label = navCell.querySelector('span') || document.createElement('span')
    label.className = 'dshfp-glyph-label'
    label.innerHTML = '<span class="dshfp-glyph">🛠</span>' + NAV_LABEL
    navCell.querySelectorAll('svg').forEach((s) => s.remove())
    if (!label.isConnected) navCell.append(label)
    navCell.onclick = () => showMyPage(parts)
    for (const b of parts.navList.querySelectorAll('button')) {
      if (b === navCell) continue
      b.addEventListener('click', () => showNativePage(parts))
    }
    parts.navList.append(navCell)
  }

  function mountPage(parts) {
    if (!pageDiv || !pageDiv.isConnected) {
      pageDiv = buildPage()
      parts.content.append(pageDiv)
      loadStatus()
    }
  }

  function sync() {
    const parts = findParts()
    if (!parts) { closeAll(); return }
    mountNavEntry(parts)
    mountPage(parts)
    if (pageDiv.style.display !== 'none') {
      if (!nativeContent || !nativeContent.isConnected) nativeContent = findNativeContentRoot(parts)
      if (nativeContent) nativeContent.style.display = 'none'
      pageDiv.style.flex = '1'
    }
  }

  function closeAll() {
    if (navCell && !navCell.isConnected) navCell = null
    if (pageDiv && !pageDiv.isConnected) pageDiv = null
  }

  const observer = new MutationObserver(() => {
    try { sync() } catch {}
  })
  observer.observe(document.body, { childList: true, subtree: true })

  const style = document.createElement('style')
  style.textContent = CSS
  document.head.append(style)
})()
