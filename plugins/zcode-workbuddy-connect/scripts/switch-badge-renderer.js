// 注入到 ZCode 渲染进程的 WorkBuddy 账号切换控件（由 switch-badge.cjs 通过 CDP 注入，本身不直接运行）。
// 约束：只读展示 + 点击切换/开关，不碰 ZCode 的 React 树；节点挂在自己的 Shadow DOM 里，和阿里云余额悬浮窗互不干扰。
(() => {
  const VERSION = 8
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
    .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:6px; height:26px; max-width:230px;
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
    .tasks { display:none; align-items:center; flex:none; font-size:9.5px; padding:1px 5px; border-radius:999px;
      font-variant-numeric:tabular-nums; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      background:var(--color-hover,#ffffff0d); }
    .tasks.pending { color:var(--color-warning,#ff8a30); background:color-mix(in srgb,#ff8a30 12%,transparent); }
    .tasks.done { color:var(--color-success,#46bf72); background:color-mix(in srgb,#46bf72 14%,transparent); }
    .name { max-width:108px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
    .name.loading { font-weight:500; opacity:.75; }
    .cred { display:inline-flex; align-items:center; flex:none; font-size:9.5px; padding:1px 5px; border-radius:999px;
      font-variant-numeric:tabular-nums; color:oklch(82% .11 85);
      background:color-mix(in srgb,oklch(82% .11 85) 13%,transparent); }
    .cred.stale { opacity:.55; }
    .chev { opacity:.45; flex:none; transition:transform .16s ease; }
    .wrap.pinned .chev { transform:rotate(180deg); }
    /* 收起时用 visibility 而不是只靠 opacity/pointer-events：面板里的行按钮带
       pointer-events:auto，会重新打开命中测试，导致看不见的详情页整块吞点击。 */
    .pop { pointer-events:none; visibility:hidden; position:absolute; right:0; bottom:calc(100% + 8px); width:min(306px,calc(100vw - 32px));
      max-height:min(72vh,600px); overflow:auto; overscroll-behavior:contain;
      border-radius:14px; border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      background:var(--color-popover,rgba(18,18,22,.94)); color:var(--color-foreground,oklch(97% 0 0));
      box-shadow:0 16px 48px rgba(0,0,0,.45); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);
      padding:11px 9px 9px; opacity:0; transform:translateY(5px) scale(.985); transform-origin:bottom right;
      transition:opacity .14s ease, transform .14s ease, visibility 0s linear .14s; }
    .pop::after { content:""; position:absolute; left:0; right:0; bottom:-8px; height:8px; }
    .wrap.pinned .pop { opacity:1; transform:none; pointer-events:auto; visibility:visible;
      transition:opacity .14s ease, transform .14s ease, visibility 0s; }
    .wrap.dragging .pop { opacity:0 !important; pointer-events:none !important; visibility:hidden !important; }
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
    /* 自动挑号结果：限流冷却后换到哪个账号 */
    .swb { margin:0 4px 9px; padding:7px 9px 8px; border-radius:9px; font-size:10.5px; line-height:1.5;
      border:1px solid color-mix(in srgb,oklch(78% .14 250) 34%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 9%,transparent); }
    .swb.pending { border-color:color-mix(in srgb,var(--color-warning,#ff8a30) 36%,transparent);
      background:color-mix(in srgb,var(--color-warning,#ff8a30) 9%,transparent); }
    .swb.bad { border-color:color-mix(in srgb,var(--color-destructive,#ff5c5c) 36%,transparent);
      background:color-mix(in srgb,var(--color-destructive,#ff5c5c) 9%,transparent); }
    .swb .swbt { display:flex; align-items:center; gap:5px; font-weight:600; color:oklch(82% .15 250); }
    .swb.pending .swbt { color:var(--color-warning,#ff8a30); }
    .swb.bad .swbt { color:var(--color-destructive,#ff5c5c); }
    .swb .swbt .ic { font-weight:400; opacity:.85; }
    .swb .swbt .chip { font-weight:400; font-size:9.5px; padding:0 5px; border-radius:999px;
      color:inherit; background:color-mix(in srgb,currentColor 12%,transparent); }
    .swb .swbt .tm { margin-left:auto; font-weight:400; font-size:9.5px; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .swb .swbp { margin-top:1px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .swb .swbp .ar { opacity:.5; margin:0 4px; }
    .swb .swbs { color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); font-size:9.5px; }
    /* 新换号时短暂高亮胶囊，提示用户点开查看 */
    .wrap.flash .pill { border-color:color-mix(in srgb,oklch(78% .14 250) 65%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 14%,var(--color-popover,rgba(18,18,22,.92))); }
    .sec { display:flex; align-items:baseline; gap:8px; margin:10px 4px 4px; padding-top:8px;
      border-top:1px solid var(--color-border,#ffffff1a); }
    .sec .t { font-size:10px; letter-spacing:.4px; text-transform:uppercase;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .sec .s { margin-left:auto; font-size:9.5px;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .drow { pointer-events:auto; display:flex; align-items:flex-start; gap:8px; width:100%; padding:6px 8px; margin:1px 0;
      border:1px solid transparent; border-radius:8px; background:transparent; color:inherit; cursor:pointer;
      font:inherit; text-align:left; }
    .drow:hover { background:var(--color-hover,#ffffff0d); }
    .drow .lbl { flex:1; min-width:0; }
    .drow .lbl b { display:block; font-size:11.5px; font-weight:600; }
    .drow .lbl small { display:block; font-size:9.5px; margin-top:1px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .sw { flex:none; width:24px; height:14px; margin-top:2px; border-radius:999px; position:relative;
      background:var(--color-input-border,#ffffff26); transition:background .15s ease; }
    .sw::after { content:""; position:absolute; top:2px; left:2px; width:10px; height:10px; border-radius:50%;
      background:#fff; transition:left .15s ease; }
    .sw.on { background:oklch(78% .14 250); }
    .sw.on::after { left:12px; }
    .runbtn { pointer-events:auto; width:100%; margin-top:6px; padding:5px 8px; border-radius:8px; cursor:pointer;
      border:1px solid var(--color-border,#ffffff1a); background:var(--color-hover,#ffffff0d); color:inherit;
      font:inherit; font-size:10.5px; }
    .runbtn:hover { border-color:var(--color-input-border-hover,#ffffff26); }
    .runbtn:disabled { opacity:.5; cursor:default; }
    .row.add { border-color:color-mix(in srgb,oklch(78% .14 250) 24%,transparent); }
    .addico { flex:none; width:18px; height:18px; border-radius:6px; display:inline-flex; align-items:center;
      justify-content:center; font-size:14px; line-height:1; color:oklch(78% .14 250);
      background:color-mix(in srgb,oklch(78% .14 250) 14%,transparent); }
    .lview { display:flex; flex-direction:column; gap:7px; }
    .lhead { display:flex; align-items:center; gap:8px; margin:0 2px 2px; }
    .lback { pointer-events:auto; flex:none; width:22px; height:22px; border-radius:7px; cursor:pointer;
      border:1px solid var(--color-border,#ffffff1a); background:var(--color-hover,#ffffff0d);
      color:inherit; font-size:15px; line-height:1; }
    .lhead .t { font-size:12px; font-weight:600; }
    .lseg { display:flex; gap:6px; margin:2px 2px 0; }
    .lseg button { pointer-events:auto; flex:1; padding:7px 6px; border-radius:8px; cursor:pointer;
      font:inherit; font-size:11.5px; border:1px solid var(--color-border,#ffffff1a);
      background:var(--color-hover,#ffffff0d); color:inherit; }
    .lseg button:hover { border-color:var(--color-input-border-hover,#ffffff26); }
    .llink { pointer-events:auto; display:block; margin:1px 0; padding:8px 9px; border-radius:8px; word-break:break-all;
      font-size:10.5px; line-height:1.5; color:oklch(78% .14 250); text-decoration:none;
      background:var(--color-hover,#ffffff0d); border:1px solid var(--color-border,#ffffff1a); }
    .lbtns { display:flex; gap:6px; flex-wrap:wrap; }
    .lbtn { pointer-events:auto; flex:1; min-width:70px; padding:6px 8px; border-radius:8px; cursor:pointer;
      font:inherit; font-size:10.5px; border:1px solid var(--color-border,#ffffff1a);
      background:var(--color-hover,#ffffff0d); color:inherit; }
    .lbtn:hover { border-color:var(--color-input-border-hover,#ffffff26); }
    .lbtn:disabled { opacity:.45; cursor:default; }
    .lmsg { margin:0 2px; font-size:10.5px; line-height:1.5; }
    .lmsg.ok { color:var(--color-success,#46bf72); }
    .lmsg.err { color:var(--color-destructive-surface-foreground,#ff8585); }
    .ltimer { font-variant-numeric:tabular-nums;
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
      <div class="pop" role="dialog" aria-label="WorkBuddy 账号与日常任务"></div>
      <button class="pill" type="button" title="WorkBuddy 当前账号 · 点击切换与查看今日任务">
        <span class="dot"></span>
        <svg class="plug" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/>
          <path d="M18 8v4a6 6 0 0 1-12 0V8z"/>
        </svg>
        <span class="name loading">账号读取中…</span>
        <span class="cred" style="display:none"></span>
        <span class="tasks"></span>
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
  const tasksEl = shadow.querySelector('.tasks')
  const credEl = shadow.querySelector('.cred')

  let state = { status: 'loading', data: null, error: '', pending: '', pendingRun: false }
  // 扫码登录对话框：'idle' | 'choose' | 'waiting' | 'done'（done 由 finishLogin 收尾）。
  let loginView = 'idle'
  let loginRegion = 'cn'
  let login = null // { loginId, verificationUri, expiresAt, opened, message, kind }
  let loginPollTimer = null
  let loginTickTimer = null
  let polling = false
  let pinned = false
  let dragPos = readPos()
  let drag = null
  let suppressClick = false
  let lastSwitchId = ''
  let flashTimer = null

  const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const shortId = (id) => String(id || '').slice(0, 8)
  const round1 = (n) => Math.round(Number(n) * 10) / 10

  function creditFor (data, region, accountId) {
    if (!data || data.showCredits === false) return null
    const row = data.credits && data.credits.accounts && data.credits.accounts[region]
    const item = row && row[String(accountId)]
    return item && typeof item.total === 'number' ? item : null
  }
  function creditTotal (data) {
    if (!data || data.showCredits === false) return null
    let total = 0, any = false
    for (const region of ['cn', 'global']) {
      for (const a of (data.regions && data.regions[region]) || []) {
        const c = creditFor(data, region, a.accountId)
        if (c) { total += Number(c.total) || 0; any = true }
      }
    }
    return any ? total : null
  }
  function formatCredits (n) {
    const v = Number(n)
    if (!Number.isFinite(v)) return ''
    return v.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
  }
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

  /** 所有已开启任务的今日进度合计，用于胶囊上的小徽标。 */
  function dailyTotals (data) {
    const daily = data && data.daily
    const settings = daily && daily.settings
    if (!settings) return null
    const enabled = ['checkin', 'redeem', 'activate'].filter((cap) => settings[cap])
    if (!enabled.length) return null
    let done = 0, total = 0, pendingCaps = 0
    for (const cap of enabled) {
      let capDone = 0, capTotal = 0
      for (const region of ['cn', 'global']) {
        const st = daily.regions && daily.regions[region] && daily.regions[region][cap]
        if (!st || st.supported === false || st.idle) continue
        capDone += Number(st.done) || 0
        capTotal += Number(st.total) || 0
      }
      done += capDone
      total += capTotal
      if (!capTotal || capDone < capTotal) pendingCaps += 1
    }
    return { done, total, allDone: total > 0 && pendingCaps === 0, pendingCaps }
  }

  function dailyText (cap, st, enabled) {
    if (st.pendingRun) return '运行中…'
    if (st.idle) return enabled ? '等待首次运行' : '今日未运行'
    const done = Number(st.done) || 0
    const total = Number(st.total) || 0
    const pending = Number(st.pending) || 0
    const allLabel = cap === 'checkin' ? `全部已签 ${total}` : cap === 'redeem' ? `已兑换 全部 ${total}` : `已点亮 全部 ${total}`
    const partLabel = cap === 'checkin' ? `已签 ${done}/${total}` : cap === 'redeem' ? `已兑换 ${done}/${total}` : `已点亮 ${done}/${total}`
    let text = pending <= 0 && total > 0 ? allLabel : partLabel
    if (st.credit) text += ` · +${round1(st.credit)}`
    if (st.lastError) text += ` · 上次失败：${String(st.lastError).slice(0, 36)}`
    return text
  }

  function timeAgo (at) {
    if (!at) return ''
    const s = Math.max(0, Math.floor((Date.now() - Number(at)) / 1000))
    if (s < 10) return '刚刚'
    if (s < 60) return `${s} 秒前`
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前`
    return new Date(Number(at)).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  }

  /** 最近的自动挑号 / 手动切换结果。from 为空时显示「已切换到 B」。 */
  function switchBlock (data) {
    const ev = data && data.switchEvent
    if (!ev || !ev.to || (!ev.to.accountId && !ev.to.nickname)) return ''
    const nameOf = (x, fallback) => (x && (x.nickname || String(x.accountId || '').slice(0, 8))) || fallback || ''
    const from = nameOf(ev.from, '')
    const to = nameOf(ev.to, '未知账号')
    const auto = ev.trigger !== 'manual'
    const statusText = ev.status === 'failed' ? '未成功' : ev.status === 'pending' ? '切换中…' : '已生效'
    const cls = ev.status === 'failed' ? 'bad' : ev.status === 'pending' ? 'pending' : ''
    const servedBy = ev.servedBy && String(ev.servedBy) !== String(ev.to.accountId)
      ? ` · 实际由 ${nameOf({ accountId: ev.servedBy, nickname: ev.servedByNickname }, '') || String(ev.servedBy).slice(0, 8)} 服务`
      : ''
    const path = from
      ? `${escapeHtml(from)}<span class="ar">→</span><b>${escapeHtml(to)}</b>`
      : `已切换到 <b>${escapeHtml(to)}</b>`
    return `<div class="swb ${cls}">
      <div class="swbt"><span class="ic">⇄</span>${auto ? '自动换号' : '手动切换'}${ev.reason ? `<span class="chip">${escapeHtml(ev.reason)}</span>` : ''}<span class="tm">${escapeHtml(timeAgo(ev.at))}</span></div>
      <div class="swbp">${path}</div>
      <div class="swbs">${escapeHtml(statusText + servedBy)}</div>
    </div>`
  }

  function dailyBlock (data) {
    const daily = data && data.daily
    const settings = daily && daily.settings
    if (!settings) return ''
    const counts = daily.accounts || { cn: 0, global: 0 }
    const running = new Set(daily.running || [])
    const rows = []
    const drow = (key, label, on, sub) => `<button class="drow" type="button" data-toggle="${key}" role="switch" aria-checked="${on ? 'true' : 'false'}">
      <span class="lbl"><b>${label}</b><small>${escapeHtml(sub)}</small></span>
      <span class="sw ${on ? 'on' : ''}"></span>
    </button>`
    rows.push(drow('pool', '账号池自动挑号', settings.pool,
      settings.pool ? '已启用 · 只有可换号的失败才换下一个' : '关闭 · 你选的账号失败如实报错'))
    const caps = [['checkin', '每天自动签到'], ['redeem', '自动兑换成长奖励'], ['activate', '自动点亮「今日活跃」']]
    for (const [cap, label] of caps) {
      const parts = []
      for (const region of ['cn', 'global']) {
        if (cap === 'checkin' && region !== 'cn') continue
        if (!counts[region]) continue
        const st = daily.regions && daily.regions[region] && daily.regions[region][cap]
        if (!st || st.supported === false) continue
        if (state.pendingRun || running.has(`${cap}:${region}`)) parts.push('运行中…')
        else parts.push(dailyText(cap, st, settings[cap]))
      }
      const sub = parts.length ? parts.join(' · ') : '账号池为空'
      rows.push(drow(cap, label, settings[cap], sub))
    }
    const anyOn = settings.pool || settings.checkin || settings.redeem || settings.activate
    return `<div class="sec"><span class="t">日常任务</span><span class="s">${anyOn ? '点击开关切换' : '全部关闭'}</span></div>`
      + rows.join('')
      + `<button class="runbtn" type="button" data-run="1" ${state.pendingRun ? 'disabled' : ''}>${state.pendingRun ? '任务运行中…' : '立即运行今日任务'}</button>`
      + `<div class="note">自动任务随 ZCode 会话在后台执行；签到 / 兑换 / 点亮会写入你的账号，默认关闭。</div>`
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

    const totals = dailyTotals(d)
    if (!totals) {
      tasksEl.style.display = 'none'
    } else {
      tasksEl.style.display = 'inline-flex'
      if (totals.allDone) { tasksEl.className = 'tasks done'; tasksEl.textContent = '✓'; tasksEl.title = '今日自动任务已全部完成' }
      else if (totals.total > 0) { tasksEl.className = 'tasks pending'; tasksEl.textContent = `${totals.done}/${totals.total}`; tasksEl.title = '今日自动任务进度' }
      else { tasksEl.className = 'tasks pending'; tasksEl.textContent = '…'; tasksEl.title = '今日自动任务待运行' }
    }

    const count = d ? ['cn', 'global'].reduce((n, r) => n + ((d.regions && d.regions[r]) || []).length, 0) : 0
    // 胶囊上的积分：当前账号；未添加账号或积分不可用时隐藏。
    const activeCredit = active ? creditFor(d, active.region, active.account.accountId) : null
    if (activeCredit) {
      credEl.style.display = 'inline-flex'
      credEl.className = 'cred' + (activeCredit.stale ? ' stale' : '')
      credEl.textContent = formatCredits(activeCredit.total)
      credEl.title = activeCredit.stale ? '当前账号剩余积分（刷新失败，显示上次值）' : '当前账号剩余积分'
    } else {
      credEl.style.display = 'none'
    }
    const totalCredits = creditTotal(d)
    const metaText = `${count} 个账号${totalCredits !== null ? ` · 合计 ${formatCredits(totalCredits)}` : ' · 点击即切换'}`
    const head = `<div class="head">
      <span class="title">WorkBuddy 账号</span>
      <span class="meta">${isLoading ? '读取中' : isErr ? '不可用' : metaText}</span>
    </div>`

    let body = ''
    if (isErr) {
      body = `<div class="err">${escapeHtml(state.error || '切换控件连接失败')}</div>`
    } else if (isLoading) {
      body = '<div class="empty">正在读取本机账号池…</div>'
    } else if (loginView !== 'idle') {
      // 扫码登录视图接管列表区（保留标题栏），账号列表与日常任务暂时让位。
      body = loginBlock(d)
    } else {
      body += switchBlock(d)
      for (const [region, label] of [['cn', '国内版'], ['global', '国际版']]) {
        const list = (d.regions && d.regions[region]) || []
        if (!list.length) continue
        body += `<div class="group">${label}</div>`
        body += list.map((a) => {
          const warn = a.exhausted || a.cooldownRemainingMs > 0
          const cls = ['row', a.active ? 'active' : '', state.pending === a.accountId ? 'busy' : ''].filter(Boolean).join(' ')
          const dot = warn ? 'warn' : a.active ? '' : 'off'
          const sub = warn ? `<small>${a.exhausted ? '已耗尽' : '限流冷却中'}</small>` : ''
          const credit = creditFor(d, region, a.accountId)
          const creditTag = credit
            ? `<span class="cred${credit.stale ? ' stale' : ''}" title="${credit.stale ? '剩余积分（刷新失败，显示上次值）' : '剩余积分'}">${formatCredits(credit.total)}</span>`
            : ''
          return `<button class="${cls}" type="button" data-account="${escapeHtml(a.accountId)}" data-region="${region}">
            <span class="badge ${dot}"></span>
            <span class="who">${escapeHtml(a.nickname || shortId(a.accountId))} ${sub}</span>
            ${creditTag}
            <span class="tag">${a.active ? '使用中' : '切换'}</span>
          </button>`
        }).join('')
      }
      if (!count) body = '<div class="empty">还没有账号，点下方「添加账号」扫码登录</div>'
      body += `<div class="note">点击账号即切换，下一次模型请求生效；拖动胶囊可移动，双击复位。</div>`
      body += dailyBlock(d)
      body += loginBlock(d)
    }
    pop.innerHTML = head + body
  }

  function update (data) {
    // 检测到新的换号事件时短暂高亮胶囊，提示用户点开详情页查看结果。
    const ev = data && data.switchEvent
    const id = ev && ev.id ? String(ev.id) : ''
    const isNew = Boolean(id && lastSwitchId && id !== lastSwitchId)
    if (id) lastSwitchId = id
    state = { status: 'ok', data, error: '', pending: '', pendingRun: false }
    render()
    if (isNew) flashPill()
  }
  function flashPill () {
    wrap.classList.add('flash')
    clearTimeout(flashTimer)
    flashTimer = setTimeout(() => wrap.classList.remove('flash'), 6000)
  }
  function fail (message) {
    state = { status: 'error', data: state.data, error: String(message || '切换控件连接失败'), pending: '', pendingRun: false }
    render()
  }

  function flashError (message) {
    state.error = String(message || '操作失败')
    state.status = 'error'
    render()
    setTimeout(() => { if (state.status === 'error') { state.status = 'ok'; state.error = ''; render() } }, 4000)
  }

  // ---------- 扫码登录添加账号 ----------

  function loginBlock (data) {
    if (loginView === 'idle') {
      // 胶囊下方常驻入口：任何区域都显示；有账号时也会出现，方便继续添加。
      return `<button class="row add" type="button" data-add="1">
        <span class="addico">＋</span>
        <span class="who">添加账号<small>扫码登录国内版 / 国际版</small></span>
        <span class="tag">登录</span>
      </button>`
    }
    if (loginView === 'choose') {
      return `<div class="lview">
        <div class="lhead"><button class="lback" type="button" data-lback="1" title="返回">‹</button>
          <span class="t">添加账号 · 扫码登录</span></div>
        <div class="note" style="margin:0 2px">国内版用 WorkBuddy 客户端扫码；国际版在网页完成登录。成功后自动入池并设为当前账号。</div>
        <div class="lseg">
          <button type="button" data-choose="cn">国内版 · CodeBuddy</button>
          <button type="button" data-choose="global">国际版 · WorkBuddy</button>
        </div>
      </div>`
    }
    // waiting / done
    const left = login ? Math.max(0, Math.ceil((login.expiresAt - Date.now()) / 1000)) : 0
    const regionLabel = loginRegion === 'cn' ? '国内版 CodeBuddy' : '国际版 WorkBuddy'
    const kind = login && login.kind
    const cls = kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''
    const link = login && login.verificationUri
      ? `<a class="llink" href="${escapeHtml(login.verificationUri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(login.verificationUri)}</a>`
      : ''
    const msg = login && login.message
      ? `<div class="lmsg ${cls}">${escapeHtml(login.message)}</div>` : ''
    const timer = loginView === 'waiting'
      ? `<div class="ltimer">${login && login.opened === false ? '浏览器未自动打开，请点下方「重新打开」。' : '正在等待扫码/确认…'} ${left} 秒</div>`
      : ''
    return `<div class="lview">
      <div class="lhead"><button class="lback" type="button" data-lback="1" title="返回">‹</button>
        <span class="t">${regionLabel} · 扫码登录</span></div>
      ${link}
      <div class="hint" style="margin:0 2px">${loginRegion === 'cn' ? '打开登录页后，用 WorkBuddy 客户端扫码并确认。' : '在浏览器完成 WorkBuddy 网页登录并确认。'}</div>
      ${timer}
      ${msg}
      <div class="lbtns">
        <button class="lbtn" type="button" data-lopen="1">重新打开页面</button>
        <button class="lbtn" type="button" data-lcopy="1">复制链接</button>
        <button class="lbtn" type="button" data-lcancel="1">取消</button>
      </div>
    </div>`
  }

  function stopLoginTimers () {
    if (loginPollTimer) { clearInterval(loginPollTimer); loginPollTimer = null }
    if (loginTickTimer) { clearInterval(loginTickTimer); loginTickTimer = null }
  }

  function closeLogin () {
    stopLoginTimers()
    if (login && login.loginId && loginView !== 'done') {
      post('/login/cancel', { loginId: login.loginId }).catch(() => {})
    }
    loginView = 'idle'
    login = null
    polling = false
    render()
  }

  function backToChoose () {
    stopLoginTimers()
    if (login && login.loginId) post('/login/cancel', { loginId: login.loginId }).catch(() => {})
    loginView = 'choose'
    login = null
    render()
  }

  async function post (path, payload) {
    const res = await fetch(API_BASE + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    })
    const out = await res.json().catch(() => ({}))
    if (!res.ok || out.ok === false) throw new Error(out.error || ('HTTP ' + res.status))
    return out
  }

  async function startLogin (region) {
    loginRegion = region === 'global' ? 'global' : 'cn'
    loginView = 'waiting'
    login = { message: '正在准备登录…', kind: '', opened: null }
    render()
    try {
      const out = await post('/login/start', { region: loginRegion })
      login = {
        loginId: out.loginId, verificationUri: out.verificationUri,
        expiresAt: Date.now() + (Number(out.expiresIn) || 600) * 1000,
        opened: out.opened, message: '', kind: '',
      }
      render()
      loginPollTimer = setInterval(pollLogin, 2000)
      loginTickTimer = setInterval(() => {
        if (loginView !== 'waiting') return
        if (login && Date.now() >= login.expiresAt) {
          finishLogin(false, '二维码已过期，请重新扫码登录')
        } else render()
      }, 1000)
    } catch (e) {
      finishLogin(false, '开始登录失败：' + String((e && e.message) || e))
    }
  }

  async function pollLogin () {
    if (loginView !== 'waiting' || polling || !login || !login.loginId) return
    polling = true
    try {
      const out = await post('/login/poll', { region: loginRegion, loginId: login.loginId })
      if (out.done) {
        if (out.added) finishLogin(true, out.message || '已添加账号')
        else finishLogin(false, out.error || '登录失败')
      }
    } catch (e) {
      finishLogin(false, '登录失败：' + String((e && e.message) || e))
    } finally { polling = false }
  }

  function finishLogin (success, text) {
    stopLoginTimers()
    loginView = 'done'
    login = login || {}
    login.message = text || ''
    login.kind = success ? 'ok' : 'err'
    render()
    // 登录成功：守护进程在 poll 里已触发刷新；这里再主动拉一次，确保胶囊立刻显示新账号。
    if (success) post('/refresh', {}).catch(() => {})
    setTimeout(() => { if (loginView === 'done') { loginView = 'idle'; login = null; render() } }, success ? 1400 : 4000)
  }

  function loginMessage (text, kind = '') {
    if (login) { login.message = text; login.kind = kind }
    render()
  }

  async function reopenLogin () {
    if (!login || !login.loginId) return
    try {
      const out = await post('/login/reopen', { loginId: login.loginId })
      if (login) login.opened = out.opened !== false
      loginMessage('登录页已重新打开', 'ok')
    } catch (e) {
      loginMessage('重新打开失败：' + String((e && e.message) || e), 'err')
    }
  }

  async function copyLogin () {
    if (!login || !login.verificationUri) return
    try {
      await navigator.clipboard.writeText(login.verificationUri)
      loginMessage('登录链接已复制', 'ok')
    } catch {
      loginMessage('复制失败：请手动选择上方链接复制', 'err')
    }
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
      flashError(String((e && e.message) || e))
    }
  }

  async function toggleDaily (key) {
    const daily = state.data && state.data.daily
    if (!daily || !daily.settings || !key) return
    const before = !!daily.settings[key]
    daily.settings[key] = !before
    render()
    try {
      const res = await fetch(API_BASE + '/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: !before }),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok || out.ok === false) throw new Error(out.error || ('HTTP ' + res.status))
      if (out.settings) daily.settings = out.settings
      await fetch(API_BASE + '/refresh', { method: 'POST' }).catch(() => {})
    } catch (e) {
      daily.settings[key] = before
      flashError(String((e && e.message) || e))
    }
  }

  async function runDaily () {
    if (state.pendingRun) return
    state.pendingRun = true
    render()
    try {
      const res = await fetch(API_BASE + '/daily/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const out = await res.json().catch(() => ({}))
      if (!res.ok || out.ok === false) throw new Error(out.error || ('HTTP ' + res.status))
      await fetch(API_BASE + '/refresh', { method: 'POST' }).catch(() => {})
      // 守护进程跑完会主动刷新；这里给一个保守的兜底，避免按钮永久禁用。
      setTimeout(() => { if (state.pendingRun) { state.pendingRun = false; render() } }, 120000)
    } catch (e) {
      state.pendingRun = false
      flashError(String((e && e.message) || e))
    }
  }

  pill.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return }
    pinned = !pinned
    wrap.classList.toggle('pinned', pinned)
  })
  pop.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : []
    const find = (key) => path.find((n) => n && n.dataset && n.dataset[key])
    // 扫码登录视图：优先处理，避免误触账号切换 / 日常任务开关。
    const addBtn = find('add')
    if (addBtn) { e.stopPropagation(); loginView = 'choose'; login = null; render(); return }
    const choose = find('choose')
    if (choose) { e.stopPropagation(); void startLogin(choose.dataset.choose); return }
    const lback = find('lback')
    if (lback) { e.stopPropagation(); if (loginView === 'choose') closeLogin(); else backToChoose(); return }
    const lopen = find('lopen')
    if (lopen) { e.stopPropagation(); void reopenLogin(); return }
    const lcopy = find('lcopy')
    if (lcopy) { e.stopPropagation(); void copyLogin(); return }
    const lcancel = find('lcancel')
    if (lcancel) { e.stopPropagation(); closeLogin(); return }
    const toggle = find('toggle')
    if (toggle) {
      e.stopPropagation()
      void toggleDaily(toggle.dataset.toggle)
      return
    }
    const run = find('run')
    if (run) {
      e.stopPropagation()
      void runDaily()
      return
    }
    const btn = find('account')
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