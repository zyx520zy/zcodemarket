#!/usr/bin/env node
// 自测：全部在临时目录里跑，绝不接触真实的 ~/.zcode 与工作区记忆库。
// 用法：node scripts/self-test.mjs [--keep]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as L from './memory-lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SELF = fileURLToPath(import.meta.url)
const HOOK = path.join(HERE, 'hook.mjs')

let pass = 0
const failures = []
function check (name, fn) {
  try {
    const out = fn()
    if (out === false) throw new Error('返回 false')
    pass++
  } catch (e) {
    failures.push(`${name}: ${(e && e.message) || e}`)
  }
}
function eq (name, actual, expected) {
  check(name, () => {
    const a = JSON.stringify(actual)
    const b = JSON.stringify(expected)
    if (a !== b) throw new Error(`期望 ${b}，实际 ${a}`)
    return true
  })
}

if (process.argv.includes('--main')) {
  // 子进程模式：在隔离环境里跑 hook，把 stdout 直接透传。
  process.exit(0)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meow-memory-test-'))
const project = path.join(root, 'ws')
fs.mkdirSync(project, { recursive: true })
// 隔离 ZCODE_PLUGIN_DATA，避免写到真实插件数据目录。
const dataDir = path.join(root, 'data')
process.env.ZCODE_PLUGIN_DATA = dataDir
process.env.ZCODE_PROJECT_DIR = project
process.env.HOME = path.join(root, 'home')
process.env.USERPROFILE = process.env.HOME
fs.mkdirSync(process.env.HOME, { recursive: true })

/* ---------------- frontmatter ---------------- */
const fm = L.parseFrontmatter('---\nsummary: 测试\ncreated: 2026-01-02 03:04\nstatus: active\n---\n\n# 标题\n正文\n')
eq('frontmatter.summary', fm.data.summary, '测试')
eq('frontmatter.present', fm.hasFrontmatter, true)
check('frontmatter.body', () => fm.body.includes('# 标题'))

const patched = L.updateFrontmatter('---\nsummary: 旧\nstatus: active\n---\n\n正文\n', { status: 'archived', updated: '2026-02-03 04:05' })
check('updateFrontmatter.status', () => L.parseFrontmatter(patched).data.status === 'archived')
check('updateFrontmatter.keepsSummary', () => L.parseFrontmatter(patched).data.summary === '旧')
check('updateFrontmatter.keepsBody', () => patched.includes('正文'))

/* ---------------- 文件名清洗 ---------------- */
eq('filename.keepsSpaces', L.snapshotFileName('记忆库 初始化'), '记忆库 初始化.memo.md')
check('filename.illegal', () => !/[\\/:*?"<>|]/.test(L.snapshotFileName('a/b:c*d?e"f<g>h|i')))
eq('filename.dedupe', L.snapshotFileName('重复', new Set(['重复.memo.md'])), '重复-2.memo.md')
check('filename.empty', () => L.snapshotFileName('').endsWith('.memo.md'))

/* ---------------- 记忆库初始化 ---------------- */
check('library.exists.before', () => L.libraryExists(project) === false)
const created = L.ensureLibrary(project)
eq('ensureLibrary.fresh', created, true)
check('library.exists.after', () => L.libraryExists(project) === true)
for (const name of ['INDEX.md', 'project.md', 'facts.md', 'decisions.md', 'lessons.md']) {
  check(`layer.${name}`, () => fs.existsSync(path.join(L.memoryDir(project), name)))
}
check('ensureLibrary.idempotent', () => L.ensureLibrary(project) === false)
// 已有内容不能被初始化覆盖
const indexFile = path.join(L.memoryDir(project), 'INDEX.md')
fs.writeFileSync(indexFile, fs.readFileSync(indexFile, 'utf8').replace('(暂无)', '自定义任务'), 'utf8')
L.ensureLibrary(project)
check('ensureLibrary.noOverwrite', () => fs.readFileSync(indexFile, 'utf8').includes('自定义任务'))

/* ---------------- 快照写入 + INDEX 同步 ---------------- */
const s1 = L.writeSnapshot(project, '第一份快照', '# 第一份快照\n\n## Summary\n内容\n')
eq('snapshot.name', s1.name, '第一份快照.memo.md')
check('snapshot.file.exists', () => fs.existsSync(s1.file))
check('snapshot.frontmatter', () => {
  const d = L.parseFrontmatter(fs.readFileSync(s1.file, 'utf8')).data
  return d.summary === '第一份快照' && d.status === 'active' && /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(d.created)
})
const s2 = L.writeSnapshot(project, '第二份快照', '# 第二份快照\n', { source: 'auto' })
check('snapshot.autoSource', () => fs.readFileSync(s2.file, 'utf8').includes('source: auto'))

const listed = L.listSnapshots(project)
eq('list.count', listed.length, 2)
check('list.order', () => listed[0].created >= listed[1].created)
check('index.synced', () => {
  const idx = fs.readFileSync(indexFile, 'utf8')
  return idx.includes('第一份快照.memo.md') && idx.includes('第二份快照.memo.md') && idx.includes('## 最近快照')
})
check('index.maxFive', () => {
  for (let i = 0; i < 7; i++) L.writeSnapshot(project, `批量-${i}`, `# 批量-${i}\n`)
  L.syncIndex(project)
  const lines = fs.readFileSync(indexFile, 'utf8').split('\n').filter((l) => l.includes('handoffs/'))
  return lines.length === 5
})

/* ---------------- 摘要抽取 ---------------- */
const draft = L.buildSnapshotDraft([
  { role: 'user', text: '请帮我实现记忆胶囊，需要浏览快照' },
  { role: 'assistant', text: '先看 scripts/badge.mjs，决定改用 Shadow DOM 隔离样式。\n- 完成 memory-lib.mjs 的解析\n- 完成 badge-renderer.js 注入\n注意：Windows 上 rename 会失败' },
  { role: 'user', text: '继续' },
  { role: 'assistant', text: '- 下一步：跑 self-test.mjs 验证\n- 建议补 docs' },
])
check('draft.summary', () => draft.summary.length > 0 && draft.summary.length <= 30)
check('draft.hasSections', () => ['## Summary', '## Done', '## Decisions', '## Pitfalls', '## Next', '## Refs'].every((s) => draft.body.includes(s)))
check('draft.done', () => draft.body.includes('完成 memory-lib.mjs 的解析'))
check('draft.decisions', () => /Shadow DOM/.test(draft.body))
check('draft.pitfalls', () => /Windows 上 rename/.test(draft.body))
check('draft.next', () => draft.body.includes('跑 self-test.mjs'))
check('draft.refs', () => draft.body.includes('scripts/badge.mjs'))
eq('draft.turns', draft.turns, 2)

/* ---------------- 会话日志 + 空闲归档 ---------------- */
// 归档测试用独立工作区：主工作区里已有快照，会命中「已有交接快照」的拦截（见下一段用例）。
const sweepWs = path.join(root, 'sweep-ws')
fs.mkdirSync(sweepWs, { recursive: true })
const sessionId = 'sess_test_0001'
L.appendJournal(sessionId, { role: 'user', text: '帮我做一个记忆胶囊' })
L.appendJournal(sessionId, { role: 'assistant', text: '- 已实现 scripts/badge.mjs\n- 下一步：验证注入' })
L.appendJournal(sessionId, { role: 'user', text: '继续，顺便加自测' })
L.appendJournal(sessionId, { role: 'assistant', text: '- 完成 self-test.mjs' })
eq('journal.entries', L.readJournal(sessionId).length, 4)

// 未到空闲阈值：不归档
L.writeJson(L.sessionStateFile(sessionId), { startedAt: Date.now() - 60000, lastActivityAt: Date.now(), projectDir: sweepWs })
eq('sweep.notIdle', (await L.sweepIdleSessions({ idleMs: 20 * 60 * 1000 })).length, 0)
// 空闲阈值已过：归档
L.writeJson(L.sessionStateFile(sessionId), { startedAt: Date.now() - 3600000, lastActivityAt: Date.now() - 3600000, projectDir: sweepWs })
const swept = await L.sweepIdleSessions({ idleMs: 60 * 1000 })
eq('sweep.archived', swept.length, 1)
check('sweep.ok', () => swept[0].ok === true)
eq('sweep.snapshotCount', L.listSnapshots(sweepWs).length, 1)
check('sweep.snapshotIsAuto', () => L.listSnapshots(sweepWs)[0].source === 'auto')
// 幂等：再扫一次不该重复写
eq('sweep.idempotent', (await L.sweepIdleSessions({ idleMs: 60 * 1000 })).length, 0)

// 太短的会话不归档
const shortId = 'sess_test_short'
L.appendJournal(shortId, { role: 'user', text: '在吗' })
L.appendJournal(shortId, { role: 'assistant', text: '在' })
L.writeJson(L.sessionStateFile(shortId), { startedAt: Date.now() - 3600000, lastActivityAt: Date.now() - 3600000, projectDir: project })
const shortSweep = await L.sweepIdleSessions({ idleMs: 60 * 1000 })
eq('sweep.shortSkipped', shortSweep.filter((r) => r.sessionId === shortId && !r.ok).length, 1)

/* ---------------- 已有精炼快照时不重复归档 ---------------- */
const curatedId = 'sess_test_curated'
L.appendJournal(curatedId, { role: 'user', text: '第一轮' })
L.appendJournal(curatedId, { role: 'user', text: '第二轮' })
const started = Date.now() - 7200000
L.writeJson(L.sessionStateFile(curatedId), { startedAt: started, lastActivityAt: Date.now() - 3600000, projectDir: project })
L.writeSnapshot(project, '人工交接过', '# 人工交接过\n', { source: 'handoff' })
const curatedResult = (await L.sweepIdleSessions({ idleMs: 60 * 1000 })).find((r) => r.sessionId === curatedId)
check('curated.skipped', () => curatedResult && curatedResult.ok === false && /已有交接快照/.test(curatedResult.reason))

/* ---------------- digest / digestText ---------------- */
const d = L.digest(project)
check('digest.exists', () => d.exists === true)
check('digest.counts', () => d.counts.snapshots === L.listSnapshots(project).length)
check('digest.workspace', () => d.workspace === path.basename(project))
const text = L.digestText(project)
check('digestText.hasSnapshots', () => /份快照/.test(text))
check('digestText.short', () => text.split('\n').length <= 12)
check('digestText.hints', () => text.includes('/recall') && text.includes('/handoff'))
check('digestText.empty', () => {
  const empty = path.join(root, 'empty-ws')
  fs.mkdirSync(empty, { recursive: true })
  return /尚未初始化/.test(L.digestText(empty))
})

/* ---------------- hook：端到端（隔离环境子进程） ---------------- */
// 自检的 hook 子进程必须打到一个空端口：否则 reportWorkspace 会把真实守护进程
// 的工作区改到这个临时目录，胶囊随后读到不存在的记忆库。
const HOOK_ENV = {
  ZCODE_PLUGIN_DATA: dataDir,
  ZCODE_PROJECT_DIR: project,
  MEOW_MEMORY_BADGE_PORT: '57401',
}
function runHook (cmd, payload) {
  const out = execFileSync(process.execPath, [HOOK, cmd], {
    input: JSON.stringify(payload) + '\n', encoding: 'utf8', timeout: 20000,
    env: { ...process.env, ...HOOK_ENV },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return out.trim()
}

const hookSession = 'sess_hook_0001'
const startOut = JSON.parse(runHook('session-start', { session_id: hookSession, cwd: project }) || '{}')
check('hook.sessionStart.context', () => typeof startOut.additionalContext === 'string' && startOut.additionalContext.includes('跨会话记忆'))

runHook('user-prompt', { session_id: hookSession, prompt: '实现记忆胶囊', cwd: project })
runHook('user-prompt', { session_id: hookSession, prompt: '<system-reminder>注入内容</system-reminder>', cwd: project })
runHook('stop', { session_id: hookSession, last_assistant_message: '已实现内存胶囊的核心逻辑', cwd: project })
const journal = L.readJournal(hookSession)
eq('hook.journalUserCount', journal.filter((e) => e.role === 'user').length, 1) // system-reminder 被过滤
eq('hook.journalAssistantCount', journal.filter((e) => e.role === 'assistant').length, 1)
check('hook.state.projectDir', () => L.readJson(L.sessionStateFile(hookSession), {}).projectDir === project)

// 开关关闭时 SessionStart 不注入
const offEnv = { ...process.env, MEOW_MEMORY_INJECT_ON_START: '0' }
const offOut = execFileSync(process.execPath, [HOOK, 'session-start'], {
  input: JSON.stringify({ session_id: hookSession, cwd: project }) + '\n',
  encoding: 'utf8', timeout: 20000,
  env: { ...offEnv, ...HOOK_ENV },
  stdio: ['pipe', 'pipe', 'pipe'],
}).trim()
eq('hook.injectToggleOff', offOut, '')

// 坏输入不抛出、不写入垃圾
check('hook.badInput', () => {
  const out = execFileSync(process.execPath, [HOOK, 'session-start'], {
    input: 'not json at all\n', encoding: 'utf8', timeout: 20000,
    env: { ...process.env, ...HOOK_ENV },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return out.includes('additionalContext')
})

// SessionStart 会上报工作区给守护进程；端口不通时必须静默成功（不阻塞会话）
check('hook.reportWorkspaceSilent', () => {
  const t0 = Date.now()
  const out = execFileSync(process.execPath, [HOOK, 'session-start'], {
    input: JSON.stringify({ session_id: 'sess_ws', cwd: project }) + '\n',
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, ...HOOK_ENV },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  return out.includes('additionalContext') && Date.now() - t0 < 15000
})

/* ---------------- 会话库回退（钩子没记录到时的兜底） ---------------- */
await (async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dbFile = path.join(root, 'fake-db.sqlite')
  const db = new DatabaseSync(dbFile)
  db.exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, data TEXT);
           CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, sequence INTEGER, data TEXT);`)
  const put = (sid, seq, role, text, extra = {}) => {
    const mid = `m${seq}`
    db.prepare('INSERT INTO message VALUES (?,?,?,?)').run(mid, sid, seq, JSON.stringify({ role, time: { created: 1e12 + seq }, ...extra }))
    db.prepare('INSERT INTO part VALUES (?,?,?,?,?)').run(`p${seq}`, mid, sid, 0, JSON.stringify({ type: 'text', text }))
  }
  const sid = 'sess_db_fallback'
  put(sid, 1, 'user', '从会话库读到的第一问')
  put(sid, 2, 'assistant', '- 已实现 dbFallback\n- 下一步：补测试')
  put(sid, 3, 'user', '第二问')
  put(sid, 4, 'assistant', '完成')
  put(sid, 5, 'user', '系统注入内容', { synthetic: true })
  put(sid, 6, 'user', 'hook 上下文', { metadata: { source: 'hook_context' } })
  db.close()

  const prev = process.env.ZCODE_DB_PATH
  process.env.ZCODE_DB_PATH = dbFile
  try {
    const entries = await L.readSessionFromDb(sid)
    check('dbFallback.parses', () => Array.isArray(entries) && entries.length === 4)
    check('dbFallback.filtersSynthetic', () => !entries.map((e) => e.text).join('\n').includes('系统注入内容'))
    check('dbFallback.userCount', () => entries.filter((e) => e.role === 'user').length === 2)

    // journal 为空时靠会话库也能归档
    const ws = path.join(root, 'dbfb-ws')
    fs.mkdirSync(ws, { recursive: true })
    L.writeJson(L.sessionStateFile(sid), { startedAt: Date.now() - 7200000, projectDir: ws })
    const out = await L.finalizeSession({ projectDir: ws, sessionId: sid, reason: 'manual' })
    check('dbFallback.finalize', () => out.ok === true && out.source === 'zcode-db')
    check('dbFallback.snapshotWritten', () => L.listSnapshots(ws).length === 1)
    check('dbFallback.snapshotHasContent', () => {
      const s = L.listSnapshots(ws)[0]
      const text = fs.readFileSync(s.file, 'utf8')
      return text.includes('从会话库读到的第一问') || text.includes('dbFallback')
    })
  } finally {
    if (prev === undefined) delete process.env.ZCODE_DB_PATH
    else process.env.ZCODE_DB_PATH = prev
  }
})()

/* ---------------- git 提交（只在临时仓库里） ---------------- */
check('git.commit', () => {
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  git(['init', '-q'])
  L.ensureLibrary(repo)
  L.writeSnapshot(repo, '在仓库里', '# 在仓库里\n')
  const out = L.gitCommitMemory(repo, 'chore(memory): 测试')
  if (!out.ok) throw new Error(out.reason)
  const log = git(['log', '--oneline'])
  if (!log.includes('测试')) throw new Error('提交未落库')
  const files = git(['show', '--name-only', '--pretty=format:', 'HEAD'])
  return files.includes('.zcode/memory/') && !/scripts\//.test(files)
})
check('git.notRepo', () => L.gitCommitMemory(path.join(root, 'no-repo-here'), 'x').ok === false)

/* ---------------- 守护进程静默死亡回归（v0.2.5） ---------------- */
// 09:0x 那次事故：async HTTP handler 向已断开的 socket 写 → unhandled rejection
// → 进程没有任何日志就消失。下面两条锁住「必留痕 + 必自愈」的最小契约。
const BADGE = path.join(HERE, 'badge.mjs')
const HOOK_SRC = fs.readFileSync(HOOK, 'utf8')
const BADGE_SRC = fs.readFileSync(BADGE, 'utf8')
check('daemon.crashIsLogged', () => {
  return BADGE_SRC.includes("'uncaughtException'") &&
    BADGE_SRC.includes("'unhandledRejection'") &&
    BADGE_SRC.includes("event: 'daemon-crash'")
})
check('daemon.exitIsLogged', () => BADGE_SRC.includes("event: 'daemon-exit'") && BADGE_SRC.includes('daemon-alive'))
check('daemon.replyGuardsClosedSocket', () => BADGE_SRC.includes('writableEnded') && BADGE_SRC.includes("res.on('error'"))
check('hook.healsDeadBadge', () => HOOK_SRC.includes('ensureBadgeAlive') && HOOK_SRC.includes('MEOW_MEMORY_BADGE_PORT'))

/* ---------------- 结果 ---------------- */
if (!process.argv.includes('--keep')) fs.rmSync(root, { recursive: true, force: true })
else console.log(`保留临时目录：${root}`)

console.log(`\n通过 ${pass} 项`)
if (failures.length) {
  console.log(`失败 ${failures.length} 项：`)
  for (const f of failures) console.log('  ✗ ' + f)
  process.exitCode = 1
} else {
  console.log('全部通过')
}
void SELF
