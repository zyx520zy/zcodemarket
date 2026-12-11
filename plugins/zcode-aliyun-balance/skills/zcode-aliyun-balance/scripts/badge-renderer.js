// 注入到 ZCode 渲染进程的余额悬浮窗（由 badge.mjs 通过 CDP 注入，本身不直接运行）。
// 约束：只读展示，不碰 ZCode 的 React 树；所有节点挂在自己的 Shadow DOM 里，避免样式互相污染。
(() => {
  const VERSION = 5
  const HOST_ID = 'zcb-aliyun-badge'
  const POS_KEY = 'zcb-aliyun-badge-pos-v1'
  const REFRESH_EVENT = '[zcb-aliyun-badge:refresh]'
  const API_BASE = 'http://127.0.0.1:__ZCB_BADGE_PORT__'

  const old = document.getElementById(HOST_ID)
  if (window.__zcbAliyunBadge && window.__zcbAliyunBadge.version === VERSION && old) return
  if (old) old.remove()

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'position:fixed;z-index:2147483000;pointer-events:none'
  const shadow = host.attachShadow({ mode: 'open' })

  const css = `
    .wrap { position:relative; display:flex; flex-direction:column; align-items:flex-end; pointer-events:none;
      font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif; font-size:12px; line-height:1.4; }
    .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:6px; height:26px;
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
    .dot { width:6px; height:6px; border-radius:50%; flex:none; background:var(--color-success,#46bf72);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-success,#46bf72) 18%,transparent); }
    .dot.stale { background:var(--color-warning,#ff8a30);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-warning,#ff8a30) 18%,transparent); }
    .dot.err { background:var(--color-destructive,#ff5c5c);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-destructive,#ff5c5c) 18%,transparent); }
    .cloud { opacity:.7; flex:none; }
    .amount { font-weight:600; letter-spacing:.1px; font-variant-numeric:tabular-nums; }
    .amount.loading { font-weight:500; opacity:.75; }
    .chev { opacity:.45; flex:none; transition:transform .16s ease; }
    .wrap.pinned .chev { transform:rotate(180deg); }
    /* 收起时用 visibility 而不是只靠 opacity/pointer-events：面板里的刷新/展开按钮带
       pointer-events:auto，会重新打开命中测试，导致看不见的详情页整块吞点击。 */
    .pop { pointer-events:none; visibility:hidden; position:absolute; right:0; bottom:calc(100% + 8px); width:min(304px,calc(100vw - 32px));
      border-radius:14px; border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      background:var(--color-popover,rgba(18,18,22,.94)); color:var(--color-foreground,oklch(97% 0 0));
      box-shadow:0 16px 48px rgba(0,0,0,.45); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);
      padding:11px 13px 10px; opacity:0; transform:translateY(5px) scale(.985); transform-origin:bottom right;
      transition:opacity .14s ease, transform .14s ease, visibility 0s linear .14s; }
    .pop::after { content:""; position:absolute; left:0; right:0; bottom:-8px; height:8px; }
    .wrap:hover .pop, .wrap.pinned .pop { opacity:1; transform:none; pointer-events:auto; visibility:visible;
      transition:opacity .14s ease, transform .14s ease, visibility 0s; }
    .wrap.dragging .pop { opacity:0 !important; pointer-events:none !important; visibility:hidden !important; }
    .head { display:flex; align-items:baseline; gap:8px; margin-bottom:9px; }
    .title { font-size:12px; font-weight:600; letter-spacing:.2px; }
    .meta { color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); font-size:10.5px;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .refresh { margin-left:auto; flex:none; width:22px; height:22px; display:inline-flex; align-items:center;
      justify-content:center; border-radius:6px; border:0; background:transparent; cursor:pointer;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .refresh:hover { background:var(--color-hover,#ffffff0d); color:var(--color-foreground,oklch(97% 0 0)); }
    .refresh.spin svg { animation:zcb-spin .9s linear infinite; }
    @keyframes zcb-spin { to { transform:rotate(360deg); } }
    .rows { display:flex; flex-direction:column; gap:2px; }
    .row { display:flex; flex-wrap:wrap; align-items:baseline; gap:2px 8px; padding:6px 8px; margin:0 -4px;
      border-radius:8px; }
    .row:hover { background:var(--color-hover,#ffffff0d); }
    .alias { font-size:11.5px; color:var(--color-foreground,oklch(97% 0 0)); max-width:148px;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .money { margin-left:auto; font-size:12px; font-weight:600; font-variant-numeric:tabular-nums; }
    .sub { flex-basis:100%; font-size:10.5px; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      font-variant-numeric:tabular-nums; }
    .row.bad .money, .row.bad .sub { color:var(--color-destructive,#ff5c5c); }
    .bar { flex-basis:100%; height:3px; border-radius:99px; overflow:hidden; display:flex;
      background:var(--color-hover,#ffffff0d); }
    .bar i { display:block; height:100%; }
    .bar .coupon { background:var(--color-success,#46bf72); }
    .bar .cash { background:oklch(80.9% .105 251.813); }
    .total { display:flex; align-items:baseline; gap:8px; margin-top:8px; padding-top:8px;
      border-top:1px solid var(--color-border,#ffffff1a); }
    .total .label { font-size:11px; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .total .sum { margin-left:auto; font-size:13px; font-weight:700; font-variant-numeric:tabular-nums; }
    .note { margin-top:7px; font-size:10px; line-height:1.5;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .err { margin:0 0 8px; padding:7px 9px; border-radius:8px; font-size:10.5px; line-height:1.5;
      color:var(--color-destructive-surface-foreground,#ff8585);
      background:var(--color-destructive-surface,color-mix(in srgb,#ff5c5c 16%,transparent)); }
    .empty { padding:10px 4px; text-align:center; font-size:11px;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .add { margin-top:9px; padding-top:9px; border-top:1px solid var(--color-border,#ffffff1a); }
    .add summary { cursor:pointer; font-size:11px; font-weight:600; list-style:none;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .add summary::-webkit-details-marker { display:none; }
    .add summary::before { content:'＋'; margin-right:5px; }
    .add[open] summary::before { content:'−'; }
    .addform { display:flex; flex-direction:column; gap:6px; margin-top:8px; }
    .addform input { width:100%; box-sizing:border-box; height:26px; padding:0 8px; font-size:11px;
      color:var(--color-foreground,oklch(97% 0 0));
      background:var(--color-input-background,rgba(255,255,255,.05));
      border:1px solid var(--color-input-border,var(--color-border,#ffffff1a)); border-radius:7px; outline:none; }
    .addform input:focus { border-color:var(--color-input-border-hover,#ffffff40); }
    .addform .actions { display:flex; align-items:center; gap:8px; }
    .addform button { flex:none; padding:4px 12px; font-size:11px; font-weight:600; cursor:pointer;
      color:var(--color-foreground,oklch(97% 0 0));
      background:var(--color-hover,#ffffff0d); border:1px solid var(--color-border,#ffffff1a); border-radius:7px; }
    .addform button:hover { background:var(--color-surface-hover,rgba(24,24,30,.96)); }
    .addform button:disabled { opacity:.55; cursor:default; }
    .addmsg { flex:1; font-size:10.5px; line-height:1.4; }
    .addmsg.ok { color:var(--color-success,#46bf72); }
    .addmsg.err { color:var(--color-destructive,#ff5c5c); }
    .addtip { font-size:10px; line-height:1.5;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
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
      <div class="pop" role="dialog" aria-label="阿里云余额明细"></div>
      <button class="pill" type="button" title="阿里云可用合计（代金券 + 账户余额）">
        <span class="dot"></span>
        <svg class="cloud" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>
        </svg>
        <span class="amount loading">余额读取中…</span>
        <svg class="chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m18 15-6-6-6 6"/>
        </svg>
      </button>
    </div>`
  // innerHTML 赋值会把 <style> 冲掉，上面的 style 回退路径要重新挂回去。
  if (style && !shadow.querySelector('style')) shadow.insertBefore(style, shadow.firstChild)

  document.body.appendChild(host)
  const wrap = shadow.querySelector('.wrap')
  const pop = shadow.querySelector('.pop')
  const pill = shadow.querySelector('.pill')
  const amountEl = shadow.querySelector('.amount')
  const dotEl = shadow.querySelector('.dot')

  let state = { status: 'loading', data: null, error: '', refreshing: false, adding: false }
  let addOpen = false
  let addValues = { alias: '', endpoint: '' }
  let addMsg = { kind: '', text: '' }
  let pinned = false
  let dragPos = readPos()
  let drag = null
  let suppressClick = false
  let refreshTimer = 0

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

  const symbol = (currency) => (!currency || currency === 'CNY' ? '¥' : currency + ' ')
  const fmtTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '')
  const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  // 锚定在聊天输入框上方右对齐；拖动过就固定在用户放的位置。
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
      host.style.right = '18px'
      host.style.bottom = '96px'
      return
    }
    const r = composer.getBoundingClientRect()
    host.style.left = 'auto'
    host.style.top = 'auto'
    host.style.right = Math.max(8, Math.round(innerWidth - r.right)) + 'px'
    host.style.bottom = Math.max(8, Math.round(innerHeight - r.top + 8)) + 'px'
  }

  function bar (coupon, cash) {
    const a = Number(coupon) || 0
    const b = Number(cash) || 0
    const total = a + b
    if (total <= 0) return ''
    const pct = Math.max(2, Math.round((a / total) * 100))
    return `<span class="bar"><i class="coupon" style="width:${pct}%"></i><i class="cash" style="width:${100 - pct}%"></i></span>`
  }

  function render () {
    const d = state.data
    const okRows = d ? d.accounts.filter((a) => a.ok) : []
    const badRows = d ? d.accounts.filter((a) => !a.ok) : []
    const isErr = state.status === 'error'
    const isLoading = state.status === 'loading'
    const stale = !!(d && d.stale)
    dotEl.className = 'dot' + (isErr ? ' err' : stale ? ' stale' : '')

    if (isLoading) {
      amountEl.textContent = '余额读取中…'
      amountEl.classList.add('loading')
    } else if (isErr) {
      amountEl.textContent = '余额读取失败'
      amountEl.classList.remove('loading')
    } else {
      amountEl.textContent = d.total === null ? '币种不一致' : symbol(d.currency) + d.total
      amountEl.classList.remove('loading')
    }

    const head = `<div class="head">
      <span class="title">阿里云余额</span>
      <span class="meta">${isLoading ? '读取中' : isErr ? '不可用' : `${okRows.length} 个账号 · ${fmtTime(d && d.generatedAt)}${stale ? ' · 缓存' : ''}`}</span>
      <button class="refresh${state.refreshing ? ' spin' : ''}" type="button" title="立即刷新（强制绕过 5 分钟缓存）" aria-label="刷新">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8"/><path d="M21 3v5h-5"/>
          <path d="M21 12a9 9 0 0 1-15.3 6.4L3 16"/><path d="M3 21v-5h5"/>
        </svg>
      </button>
    </div>`

    let body = ''
    if (isErr) {
      body = `<div class="err">${escapeHtml(state.error || '无法读取余额')}</div>`
    } else if (isLoading) {
      body = '<div class="empty">正在读取本机缓存与阿里云账单…</div>'
    } else {
      const rows = okRows.map((a) => {
        const sym = symbol(a.currency)
        return `<div class="row">
          <span class="alias" title="${escapeHtml(a.alias)}">${escapeHtml(a.alias)}</span>
          <span class="money">${sym}${a.total}</span>
          <span class="sub">代金券 ${sym}${a.coupon} · 账户可用 ${sym}${a.cash}</span>
          ${bar(a.coupon, a.cash)}
        </div>`
      }).join('')
      const bad = badRows.map((a) => `<div class="row bad">
          <span class="alias">${escapeHtml(a.alias)}</span>
          <span class="money">读取失败</span>
          <span class="sub" title="${escapeHtml(a.error)}">${escapeHtml(a.error)}</span>
        </div>`).join('')
      body = rows || bad ? `<div class="rows">${rows}${bad}</div>` : '<div class="empty">还没有配置账号，用下面的表单快速添加</div>'
      const missing = badRows.length
      body += `<div class="total">
        <span class="label">可用合计</span>
        <span class="sum">${d.total === null ? '各账号币种不一致' : symbol(d.currency) + d.total}</span>
      </div>`
      body += `<div class="note">可用合计 = 代金券可用余额 + 账户可用余额${missing ? `；${missing} 个账号未计入` : ''}。<br>每 5 分钟自动刷新 · 拖动可移动 · 双击复位</div>`
      body += addAccountHtml()
    }

    pop.innerHTML = head + body
    const form = pop.querySelector('.addform')
    if (form) form.querySelector('button').disabled = !!state.adding
  }

  // 快捷添加表单：AK/SK 只存在于输入框里，提交后立刻清空，不写 localStorage、不回显。
  function addAccountHtml () {
    return `<details class="add"${addOpen ? ' open' : ''}>
      <summary>快捷添加账号</summary>
      <form class="addform">
        <input class="add-alias" type="text" placeholder="别名（可中文，如 锦安）" autocomplete="off" spellcheck="false" value="${escapeHtml(addValues.alias)}">
        <input class="add-ak" type="text" placeholder="AccessKeyId（只读子账号）" autocomplete="off" spellcheck="false">
        <input class="add-sk" type="password" placeholder="AccessKeySecret" autocomplete="new-password" spellcheck="false">
        <input class="add-endpoint" type="text" placeholder="endpoint（留空用 business.aliyuncs.com）" autocomplete="off" spellcheck="false" value="${escapeHtml(addValues.endpoint)}">
        <div class="actions">
          <button type="submit"${state.adding ? ' disabled' : ''}>${state.adding ? '验证中…' : '验证并添加'}</button>
          <span class="addmsg ${escapeHtml(addMsg.kind)}">${escapeHtml(addMsg.text)}</span>
        </div>
      </form>
      <div class="addtip">先用只读接口 QueryAccountBalance 验证连通性，通过后才保存到本机；密钥不回显、不上传。</div>
    </details>`
  }

  async function submitAdd (form) {
    if (state.adding) return
    const alias = form.querySelector('.add-alias').value.trim()
    const ak = form.querySelector('.add-ak').value
    const sk = form.querySelector('.add-sk').value
    const endpoint = form.querySelector('.add-endpoint').value.trim()
    addValues = { alias, endpoint }
    state.adding = true
    addMsg = { kind: '', text: '正在验证只读接口…' }
    render()
    try {
      const res = await fetch(API_BASE + '/add-account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alias, ak, sk, endpoint }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok || out.ok === false) throw new Error(out.error || out.message || ('HTTP ' + res.status))
      addMsg = { kind: 'ok', text: `已添加「${out.alias}」· 可用 ${out.balance && out.balance.available}${out.balance && out.balance.currency === 'CNY' ? ' CNY' : ''}` }
      addValues = { alias: '', endpoint: '' }
      requestRefresh()
    } catch (err) {
      addMsg = { kind: 'err', text: String((err && err.message) || err).slice(0, 160) }
    } finally {
      state.adding = false
      addOpen = true
      render()
    }
  }

  function update (data) {
    clearTimeout(refreshTimer)
    state = { ...state, status: 'ok', data, error: '', refreshing: false }
    render()
  }
  function fail (message) {
    clearTimeout(refreshTimer)
    state = { ...state, status: 'error', data: null, error: String(message || '无法读取余额'), refreshing: false }
    render()
  }
  function requestRefresh () {
    if (state.refreshing) return
    state.refreshing = true
    render()
    try { console.debug(REFRESH_EVENT) } catch { /* 控制台桥接失败就等下一轮自动刷新 */ }
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      if (!state.refreshing) return
      state.refreshing = false
      state.status = state.data ? 'ok' : 'error'
      if (!state.data) state.error = '刷新超时，请检查 badge 进程是否在运行'
      render()
    }, 20000)
  }

  // 悬停即展开；点击固定，点空白/Esc 收起。
  pill.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return }
    pinned = !pinned
    wrap.classList.toggle('pinned', pinned)
  })
  // 弹层每次 update 都会重绘，用事件委托接刷新按钮与「快捷添加」表单。
  pop.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : []
    const btn = path.find((n) => n && n.classList && n.classList.contains('refresh'))
    if (btn) {
      e.stopPropagation()
      requestRefresh()
      return
    }
    const details = path.find((n) => n && n.tagName === 'DETAILS' && n.classList && n.classList.contains('add'))
    if (details) addOpen = details.open
  })
  pop.addEventListener('submit', (e) => {
    const form = e.target
    if (!form || !form.classList || !form.classList.contains('addform')) return
    e.preventDefault()
    e.stopPropagation()
    void submitAdd(form)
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

  // 拖动：超过 4px 才算拖动，避免和单击冲突。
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
    const w = host.offsetWidth || 120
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

  window.__zcbAliyunBadge = {
    version: VERSION,
    update,
    fail,
    position,
    isMounted: () => document.getElementById(HOST_ID) === host && host.isConnected,
  }
})()