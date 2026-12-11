// 注入到 ZCode 渲染进程的「记忆」胶囊（由 badge.mjs 通过 CDP 注入，本身不直接运行）。
// 能力：浏览记忆库快照 / 分层文件、就地编辑保存、归档快照、一键把当前对话归档成草稿快照。
// 约束：不碰 ZCode 的 React 树；节点挂在自己的 Shadow DOM 里，与另外两个插件的气泡互不干扰。
(() => {
  const VERSION = 3
  const HOST_ID = 'zcb-meow-memory'
  const POS_KEY = 'zcb-meow-memory-pos-v1'
  const API_BASE = 'http://127.0.0.1:__MEOW_BADGE_PORT__'

  const old = document.getElementById(HOST_ID)
  if (window.__zcbMeowMemory && window.__zcbMeowMemory.version === VERSION && old) return
  if (old) old.remove()

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'position:fixed;z-index:2147482998;pointer-events:none'
  const shadow = host.attachShadow({ mode: 'open' })

  const css = `
    * { box-sizing:border-box; }
    .wrap { position:relative; display:flex; flex-direction:column; align-items:flex-end; pointer-events:none;
      font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif; font-size:12px; line-height:1.45; }
    .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:6px; height:26px; max-width:240px;
      padding:0 10px; border-radius:999px; cursor:pointer; user-select:none;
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
    .dot.empty { background:var(--color-foreground-subtle,#71717a);
      box-shadow:0 0 0 3px color-mix(in srgb,#71717a 18%,transparent); }
    .dot.err { background:var(--color-destructive,#ff5c5c);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-destructive,#ff5c5c) 18%,transparent); }
    .label { font-weight:600; letter-spacing:.1px; }
    .count { font-variant-numeric:tabular-nums; font-size:10.5px; padding:1px 5px; border-radius:999px;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      background:var(--color-hover,#ffffff0d); }
    .chev { opacity:.45; flex:none; transition:transform .16s ease; }
    .wrap.pinned .chev { transform:rotate(180deg); }
    /* 收起时用 visibility 而不是只靠 opacity/pointer-events：面板里的行按钮/输入框带
       pointer-events:auto，会重新打开命中测试，导致看不见的详情页整块吞点击。 */
    .pop { pointer-events:none; visibility:hidden; position:absolute; right:0; bottom:calc(100% + 8px); width:min(430px,calc(100vw - 32px));
      max-height:min(76vh,640px); display:flex; flex-direction:column;
      border-radius:14px; border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      background:var(--color-popover,rgba(18,18,22,.95)); color:var(--color-foreground,oklch(97% 0 0));
      box-shadow:0 16px 48px rgba(0,0,0,.45); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);
      opacity:0; transform:translateY(5px) scale(.985); transform-origin:bottom right; overflow:hidden;
      transition:opacity .14s ease, transform .14s ease, visibility 0s linear .14s; }
    .wrap.pinned .pop { opacity:1; transform:none; pointer-events:auto; visibility:visible;
      transition:opacity .14s ease, transform .14s ease, visibility 0s; }
    .wrap.dragging .pop { opacity:0 !important; pointer-events:none !important; visibility:hidden !important; }
    .head { display:flex; align-items:center; gap:8px; padding:11px 12px 9px; flex:none;
      border-bottom:1px solid var(--color-border,#ffffff1a); }
    .title { font-size:12px; font-weight:600; }
    .meta { color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); font-size:10.5px;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .iconbtn { flex:none; width:24px; height:24px; display:inline-flex; align-items:center; justify-content:center;
      border-radius:7px; border:0; background:transparent; cursor:pointer;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .iconbtn:hover { background:var(--color-hover,#ffffff0d); color:var(--color-foreground,oklch(97% 0 0)); }
    .iconbtn.spin svg { animation:zcb-meow-spin .9s linear infinite; }
    @keyframes zcb-meow-spin { to { transform:rotate(360deg); } }
    .tabs { display:flex; gap:2px; padding:8px 10px 0; flex:none; }
    .tab { flex:1; padding:5px 8px; border:0; border-radius:8px 8px 0 0; background:transparent; cursor:pointer;
      font:inherit; font-size:11px; font-weight:600; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      border-bottom:2px solid transparent; }
    .tab:hover { color:var(--color-foreground,oklch(97% 0 0)); background:var(--color-hover,#ffffff0d); }
    .tab.on { color:var(--color-foreground,oklch(97% 0 0)); border-bottom-color:oklch(78% .14 250); }
    .body { overflow:auto; overscroll-behavior:contain; padding:8px 10px 10px; flex:1; min-height:120px; }
    .row { display:flex; align-items:center; gap:7px; width:100%; padding:7px 8px; margin:1px 0;
      border:1px solid transparent; border-radius:8px; background:transparent; color:inherit; cursor:pointer;
      font:inherit; text-align:left; }
    .row:hover { background:var(--color-hover,#ffffff0d); }
    .row.on { border-color:color-mix(in srgb,oklch(78% .14 250) 38%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 10%,transparent); }
    .row .main { flex:1; min-width:0; }
    .row .name { font-size:11.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .row .sub { font-size:10px; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      font-variant-numeric:tabular-nums; }
    .tag { flex:none; font-size:9.5px; padding:1px 6px; border-radius:999px;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      background:var(--color-hover,#ffffff0d); }
    .tag.auto { color:oklch(82% .11 85); background:color-mix(in srgb,oklch(82% .11 85) 14%,transparent); }
    .tag.active { color:var(--color-success,#46bf72); background:color-mix(in srgb,#46bf72 14%,transparent); }
    .tag.absorbed { color:var(--color-warning,#ff8a30); background:color-mix(in srgb,#ff8a30 12%,transparent); }
    .empty { padding:16px 6px; text-align:center; font-size:11px; line-height:1.6;
      color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .editor { display:flex; flex-direction:column; gap:8px; height:100%; min-height:180px; }
    .editor textarea { flex:1; min-height:170px; width:100%; resize:vertical; padding:9px 10px; font-size:11px;
      line-height:1.55; font-family:ui-monospace,SFMono-Regular,Consolas,monospace;
      color:var(--color-foreground,oklch(97% 0 0));
      background:var(--color-input-background,rgba(255,255,255,.04));
      border:1px solid var(--color-input-border,var(--color-border,#ffffff1a)); border-radius:9px; outline:none; }
    .editor textarea:focus { border-color:var(--color-input-border-hover,#ffffff40); }
    .actions { display:flex; align-items:center; gap:8px; flex:none; }
    .btn { flex:none; padding:5px 12px; font-size:11px; font-weight:600; cursor:pointer; border-radius:7px;
      color:var(--color-foreground,oklch(97% 0 0));
      background:var(--color-hover,#ffffff0d); border:1px solid var(--color-border,#ffffff1a); }
    .btn:hover { background:var(--color-surface-hover,rgba(24,24,30,.96)); }
    .btn.primary { background:oklch(58% .17 255); border-color:transparent; }
    .btn.primary:hover { background:oklch(62% .17 255); }
    .btn.danger { color:var(--color-destructive,#ff5c5c); }
    .btn:disabled { opacity:.55; cursor:default; }
    .msg { flex:1; font-size:10.5px; line-height:1.4; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .msg.ok { color:var(--color-success,#46bf72); }
    .msg.err { color:var(--color-destructive,#ff5c5c); }
    .hint { font-size:10px; line-height:1.5; color:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa)); }
    .err { margin:0 0 8px; padding:7px 9px; border-radius:8px; font-size:10.5px; line-height:1.5;
      color:var(--color-destructive-surface-foreground,#ff8585);
      background:var(--color-destructive-surface,color-mix(in srgb,#ff5c5c 16%,transparent)); }
    .tasks { display:flex; flex-direction:column; gap:3px; margin-bottom:8px; }
    .task { font-size:10.5px; padding:5px 8px; border-radius:7px; background:var(--color-hover,#ffffff0d);
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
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
      <div class="pop" role="dialog" aria-label="跨会话记忆"></div>
      <button class="pill" type="button" title="跨会话记忆：浏览 / 编辑 / 归档">
        <span class="dot empty"></span>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="opacity:.7;flex:none">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>
        </svg>
        <span class="label">记忆</span>
        <span class="count">—</span>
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
  const countEl = shadow.querySelector('.count')
  const dotEl = shadow.querySelector('.dot')

  const state = {
    status: 'loading',        // loading | ok | error
    error: '',
    digest: null,
    layers: [],
    snapshots: [],
    archived: 0,
    tab: 'snapshots',         // snapshots | layers | current
    open: null,               // { kind:'snapshot'|'layer', name }
    draft: '',
    editing: false,
    busy: false,
    msg: { kind: '', text: '' },
    refreshedAt: 0,
  }
  let pinned = false
  let dragPos = readPos()
  let drag = null
  let suppressClick = false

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

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const fmtTime = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '')

  function position () {
    if (dragPos) {
      host.style.left = Math.round(dragPos.x) + 'px'
      host.style.top = Math.round(dragPos.y) + 'px'
      host.style.right = 'auto'
      host.style.bottom = 'auto'
      return
    }
    const composer = document.querySelector('.chat-composer-input-surface') || document.querySelector('form.relative.p-0')
    if (!composer) {
      host.style.left = 'auto'; host.style.top = 'auto'
      host.style.right = '18px'; host.style.bottom = '132px'
      return
    }
    const r = composer.getBoundingClientRect()
    // 和同一行的其它胶囊链式排布：阿里云在最右，WorkBuddy 接在它左侧，记忆再接左侧。
    // 挨个找已挂载的宿主，取最左那个再往左让一格；都没有就贴输入框右缘。
    let rightEdge = r.right
    for (const id of ['zcb-aliyun-badge', 'zcb-workbuddy-switch']) {
      const el = document.getElementById(id)
      if (!el || !el.isConnected) continue
      const er = el.getBoundingClientRect()
      if (er.width && er.left > r.left && er.left < rightEdge) rightEdge = er.left - 8
    }
    host.style.left = 'auto'; host.style.top = 'auto'
    host.style.right = Math.max(8, Math.round(innerWidth - rightEdge)) + 'px'
    host.style.bottom = Math.max(8, Math.round(innerHeight - r.top + 8)) + 'px'
  }

  async function api (pathName, opts) {
    const res = await fetch(API_BASE + pathName, opts)
    const out = await res.json().catch(() => ({}))
    if (!res.ok || out.ok === false) {
      // /finalize 的失败原因在 result.reason 里（轮次太少、已归档过…），必须原样带出，
      // 否则界面上只剩 "HTTP 200" 这种看不出所以然的消息。
      const reason = out.error || (out.result && out.result.reason) || ('HTTP ' + res.status)
      throw new Error(reason)
    }
    return out
  }

  async function loadAll () {
    try {
      const [st, sn] = await Promise.all([api('/state'), api('/snapshots')])
      state.digest = st.digest
      state.layers = st.layers || []
      state.snapshots = sn.snapshots || []
      state.archived = sn.archived || 0
      state.status = 'ok'
      state.error = ''
      state.refreshedAt = Date.now()
    } catch (e) {
      state.status = 'error'
      state.error = String((e && e.message) || e)
    }
    render()
  }

  async function openItem (kind, name) {
    state.busy = true
    state.msg = { kind: '', text: '' }
    render()
    try {
      const out = kind === 'snapshot'
        ? await api('/snapshot?name=' + encodeURIComponent(name))
        : await api('/layer?name=' + encodeURIComponent(name))
      state.open = { kind, name }
      state.draft = kind === 'snapshot' ? out.snapshot.content : out.content
      state.editing = false
      state.tab = kind === 'snapshot' ? 'snapshots' : 'layers'
    } catch (e) {
      state.msg = { kind: 'err', text: String((e && e.message) || e) }
    } finally {
      state.busy = false
      render()
    }
  }

  async function saveOpen () {
    if (!state.open || state.busy) return
    state.busy = true
    state.msg = { kind: '', text: '保存中…' }
    render()
    try {
      const body = JSON.stringify({ name: state.open.name, content: state.draft })
      await api(state.open.kind === 'snapshot' ? '/snapshot' : '/layer', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      })
      state.editing = false
      state.msg = { kind: 'ok', text: '已保存' }
      await loadAll()
    } catch (e) {
      state.msg = { kind: 'err', text: String((e && e.message) || e) }
    } finally {
      state.busy = false
      render()
    }
  }

  async function archiveOpen () {
    if (!state.open || state.open.kind !== 'snapshot' || state.busy) return
    state.busy = true
    state.msg = { kind: '', text: '归档中…' }
    render()
    try {
      const out = await api('/archive', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: state.open.name }),
      })
      state.open = null
      state.draft = ''
      state.msg = { kind: 'ok', text: `已归档 ${out.archived}` }
      await loadAll()
    } catch (e) {
      state.msg = { kind: 'err', text: String((e && e.message) || e) }
    } finally {
      state.busy = false
      render()
    }
  }

  async function finalizeNow () {
    if (state.busy) return
    state.busy = true
    state.msg = { kind: '', text: '归档当前对话…' }
    render()
    try {
      const out = await api('/finalize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const r = out.result || {}
      state.msg = r.ok
        ? { kind: 'ok', text: `已生成快照 ${r.name}${r.source === 'zcode-db' ? '（从会话库回退读取）' : ''}` }
        : { kind: 'err', text: r.reason || out.reason || '没有可归档的内容' }
      await loadAll()
    } catch (e) {
      state.msg = { kind: 'err', text: String((e && e.message) || e) }
    } finally {
      state.busy = false
      render()
    }
  }

  function headHtml () {
    const d = state.digest
    const ws = d ? d.workspace : ''
    const counts = d ? `${d.counts.snapshots} 份快照 · active ${d.counts.active}` : ''
    return `<div class="head">
      <span class="title">跨会话记忆</span>
      <span class="meta">${esc(ws)}${counts ? ' · ' + esc(counts) : ''}${state.refreshedAt ? ' · ' + fmtTime(state.refreshedAt) : ''}</span>
      <button class="iconbtn refresh${state.status === 'loading' ? ' spin' : ''}" type="button" title="重新读取记忆库" aria-label="刷新">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8"/><path d="M21 3v5h-5"/>
          <path d="M21 12a9 9 0 0 1-15.3 6.4L3 16"/><path d="M3 21v-5h5"/>
        </svg>
      </button>
    </div>`
  }

  function tabsHtml () {
    const t = (id, label) => `<button class="tab${state.tab === id ? ' on' : ''}" data-tab="${id}" type="button">${label}</button>`
    return `<div class="tabs">${t('snapshots', '快照')}${t('layers', '分层')}${t('current', '本对话')}</div>`
  }

  function snapshotListHtml () {
    if (!state.snapshots.length) {
      return `<div class="empty">记忆库还没有交接快照。<br>用「本对话」页一键归档当前对话，或在会话里执行 /handoff。</div>`
    }
    return state.snapshots.map((s) => {
      const on = state.open && state.open.kind === 'snapshot' && state.open.name === s.name
      const tag = s.source === 'auto' ? '<span class="tag auto">自动</span>' : ''
      const st = `<span class="tag ${s.status === 'active' ? 'active' : 'absorbed'}">${esc(s.status)}</span>`
      return `<button class="row${on ? ' on' : ''}" data-kind="snapshot" data-name="${esc(s.name)}" type="button">
        <span class="main">
          <span class="name">${esc(s.summary)}</span>
          <span class="sub">${esc(s.created)} · ${esc(s.name)}</span>
        </span>${tag}${st}
      </button>`
    }).join('')
  }

  function layerListHtml () {
    return state.layers.map((l) => {
      const on = state.open && state.open.kind === 'layer' && state.open.name === l.name
      return `<button class="row${on ? ' on' : ''}" data-kind="layer" data-name="${esc(l.name)}" type="button"${l.exists ? '' : ' disabled'}>
        <span class="main"><span class="name">${esc(l.name)}</span>
        <span class="sub">${l.exists ? (l.bytes + ' 字节') : '尚未创建'}</span></span>
      </button>`
    }).join('')
  }

  function currentHtml () {
    const d = state.digest
    const tasks = d && d.tasks.length
      ? `<div class="tasks">${d.tasks.map((t) => `<div class="task">${esc(t)}</div>`).join('')}</div>`
      : ''
    const next = d && d.next.length
      ? `<div class="hint">下一步：${d.next.map(esc).join('；')}</div>`
      : ''
    return `${tasks}${next}
      <div class="editor">
        <div class="hint">把当前对话归档成一份草稿快照（确定性抽取，不调用模型）。已经 /handoff 过的会话不会重复归档；自动归档也会在会话空闲后触发。</div>
        <div class="actions">
          <button class="btn primary" data-act="finalize" type="button"${state.busy ? ' disabled' : ''}>归档当前对话</button>
          <span class="msg ${esc(state.msg.kind)}">${esc(state.msg.text)}</span>
        </div>
      </div>`
  }

  function editorHtml () {
    const name = state.open.name
    const isSnap = state.open.kind === 'snapshot'
    const actions = state.editing
      ? `<button class="btn primary" data-act="save" type="button"${state.busy ? ' disabled' : ''}>${state.busy ? '保存中…' : '保存'}</button>
         <button class="btn" data-act="cancel" type="button">取消</button>`
      : `<button class="btn" data-act="edit" type="button">编辑</button>
         ${isSnap ? '<button class="btn danger" data-act="archive" type="button">归档</button>' : ''}
         <button class="btn" data-act="back" type="button">返回列表</button>`
    return `<div class="editor">
      <div class="hint">${esc(name)}</div>
      ${state.editing
        ? `<textarea spellcheck="false">${esc(state.draft)}</textarea>`
        : `<textarea spellcheck="false" readonly>${esc(state.draft)}</textarea>`}
      <div class="actions">${actions}<span class="msg ${esc(state.msg.kind)}">${esc(state.msg.text)}</span></div>
    </div>`
  }

  function bodyHtml () {
    if (state.status === 'error') return `<div class="err">${esc(state.error)}</div>`
    if (state.open) return editorHtml()
    if (state.tab === 'current') return currentHtml()
    if (state.tab === 'layers') return layerListHtml()
    return snapshotListHtml()
  }

  function render () {
    const d = state.digest
    const total = d ? d.counts.snapshots : 0
    countEl.textContent = state.status === 'loading' ? '…' : state.status === 'error' ? '!' : String(total)
    dotEl.className = 'dot' + (state.status === 'error' ? ' err' : (d && d.exists) ? '' : ' empty')
    pop.innerHTML = headHtml() + tabsHtml() + `<div class="body">${bodyHtml()}</div>`
  }

  // ---------- 交互 ----------
  pill.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return }
    pinned = !pinned
    wrap.classList.toggle('pinned', pinned)
    if (pinned) void loadAll()
  })

  pop.addEventListener('click', (e) => {
    const path = e.composedPath ? e.composedPath() : []
    const node = path.find((n) => n && n.getAttribute)
    if (!node) return
    const tab = node.getAttribute('data-tab')
    if (tab) {
      state.tab = tab
      state.open = null
      state.msg = { kind: '', text: '' }
      render()
      return
    }
    const kind = node.getAttribute('data-kind')
    if (kind) {
      const name = node.getAttribute('data-name')
      if (name) void openItem(kind, name)
      return
    }
    const act = node.getAttribute('data-act')
    if (!act) return
    if (act === 'edit') { state.editing = true; state.msg = { kind: '', text: '' }; render() }
    else if (act === 'cancel') { state.editing = false; state.msg = { kind: '', text: '' }; render() }
    else if (act === 'save') void saveOpen()
    else if (act === 'archive') void archiveOpen()
    else if (act === 'back') { state.open = null; state.draft = ''; state.editing = false; state.msg = { kind: '', text: '' }; render() }
    else if (act === 'finalize') void finalizeNow()
  })

  pop.addEventListener('input', (e) => {
    if (e.target && e.target.tagName === 'TEXTAREA' && state.editing) state.draft = e.target.value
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
    const composer = document.querySelector('.chat-composer-input-surface') || document.querySelector('form.relative.p-0')
    if (composer) ro.observe(composer)
  } catch { /* ResizeObserver 缺失时靠定时器 */ }

  window.__zcbMeowMemory = {
    version: VERSION,
    position,
    reload: () => loadAll(),
    isMounted: () => document.getElementById(HOST_ID) === host && host.isConnected,
  }
})()
