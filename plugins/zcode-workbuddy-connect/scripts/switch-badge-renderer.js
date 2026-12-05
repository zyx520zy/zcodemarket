// 注入到 ZCode 渲染进程的 WorkBuddy 账号切换控件（由 switch-badge.cjs 通过 CDP 注入，本身不直接运行）。
// 约束：只读展示 + 点击切换，不碰 ZCode 的 React 树；节点挂在自己的 Shadow DOM 里，和阿里云余额悬浮窗互不干扰。
(() => {
  const VERSION = 1
  const HOST_ID = 'zcb-workbuddy-switch'
  const POS_KEY = 'zcb-workbuddy-switch-pos-v1'
  const API_BASE = 'http://127.0.0.1:__SWITCH_PORT__'

  const old = document.getElementById(HOST_ID)
  if (window.__zcbWorkbuddySwitch && window.__zcbWorkbuddySwitch.version === VERSION && old) return
  if (old) old.remove()

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'position:fixed;z-index:2147482999;pointer-events:none'
  const shadow = host.attachShadow({ mode: 'open' })

  const css = `
    .wrap { position:relative; display:flex; flex-direction:column; align-items:flex-end; pointer-events:none;
      font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif; font-size:12px; line-height:1.4; }
    .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:6px; height:26px; max-width:210px;
      padding:0 10px; border-radius:999px; cursor:default; user-select:none;
      color:var(--color-foreground,oklch(97% 0 0));
      background:var(--color-popover,rgba(18,18,22,.92));
      border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      box-shadow:0 4px 16px rgba(0,0,0,.28); backdrop-filter:blur(14px); -webkit-backdrop-filter:blur(14px);
      transition:transform .14s ease, border-color .14s ease, background .14s ease; }
    .pill:hover { transform:translateY(-1px); border-color:var(--color-input-border-hover,#ffffff26);
      background:var(--color-surface-hover,rgba(24,24,30,.96)); }
    .wrap.pinned .pill { border-color:var(--color-input-border-hover,#ffffff26); }
    .wrap.dragging .pill { transform:none; cursor:grabbing; }
    .plug { opacity:.75; flex:none; color:oklch(78% .14 250); }
    .dot { width:6px; height:6px; border-radius:50%; flex:none; background:var(--color-success,#46bf72);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-success,#46bf72) 18%,transparent); }
    .dot.off { background:var(--color-foreground-subtle,#71717a);
      box-shadow:0 0 0 3px color-mix(in srgb,#71717a 18%,transparent); }
    .dot.err { background:var(--color-destructive,#ff5c5c);
      box-shadow:0 0 0 3px color-mix(in srgb,#ff5c5c 18%,transparent); }
    .name { max-width:132px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
    .name.loading { font-weight:500; opacity:.75; }
    .chev { opacity:.45; flex:none; transition:transform .16s ease; }
    .wrap.pinned .chev { transform:rotate(180deg); }
    .pop { pointer-events:none; position:absolute; right:0; bottom:calc(100% + 8px); width:min(292px,calc(100vw - 32px));
      border-radius:14px; border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      background:var(--color-popover,rgba(18,18,22,.94)); color:var(--color-foreground,oklch(97% 0 0));
      box-shadow:0 16px 48px rgba(0,0,0,.45); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);
      padding:11px 9px 9px; opacity:0; transform:translateY(5px) scale(.985); transform-origin:bottom right;
      transition:opacity .14s ease, transform .14s ease; }
    .pop::after { content:""; position:absolute; left:0; right:0; bottom:-8px; height:8px; }
    .wrap:hover .pop, .wrap.pinned .pop { opacity:1; transform:none; pointer-events:auto; }
    .wrap.dragging .pop { opacity:0 !important; pointer-events:none !important; }
    .head { display:flex; align-items:baseline; gap:8px; margin:0 4px 9px; }
    .title { font-size:12px; font-weight:600; letter-spacing:.2px; }
    .meta { margin-left:auto; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); font-size:10.5px; }
    .group { margin:0 0 5px; padding:2px 4px; font-size:10px; letter-spacing:.4px; text-transform:uppercase;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .row { pointer-events:auto; display:flex; align-items:center; gap:7px; width:100%; padding:7px 8px; margin:1px 0;
      border:1px solid transparent; border-radius:8px; background:transparent; color:inherit; cursor:pointer;
      font:inherit; text-align:left; }
    .row:hover { background:var(--color-hover,#ffffff0d); }
    .row.active { border-color:color-mix(in srgb,oklch(78% .14 250) 38%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 10%,transparent); }
    .row.busy { opacity:.55; cursor:default; }
    .row .badge { width:7px; height:7px; border-radius:50%; flex:none; background:var(--color-success,#46bf72); }
    .row .badge.off { background:var(--color-foreground-subtle,#71717a); }
    .row .badge.warn { background:var(--color-warning,#ff8a30); }
    .row .who { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:11.5px; }
    .row .who small { color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); font-size:10px; }
    .row .tag { flex:none; font-size:10px; padding:1px 6px; border-radius:999px;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      background:var(--color-hover,#ffffff0d); }
    .row.active .tag { color:oklch(78% .14 250); }
    .empty { padding:11px 5px; text-align:center; font-size:11px;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .note { margin:8px 4px 1px; font-size:10px; line-height:1.5;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .err { margin:0 4px 7px; padding:7px 9px; border-radius:8px; font-size:10.5px; line-height:1.5;
      color:var(--color-destructive-surface-foreground,#ff8585);
      background:var(--color-destructive-surface,color-mix(in srgb,#ff5c5c 16%,transparent)); }
  `

  let style = null
  try {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(css)
    shadow.adoptedStyleSheets = [sheet]
  } catch {
    style = document.createElement('style')
    style.textContent = css
    shadow.appendChild(style)
  }

  shadow.innerHTML += `
    <div class="wrap">
      <div class="pop" role="dialog" aria-label="WorkBuddy 账号切换"></div>
      <button class="pill" type="button" title="WorkBuddy 当前账号 · 点击切换">
        <span class="dot"></span>
        <svg class="plug" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/>
          <path d="M18 8v4a6 6 0 0 1-12 0V8z"/>
        </svg>
        <span class="name loading">账号读取中…</span>
        <svg class="chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m18 15-6-6-6 6"/>
        </svg>
      </button>
    </div>`
  if (style && !shadow.querySelector('style')) shadow.insertBefore(style, shadow.firstChild)

  document.body.appendChild(host)
  const wrap = shadow.querySelector('.wrap')
  const pop = shadow.querySelector('.pop')
  const pill = shadow.querySelector('.pill')
  const nameEl = shadow.querySelector('.name')
  const dotEl = shadow.querySelector('.dot')

  let state = { status: 'loading', data: null, error: '', pending: '' }
  let pinned = false
  let dragPos = readPos()
  let drag = null
  let suppressClick = false

  const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const shortId = (id) => String(id || '').slice(0, 8)
  function readPos () {
    try {
      const raw = localStorage.getItem(POS_KEY)
      if (!raw) return null
      const p = JSON.parse(raw)
      if (Number.isFinite(p && p.x) && Number.isFinite(p && p.y)) return { x: p.x, y: p.y }
    } catch { /* 读不到就用默认锚点 */ }
    return null
  }
  function savePos (pos) {
    try {
      if (pos) localStorage.setItem(POS_KEY, JSON.stringify(pos))
      else localStorage.removeItem(POS_KEY)
    } catch { /* 隐私模式等：位置不持久化也无妨 */ }
  }

  // 锚定在聊天输入框上方、阿里云余额胶囊左侧；拖动过就固定在用户放的位置。
  function position () {
    if (dragPos) {
      host.style.left = Math.round(dragPos.x) + 'px'
      host.style.top = Math.round(dragPos.y) + 'px'
      host.style.right = 'auto'
      host.style.bottom = 'auto'
      return
    }
    const composer = document.querySelector('.chat-composer-input-surface') ||
      document.querySelector('form.relative.p-0')
    if (!composer) {
      host.style.left = 'auto'
      host.style.top = 'auto'
      host.style.right = '218px'
      host.style.bottom = '96px'
      return
    }
    const r = composer.getBoundingClientRect()
    const aliyun = document.getElementById('zcb-aliyun-badge')
    let rightEdge = r.right - 184
    if (aliyun && aliyun.isConnected) {
      const ar = aliyun.getBoundingClientRect()
      if (ar.width && ar.left > r.left) rightEdge = ar.left - 8
    }
    host.style.left = 'auto'
    host.style.top = 'auto'
    host.style.right = Math.max(8, Math.round(innerWidth - rightEdge)) + 'px'
    host.style.bottom = Math.max(8, Math.round(innerHeight - r.top + 8)) + 'px'
  }

  function activeEntry (data) {
    if (!data) return null
    for (const region of ['cn', 'global']) {
      const hit = (data.regions && data.regions[region] || []).find(a => a.active)
      if (hit) return { region, account: hit }
    }
    return null
  }

  function render () {
    const d = state.data
    const active = activeEntry(d)
    const isErr = state.status === 'error'
    const isLoading = state.status === 'loading'
    dotEl.className = 'dot' + (isErr ? ' err' : active ? '' : ' off')

    if (isLoading) {
      nameEl.textContent = '账号读取中…'
      nameEl.classList.add('loading')
    } else if (isErr) {
      nameEl.textContent = '切换控件不可用'
      nameEl.classList.remove('loading')
    } else if (state.pending) {
      nameEl.textContent = '切换中…'
      nameEl.classList.add('loading')
    } else if (active) {
      nameEl.textContent = active.account.nickname || shortId(active.account.accountId)
      nameEl.classList.remove('loading')
    } else {
      nameEl.textContent = '未添加账号'
      nameEl.classList.remove('loading')
    }

    const count = d ? ['cn', 'global'].reduce((n, r) => n + ((d.regions && d.regions[r]) || []).length, 0) : 0
    const head = `<div class="head">
      <span class="title">WorkBuddy 账号</span>
      <span class="meta">${isLoading ? '读取中' : isErr ? '不可用' : `${count} 个账号 · 点击即切换`}</span>
    </div>`

    let body = ''
    if (isErr) {
      body = `<div class="err">${escapeHtml(state.error || '切换控件连接失败')}</div>`
    } else if (isLoading) {
      body = '<div class="empty">正在读取本机账号池…</div>'
    } else {
      for (const [region, label] of [['cn', '国内版'], ['global', '国际版']]) {
        const list = (d.regions && d.regions[region]) || []
        if (!list.length) continue
        body += `<div class="group">${label}</div>`
        body += list.map((a) => {
          const warn = a.exhausted || a.cooldownRemainingMs > 0
          const cls = ['row', a.active ? 'active' : '', state.pending === a.accountId ? 'busy' : ''].filter(Boolean).join(' ')
          const dot = warn ? 'warn' : a.active ? '' : 'off'
          const sub = warn ? `<small>${a.exhausted ? '已耗尽' : '限流冷却中'}</small>` : ''
          return `<button class="${cls}" type="button" data-account="${escapeHtml(a.accountId)}" data-region="${region}">
            <span class="badge ${dot}"></span>
            <span class="who">${escapeHtml(a.nickname || shortId(a.accountId))} ${sub}</span>
            <span class="tag">${a.active ? '使用中' : '切换'}</span>
          </button>`
        }).join('')
      }
      if (!count) body = '<div class="empty">还没有账号，打开控制中心扫码登录</div>'
      body += `<div class="note">点击账号即切换，下一次模型请求生效；拖动可移动，双击复位。</div>`
    }
    pop.innerHTML = head + body
  }

  function update (data) {
    state = { status: 'ok', data, error: '', pending: '' }
    render()
  }
  function fail (message) {
    state = { status: 'error', data: state.data, error: String(message || '切换控件连接失败'), pending: '' }
    render()
  }

  async function switchTo (region, accountId) {
    if (state.pending || !accountId) return
    state.pending = accountId
    render()
    try {
      const res = await fetch(API_BASE + '/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ region, accountId }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok || out.ok === false) throw new Error(out.error || ('HTTP ' + res.status))
      await fetch(API_BASE + '/refresh', { method: 'POST' }).catch(() => {})
    } catch (e) {
      state.pending = ''
      state.error = String((e && e.message) || e)
      state.status = 'error'
      render()
      setTimeout(() => { if (state.status === 'error') { state.status = 'ok'; state.error = ''; render() } }, 4000)
    }
  }

  pill.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return }
    pinned = !pinned
    wrap.classList.toggle('pinned', pinned)
  })
  pop.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : []
    const btn = path.find((n) => n && n.dataset && n.dataset.account)
    if (!btn) return
    e.stopPropagation()
    void switchTo(btn.dataset.region, btn.dataset.account)
  })
  document.addEventListener('pointerdown', (e) => {
    if (pinned && !host.contains(e.target)) {
      pinned = false
      wrap.classList.remove('pinned')
    }
  }, true)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pinned) {
      pinned = false
      wrap.classList.remove('pinned')
    }
  }, true)

  pill.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    const r = host.getBoundingClientRect()
    drag = { sx: e.clientX, sy: e.clientY, ox: e.clientX - r.left, oy: e.clientY - r.top, moved: false }
    try { pill.setPointerCapture(e.pointerId) } catch { /* 部分环境不支持捕获 */ }
  })
  pill.addEventListener('pointermove', (e) => {
    if (!drag) return
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 4) return
    drag.moved = true
    wrap.classList.add('dragging')
    const w = host.offsetWidth || 130
    const h = host.offsetHeight || 26
    dragPos = {
      x: Math.min(Math.max(4, e.clientX - drag.ox), innerWidth - w - 4),
      y: Math.min(Math.max(4, e.clientY - drag.oy), innerHeight - h - 4),
    }
    position()
  })
  const endDrag = (e) => {
    if (!drag) return
    const moved = drag.moved
    drag = null
    wrap.classList.remove('dragging')
    try { pill.releasePointerCapture(e.pointerId) } catch { /* noop */ }
    if (moved) {
      suppressClick = true
      savePos(dragPos)
      setTimeout(() => { suppressClick = false }, 0)
    }
  }
  pill.addEventListener('pointerup', endDrag)
  pill.addEventListener('pointercancel', endDrag)
  pill.addEventListener('dblclick', () => {
    dragPos = null
    savePos(null)
    position()
  })

  position()
  render()
  setInterval(position, 1200)
  addEventListener('resize', position)
  try {
    const ro = new ResizeObserver(position)
    const composer = document.querySelector('.chat-composer-input-surface') ||
      document.querySelector('form.relative.p-0')
    if (composer) ro.observe(composer)
  } catch { /* ResizeObserver 缺失时靠定时器 */ }

  window.__zcbWorkbuddySwitch = {
    version: VERSION,
    update,
    fail,
    position,
    isMounted: () => document.getElementById(HOST_ID) === host && host.isConnected,
  }
})()
