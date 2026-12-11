// 注入到 ZCode 渲染进程的「插件检索」胶囊（由 finder-badge.cjs 通过 CDP 注入，本身不直接运行）。
// 约束：只读搜索结果 + 点击安装/卸载，不碰 ZCode 的 React 树；节点挂在自己的 Shadow DOM 里，
// 与阿里云余额、WorkBuddy 胶囊互不干扰。安装请求全部发给本机守护进程，
// 渲染层不直接访问 GitHub，也不接触安装目录。
(() => {
  const VERSION = 5
  const HOST_ID = 'zcb-plugin-finder'
  const POS_KEY = 'zcb-plugin-finder-pos-v1'
  const API_BASE = 'http://127.0.0.1:__FINDER_PORT__'

  const old = document.getElementById(HOST_ID)
  if (window.__zcbPluginFinder && window.__zcbPluginFinder.version === VERSION && old) return
  if (old) old.remove()

  const host = document.createElement('div')
  host.id = HOST_ID
  host.style.cssText = 'position:fixed;z-index:2147482998;pointer-events:none'
  const shadow = host.attachShadow({ mode: 'open' })

  const css = `
    .wrap { position:relative; display:flex; flex-direction:column; align-items:flex-end; pointer-events:none;
      font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif; font-size:12px; line-height:1.45; }
    .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:6px; height:26px; max-width:230px;
      padding:0 10px; border-radius:999px; cursor:pointer; user-select:none;
      color:var(--color-foreground,oklch(97% 0 0));
      background:var(--color-popover,rgba(18,18,22,.92));
      border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      box-shadow:0 4px 16px rgba(0,0,0,.28); backdrop-filter:blur(14px); -webkit-backdrop-filter:blur(14px);
      transition:transform .14s ease, border-color .14s ease, background .14s ease; }
    .pill:hover { transform:translateY(-1px); border-color:var(--color-input-border-hover,#ffffff26);
      background:var(--color-surface-hover,rgba(24,24,30,.96)); }
    .wrap.pinned .pill { border-color:color-mix(in srgb,oklch(78% .14 250) 55%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 10%,var(--color-popover,rgba(18,18,22,.92))); }
    .wrap.dragging .pill { transform:none; cursor:grabbing; }
    .ico { flex:none; opacity:.85; color:oklch(80% .13 250); }
    .label { font-weight:600; letter-spacing:.1px; white-space:nowrap; }
    .count { display:none; align-items:center; justify-content:center; min-width:15px; height:15px; padding:0 4px;
      border-radius:999px; font-size:9.5px; font-variant-numeric:tabular-nums;
      color:oklch(80% .13 250); background:color-mix(in srgb,oklch(80% .13 250) 15%,transparent); }
    .count.on { display:inline-flex; }
    /* 收起时用 visibility 而不是只靠 opacity/pointer-events：面板里的搜索框/按钮带
       pointer-events:auto，会重新打开命中测试，导致看不见的详情页整块吞点击。 */
    .pop { pointer-events:none; visibility:hidden; position:absolute; right:0; bottom:calc(100% + 8px); width:min(360px,calc(100vw - 32px));
      max-height:min(76vh,640px); display:flex; flex-direction:column;
      border-radius:14px; border:1px solid var(--color-popover-border,var(--color-border,#ffffff1a));
      background:var(--color-popover,rgba(18,18,22,.96)); color:var(--color-foreground,oklch(97% 0 0));
      box-shadow:0 18px 52px rgba(0,0,0,.48); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);
      opacity:0; transform:translateY(6px) scale(.985); transform-origin:bottom right;
      transition:opacity .14s ease, transform .14s ease, visibility 0s linear .14s; overflow:hidden; }
    .pop::after { content:""; position:absolute; left:0; right:0; bottom:-8px; height:8px; }
    .wrap.pinned .pop { opacity:1; transform:none; pointer-events:auto; visibility:visible;
      transition:opacity .14s ease, transform .14s ease, visibility 0s; }
    .wrap.dragging .pop { opacity:0 !important; pointer-events:none !important; visibility:hidden !important; }
    .head { display:flex; align-items:center; gap:8px; padding:12px 12px 8px; flex:none; }
    .head .t { font-size:12.5px; font-weight:700; letter-spacing:.2px; }
    .head .sub { color:var(--color-foreground-subtle,#8b8f9a); font-size:10px; }
    .head .grow { flex:1; }
    .x { pointer-events:auto; flex:none; width:22px; height:22px; border-radius:7px; cursor:pointer;
      border:1px solid transparent; background:transparent; color:inherit; font-size:15px; line-height:1;
      opacity:.6; }
    .x:hover { opacity:1; background:var(--color-hover,#ffffff0d); }
    .search { display:flex; gap:6px; padding:0 12px 8px; flex:none; }
    .search input { pointer-events:auto; flex:1; min-width:0; height:30px; padding:0 9px; border-radius:8px;
      font:inherit; font-size:11.5px; outline:none; color:inherit;
      background:var(--color-input,#ffffff0a); border:1px solid var(--color-border,#ffffff1f); }
    .search input:focus { border-color:color-mix(in srgb,oklch(78% .14 250) 55%,transparent);
      box-shadow:0 0 0 2px color-mix(in srgb,oklch(78% .14 250) 18%,transparent); }
    .search input::placeholder { color:var(--color-foreground-subtle,#7d828d); }
    .btn { pointer-events:auto; flex:none; height:30px; padding:0 11px; border-radius:8px; cursor:pointer;
      font:inherit; font-size:11.5px; color:inherit; border:1px solid var(--color-border,#ffffff1f);
      background:var(--color-hover,#ffffff0d); }
    .btn:hover { border-color:var(--color-input-border-hover,#ffffff33); }
    .btn:disabled { opacity:.5; cursor:default; }
    .btn.primary { color:oklch(80% .13 250); border-color:color-mix(in srgb,oklch(78% .14 250) 40%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 12%,transparent); }
    .banner { flex:none; margin:0 12px 7px; padding:6px 9px; border-radius:8px; font-size:10.5px; line-height:1.5;
      color:var(--color-destructive-surface-foreground,#ff8585);
      background:var(--color-destructive-surface,color-mix(in srgb,#ff5c5c 15%,transparent)); }
    .banner.info { color:oklch(82% .1 250); background:color-mix(in srgb,oklch(78% .14 250) 11%,transparent); }
    .list { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; padding:0 8px 8px; }
    .row { pointer-events:auto; display:block; width:100%; margin:2px 0; padding:8px 9px 7px; border-radius:9px;
      border:1px solid transparent; background:transparent; color:inherit; font:inherit; text-align:left; cursor:default; }
    .row:hover { background:var(--color-hover,#ffffff0d); border-color:var(--color-border-subtle,#ffffff0f); }
    .rtop { display:flex; align-items:baseline; gap:7px; }
    .rname { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
      font-size:11.5px; font-weight:650; color:oklch(82% .1 250); }
    .rstars { flex:none; font-size:9.5px; color:var(--color-foreground-subtle,#8b8f9a); font-variant-numeric:tabular-nums; }
    .rdesc { margin-top:2px; font-size:10.5px; line-height:1.5; color:var(--color-foreground-muted,#b6bac4);
      display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
    .rfoot { display:flex; align-items:center; gap:6px; margin-top:5px; }
    .rmeta { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
      font-size:9.5px; color:var(--color-foreground-subtle,#8b8f9a); }
    .chip { flex:none; font-size:9px; padding:1px 5px; border-radius:999px;
      color:var(--color-foreground-subtle,#8b8f9a); background:var(--color-hover,#ffffff0d); }
    .chip.warn { color:var(--color-warning,#ff8a30); background:color-mix(in srgb,#ff8a30 12%,transparent); }
    .act { pointer-events:auto; flex:none; height:23px; padding:0 9px; border-radius:999px; cursor:pointer;
      font:inherit; font-size:10px; color:inherit; border:1px solid var(--color-border,#ffffff1f);
      background:var(--color-hover,#ffffff0d); }
    .act:hover { border-color:var(--color-input-border-hover,#ffffff33); }
    .act:disabled { opacity:.55; cursor:default; }
    .act.install { color:oklch(80% .13 250); border-color:color-mix(in srgb,oklch(78% .14 250) 38%,transparent);
      background:color-mix(in srgb,oklch(78% .14 250) 11%,transparent); }
    .act.done { color:var(--color-success,#46bf72); border-color:color-mix(in srgb,#46bf72 35%,transparent);
      background:color-mix(in srgb,#46bf72 10%,transparent); }
    .act.danger { color:var(--color-destructive-surface-foreground,#ff8585); }
    .act.icon { width:23px; padding:0; }
    .rerr { margin-top:4px; font-size:10px; line-height:1.45; color:var(--color-destructive-surface-foreground,#ff8585); }
    .empty { padding:26px 12px; text-align:center; font-size:11px; color:var(--color-foreground-subtle,#8b8f9a); }
    .loading { padding:22px 12px; text-align:center; font-size:11px; color:var(--color-foreground-subtle,#8b8f9a); }
    .spin { display:inline-block; width:13px; height:13px; margin-right:7px; vertical-align:-2px;
      border:2px solid color-mix(in srgb,currentColor 25%,transparent); border-top-color:currentColor;
      border-radius:50%; animation:zcf-spin .8s linear infinite; }
    @keyframes zcf-spin { to { transform:rotate(360deg); } }
    .more { pointer-events:auto; display:block; width:calc(100% - 6px); margin:6px 3px 2px; padding:7px;
      border-radius:8px; cursor:pointer; font:inherit; font-size:10.5px; color:inherit;
      border:1px solid var(--color-border,#ffffff1f); background:var(--color-hover,#ffffff0d); }
    .more:hover { border-color:var(--color-input-border-hover,#ffffff33); }
    .foot { flex:none; padding:7px 12px 9px; border-top:1px solid var(--color-border-subtle,#ffffff12);
      font-size:9.5px; line-height:1.5; color:var(--color-foreground-subtle,#7d828d); display:flex; gap:6px; align-items:baseline; }
    .foot .grow { flex:1; }
    .foot a { pointer-events:auto; color:oklch(78% .12 250); text-decoration:none; }
    /* 多插件仓库选择视图 */
    .choice { padding:0 8px 8px; }
    .cback { pointer-events:auto; display:inline-flex; align-items:center; gap:4px; margin:0 4px 6px;
      padding:3px 7px; border-radius:7px; cursor:pointer; font:inherit; font-size:10.5px; color:inherit;
      border:1px solid var(--color-border,#ffffff1f); background:var(--color-hover,#ffffff0d); }
    .ctitle { margin:0 4px 6px; font-size:10.5px; line-height:1.5; color:var(--color-foreground-subtle,#8b8f9a); }
    .crow { pointer-events:auto; display:flex; align-items:flex-start; gap:8px; margin:2px 0; padding:7px 8px;
      border-radius:9px; border:1px solid transparent; }
    .crow:hover { background:var(--color-hover,#ffffff0d); }
    .crow .lbl { flex:1; min-width:0; }
    .crow .lbl b { display:block; font-size:11.5px; font-weight:600; }
    .crow .lbl small { display:block; margin-top:1px; font-size:9.5px; line-height:1.45; color:var(--color-foreground-subtle,#8b8f9a);
      display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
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

  const root = document.createElement('div')
  root.className = 'wrap'
  root.innerHTML = `
    <div class="pop" role="dialog" aria-label="ZCode 插件检索"></div>
    <button class="pill" type="button" title="搜索并一键安装 GitHub 上的 ZCode 插件">
      <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>
      </svg>
      <span class="label">插件检索</span>
      <span class="count"></span>
    </button>`
  shadow.appendChild(root)
  document.body.appendChild(host)
  if (style && !shadow.querySelector('style')) shadow.insertBefore(style, shadow.firstChild)

  const wrap = root // .wrap 本身就是根节点
  const pill = root.querySelector('.pill')
  const pop = root.querySelector('.pop')
  const countEl = root.querySelector('.count')

  // ---------- 状态 ----------

  const state = {
    open: false,
    loading: false,
    loadingMore: false,
    error: '',
    hint: '',
    query: '',
    items: [],
    total: 0,
    page: 1,
    expression: '',
    direct: false,
    fallback: false,
    rate: null,
    loaded: false,
    view: 'list', // list | choice
    choice: null, // { full_name, plugins: [...] }
    installed: new Map(), // name -> {name, version, repo}
    installing: '', // repo or name currently installing
    uninstalling: '',
    confirmUninstall: '',
    rowErrors: new Map(),
    notice: '',
  }

  const keyOf = (item) => String(item.full_name || '').toLowerCase()

  function setNotice (msg) {
    state.notice = String(msg || '')
    clearTimeout(setNotice.timer)
    if (state.notice) setNotice.timer = setTimeout(() => { state.notice = ''; renderBanner() }, 6000)
    renderBanner()
  }

  // ---------- DOM 辅助 ----------

  function el (tag, cls, textValue) {
    const node = document.createElement(tag)
    if (cls) node.className = cls
    if (textValue !== undefined && textValue !== null) node.textContent = String(textValue)
    return node
  }

  function actionButton (label, cls, onClick, { disabled = false, title = '' } = {}) {
    const b = el('button', 'act ' + (cls || ''), label)
    b.type = 'button'
    if (title) b.title = title
    b.disabled = disabled
    b.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!b.disabled) onClick()
    })
    return b
  }

  // ---------- HTTP ----------

  async function api (pathName, { method = 'GET', body = null, timeoutMs = 30000 } = {}) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(API_BASE + pathName, {
        method,
        signal: ctrl.signal,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      })
      let json = null
      try { json = await res.json() } catch { json = null }
      if (!json) throw new Error(`本机服务返回了无法解析的数据（HTTP ${res.status}）`)
      return json
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('请求超时，请稍后再试')
      throw new Error(String((err && err.message) || err))
    } finally {
      clearTimeout(timer)
    }
  }

  async function refreshInstalled () {
    try {
      const out = await api('/installed', { timeoutMs: 10000 })
      if (out && out.ok && Array.isArray(out.installed)) {
        state.installed = new Map(out.installed.map((p) => [String(p.name), p]))
        renderCount()
        if (state.open) render()
      }
    } catch { /* 守护进程重启时静默重试 */ }
  }

  // ---------- 搜索 ----------

  async function runSearch ({ reset = true } = {}) {
    const query = state.query
    if (reset) {
      state.page = 1
      state.items = []
      state.total = 0
      state.rowErrors.clear()
      state.view = 'list'
      state.choice = null
    }
    state.loading = reset
    state.loadingMore = !reset
    state.error = ''
    render()
    try {
      const page = reset ? 1 : state.page + 1
      const out = await api(`/search?q=${encodeURIComponent(query)}&page=${page}`, { timeoutMs: 30000 })
      if (!out.ok) throw new Error(out.error || '搜索失败')
      state.loaded = true
      state.total = out.total || 0
      state.direct = !!out.direct
      state.fallback = !!out.fallback
      state.expression = out.expression || ''
      state.rate = out.direct ? null : out.rate || null
      state.page = page
      state.items = reset ? (out.items || []) : state.items.concat(out.items || [])
      state.hint = state.direct
        ? '已识别为仓库地址，点「安装」读取插件清单'
        : out.total === 0
          ? '没有找到匹配的插件。换个关键词，或直接粘贴 owner/repo。'
          : (out.fallback ? '按 topic:zcode-plugin 没有命中，已放宽为 ZCode 插件全文搜索' : '')
    } catch (err) {
      state.error = String((err && err.message) || err)
    } finally {
      state.loading = false
      state.loadingMore = false
      render()
    }
  }

  // ---------- 安装 / 卸载 ----------

  async function installItem (item, pluginPath) {
    const key = keyOf(item)
    const label = pluginPath ? `${item.full_name}#${pluginPath}` : item.full_name
    state.installing = pluginPath ? `${key}|${pluginPath}` : key
    state.rowErrors.delete(key)
    render()
    try {
      const out = await api('/install', {
        method: 'POST',
        timeoutMs: 180000, // 大仓库下载 + 解压
        body: {
          input: item.full_name,
          branch: item.default_branch || undefined,
          path: pluginPath,
        },
      })
      if (out.ok && out.needsChoice) {
        state.view = 'choice'
        state.choice = { full_name: item.full_name, plugins: out.plugins || [] }
        state.installing = ''
        render()
        return
      }
      if (!out.ok) throw new Error(out.error || '安装失败')
      const inst = out.installed
      if (inst) {
        state.installed.set(String(inst.name), inst)
        const fixed = Array.isArray(inst.runtimeFixes) && inst.runtimeFixes.length
          ? ` · 已自动兼容修正 ${inst.runtimeFixes.length} 项` : ''
        setNotice(`已安装 ${inst.name} v${inst.version}${fixed} · 新开对话或重启 ZCode 后生效`)
      }
      state.view = 'list'
      state.choice = null
    } catch (err) {
      state.rowErrors.set(key, String((err && err.message) || err))
    } finally {
      state.installing = ''
      renderCount()
      render()
    }
  }

  async function uninstallItem (name) {
    if (!name) return
    if (state.confirmUninstall !== name) {
      state.confirmUninstall = name
      render()
      clearTimeout(uninstallItem.timer)
      uninstallItem.timer = setTimeout(() => { state.confirmUninstall = ''; render() }, 4000)
      return
    }
    state.confirmUninstall = ''
    state.uninstalling = name
    render()
    try {
      const out = await api('/uninstall', { method: 'POST', timeoutMs: 30000, body: { name } })
      if (!out.ok) throw new Error(out.error || '卸载失败')
      state.installed.delete(name)
      setNotice(`已卸载 ${name} · 新开对话或重启 ZCode 后完全移除`)
    } catch (err) {
      setNotice(String((err && err.message) || err))
    } finally {
      state.uninstalling = ''
      renderCount()
      render()
    }
  }

  function installedFor (item) {
    for (const rec of state.installed.values()) {
      if (rec.repo && String(rec.repo).toLowerCase() === keyOf(item)) return rec
    }
    return null
  }

  // ---------- 渲染 ----------

  function renderCount () {
    const n = state.installed.size
    countEl.textContent = n ? String(n) : ''
    countEl.classList.toggle('on', n > 0)
  }

  function renderBanner () {
    const oldBanner = pop.querySelector('.banner')
    if (oldBanner) oldBanner.remove()
    const textValue = state.error || state.notice || ''
    if (!textValue) return
    const banner = el('div', 'banner' + (state.error ? '' : ' info'), textValue)
    pop.insertBefore(banner, pop.querySelector('.list'))
  }

  function renderHead () {
    const head = el('div', 'head')
    head.appendChild(el('span', 't', 'ZCode 插件检索'))
    head.appendChild(el('span', 'sub', 'GitHub'))
    head.appendChild(el('span', 'grow'))
    const close = el('button', 'x', '×')
    close.type = 'button'
    close.title = '关闭（Esc）'
    close.addEventListener('click', () => setOpen(false))
    head.appendChild(close)
    return head
  }

  function renderSearch () {
    const box = el('div', 'search')
    const input = el('input')
    input.type = 'text'
    input.placeholder = '搜索插件，或粘贴 owner/repo / GitHub 链接'
    input.value = state.query
    input.autocomplete = 'off'
    input.spellcheck = false
    input.addEventListener('input', () => { state.query = input.value })
    input.addEventListener('keydown', (e) => {
      e.stopPropagation()
      if (e.key === 'Enter') { e.preventDefault(); runSearch({ reset: true }) }
      if (e.key === 'Escape') { e.preventDefault(); setOpen(false) }
    })
    const button = el('button', 'btn primary', state.loading ? '搜索中…' : '搜索')
    button.type = 'button'
    button.disabled = state.loading
    button.addEventListener('click', () => runSearch({ reset: true }))
    box.appendChild(input)
    box.appendChild(button)
    return box
  }

  function renderRow (item, idx) {
    const row = el('div', 'row')
    const top = el('div', 'rtop')
    top.appendChild(el('span', 'rname', item.full_name))
    const stars = el('span', 'rstars', item.stars ? `★ ${item.stars}` : '')
    top.appendChild(stars)
    row.appendChild(top)
    if (item.description) row.appendChild(el('div', 'rdesc', item.description))
    else row.appendChild(el('div', 'rdesc', '（没有描述）'))

    const foot = el('div', 'rfoot')
    const metaBits = []
    if (item.language) metaBits.push(item.language)
    if (item.updated_at) metaBits.push('更新 ' + String(item.updated_at).slice(0, 10))
    metaBits.push(item.default_branch ? `分支 ${item.default_branch}` : '')
    foot.appendChild(el('span', 'rmeta', metaBits.filter(Boolean).join(' · ')))
    if (item.archived) foot.appendChild(el('span', 'chip warn', '已归档'))

    const inst = installedFor(item)
    const installKey = keyOf(item)
    if (inst) {
      const done = actionButton(`已安装 v${inst.version || '?'}`, 'done', () => {}, { disabled: true, title: '已写入 ZCode 插件目录' })
      foot.appendChild(done)
      const unl = actionButton(state.uninstalling === inst.name ? '卸载中…' : state.confirmUninstall === inst.name ? '确认卸载' : '卸载', 'danger', () => uninstallItem(inst.name), { disabled: !!state.uninstalling })
      foot.appendChild(unl)
    } else {
      const busy = state.installing === installKey
      const btn = actionButton(busy ? '安装中…' : '安装', 'install', () => installItem(item), { disabled: !!state.installing })
      foot.appendChild(btn)
    }
    const open = actionButton('↗', 'icon', () => {
      api('/open', { method: 'POST', body: { url: item.html_url } }).catch(() => {})
    }, { title: '在浏览器打开仓库' })
    foot.appendChild(open)
    row.appendChild(foot)

    const err = state.rowErrors.get(installKey)
    if (err) row.appendChild(el('div', 'rerr', err))
    return row
  }

  function renderChoice () {
    const box = el('div', 'choice')
    const back = el('button', 'cback', '← 返回搜索结果')
    back.type = 'button'
    back.addEventListener('click', () => {
      state.view = 'list'
      state.choice = null
      render()
    })
    box.appendChild(back)
    const c = state.choice || { full_name: '', plugins: [] }
    box.appendChild(el('div', 'ctitle', `${c.full_name} 包含 ${c.plugins.length} 个插件，选择要安装的一个：`))
    for (const p of c.plugins) {
      const row = el('div', 'crow')
      const lbl = el('div', 'lbl')
      lbl.appendChild(el('b', '', `${p.name}${p.version ? ' v' + p.version : ''}`))
      lbl.appendChild(el('small', '', p.description || p.path || ''))
      row.appendChild(lbl)
      const busy = state.installing === `${String(c.full_name).toLowerCase()}|${p.path}`
      row.appendChild(actionButton(busy ? '安装中…' : '安装', 'install', () => {
        const item = state.items.find((x) => keyOf(x) === String(c.full_name).toLowerCase()) || {
          full_name: c.full_name,
          default_branch: '',
        }
        installItem(item, p.path === '' ? '' : p.path)
      }, { disabled: !!state.installing }))
      box.appendChild(row)
    }
    return box
  }

  function renderList () {
    const list = el('div', 'list')
    if (state.loading) {
      const l = el('div', 'loading')
      const s = el('span', 'spin')
      l.appendChild(s)
      l.appendChild(document.createTextNode('正在搜索 GitHub…'))
      list.appendChild(l)
      return list
    }
    if (!state.items.length) {
      if (state.error) return list
      list.appendChild(el('div', 'empty', state.loaded ? '没有找到匹配的插件。' : '搜索 GitHub 上带 zcode-plugin 标签的插件。'))
      return list
    }
    state.items.forEach((item, idx) => list.appendChild(renderRow(item, idx)))
    if (state.items.length < state.total) {
      const more = el('button', 'more', state.loadingMore ? '加载中…' : `加载更多（共 ${state.total} 个，已显示 ${state.items.length} 个）`)
      more.type = 'button'
      more.disabled = state.loadingMore
      more.addEventListener('click', () => runSearch({ reset: false }))
      list.appendChild(more)
    }
    return list
  }

  function renderFoot () {
    const foot = el('div', 'foot')
    let left = '安装来自 GitHub 的第三方插件，请自行确认来源可信。'
    const rate = state.rate
    if (rate && typeof rate.remaining === 'number') {
      left = `GitHub 搜索剩余 ${rate.remaining} 次${rate.remaining < 3 ? '（限流 10 次/分钟）' : ''}`
    }
    foot.appendChild(el('span', 'grow', left))
    return foot
  }

  function render () {
    if (!state.open) return
    pop.replaceChildren()
    pop.appendChild(renderHead())
    if (state.view === 'choice') {
      renderBanner()
      pop.appendChild(renderChoice())
      pop.appendChild(renderFoot())
      return
    }
    pop.appendChild(renderSearch())
    renderBanner()
    if (state.hint) {
      const hint = el('div', 'banner info', state.hint)
      hint.className = 'banner info'
      pop.appendChild(hint)
    }
    pop.appendChild(renderList())
    pop.appendChild(renderFoot())
  }

  // ---------- 开关与定位 ----------

  function setOpen (open) {
    state.open = !!open
    wrap.classList.toggle('pinned', state.open)
    if (state.open) {
      if (!state.loaded && !state.loading) void runSearch({ reset: true })
      void refreshInstalled()
      render()
      setTimeout(() => {
        const input = pop.querySelector('.search input')
        if (input) { try { input.focus() } catch { /* noop */ } }
      }, 30)
    }
  }

  let dragPos = null
  let drag = null
  let suppressClick = false
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null')
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) dragPos = saved
  } catch { /* noop */ }

  function savePos (pos) {
    try {
      if (pos) localStorage.setItem(POS_KEY, JSON.stringify(pos))
      else localStorage.removeItem(POS_KEY)
    } catch { /* 隐私模式等：位置不持久化也无妨 */ }
  }

  // 锚定在聊天输入框上方、WorkBuddy / 阿里云胶囊左侧；拖动过就固定在用户放的位置。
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
      host.style.right = '330px'
      host.style.bottom = '96px'
      return
    }
    const r = composer.getBoundingClientRect()
    let rightEdge = r.right - 184
    for (const id of ['zcb-workbuddy-switch', 'zcb-aliyun-badge']) {
      const other = document.getElementById(id)
      if (!other || !other.isConnected) continue
      const or = other.getBoundingClientRect()
      if (or.width && or.left > r.left) rightEdge = Math.min(rightEdge, or.left - 8)
    }
    host.style.left = 'auto'
    host.style.top = 'auto'
    host.style.right = Math.max(8, Math.round(innerWidth - rightEdge)) + 'px'
    host.style.bottom = Math.max(8, Math.round(innerHeight - r.top + 8)) + 'px'
  }

  pill.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    drag = { x: e.clientX, y: e.clientY, base: null, moved: false }
    const rect = pill.getBoundingClientRect()
    drag.base = { x: rect.left, y: rect.top }
    try { pill.setPointerCapture(e.pointerId) } catch { /* noop */ }
  })
  pill.addEventListener('pointermove', (e) => {
    if (!drag) return
    const dx = e.clientX - drag.x
    const dy = e.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) < 4) return
    drag.moved = true
    wrap.classList.add('dragging')
    dragPos = { x: Math.max(4, drag.base.x + dx), y: Math.max(4, drag.base.y + dy) }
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
  pill.addEventListener('click', () => {
    if (suppressClick) return
    setOpen(!state.open)
  })
  pill.addEventListener('dblclick', () => {
    dragPos = null
    savePos(null)
    position()
  })

  // 输入框里的按键不要冒泡到 ZCode 的全局快捷键。
  pop.addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Escape') setOpen(false)
  })
  pop.addEventListener('pointerdown', (e) => e.stopPropagation())

  document.addEventListener('pointerdown', (e) => {
    if (!state.open) return
    if (e.composedPath && e.composedPath().includes(host)) return
    setOpen(false)
  })

  position()
  renderCount()
  void refreshInstalled()
  setInterval(position, 1200)
  addEventListener('resize', position)
  try {
    const ro = new ResizeObserver(position)
    const composer = document.querySelector('.chat-composer-input-surface') ||
      document.querySelector('form.relative.p-0')
    if (composer) ro.observe(composer)
  } catch { /* ResizeObserver 缺失时靠定时器 */ }

  window.__zcbPluginFinder = {
    version: VERSION,
    update (payload) {
      if (payload && Array.isArray(payload.installed)) {
        state.installed = new Map(payload.installed.map((p) => [String(p.name), p]))
        renderCount()
        if (state.open) render()
      }
    },
    fail (message) {
      state.error = String(message || '')
      if (state.open) renderBanner()
    },
    setOpen,
    position,
    isMounted: () => document.getElementById(HOST_ID) === host && host.isConnected,
  }
})()