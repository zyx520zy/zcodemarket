// 注入到 ZCode 渲染进程的「记忆」胶囊（由 badge.mjs 通过 CDP 注入，本身不直接运行）。
// 能力：浏览记忆库快照 / 分层文件、结构化成节阅读、就地编辑保存、归档快照、一键把当前对话归档成草稿快照。
// 约束：不碰 ZCode 的 React 树；节点挂在自己的 Shadow DOM 里，与另外两个插件的气泡互不干扰。
(() => {
  const VERSION = 7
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
      font-family:ui-sans-serif,system-ui,"Segoe UI",sans-serif; font-size:12px; line-height:1.45;
      --accent:oklch(78% .14 250);
      --accent-ink:oklch(62% .16 255);
      --fg:var(--color-foreground,oklch(97% 0 0));
      --fg2:var(--color-foreground-subtle,var(--color-foreground-subtlest,#a1a1aa));
      --line:var(--color-border,#ffffff1a);
      --hover:var(--color-hover,#ffffff0d);
      --card:var(--color-surface,rgba(255,255,255,.03));
      --mono:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;
    }

    /* ---------- 胶囊本体 ---------- */
    .pill { pointer-events:auto; display:inline-flex; align-items:center; gap:7px; height:27px; max-width:260px;
      padding:0 9px 0 10px; border-radius:999px; cursor:pointer; user-select:none;
      color:var(--fg); background:var(--color-popover,rgba(18,18,22,.92));
      border:1px solid var(--color-popover-border,var(--line));
      box-shadow:0 4px 16px rgba(0,0,0,.28), inset 0 1px 0 rgba(255,255,255,.03);
      backdrop-filter:blur(14px); -webkit-backdrop-filter:blur(14px);
      transition:transform .14s ease, border-color .14s ease, background .14s ease, box-shadow .14s ease; }
    .pill:hover { transform:translateY(-1px); border-color:var(--color-input-border-hover,#ffffff26);
      background:var(--color-surface-hover,rgba(24,24,30,.96)); box-shadow:0 6px 20px rgba(0,0,0,.34); }
    .wrap.pinned .pill { border-color:color-mix(in srgb,var(--accent) 46%,transparent);
      background:var(--color-surface-hover,rgba(24,24,30,.96)); }
    .wrap.dragging .pill { transform:none; cursor:grabbing; }
    .mark { display:inline-flex; align-items:center; gap:5px; flex:none; }
    .dot { width:6px; height:6px; border-radius:50%; flex:none; background:var(--color-success,#46bf72);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-success,#46bf72) 18%,transparent); }
    .dot.empty { background:var(--fg2);
      box-shadow:0 0 0 3px color-mix(in srgb,#71717a 18%,transparent); }
    .dot.err { background:var(--color-destructive,#ff5c5c);
      box-shadow:0 0 0 3px color-mix(in srgb,var(--color-destructive,#ff5c5c) 18%,transparent); }
    .ic { opacity:.62; flex:none; }
    .label { font-weight:600; letter-spacing:.2px; white-space:nowrap; }
    .count { font-variant-numeric:tabular-nums; font-size:10.5px; font-weight:600; min-width:18px;
      padding:1px 5px; text-align:center; border-radius:999px; color:var(--fg2); background:var(--hover); }
    .wrap.pinned .count { color:var(--accent); background:color-mix(in srgb,var(--accent) 14%,transparent); }
    .chev { opacity:.4; flex:none; transition:transform .16s ease; }
    .wrap.pinned .chev { transform:rotate(180deg); opacity:.6; }

    /* ---------- 弹出面板 ---------- */
    /* 收起时用 visibility 而不是只靠 opacity/pointer-events：面板里的行按钮/输入框带
       pointer-events:auto，会重新打开命中测试，导致看不见的详情页整块吞点击。 */
    .pop { pointer-events:none; visibility:hidden; position:absolute; right:0; bottom:calc(100% + 9px);
      width:min(468px,calc(100vw - 32px)); max-height:min(78vh,660px); display:flex; flex-direction:column;
      border-radius:16px; border:1px solid var(--color-popover-border,var(--line));
      background:var(--color-popover,rgba(18,18,22,.96)); color:var(--fg);
      box-shadow:0 22px 60px rgba(0,0,0,.5), 0 2px 8px rgba(0,0,0,.3);
      backdrop-filter:blur(22px); -webkit-backdrop-filter:blur(22px);
      opacity:0; transform:translateY(6px) scale(.985); transform-origin:bottom right; overflow:hidden;
      transition:opacity .14s ease, transform .14s ease, visibility 0s linear .14s; }
    .wrap.pinned .pop { opacity:1; transform:none; pointer-events:auto; visibility:visible;
      transition:opacity .14s ease, transform .14s ease, visibility 0s; }
    .wrap.dragging .pop { opacity:0 !important; pointer-events:none !important; visibility:hidden !important; }

    /* 头部 */
    .hd { display:flex; align-items:flex-start; gap:10px; padding:13px 13px 11px; flex:none;
      background:linear-gradient(180deg,color-mix(in srgb,var(--accent) 7%,transparent),transparent);
      border-bottom:1px solid var(--line); }
    .hd-main { flex:1; min-width:0; }
    .hd-title { display:flex; align-items:baseline; gap:7px; font-size:12.5px; font-weight:650; letter-spacing:.2px; }
    .hd-ws { font-family:var(--mono); font-size:10.5px; font-weight:500; color:var(--fg2);
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:200px; }
    .hd-sub { margin-top:3px; font-size:10.5px; color:var(--fg2); font-variant-numeric:tabular-nums;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .stats { display:flex; align-items:center; gap:5px; flex:none; }
    .stat { display:inline-flex; align-items:baseline; gap:3px; padding:2px 7px; border-radius:999px;
      background:var(--hover); font-size:10px; color:var(--fg2); font-variant-numeric:tabular-nums; }
    .stat b { font-size:11px; font-weight:650; color:var(--fg); }
    .iconbtn { flex:none; width:26px; height:26px; display:inline-flex; align-items:center; justify-content:center;
      border-radius:8px; border:0; background:transparent; cursor:pointer; color:var(--fg2);
      transition:background .13s ease, color .13s ease; }
    .iconbtn:hover { background:var(--hover); color:var(--fg); }
    .iconbtn.spin svg { animation:zcb-meow-spin .9s linear infinite; }
    @keyframes zcb-meow-spin { to { transform:rotate(360deg); } }

    /* 分段控件 */
    .seg { display:flex; gap:3px; padding:9px 11px 0; flex:none; }
    .seg-btn { flex:1; display:inline-flex; align-items:center; justify-content:center; gap:5px;
      padding:6px 8px; border:0; border-radius:9px; background:transparent; cursor:pointer;
      font:inherit; font-size:11px; font-weight:600; color:var(--fg2);
      transition:background .13s ease, color .13s ease; }
    .seg-btn:hover { color:var(--fg); background:var(--hover); }
    .seg-btn.on { color:var(--fg); background:color-mix(in srgb,var(--accent) 13%,transparent);
      box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--accent) 30%,transparent); }
    .seg-btn .n { font-size:9.5px; font-weight:600; padding:0 5px; border-radius:999px;
      background:var(--hover); color:var(--fg2); font-variant-numeric:tabular-nums; }
    .seg-btn.on .n { background:color-mix(in srgb,var(--accent) 22%,transparent); color:var(--fg); }

    /* 主体 */
    .body { overflow:auto; overscroll-behavior:contain; padding:9px 11px 5px; flex:1; min-height:140px; }
    .list { display:flex; flex-direction:column; gap:5px; }
    .filter { display:flex; align-items:center; gap:6px; margin-bottom:7px; padding:0 2px; }
    .filter input { flex:1; min-width:0; height:27px; padding:0 9px; font:inherit; font-size:11px;
      color:var(--fg); background:var(--color-input-background,rgba(255,255,255,.04));
      border:1px solid var(--color-input-border,var(--line)); border-radius:8px; outline:none;
      transition:border-color .13s ease; }
    .filter input::placeholder { color:var(--fg2); }
    .filter input:focus { border-color:var(--color-input-border-hover,#ffffff40); }
    .filter .n { font-size:10px; color:var(--fg2); font-variant-numeric:tabular-nums; flex:none; }

    /* 卡片（列表项） */
    .card { display:flex; flex-direction:column; gap:3px; width:100%; padding:9px 10px; text-align:left;
      border:1px solid var(--line); border-radius:10px; background:var(--card); color:inherit; cursor:pointer;
      font:inherit; transition:background .13s ease, border-color .13s ease, transform .13s ease; }
    .card:hover { background:var(--color-surface-hover,rgba(255,255,255,.05));
      border-color:var(--color-input-border-hover,#ffffff26); }
    .card.on { border-color:color-mix(in srgb,var(--accent) 42%,transparent);
      background:color-mix(in srgb,var(--accent) 9%,transparent); }
    .card[disabled] { opacity:.55; cursor:default; }
    .card[disabled]:hover { background:var(--card); border-color:var(--line); }
    .c-top { display:flex; align-items:baseline; gap:8px; min-width:0; }
    .c-title { flex:1; min-width:0; font-size:11.5px; font-weight:600; line-height:1.35;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .c-tags { display:inline-flex; align-items:center; gap:4px; flex:none; }
    .c-sub { display:flex; align-items:center; gap:7px; font-size:10px; color:var(--fg2);
      font-variant-numeric:tabular-nums; min-width:0; }
    .c-file { font-family:var(--mono); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .c-time { flex:none; }
    .c-desc { font-size:10.5px; color:var(--fg2); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .c-icon { flex:none; width:18px; display:inline-flex; align-items:center; justify-content:center; color:var(--fg2); }

    .tag { flex:none; font-size:9.5px; font-weight:600; padding:1px 6px; border-radius:999px;
      color:var(--fg2); background:var(--hover); white-space:nowrap; }
    .tag.auto { color:oklch(82% .11 85); background:color-mix(in srgb,oklch(82% .11 85) 15%,transparent); }
    .tag.active { color:var(--color-success,#46bf72); background:color-mix(in srgb,#46bf72 15%,transparent); }
    .tag.absorbed { color:var(--color-warning,#ff8a30); background:color-mix(in srgb,#ff8a30 13%,transparent); }
    .tag.archived { color:var(--fg2); background:var(--hover); }

    /* 空状态 */
    .empty { display:flex; flex-direction:column; align-items:center; gap:7px; padding:22px 12px 18px;
      text-align:center; font-size:11px; line-height:1.65; color:var(--fg2); }
    .empty .em-ic { opacity:.4; }
    .empty b { color:var(--fg); font-weight:600; }

    /* ---------- 详情页 ---------- */
    .dt { display:flex; flex-direction:column; gap:9px; }
    .dt-hd { display:flex; align-items:center; gap:8px; }
    .back { flex:none; display:inline-flex; align-items:center; gap:3px; height:24px; padding:0 8px 0 6px;
      border:1px solid var(--line); border-radius:7px; background:transparent; cursor:pointer;
      font:inherit; font-size:10.5px; font-weight:600; color:var(--fg2); }
    .back:hover { color:var(--fg); background:var(--hover); }
    .dt-title { flex:1; min-width:0; font-size:12px; font-weight:650;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .dt-meta { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
    .dt-meta .dotsep { width:3px; height:3px; border-radius:50%; background:var(--fg2); opacity:.5; }
    .dt-body { display:flex; flex-direction:column; gap:7px; }

    /* 结构化 Markdown 渲染 */
    .sec { border:1px solid var(--line); border-radius:10px; background:var(--card);
      padding:8px 10px 9px 11px; position:relative; }
    .sec::before { content:""; position:absolute; left:0; top:9px; bottom:9px; width:2px; border-radius:2px;
      background:color-mix(in srgb,var(--accent) 55%,transparent); }
    .sec > h3 { margin:0 0 5px; font-size:10.5px; font-weight:700; letter-spacing:.4px; text-transform:uppercase;
      color:var(--fg2); }
    .md { font-size:11.5px; line-height:1.62; color:var(--fg); word-break:break-word; }
    .md p { margin:0 0 5px; }
    .md p:last-child { margin-bottom:0; }
    .md ul, .md ol { margin:3px 0 5px; padding-left:16px; }
    .md ul:last-child, .md ol:last-child { margin-bottom:0; }
    .md li { margin:2px 0; }
    .md li::marker { color:var(--fg2); }
    .md strong { font-weight:650; }
    .md code { font-family:var(--mono); font-size:10.5px; padding:1px 4px; border-radius:4px;
      background:var(--hover); color:var(--fg); }
    .md a { color:var(--accent-ink); text-decoration:none; border-bottom:1px solid
      color-mix(in srgb,var(--accent-ink) 40%,transparent); }
    .md a:hover { border-bottom-color:var(--accent-ink); }
    .md blockquote { margin:3px 0; padding:5px 9px; border-left:2px solid var(--line);
      border-radius:0 6px 6px 0; background:var(--hover); color:var(--fg2); font-size:11px; }
    .md h2, .md h1 { margin:6px 0 4px; font-size:12px; font-weight:650; }
    .md hr { border:0; border-top:1px solid var(--line); margin:8px 0; }
    .md .none { color:var(--fg2); font-style:normal; }
    /* 正文引言（自动快照的提示语等）：不占一张卡，弱化成说明行。 */
    .lead { padding:0 2px 2px; font-size:10.5px; line-height:1.6; color:var(--fg2); }
    .lead .md p:last-child, .lead p:last-child { margin-bottom:0; }
    .lead blockquote { margin:0; padding:0 0 0 8px; border-left:2px solid var(--line); background:none; }
    /* 空节合并成一行，避免「无 / 无 / 无」各占一张卡。 */
    .sec-empty { padding:2px 4px 3px; font-size:10px; color:var(--fg2); }
    /* 详情页里的「原始/渲染」切换 */
    .raw { margin:0; padding:9px 10px; border-radius:10px; border:1px solid var(--line);
      background:var(--color-input-background,rgba(255,255,255,.04)); font-family:var(--mono);
      font-size:10.5px; line-height:1.58; white-space:pre-wrap; word-break:break-word;
      color:var(--fg); max-height:340px; overflow:auto; }

    /* 编辑态 */
    .editor { display:flex; flex-direction:column; gap:8px; }
    .editor textarea { width:100%; min-height:300px; resize:vertical; padding:10px 11px;
      font-family:var(--mono); font-size:11px; line-height:1.6; tab-size:2;
      color:var(--fg); background:var(--color-input-background,rgba(255,255,255,.04));
      border:1px solid var(--color-input-border,var(--line)); border-radius:10px; outline:none; }
    .editor textarea:focus { border-color:var(--color-input-border-hover,#ffffff40); }
    .edit-bar { display:flex; align-items:center; gap:8px; font-size:10px; color:var(--fg2);
      font-variant-numeric:tabular-nums; }

    /* 操作行 */
    .foot { display:flex; align-items:center; gap:8px; flex:none; padding:9px 11px 10px;
      border-top:1px solid var(--line); }
    .btn { flex:none; display:inline-flex; align-items:center; gap:5px; padding:5px 12px; font:inherit;
      font-size:11px; font-weight:600; cursor:pointer; border-radius:8px; color:var(--fg);
      background:var(--hover); border:1px solid var(--line);
      transition:background .13s ease, border-color .13s ease, transform .13s ease; }
    .btn:hover { background:var(--color-surface-hover,rgba(255,255,255,.06)); }
    .btn:active { transform:translateY(1px); }
    .btn.primary { background:var(--accent-ink); border-color:transparent; color:#fff; }
    .btn.primary:hover { filter:brightness(1.08); }
    .btn.ghost { background:transparent; }
    .btn.danger { color:var(--color-destructive,#ff5c5c); }
    .btn.danger:hover { background:color-mix(in srgb,#ff5c5c 12%,transparent);
      border-color:color-mix(in srgb,#ff5c5c 30%,transparent); }
    .btn:disabled { opacity:.5; cursor:default; transform:none; }
    .msg { flex:1; min-width:0; font-size:10.5px; line-height:1.4;
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--fg2); }
    .msg.ok { color:var(--color-success,#46bf72); }
    .msg.err { color:var(--color-destructive,#ff5c5c); }

    .err { margin:0 0 8px; padding:8px 10px; border-radius:9px; font-size:10.5px; line-height:1.55;
      color:var(--color-destructive-surface-foreground,#ff8585);
      background:var(--color-destructive-surface,color-mix(in srgb,#ff5c5c 16%,transparent)); }
    .hint { font-size:10px; line-height:1.55; color:var(--fg2); }
    .panel-note { padding:2px 2px 4px; }

    /* 本对话页 */
    .tasks { display:flex; flex-direction:column; gap:4px; }
    .task { display:flex; align-items:baseline; gap:7px; padding:6px 9px; border-radius:8px;
      background:var(--card); border:1px solid var(--line); font-size:11px; line-height:1.5; }
    .task .idx { flex:none; font-family:var(--mono); font-size:9.5px; color:var(--fg2); }
    .steps { display:flex; flex-direction:column; gap:4px; counter-reset:st; }
    .step { display:flex; align-items:baseline; gap:7px; padding:5px 9px; border-radius:8px;
      background:var(--card); border:1px solid var(--line); font-size:11px; line-height:1.5; }
    .step .no { flex:none; width:15px; height:15px; border-radius:50%; display:inline-flex;
      align-items:center; justify-content:center; font-size:9px; font-weight:700; color:var(--fg2);
      background:var(--hover); }
    .sub-hd { display:flex; align-items:center; gap:6px; margin:0 0 5px; font-size:10.5px; font-weight:700;
      letter-spacing:.3px; text-transform:uppercase; color:var(--fg2); }
    .sub-hd .n { font-size:9.5px; font-weight:600; padding:0 5px; border-radius:999px;
      background:var(--hover); letter-spacing:0; }
    .cta { display:flex; flex-direction:column; gap:7px; padding:10px 11px; border-radius:10px;
      border:1px dashed var(--line); background:var(--card); }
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
      <button class="pill" type="button" title="跨会话记忆：浏览 / 阅读 / 编辑 / 归档">
        <span class="mark">
          <span class="dot empty"></span>
          <svg class="ic" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>
          </svg>
        </span>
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
    filter: '',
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
  const fmtBytes = (n) => {
    if (!Number.isFinite(n) || n <= 0) return ''
    if (n < 1024) return n + ' B'
    return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB'
  }
  /** 'YYYY-MM-DD HH:MM' → 'MM-DD HH:MM'（同年省略年份，省纵向空间）。 */
  const shortStamp = (s) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}:\d{2}))?/.exec(String(s || ''))
    if (!m) return String(s || '')
    const sameYear = String(new Date().getFullYear()) === m[1]
    return `${sameYear ? '' : m[1] + '-'}${m[2]}-${m[3]}${m[4] ? ' ' + m[4] : ''}`
  }

  const LAYER_META = {
    'INDEX.md': { icon: 'm3 5 9-2 9 2v14l-9 2-9-2V5Zm9-2v18', desc: '索引 · 活跃任务与下一步' },
    'project.md': { icon: 'M3 7h18M3 12h18M3 17h12', desc: '项目 · 目标与结构' },
    'facts.md': { icon: 'M12 3v18M5 8h14M5 16h14', desc: '事实 · 环境、路径与命令' },
    'decisions.md': { icon: 'm5 13 4 4L19 7', desc: '决策 · 已拍板与理由' },
    'lessons.md': { icon: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 5v5m0 3h.01', desc: '教训 · 踩坑与规避' },
  }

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

  /* ---------- Markdown 渲染（只覆盖记忆库用到的子集） ---------- */

  function splitFrontmatter (text) {
    const raw = String(text || '').replace(/\r\n/g, '\n')
    const m = /^---\n([\s\S]*?)\n---\n?/.exec(raw)
    if (!m) return { meta: {}, body: raw }
    const meta = {}
    for (const line of m[1].split('\n')) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim())
      if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim()
    }
    return { meta, body: raw.slice(m[0].length) }
  }

  /** 行内标记：先转义，再上代码/粗体/链接。转义顺序决定这里不能反过来。 */
  function inline (text) {
    let s = esc(text)
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>')
    s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, (all, pre, url) => pre + `<a href="${url}" target="_blank" rel="noreferrer noopener">${url}</a>`)
    return s
  }

  /** 把正文切成「节」：`## 标题` 开启一节，节内是段落/列表/引用。 */
  function parseSections (body) {
    const lines = String(body || '').split('\n')
    const sections = []
    let cur = { title: '', lines: [] }
    const secHead = /^#{1,2}\s+(.+)$/
    const subHead = /^#{3,6}\s+(.+)$/
    for (const line of lines) {
      const h = secHead.exec(line)
      if (h) {
        if (cur.title || cur.lines.some((l) => l.trim())) sections.push(cur)
        cur = { title: h[1].trim(), lines: [] }
        continue
      }
      const sh = subHead.exec(line)
      if (sh) { cur.lines.push('**' + sh[1].trim() + '**'); continue }
      cur.lines.push(line)
    }
    if (cur.title || cur.lines.some((l) => l.trim())) sections.push(cur)
    return sections
  }

  function renderBlocks (lines) {
    const out = []
    let i = 0
    const isUl = (l) => /^\s*[-*+]\s+/.test(l)
    const isOl = (l) => /^\s*\d+[.)]\s+/.test(l)
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }
      if (/^\s*>\s?/.test(line)) {
        const buf = []
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++ }
        out.push(`<blockquote>${renderBlocks(buf)}</blockquote>`)
        continue
      }
      if (/^\s*(---|___|\*\*\*)\s*$/.test(line)) { out.push('<hr>'); i++; continue }
      if (isUl(line)) {
        const items = []
        while (i < lines.length && isUl(lines[i])) { items.push(lines[i].replace(/^\s*[-*+]\s+/, '')); i++ }
        out.push('<ul>' + items.map((t) => `<li>${inline(t)}</li>`).join('') + '</ul>')
        continue
      }
      if (isOl(line)) {
        const items = []
        while (i < lines.length && isOl(lines[i])) { items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '')); i++ }
        out.push('<ol>' + items.map((t) => `<li>${inline(t)}</li>`).join('') + '</ol>')
        continue
      }
      // 普通段落：连续非空行合并（记忆条目多为单行，合并只影响阅读性）。
      const buf = []
      while (i < lines.length && lines[i].trim() && !isUl(lines[i]) && !isOl(lines[i]) &&
        !/^\s*>\s?/.test(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && !/^\s*(---|___|\*\*\*)\s*$/.test(lines[i])) {
        buf.push(lines[i].trim()); i++
      }
      if (buf.length) out.push(`<p>${inline(buf.join(' '))}</p>`)
      else i++
    }
    return out.join('')
  }

  /** 记忆库里「无 / 暂无 / —」这类占位不算内容，渲染成灰字提示。 */
  const isPlaceholder = (text) => /^(无|暂无|没有|待填写|\(暂无\)|（暂无）|—|-)?$/.test(String(text || '').trim())

  function mdHtml (text, titleHint) {
    const { body } = splitFrontmatter(text)
    const sections = parseSections(body)
    const hint = String(titleHint || '').trim()
    const emptyTitles = []
    const rendered = sections
      .map((s) => {
        const inner = renderBlocks(s.lines)
        if (!s.title) {
          // 首个无标题块通常是正文引言（自动快照的提示语）：不入卡片，弱化成一行说明。
          return inner ? `<div class="lead">${inner}</div>` : ''
        }
        // 与快照 / 文件 summary 同名的 H1 已显示在头部：正文当引言，不再占一张卡。
        if (hint && s.title === hint) {
          return inner && !isPlaceholder(s.lines.join('')) ? `<div class="lead">${inner}</div>` : ''
        }
        // 空节（自动快照里大片的「无」）不值得各占一张卡：收集起来在末尾并成一行。
        if (!inner || isPlaceholder(s.lines.join(''))) { emptyTitles.push(s.title); return '' }
        return `<section class="sec"><h3>${esc(s.title)}</h3><div class="md">${inner}</div></section>`
      })
      .filter(Boolean)
    if (emptyTitles.length) {
      rendered.push(`<div class="sec-empty">无内容：${emptyTitles.map(esc).join(' · ')}</div>`)
    }
    return rendered.join('') || `<div class="md"><p class="none">（空白文件）</p></div>`
  }

  /* ---------- 各视图 ---------- */

  function headHtml () {
    const d = state.digest
    const c = d && d.counts
    const stats = c
      ? `<div class="stats">
          <span class="stat"><b>${c.snapshots}</b>快照</span>
          ${c.auto ? `<span class="stat"><b>${c.auto}</b>自动</span>` : ''}
        </div>`
      : ''
    return `<div class="hd">
      <div class="hd-main">
        <div class="hd-title">跨会话记忆${d && d.workspace ? `<span class="hd-ws">${esc(d.workspace)}</span>` : ''}</div>
        <div class="hd-sub">${state.refreshedAt
          ? `active ${c ? c.active : 0}${state.archived ? ` · 已归档 ${state.archived}` : ''} · 读取于 ${fmtTime(state.refreshedAt)}`
          : '正在读取记忆库…'}</div>
      </div>
      ${stats}
      <button class="iconbtn refresh${state.status === 'loading' ? ' spin' : ''}" type="button" title="重新读取记忆库" aria-label="刷新">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 0 1 15.3-6.4L21 8"/><path d="M21 3v5h-5"/>
          <path d="M21 12a9 9 0 0 1-15.3 6.4L3 16"/><path d="M3 21v-5h5"/>
        </svg>
      </button>
    </div>`
  }

  function segHtml () {
    const c = state.digest && state.digest.counts
    const b = (id, label, n) => `<button class="seg-btn${state.tab === id ? ' on' : ''}" data-tab="${id}" type="button">${label}${Number.isFinite(n) ? `<span class="n">${n}</span>` : ''}</button>`
    return `<div class="seg">${b('snapshots', '快照', c ? c.snapshots : undefined)}${b('layers', '分层', state.layers.length || undefined)}${b('current', '本对话', undefined)}</div>`
  }

  function filteredSnapshots () {
    const q = state.filter.trim().toLowerCase()
    if (!q) return state.snapshots
    return state.snapshots.filter((s) => (s.summary + ' ' + s.name + ' ' + s.status + ' ' + s.created).toLowerCase().includes(q))
  }

  function snapshotListHtml () {
    if (!state.snapshots.length) {
      return `<div class="empty">
        <svg class="em-ic" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>
        </svg>
        <div><b>记忆库还没有交接快照</b><br>用「本对话」页一键归档当前对话，或在会话里执行 <code>/handoff</code>。</div>
      </div>`
    }
    const list = filteredSnapshots()
    if (!list.length) {
      return `<div class="empty">没有匹配「${esc(state.filter)}」的快照</div>`
    }
    return list.map((s) => {
      const on = state.open && state.open.kind === 'snapshot' && state.open.name === s.name
      const auto = s.source === 'auto' ? '<span class="tag auto">自动</span>' : ''
      const st = `<span class="tag ${esc(s.status)}">${esc(s.status)}</span>`
      return `<button class="card${on ? ' on' : ''}" data-kind="snapshot" data-name="${esc(s.name)}" type="button">
        <span class="c-top"><span class="c-title">${esc(s.summary)}</span><span class="c-tags">${auto}${st}</span></span>
        <span class="c-sub"><span class="c-time">${esc(shortStamp(s.created))}</span><span class="c-file">${esc(s.name)}</span></span>
      </button>`
    }).join('')
  }

  function layerListHtml () {
    if (!state.layers.length) return `<div class="empty">分层文件还没有初始化</div>`
    return state.layers.map((l) => {
      const on = state.open && state.open.kind === 'layer' && state.open.name === l.name
      const meta = LAYER_META[l.name] || { icon: 'M4 4h16v16H4z', desc: '' }
      return `<button class="card${on ? ' on' : ''}" data-kind="layer" data-name="${esc(l.name)}" type="button"${l.exists ? '' : ' disabled'}>
        <span class="c-top">
          <span class="c-icon"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${meta.icon}"/></svg></span>
          <span class="c-title">${esc(l.name)}</span>
          <span class="c-tags">${l.exists ? `<span class="tag">${esc(fmtBytes(l.bytes))}</span>` : '<span class="tag">未创建</span>'}</span>
        </span>
        <span class="c-desc">${esc(meta.desc)}</span>
      </button>`
    }).join('')
  }

  function currentHtml () {
    const d = state.digest
    const tasks = d && d.tasks.length
      ? `<div class="tasks">${d.tasks.map((t, i) => `<div class="task"><span class="idx">${String(i + 1).padStart(2, '0')}</span><span>${esc(t)}</span></div>`).join('')}</div>`
      : `<div class="hint">INDEX.md 里还没有「活跃任务」条目。</div>`
    const next = d && d.next.length
      ? `<div class="steps">${d.next.map((t, i) => `<div class="step"><span class="no">${i + 1}</span><span>${esc(t)}</span></div>`).join('')}</div>`
      : `<div class="hint">INDEX.md 里还没有「下一步」条目。</div>`
    return `<div class="dt">
      <section class="sec"><div class="sub-hd">进行中 <span class="n">${d ? d.tasks.length : 0}</span></div>${tasks}</section>
      <section class="sec"><div class="sub-hd">下一步 <span class="n">${d ? d.next.length : 0}</span></div>${next}</section>
      <div class="cta">
        <div class="hint">把当前对话归档成一份草稿快照（确定性抽取，不调用模型）。已经 <code>/handoff</code> 过的会话不会重复归档；会话空闲 20 分钟后也会自动归档。</div>
        <div class="foot" style="padding:0;border:0">
          <button class="btn primary" data-act="finalize" type="button"${state.busy ? ' disabled' : ''}>${state.busy ? '归档中…' : '归档当前对话'}</button>
          <span class="msg ${esc(state.msg.kind)}">${esc(state.msg.text)}</span>
        </div>
      </div>
    </div>`
  }

  function detailHtml () {
    const { meta, body } = splitFrontmatter(state.draft)
    const isSnap = state.open.kind === 'snapshot'
    const title = meta.summary || state.open.name
    const tags = []
    if (isSnap) {
      if (String(meta.source || '').toLowerCase() === 'auto') tags.push('<span class="tag auto">自动</span>')
      if (meta.status) tags.push(`<span class="tag ${esc(String(meta.status).toLowerCase())}">${esc(meta.status)}</span>`)
    } else {
      tags.push('<span class="tag">分层文件</span>')
    }
    if (meta.updated || meta.created) tags.push(`<span class="tag">${esc(shortStamp(meta.updated || meta.created))}</span>`)
    const metaLine = `<div class="dt-meta">${tags.join('')}<span class="dotsep"></span>
      <span class="c-file" style="font-size:10px;color:var(--fg2)">${esc(state.open.name)}</span></div>`

    if (state.editing) {
      const lines = state.draft.split('\n').length
      return `<div class="dt">
        <div class="dt-hd">
          <button class="back" data-act="cancel" type="button">‹ 取消</button>
          <span class="dt-title">编辑 ${esc(title)}</span>
        </div>
        ${metaLine}
        <div class="editor">
          <textarea spellcheck="false" placeholder="Markdown 正文（必须保留 frontmatter）">${esc(state.draft)}</textarea>
          <div class="edit-bar"><span>${lines} 行 · 首部 frontmatter 不可删</span></div>
        </div>
        <div class="foot">
          <button class="btn primary" data-act="save" type="button"${state.busy ? ' disabled' : ''}>${state.busy ? '保存中…' : '保存'}</button>
          <button class="btn ghost" data-act="cancel" type="button">取消</button>
          <span class="msg ${esc(state.msg.kind)}">${esc(state.msg.text)}</span>
        </div>
      </div>`
    }

    return `<div class="dt">
      <div class="dt-hd">
        <button class="back" data-act="back" type="button">‹ 列表</button>
        <span class="dt-title">${esc(title)}</span>
      </div>
      ${metaLine}
      <div class="dt-body">${mdHtml(state.draft, title)}</div>
      <div class="foot">
        <button class="btn primary" data-act="edit" type="button">编辑</button>
        ${isSnap ? '<button class="btn danger" data-act="archive" type="button">归档</button>' : ''}
        <span class="msg ${esc(state.msg.kind)}">${esc(state.msg.text)}</span>
      </div>
    </div>`
  }

  function listToolbarHtml () {
    if (state.tab !== 'snapshots' || state.open || !state.snapshots.length) return ''
    const n = filteredSnapshots().length
    return `<div class="filter">
      <input type="text" placeholder="筛选快照（概括 / 文件名 / 状态）" value="${esc(state.filter)}" aria-label="筛选快照">
      <span class="n">${n}/${state.snapshots.length}</span>
    </div>`
  }

  function bodyHtml () {
    if (state.status === 'error') return `<div class="err">${esc(state.error)}</div>`
    if (state.open) return detailHtml()
    if (state.tab === 'current') return currentHtml()
    if (state.tab === 'layers') return layerListHtml()
    return snapshotListHtml()
  }

  function render () {
    const d = state.digest
    const total = d ? d.counts.snapshots : 0
    countEl.textContent = state.status === 'loading' ? '…' : state.status === 'error' ? '!' : String(total)
    dotEl.className = 'dot' + (state.status === 'error' ? ' err' : (d && d.exists) ? '' : ' empty')
    pop.innerHTML = headHtml() + segHtml() +
      `<div class="body">${listToolbarHtml()}<div class="list">${bodyHtml()}</div></div>`
  }

  /** 筛选只重画列表，保住输入框焦点与光标。 */
  function repaintList () {
    const listEl = pop.querySelector('.list')
    if (listEl) listEl.innerHTML = bodyHtml()
    const nEl = pop.querySelector('.filter .n')
    if (nEl) nEl.textContent = `${filteredSnapshots().length}/${state.snapshots.length}`
  }

  // ---------- 交互 ----------
  pill.addEventListener('click', () => {
    if (suppressClick) { suppressClick = false; return }
    pinned = !pinned
    wrap.classList.toggle('pinned', pinned)
    if (pinned) void loadAll()
  })

  const clickNode = (e) => {
    const path = e.composedPath ? e.composedPath() : []
    return path.find((n) => n && typeof n.getAttribute === 'function' && n.getAttribute) || null
  }

  pop.addEventListener('click', (e) => {
    const node = clickNode(e)
    if (!node) return
    const tab = node.getAttribute('data-tab')
    if (tab) {
      state.tab = tab
      state.open = null
      state.editing = false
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
    const t = e.target
    if (!t) return
    if (t.tagName === 'TEXTAREA' && state.editing) {
      state.draft = t.value
      const bar = pop.querySelector('.edit-bar span')
      if (bar) bar.textContent = `${String(t.value).split('\n').length} 行 · 首部 frontmatter 不可删`
      return
    }
    if (t.tagName === 'INPUT' && state.tab === 'snapshots' && !state.open) {
      state.filter = String(t.value || '')
      repaintList()
    }
  })

  document.addEventListener('pointerdown', (e) => {
    if (pinned && !host.contains(e.target)) {
      pinned = false
      wrap.classList.remove('pinned')
    }
  }, true)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    // 编辑态先退编辑，再退面板：Esc 不该一次把没保存的内容和整个面板一起关掉。
    if (state.editing && state.open) {
      state.editing = false
      state.msg = { kind: '', text: '' }
      render()
      return
    }
    if (pinned) {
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
    const h = host.offsetHeight || 27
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
