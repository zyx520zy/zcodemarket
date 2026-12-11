#!/usr/bin/env node
// 渲染层冒烟测试：用最小 DOM 桩在 Node 里跑 badge-renderer.js，验证挂载、渲染、点击交互与保存。
// 真实浏览器行为仍以 ZCode 内注入为准；这里只挡住"一注入就炸"和交互逻辑回归。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = fs.readFileSync(path.join(HERE, 'badge-renderer.js'), 'utf8').replaceAll('__MEOW_BADGE_PORT__', '57399')

let pass = 0
const failures = []
const check = (name, fn) => {
  try { if (fn() === false) throw new Error('返回 false'); pass++ } catch (e) { failures.push(`${name}: ${e.message}`) }
}

/* ---------------- 最小 DOM ---------------- */
class ClassList {
  constructor (el) { this.el = el; this.set = new Set() }
  add (...n) { for (const x of n) this.set.add(x); this.sync() }
  remove (...n) { for (const x of n) this.set.delete(x); this.sync() }
  contains (n) { return this.set.has(n) }
  toggle (n, force) {
    const on = force === undefined ? !this.set.has(n) : !!force
    if (on) this.set.add(n); else this.set.delete(n)
    this.sync()
    return on
  }
  sync () { this.el._class = [...this.set].join(' ') }
}

class El {
  constructor (tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.parentNode = null
    this.style = { cssText: '' }
    this.attributes = {}
    this.listeners = {}
    this.classList = new ClassList(this)
    this._class = ''
    this._html = ''
    this.value = ''
    this.disabled = false
    this._text = ''
  }
  get className () { return this._class }
  set className (v) { this._class = v; this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)) }
  get id () { return this.attributes.id || '' }
  set id (v) { this.attributes.id = String(v) }
  get textContent () { return this._text || this._html.replace(/<[^>]*>/g, '') }
  set textContent (v) { this._text = String(v) }
  get innerHTML () { return this._html }
  set innerHTML (v) { this._html = String(v); this._parse() }
  _parse () {
    // 极简解析：只收集带 data-* / class 的元素，够测试点击路由用。
    this.children = []
    const re = /<(\w+)([^>]*)>/g
    let m
    while ((m = re.exec(this._html)) !== null) {
      const el = new El(m[1])
      const attrs = m[2] || ''
      for (const a of attrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) {
        if (a[1] === 'class') el.className = a[2] || ''
        else el.attributes[a[1]] = a[2] === undefined ? '' : a[2]
      }
      el.parentNode = this
      this.children.push(el)
    }
  }
  querySelector (sel) {
    const match = (el) => {
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1))
      if (sel.startsWith('#')) return el.attributes.id === sel.slice(1)
      const attr = /^\[([\w:-]+)(?:="([^"]*)")?\]$/.exec(sel)
      if (attr) {
        if (!(attr[1] in el.attributes)) return false
        return attr[2] === undefined || el.attributes[attr[1]] === attr[2]
      }
      return el.tagName === sel.toUpperCase()
    }
    for (const c of this.children) {
      if (match(c)) return c
      const deep = c.querySelector(sel)
      if (deep) return deep
    }
    return null
  }
  appendChild (c) { c.parentNode = this; this.children.push(c); return c }
  insertBefore (c) { return this.appendChild(c) }
  remove () {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this)
  }
  attachShadow () {
    const s = new El('#shadow')
    s.host = this
    this.shadowRoot = s
    return s
  }
  addEventListener (type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn) }
  removeEventListener () {}
  dispatch (type, event = {}) {
    for (const fn of this.listeners[type] || []) fn({ target: this, ...event })
  }
  getBoundingClientRect () { return { left: 100, top: 100, right: 700, bottom: 160, width: 600, height: 60 } }
  getAttribute (n) { return this.attributes[n] === undefined ? null : this.attributes[n] }
  setAttribute (n, v) { this.attributes[n] = v }
  contains (node) {
    if (node === this) return true
    return this.children.some((c) => c.contains(node))
  }
  setPointerCapture () {}
  releasePointerCapture () {}
  get offsetWidth () { return 120 }
  get offsetHeight () { return 26 }
  get isConnected () { return true }
}

const body = new El('body')
const document = {
  body,
  createElement: (t) => new El(t),
  getElementById: (id) => body.children.find((c) => c.attributes.id === id) || null,
  querySelector: (sel) => body.querySelector(sel),
  addEventListener () {},
  createTextNode: (t) => ({ textContent: t }),
}
const localStorage = {
  _m: new Map(),
  getItem (k) { return this._m.has(k) ? this._m.get(k) : null },
  setItem (k, v) { this._m.set(k, String(v)) },
  removeItem (k) { this._m.delete(k) },
}

/* ---------------- 假 fetch（模拟守护进程 API） ---------------- */
const apiState = {
  snapshots: [{ name: '测试快照.memo.md', summary: '测试快照', created: '2026-12-10 22:05', status: 'active', source: 'handoff' }],
  layers: [{ name: 'INDEX.md', exists: true, bytes: 120 }, { name: 'facts.md', exists: false, bytes: 0 }],
  saved: [],
  archived: [],
  finalized: false,
  // 真实形状的六节快照：验证详情页把 Markdown 结构化成节，而不是整块原文。
  snapshotContent: [
    '---',
    'summary: 测试快照',
    'created: 2026-12-10 22:05',
    'updated: 2026-12-10 22:06',
    'status: active',
    'source: handoff',
    '---',
    '# 测试快照',
    '',
    '> 本快照由自动交接生成，需要更高密度时执行 `/handoff`。',
    '',
    '## Summary',
    '',
    '本次会话重写了 `badge-renderer.js` 的详情页。',
    '',
    '## Done',
    '',
    '- 结构化渲染分节内容',
    '- 补上**筛选框**与空状态',
    '',
    '## Next',
    '',
    '1. 跑 renderer-test',
    '2. 注入真实窗口',
    '',
    '## Refs',
    '',
    '无',
  ].join('\n'),
}
const calls = []
function fakeFetch (url, opts = {}) {
  calls.push({ url: String(url), opts })
  const u = new URL(String(url))
  const reply = (obj) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(obj) })
  if (u.pathname === '/state') {
    return reply({
      ok: true,
      digest: { workspace: 'ws', exists: true, tasks: ['任务一'], next: ['跑测试'], counts: { snapshots: 1, active: 1, auto: 0, archived: 0 } },
      layers: apiState.layers,
    })
  }
  if (u.pathname === '/snapshots') return reply({ ok: true, snapshots: apiState.snapshots, archived: 0 })
  if (u.pathname === '/snapshot' && (!opts.method || opts.method === 'GET')) {
    return reply({ ok: true, snapshot: { ...apiState.snapshots[0], content: apiState.snapshotContent } })
  }
  if (u.pathname === '/layer') return reply({ ok: true, name: u.searchParams.get('name'), content: '---\nsummary: 索引\n---\n' })
  if (u.pathname === '/snapshot' && opts.method === 'POST') { apiState.saved.push(JSON.parse(opts.body)); return reply({ ok: true }) }
  if (u.pathname === '/layer' && opts.method === 'POST') { apiState.saved.push(JSON.parse(opts.body)); return reply({ ok: true }) }
  if (u.pathname === '/archive') { apiState.archived.push(JSON.parse(opts.body)); apiState.snapshots = []; return reply({ ok: true, archived: '测试快照.memo.md' }) }
  if (u.pathname === '/finalize') { apiState.finalized = true; return reply({ ok: true, result: { ok: true, name: '新快照.memo.md' } }) }
  return reply({ ok: false, error: 'unknown ' + u.pathname })
}

const timers = []
const sandbox = {
  document, localStorage, fetch: fakeFetch,
  window: null,
  setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length },
  clearTimeout: () => {},
  setInterval: () => 1,
  addEventListener: () => {},
  innerWidth: 1200,
  innerHeight: 800,
  CSSStyleSheet: undefined,
  ResizeObserver: undefined,
  console,
}
sandbox.window = sandbox

/* ---------------- 执行 ---------------- */
let threw = null
try {
  const fn = new Function(...Object.keys(sandbox), SRC)
  fn(...Object.values(sandbox))
} catch (e) { threw = e }

check('renderer.executes', () => { if (threw) throw threw; return true })
const host = document.getElementById('zcb-meow-memory')
check('renderer.hostMounted', () => !!host)
const SRC_VERSION = Number((/const VERSION = (\d+)/.exec(SRC) || [])[1] || 0)
check('renderer.apiExposed', () => sandbox.window.__zcbMeowMemory && sandbox.window.__zcbMeowMemory.version === SRC_VERSION)
check('renderer.isMounted', () => sandbox.window.__zcbMeowMemory.isMounted() === true)

const shadow = host && host.shadowRoot
check('renderer.pill', () => !!shadow && !!shadow.querySelector('.pill'))
check('renderer.countIdle', () => shadow.querySelector('.count').textContent === '…')

// 点击胶囊 → 拉取数据并渲染
shadow.querySelector('.pill').dispatch('click')
await new Promise((r) => setTimeout(r, 30))
check('renderer.countAfterLoad', () => shadow.querySelector('.count').textContent === '1')
check('renderer.snapshotRowRendered', () => /测试快照/.test(shadow.querySelector('.pop').innerHTML))
check('renderer.stateFetched', () => calls.some((c) => c.url.includes('/state')))

// 点击快照行 → 打开编辑器
const row = shadow.querySelector('.pop').querySelector('[data-kind="snapshot"]')
check('renderer.rowFound', () => !!row)
shadow.querySelector('.pop').dispatch('click', { composedPath: () => [row] })
await new Promise((r) => setTimeout(r, 30))
check('renderer.editorOpened', () => /测试快照/.test(shadow.querySelector('.pop').innerHTML) && /编辑/.test(shadow.querySelector('.pop').innerHTML))

// 详情页应当结构化成节卡片，而不是把 Markdown 原文塞进 textarea
const detailHtml = shadow.querySelector('.pop').innerHTML
// 三个有内容的节各一张卡；空节（Refs）不占卡，合并成一行提示
check('renderer.detailSections', () => (detailHtml.match(/class="sec"/g) || []).length === 3)
check('renderer.detailNoRawTextarea', () => !/readonly/.test(detailHtml))
check('renderer.detailCodeInline', () => /<code>badge-renderer\.js<\/code>/.test(detailHtml))
check('renderer.detailListRendered', () => /<ul><li>结构化渲染分节内容<\/li>/.test(detailHtml))
check('renderer.detailOrderedRendered', () => /<ol><li>跑 renderer-test<\/li>/.test(detailHtml))
check('renderer.detailEmptySectionsCollapsed', () => /class="sec-empty"/.test(detailHtml) && /无内容：Refs/.test(detailHtml))
check('renderer.detailLead', () => /class="lead"/.test(detailHtml))
check('renderer.detailH1NotDuplicated', () => (detailHtml.match(/<h3>测试快照<\/h3>/g) || []).length === 0)
check('renderer.detailFrontmatterHidden', () => !/created: 2026-12-10 22:05/.test(detailHtml))
check('renderer.detailTagsFromMeta', () => /tag active/.test(detailHtml) && /tag auto/.test(detailHtml) === false)

// 点「编辑」→ 进入可编辑 → 输入 → 保存
const editBtn = shadow.querySelector('.pop').querySelector('[data-act="edit"]')
shadow.querySelector('.pop').dispatch('click', { composedPath: () => [editBtn] })
check('renderer.editMode', () => /保存/.test(shadow.querySelector('.pop').innerHTML))
const ta = { tagName: 'TEXTAREA', value: '---\nsummary: 改过\n---\n\n# 改过\n' }
shadow.querySelector('.pop').dispatch('input', { target: ta })
const saveBtn = shadow.querySelector('.pop').querySelector('[data-act="save"]')
shadow.querySelector('.pop').dispatch('click', { composedPath: () => [saveBtn] })
await new Promise((r) => setTimeout(r, 30))
check('renderer.saved', () => apiState.saved.length === 1 && apiState.saved[0].content.includes('改过'))

// 归档（保存后已退出编辑态，直接点「归档」）
const archBtn = shadow.querySelector('.pop').querySelector('[data-act="archive"]')
check('renderer.archiveButtonPresent', () => !!archBtn)
if (archBtn) {
  shadow.querySelector('.pop').dispatch('click', { composedPath: () => [archBtn] })
  await new Promise((r) => setTimeout(r, 30))
}
check('renderer.archived', () => apiState.archived.length === 1)

// 本对话页 → 归档当前对话
const curTab = shadow.querySelector('.pop').querySelector('[data-tab="current"]')
shadow.querySelector('.pop').dispatch('click', { composedPath: () => [curTab] })
check('renderer.currentTab', () => /归档当前对话/.test(shadow.querySelector('.pop').innerHTML))
check('renderer.currentTasksNumbered', () => /class="idx">01</.test(shadow.querySelector('.pop').innerHTML))
check('renderer.currentNextSteps', () => /class="step"><span class="no">1<\/span>/.test(shadow.querySelector('.pop').innerHTML))
const finBtn = shadow.querySelector('.pop').querySelector('[data-act="finalize"]')
shadow.querySelector('.pop').dispatch('click', { composedPath: () => [finBtn] })
await new Promise((r) => setTimeout(r, 30))
check('renderer.finalized', () => apiState.finalized === true)

// 分层页
const layTab = shadow.querySelector('.pop').querySelector('[data-tab="layers"]')
shadow.querySelector('.pop').dispatch('click', { composedPath: () => [layTab] })
check('renderer.layersTab', () => /facts\.md/.test(shadow.querySelector('.pop').innerHTML))

// 重复注入应当幂等（同版本已存在则直接返回）
const before = body.children.length
try {
  const fn2 = new Function(...Object.keys(sandbox), SRC)
  fn2(...Object.values(sandbox))
} catch { /* 幂等分支不该抛错 */ }
check('renderer.idempotent', () => body.children.length === before)

console.log(`\n通过 ${pass} 项`)
if (failures.length) {
  console.log(`失败 ${failures.length} 项：`)
  for (const f of failures) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('全部通过')
}
