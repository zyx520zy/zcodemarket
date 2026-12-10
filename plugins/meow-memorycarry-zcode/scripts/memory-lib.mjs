// 记忆库读写内核（零运行时依赖）。
// 位置：<工作区>/.zcode/memory/，格式严格遵循 skills/meow-handoff/docs/format-spec.md。
// 本文件只做确定性操作：解析 frontmatter、列快照、原子写入、INDEX 同步、会话日志、草稿快照。
// 不做任何模型调用——自动快照是"不丢信息"的兜底，精炼交接仍由 /handoff 完成。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const SNAPSHOT_SUFFIX = '.memo.md'
export const LAYERS = ['INDEX.md', 'project.md', 'facts.md', 'decisions.md', 'lessons.md']

/* ------------------------------------------------------------------ *
 * 路径
 * ------------------------------------------------------------------ */

export function memoryDir (projectDir) {
  return path.join(projectDir, '.zcode', 'memory')
}
export function handoffsDir (projectDir) {
  return path.join(memoryDir(projectDir), 'handoffs')
}
export function archiveDir (projectDir) {
  return path.join(memoryDir(projectDir), 'archive')
}

/** 插件私有数据目录：hook 进程能拿到 ZCODE_PLUGIN_DATA，独立运行的 CLI 可能没有。 */
export function pluginDataDir () {
  if (process.env.ZCODE_PLUGIN_DATA) return String(process.env.ZCODE_PLUGIN_DATA)
  const home = process.env.HOME || process.env.USERPROFILE || ''
  const base = path.join(home, '.zcode', 'cli', 'plugins', 'data')
  try {
    const hit = fs.readdirSync(base)
      .filter((n) => n.startsWith('meow-memorycarry-zcode@'))
      .sort()
      .pop()
    if (hit) return path.join(base, hit)
  } catch { /* 全新安装时目录还不存在 */ }
  return path.join(home, '.zcode', 'meow-memorycarry-zcode')
}

/** 当前工作区：hook 里由 ZCODE_PROJECT_DIR 给出；独立运行时退化为 process.cwd()。 */
export function projectDirOf (explicit) {
  return path.resolve(String(explicit || process.env.ZCODE_PROJECT_DIR || process.cwd()))
}

/* ------------------------------------------------------------------ *
 * 小工具
 * ------------------------------------------------------------------ */

export function readText (file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return null }
}

export function writeTextAtomic (file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, content, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch {
    // Windows 上目标被占用时 rename 会失败：退回直接覆盖，至少不留残渣。
    try { fs.writeFileSync(file, content, 'utf8') } catch { /* 让调用方看到失败 */ }
    try { fs.unlinkSync(tmp) } catch { /* noop */ }
  }
}

export function readJson (file, fallback) {
  const raw = readText(file)
  if (!raw) return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

export function writeJson (file, value) {
  writeTextAtomic(file, JSON.stringify(value, null, 2) + '\n')
}

/** `YYYY-MM-DD HH:MM`（本地时间，与记忆库其它文件一致）。 */
export function stamp (ms = Date.now()) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/* ------------------------------------------------------------------ *
 * frontmatter
 * ------------------------------------------------------------------ */

export function parseFrontmatter (text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(text || ''))
  if (!m) return { data: {}, body: String(text || ''), hasFrontmatter: false }
  const data = {}
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    const key = line.slice(0, i).trim()
    let value = line.slice(i + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key) data[key] = value
  }
  return { data, body: String(text).slice(m[0].length), hasFrontmatter: true }
}

export function renderFrontmatter (data) {
  const lines = ['---']
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null || v === '') continue
    lines.push(`${k}: ${String(v).replace(/\r?\n/g, ' ')}`)
  }
  lines.push('---', '')
  return lines.join('\n')
}

/** 用统一数据更新已有文件的 frontmatter，保留正文。 */
export function updateFrontmatter (text, patch) {
  const { data, body } = parseFrontmatter(text)
  return renderFrontmatter({ ...data, ...patch }) + body.replace(/^\r?\n/, '')
}

/* ------------------------------------------------------------------ *
 * 快照列表与命名
 * ------------------------------------------------------------------ */

const ILLEGAL = /[\\/:*?"<>|\r\n\t\u0000-\u001f]/g
const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/** 概括 → 文件名（规范 §4：非法字符换 -，保留空格，重名加 -2/-3）。 */
export function snapshotFileName (summary, taken = new Set()) {
  let base = String(summary || '').replace(ILLEGAL, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '')
  if (!base) base = `未命名-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`
  if (RESERVED.test(base)) base += '-'
  if (Buffer.byteLength(base, 'utf8') > 180) base = base.slice(0, 60).trim()
  let name = base
  for (let n = 2; taken.has(name + SNAPSHOT_SUFFIX); n++) name = `${base}-${n}`
  return name + SNAPSHOT_SUFFIX
}

export function listSnapshots (projectDir) {
  const dir = handoffsDir(projectDir)
  let names = []
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(SNAPSHOT_SUFFIX))
  } catch { return [] }
  const out = []
  for (const name of names) {
    const file = path.join(dir, name)
    let st
    try { st = fs.statSync(file) } catch { continue }
    const { data } = parseFrontmatter(readText(file) || '')
    out.push({
      name,
      file,
      summary: data.summary || name.slice(0, -SNAPSHOT_SUFFIX.length),
      created: data.created || stamp(st.mtimeMs),
      updated: data.updated || '',
      status: (data.status || 'active').toLowerCase(),
      source: (data.source || 'handoff').toLowerCase(),
      mtime: st.mtimeMs,
    })
  }
  // 排序一律按 created（规范 §2），同分钟按文件名兜底保证稳定。
  out.sort((a, b) => (a.created === b.created ? a.name.localeCompare(b.name) : (a.created < b.created ? 1 : -1)))
  return out
}

export function writeSnapshot (projectDir, summary, body, extra = {}) {
  const dir = handoffsDir(projectDir)
  const taken = new Set()
  let existing = []
  try { existing = fs.readdirSync(dir) } catch { /* 首次写入 */ }
  for (const n of existing) taken.add(n)
  const name = snapshotFileName(summary, taken)
  const now = stamp()
  const fm = renderFrontmatter({
    summary,
    created: now,
    updated: now,
    status: 'active',
    ...extra,
  })
  const file = path.join(dir, name)
  writeTextAtomic(file, fm + String(body || '').replace(/\r\n/g, '\n'))
  syncIndex(projectDir)
  return { name, file, summary, created: now }
}

/* ------------------------------------------------------------------ *
 * 分层文件：初始化 / 读取
 * ------------------------------------------------------------------ */

const MINIMAL_INDEX = `---
summary: 记忆库索引,活跃任务与最近快照指针
created: __NOW__
updated: __NOW__
status: active
---

# 记忆索引

> 本文件是记忆库唯一入口,≤80 行。只放指针与状态,细节在分层文件与快照里。

## 活跃任务

(暂无)

## 下一步

(暂无)

## 最近快照

(暂无)
`

const MINIMAL_LAYERS = {
  'project.md': `---
summary: 项目目标与进行中任务
created: __NOW__
updated: __NOW__
status: active
---

# 项目

## 目标

(待补充)

## 进行中

(暂无)
`,
  'facts.md': `---
summary: 原子事实:路径、命令、版本、环境
created: __NOW__
updated: __NOW__
status: active
---

# 事实

(暂无)
`,
  'decisions.md': `---
summary: 已拍板决策与理由,append-only
created: __NOW__
updated: __NOW__
status: active
---

# 决策

(暂无)
`,
  'lessons.md': `---
summary: 踩坑与修复教训
created: __NOW__
updated: __NOW__
status: active
---

# 教训

(暂无)
`,
}

/** 记忆库是否已存在（以 INDEX.md 为准）。 */
export function libraryExists (projectDir) {
  return fs.existsSync(path.join(memoryDir(projectDir), 'INDEX.md'))
}

/** 只在需要写快照时初始化：已有文件绝不覆盖。返回是否新建了记忆库。 */
export function ensureLibrary (projectDir) {
  const dir = memoryDir(projectDir)
  const fresh = !fs.existsSync(path.join(dir, 'INDEX.md'))
  const files = { 'INDEX.md': MINIMAL_INDEX, ...MINIMAL_LAYERS }
  for (const [name, tpl] of Object.entries(files)) {
    const file = path.join(dir, name)
    if (fs.existsSync(file)) continue
    writeTextAtomic(file, tpl.replaceAll('__NOW__', stamp()))
    if (name === 'INDEX.md') fs.mkdirSync(handoffsDir(projectDir), { recursive: true })
  }
  fs.mkdirSync(handoffsDir(projectDir), { recursive: true })
  fs.mkdirSync(archiveDir(projectDir), { recursive: true })
  return fresh
}

/* ------------------------------------------------------------------ *
 * INDEX 同步（只改「最近快照」小节与 updated）
 * ------------------------------------------------------------------ */

export function syncIndex (projectDir, { max = 5 } = {}) {
  const file = path.join(memoryDir(projectDir), 'INDEX.md')
  const text = readText(file)
  if (!text) return { ok: false, reason: 'INDEX.md 不存在' }
  const snaps = listSnapshots(projectDir).slice(0, max)
  const wanted = snaps.length
    ? snaps.map((s) => `- [${s.created}] handoffs/${s.name} — ${s.status}`)
    : ['(暂无)']

  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^##\s*最近快照/.test(l))
  if (start < 0) return { ok: false, reason: 'INDEX.md 没有「最近快照」小节' }

  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) { end = i; break }
  }
  // 保留小节标题与紧随其后的注释行（若有），其余正文整体替换。
  let bodyStart = start + 1
  while (bodyStart < end && (/^\s*<!--/.test(lines[bodyStart]) || lines[bodyStart].trim() === '')) bodyStart++

  const next = [...lines.slice(0, bodyStart), ...wanted, '', ...lines.slice(end)]
  let updated = next.join('\n').replace(/\n{3,}/g, '\n\n')
  updated = updateFrontmatter(updated, { updated: stamp() })
  const before = updateFrontmatter(text, { updated: parseFrontmatter(text).data.updated || '' })
  if (before === updated) return { ok: true, changed: false }
  writeTextAtomic(file, updated)
  return { ok: true, changed: true }
}

/* ------------------------------------------------------------------ *
 * 会话日志（hook 写入，自动快照的原料）
 * ------------------------------------------------------------------ */

const JOURNAL_MAX_BYTES = 2 * 1024 * 1024
const JOURNAL_MAX_ENTRIES = 400

export function journalFile (sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80)
  return path.join(pluginDataDir(), 'journal', `${safe}.jsonl`)
}
export function sessionStateFile (sessionId) {
  const safe = String(sessionId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80)
  return path.join(pluginDataDir(), 'sessions', `${safe}.json`)
}

export function appendJournal (sessionId, entry) {
  const file = journalFile(sessionId)
  const line = JSON.stringify({ ...entry, at: entry.at || Date.now() }) + '\n'
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, line, 'utf8')
    const st = fs.statSync(file)
    if (st.size > JOURNAL_MAX_BYTES) trimJournal(file)
    return true
  } catch { return false }
}

function trimJournal (file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-JOURNAL_MAX_ENTRIES)
    writeTextAtomic(file, lines.join('\n') + '\n')
  } catch { /* 截断失败不影响后续追加 */ }
}

export function readJournal (sessionId) {
  const raw = readText(journalFile(sessionId))
  if (!raw) return []
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line)
      if (e && typeof e.text === 'string' && e.text.trim()) {
        out.push({ role: e.role === 'user' ? 'user' : 'assistant', text: e.text, at: Number(e.at) || 0 })
      }
    } catch { /* 跳过坏行 */ }
  }
  return out
}

/* ------------------------------------------------------------------ *
 * ZCode 会话库回退：钩子没记录到（例如会话在插件激活前就已开始）时，
 * 从 ~/.zcode/cli/db/db.sqlite 的 message/part 表读真实对话。
 * ------------------------------------------------------------------ */

function zcodeDbPath () {
  const home = process.env.ZCODE_HOME || process.env.HOME || process.env.USERPROFILE || ''
  return process.env.ZCODE_DB_PATH || path.join(home, '.zcode', 'cli', 'db', 'db.sqlite')
}

/** 从会话库读对话；失败（库不在、node:sqlite 不可用）返回 null，由调用方决定退化方式。 */
export async function readSessionFromDb (sessionId, { maxMessages = 2000 } = {}) {
  if (!sessionId) return null
  let DatabaseSync
  try {
    ({ DatabaseSync } = await import('node:sqlite'))
  } catch { return null }
  const dbPath = zcodeDbPath()
  if (!fs.existsSync(dbPath)) return null

  let db
  try {
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA busy_timeout = 3000')
    // 取最近一段会话（不按条数砍，避免把用户提问砍掉）；过滤在 JS 里按可见性做。
    const rows = db.prepare(
      'SELECT id, data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT ?'
    ).all(sessionId, maxMessages).reverse()
    if (!rows.length) return []

    const entries = []
    for (const row of rows) {
      let data = {}
      try { data = JSON.parse(row.data) } catch { continue }
      const role = data.role === 'user' ? 'user' : data.role === 'assistant' ? 'assistant' : null
      if (!role) continue
      // 只留界面上真实可见的对话。判据：
      //   用户消息 → semantics.origin=real_user / kind=user_prompt, uiVisibility=visible
      //   助手回复 → kind=assistant_response, uiVisibility=visible（origin 同样是 agent_runtime，不能用来排除）
      // 排除 synthetic 与 uiVisibility=hidden（提醒、hook 上下文、插件引用等）。
      const sem = data.semantics || {}
      const meta = data.metadata || {}
      if (data.synthetic === true || sem.uiVisibility === 'hidden') continue
      if (sem.kind === 'system_reminder' || sem.kind === 'todo_reminder') continue
      if (meta.source === 'hook_context' || meta.visibility === 'model-only') continue

      const parts = db.prepare(
        'SELECT data FROM part WHERE message_id = ? ORDER BY sequence'
      ).all(row.id)
      let text = ''
      for (const p of parts) {
        let pd = {}
        try { pd = JSON.parse(p.data) } catch { continue }
        // 工具调用/步骤标记不是对话内容，只要真正的文本块。
        if (pd.type !== 'text' || typeof pd.text !== 'string' || pd.synthetic === true) continue
        text += (text ? '\n' : '') + pd.text
      }
      if (!text.trim()) continue
      entries.push({ role, text: text.slice(0, 8000), at: Number(data.time && data.time.created) || 0 })
    }
    return entries
  } catch {
    return null
  } finally {
    try { db && db.close() } catch { /* noop */ }
  }
}

/* ------------------------------------------------------------------ *
 * 草稿快照（确定性抽取，不调模型）
 * ------------------------------------------------------------------ */

const clean = (s) => String(s || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim()
const oneLine = (s, n) => clean(s).replace(/\s+/g, ' ').slice(0, n)

function shortenSummary (text) {
  let s = clean(text)
  // 插件引用形如 [@名称](plugin://id)：只留可读名称，别把 URL 抄进文件名。
  s = s.replace(/\[([^\]]*)\]\((?:plugin|file|https?):[^)]*\)/g, '$1')
  s = s.replace(/\((?:plugin|file|https?):\/\/[^\s)]*\)?/g, '')
  // 去掉用户开场常带的指令前缀，留下更像"任务名"的部分。
  s = s.replace(/^(请|帮我|麻烦|能不能|可以|继续|接着|now|please)\s*/i, '')
  s = s.replace(/[@`*_#>]/g, '')
  const cut = s.split(/[\n。!?;]/)[0].trim()
  return oneLine(cut || s, 24) || ''
}

function bulletsFrom (text, limit) {
  const out = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    const m = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
    if (!m) continue
    const item = oneLine(m[1].replace(/[*`]/g, ''), 140)
    if (item.length < 4) continue
    if (!out.includes(item)) out.push(item)
    if (out.length >= limit) break
  }
  return out
}

function linesMatching (text, pattern, limit) {
  const out = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = oneLine(raw.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').replace(/[*`]/g, ''), 140)
    if (line.length < 6) continue
    if (!pattern.test(line)) continue
    if (!out.includes(line)) out.push(line)
    if (out.length >= limit) break
  }
  return out
}

const PATH_RE = /(?:[A-Za-z]:\\[^\s"'`<>|]+|\/[\w./-]{4,}|[\w.-]+\.(?:mjs|cjs|js|ts|tsx|json|md|py|go|rs|java|html|css|yml|yaml))/g

/** 从会话日志生成快照草稿。摘要取首条用户消息，六节按抽取填充并标注 auto。 */
export function buildSnapshotDraft (entries) {
  const users = entries.filter((e) => e.role === 'user')
  const assistants = entries.filter((e) => e.role === 'assistant')
  const firstUser = users[0] ? users[0].text : ''
  const lastAssistant = assistants.length ? assistants[assistants.length - 1].text : ''
  const summary = shortenSummary(firstUser) || `自动快照 ${stamp().slice(11)}`

  const assistantText = assistants.map((e) => e.text).join('\n')
  const done = bulletsFrom(assistantText, 10)
  const decisions = linesMatching(assistantText, /(决定|改用|采用|选定|定下来|方案定为|decided)/, 5)
  const pitfalls = linesMatching(assistantText, /(坑|失败|报错|踩|注意|局限|不支持|无法)/, 5)
  const next = linesMatching(lastAssistant, /(下一步|接下来|建议|todo|待办|剩余)/, 5)

  const refs = []
  for (const m of (users.map((e) => e.text).join('\n') + '\n' + assistantText).matchAll(PATH_RE)) {
    const p = m[0]
    if (!refs.includes(p)) refs.push(p)
    if (refs.length >= 8) break
  }

  const turns = users.length
  const list = (items) => (items.length ? items.map((x) => `- ${x}`).join('\n') : '无')

  const body = `# ${summary}

> 本快照由 meow-memorycarry 的自动交接生成（会话结束兜底，非精炼交接）。需要更高密度与更准的取舍时，回到该会话执行 \`/handoff\`。

## Summary

本次对话 ${turns} 轮${firstUser ? `，起于「${oneLine(firstUser, 80)}」` : ''}${lastAssistant ? `；最后回复要点「${oneLine(lastAssistant, 100)}」` : ''}。

## Done

${list(done)}

## Decisions

${list(decisions)}

## Pitfalls

${list(pitfalls)}

## Next

${list(next.length ? next : ['（自动快照未提炼下一步；如需精确接续，请在该会话执行 /handoff）'])}

## Refs

${list(refs)}
`
  return { summary, body, turns }
}

/* ------------------------------------------------------------------ *
 * 落盘一次自动快照（幂等：同一会话只落一次）
 * ------------------------------------------------------------------ */

const MIN_USER_TURNS = 2

export async function finalizeSession ({ projectDir, sessionId, reason = 'idle', minTurns = MIN_USER_TURNS, useDbFallback = true } = {}) {
  if (!projectDir || !sessionId) return { ok: false, reason: '缺少工作区或会话 id', skipped: true }
  const stateFile = sessionStateFile(sessionId)
  const state = readJson(stateFile, {})
  if (state.finalizedAt) return { ok: false, reason: '已归档过本会话', skipped: true }

  let entries = readJournal(sessionId)
  let source = 'journal'
  // 钩子没记录到（会话在插件激活前就已开始、或钩子未被调度）：回退读 ZCode 会话库。
  if (!entries.some((e) => e.role === 'user') && useDbFallback) {
    const fromDb = await readSessionFromDb(sessionId).catch(() => null)
    if (fromDb && fromDb.length) {
      entries = fromDb
      source = 'zcode-db'
    }
  }

  const turns = entries.filter((e) => e.role === 'user').length
  if (turns < minTurns) {
    // 太短的对话不该占一份快照；标上 finalizedAt 免得空转重试。
    writeJson(stateFile, { ...state, finalizedAt: Date.now(), skippedShort: true, turns, reason })
    return {
      ok: false,
      reason: source === 'journal'
        ? `只有 ${turns} 轮对话，太短不落快照（本次会话的对话未被钩子记录；新会话开始后即可正常归档）`
        : `只有 ${turns} 轮对话，太短不落快照`,
      skipped: true,
    }
  }

  ensureLibrary(projectDir)

  // 会话期间若已有**人工/精炼**快照落盘（非本插件的 auto 快照），就不重复写草稿。
  const since = Number(state.startedAt) || 0
  const curated = listSnapshots(projectDir)
    .filter((s) => s.source !== 'auto' && s.mtime > since)
  if (curated.length) {
    writeJson(stateFile, { ...state, finalizedAt: Date.now(), skippedCurated: curated[0].name, reason })
    return { ok: false, reason: `本次会话已有交接快照 ${curated[0].name}，跳过自动快照`, skipped: true }
  }

  const draft = buildSnapshotDraft(entries)
  const written = writeSnapshot(projectDir, draft.summary, draft.body, { source: 'auto' })
  // writeSnapshot 已经同步过 INDEX；这里只做一次幂等确认，避免看起来"没写"。
  const index = syncIndex(projectDir)
  writeJson(stateFile, {
    ...state, finalizedAt: Date.now(), handoff: written.name, turns, reason, source,
  })
  return { ok: true, ...written, turns, source, indexOk: !!index.ok, projectDir }
}

/* ------------------------------------------------------------------ *
 * 空闲扫描：会话结束时落快照（守护进程定时调用；hook 也做顺带清理）
 * ------------------------------------------------------------------ */

function sessionsDir () { return path.join(pluginDataDir(), 'sessions') }

export function listSessionStates () {
  let names = []
  try { names = fs.readdirSync(sessionsDir()).filter((n) => n.endsWith('.json')) } catch { return [] }
  const out = []
  for (const name of names) {
    const file = path.join(sessionsDir(), name)
    const state = readJson(file, null)
    if (!state || typeof state !== 'object') continue
    out.push({ sessionId: name.slice(0, -5), file, ...state })
  }
  return out
}

/**
 * 把空闲超过 idleMs 的会话落成快照。
 * @param {{idleMs?:number, projectDir?:string, now?:number}} opts
 */
export async function sweepIdleSessions ({ idleMs = 20 * 60 * 1000, projectDir = '', now = Date.now() } = {}) {
  const results = []
  for (const st of listSessionStates()) {
    if (!st.projectDir) continue
    if (projectDir && path.resolve(st.projectDir) !== path.resolve(projectDir)) continue
    if (st.finalizedAt) continue
    const last = Number(st.lastActivityAt) || Number(st.startedAt) || 0
    if (!last || now - last < idleMs) continue
    let out
    try {
      out = await finalizeSession({ projectDir: st.projectDir, sessionId: st.sessionId, reason: 'idle' })
    } catch (e) {
      out = { ok: false, reason: String((e && e.message) || e) }
    }
    results.push({ sessionId: st.sessionId, projectDir: st.projectDir, ...out })
  }
  return results
}


/* ------------------------------------------------------------------ *
 * 会话摘要（SessionStart 注入 / 胶囊展示共用）
 * ------------------------------------------------------------------ */

export function digest (projectDir, { maxSnapshots = 3, maxTasks = 3, maxNext = 3 } = {}) {
  const dir = memoryDir(projectDir)
  const exists = libraryExists(projectDir)
  const indexText = exists ? (readText(path.join(dir, 'INDEX.md')) || '') : ''
  const sectionBullets = (title, limit) => {
    const lines = indexText.split(/\r?\n/)
    const start = lines.findIndex((l) => new RegExp(`^##\\s*${title}`).test(l))
    if (start < 0) return []
    const out = []
    for (let i = start + 1; i < lines.length; i++) {
      if (/^##\s/.test(lines[i])) break
      const line = lines[i].trim()
      if (!line || /^<!--/.test(line) || /^\(暂无\)$/.test(line)) continue
      out.push(oneLine(line.replace(/^[-*+]\s*/, ''), 100))
      if (out.length >= limit) break
    }
    return out
  }
  const snaps = exists ? listSnapshots(projectDir) : []
  const active = snaps.filter((s) => s.status === 'active')
  return {
    projectDir,
    workspace: path.basename(projectDir) || projectDir,
    exists,
    tasks: sectionBullets('活跃任务', maxTasks),
    next: sectionBullets('下一步', maxNext),
    snapshots: snaps.slice(0, maxSnapshots).map((s) => ({ name: s.name, summary: s.summary, created: s.created, status: s.status, source: s.source })),
    counts: {
      snapshots: snaps.length,
      active: active.length,
      auto: snaps.filter((s) => s.source === 'auto').length,
      archived: (() => { try { return fs.readdirSync(archiveDir(projectDir)).filter((n) => n.endsWith(SNAPSHOT_SUFFIX)).length } catch { return 0 } })(),
    },
    layers: LAYERS.map((name) => ({ name, exists: fs.existsSync(path.join(dir, name)) })),
  }
}

/** 给 SessionStart 用的紧凑文本（≤10 行，避免拖累每次开窗的上下文）。 */
export function digestText (projectDir) {
  const d = digest(projectDir)
  if (!d.exists) {
    return `【跨会话记忆】${d.workspace}：记忆库尚未初始化（首次收尾时执行 /handoff 或在聊天栏记忆胶囊里一键归档当前对话即可创建）。`
  }
  const lines = [`【跨会话记忆】${d.workspace} · ${d.counts.snapshots} 份快照（active ${d.counts.active}，auto ${d.counts.auto}）`]
  if (d.tasks.length) lines.push(`进行中：${d.tasks.join('；')}`)
  if (d.next.length) lines.push(`下一步：${d.next.join('；')}`)
  if (d.snapshots.length) {
    lines.push('最近快照：' + d.snapshots.map((s) => `${s.created.slice(5)} ${s.summary}`).join('；'))
  }
  lines.push('需要完整历史用 /recall；收尾交接用 /handoff；浏览/修改记忆库点聊天栏的「记忆」胶囊。')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ *
 * git：只提交 .zcode/memory/
 * ------------------------------------------------------------------ */

export function gitCommitMemory (projectDir, message) {
  const mem = memoryDir(projectDir)
  const run = (args, opts = {}) => execFileSync('git', args, {
    cwd: projectDir, encoding: 'utf8', timeout: 15000, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], ...opts,
  })
  try {
    const top = run(['rev-parse', '--show-toplevel']).trim()
    if (!top) return { ok: false, reason: '不在 git 仓库内' }
    const rel = path.relative(top, mem).replace(/\\/g, '/')
    const status = run(['status', '--porcelain', '--', rel]).trim()
    if (!status) return { ok: false, reason: '记忆库没有改动' }
    run(['add', '--', rel])
    run(['-c', 'user.name=meow-memorycarry', '-c', 'user.email=meow-memorycarry@local',
      'commit', '-m', message, '--', rel])
    return { ok: true }
  } catch (e) {
    const msg = String((e && (e.stderr || e.message)) || e).split('\n')[0]
    return { ok: false, reason: msg }
  }
}
