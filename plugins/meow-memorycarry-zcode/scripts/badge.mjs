#!/usr/bin/env node
// 记忆胶囊守护进程：把 badge-renderer.js 通过 CDP 注入 ZCode 渲染进程，并提供本地 HTTP API
// 让胶囊浏览/编辑记忆库、手动归档当前会话。
//
// 与 zcode-aliyun-balance / zcode-workbuddy-connect 相同的两件事：
//   1) 由 SessionStart 钩子经 WMI 在 ZCode 会话作业之外拉起，常驻；CDP 断开时 3s 快节奏重连。
//   2) 所有 DOM 挂在自己的 Shadow DOM 里，不碰 ZCode 的 React 树。
//
// 额外职责：每轮检查一次「空闲会话」，把对话落成草稿快照（见 memory-lib.sweepIdleSessions）。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  digest, finalizeSession, gitCommitMemory, listSnapshots, memoryDir, pluginDataDir,
  projectDirOf, readText, stamp, sweepIdleSessions, updateFrontmatter, writeTextAtomic,
  archiveDir, syncIndex,
} from './memory-lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RENDERER_FILE = path.join(HERE, 'badge-renderer.js')
const RENDERER_VERSION = 7
/** 守护进程协议版本：ensure 发现健康检查版本不一致时替换旧进程。 */
const DAEMON_VERSION = '0.2.5'
const DEFAULT_HTTP_PORT = 57324
const DEFAULT_CDP_PORT = 9222
const FAST_RETRY_MS = 3000
const SWEEP_INTERVAL_MS = 60000
const DEFAULT_IDLE_MS = 20 * 60 * 1000
const ENV_SNAPSHOT_KEYS = ['ZCODE_HOME', 'ZCODE_PLUGIN_DATA', 'ZCODE_PROJECT_DIR', 'ZCODE_SESSION_ID', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATH', 'SystemRoot']

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const num = (v, f) => (Number.isFinite(Number(v)) ? Number(v) : f)

/** 插件开关：环境变量 > ZCode 注入的 userConfig（键名在 Windows 上会大写）> 默认。 */
function toggle (name, fallback) {
  const env = process.env[`MEOW_MEMORY_${name}`]
  if (env === '1' || env === 'true') return true
  if (env === '0' || env === 'false') return false
  const cfg = process.env[`ZCODE_PLUGIN_CONFIG_${name}`]
  if (cfg === 'true' || cfg === '1') return true
  if (cfg === 'false' || cfg === '0') return false
  return fallback
}

function stateDir () { return pluginDataDir() }

function badgeLog (obj) {
  try {
    const file = path.join(stateDir(), 'meow-memory.badge.log')
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
    lines.push(JSON.stringify({ ts: Date.now(), ...obj }))
    fs.writeFileSync(file, lines.slice(-300).join('\n') + '\n', 'utf8')
  } catch { /* 日志失败不影响胶囊 */ }
}

function parseArgs (argv) {
  const [cmd = 'status', ...rest] = argv
  const opt = (name, fallback) => {
    const i = rest.indexOf('--' + name)
    return i >= 0 ? rest[i + 1] : fallback
  }
  const flag = (name) => rest.includes('--' + name)
  return {
    cmd,
    httpPort: num(opt('port'), DEFAULT_HTTP_PORT),
    cdpPort: num(opt('cdp-port'), num(process.env.ZCODE_BADGE_CDP_PORT, DEFAULT_CDP_PORT)),
    intervalMs: Math.max(15000, num(opt('interval'), SWEEP_INTERVAL_MS)),
    idleMs: Math.max(60000, num(opt('idle-ms'), num(process.env.MEOW_MEMORY_IDLE_MS, DEFAULT_IDLE_MS))),
    envFile: String(opt('env-file', '') || ''),
    json: flag('json'),
  }
}

/* ------------------------------------------------------------------ *
 * 出作业启动（与另外两个插件同构）
 * ------------------------------------------------------------------ */

function writeEnvSnapshot (envFile) {
  try {
    const snap = {}
    for (const key of ENV_SNAPSHOT_KEYS) {
      const v = process.env[key]
      if (v) snap[key] = String(v)
    }
    fs.writeFileSync(envFile, JSON.stringify(snap), 'utf8')
    return true
  } catch { return false }
}

function applyEnvSnapshot (envFile) {
  if (!envFile) return
  try {
    const snap = JSON.parse(fs.readFileSync(envFile, 'utf8'))
    for (const [key, value] of Object.entries(snap)) {
      if ((typeof value === 'string' || typeof value === 'number') && value && !process.env[key]) {
        process.env[key] = String(value)
      }
    }
  } catch { /* 快照读不到不影响运行 */ }
}

function spawnOutsideJob ({ exe, args, cwd }) {
  if (process.platform !== 'win32') return false
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const quote = (s) => `'${String(s).replace(/'/g, "''")}'`
    const cmdLine = [exe, ...args].map((a) => (/[\s"]/.test(a) ? `"${String(a).replace(/"/g, '\\"')}"` : a)).join(' ')
    const script = [
      `$ErrorActionPreference='Stop'`,
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quote(cmdLine)}; CurrentDirectory = ${quote(cwd)} }`,
      `Write-Output ("PID=" + $r.ProcessId + " RV=" + $r.ReturnValue)`,
    ].join('\n')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout: 8000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = /PID=(\d+)\s+RV=0/.exec(out || '')
    return Boolean(m && Number(m[1]) > 0)
  } catch { return false }
}

/* ------------------------------------------------------------------ *
 * CDP
 * ------------------------------------------------------------------ */

class Cdp {
  constructor (url) {
    this.url = url
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.listeners = []
  }
  open () {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url)
      const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 4000)
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) }, { once: true })
      this.ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: ok, reject: bad, timer: t } = this.pending.get(msg.id)
          clearTimeout(t)
          this.pending.delete(msg.id)
          if (msg.error) bad(new Error(msg.error.message || 'CDP 错误'))
          else ok(msg.result)
          return
        }
        if (msg.method) for (const fn of this.listeners) { try { fn(msg) } catch { /* noop */ } }
      })
      this.ws.addEventListener('close', () => {
        this.closed = true
        for (const { reject: bad, timer: t } of this.pending.values()) { clearTimeout(t); bad(new Error('CDP 连接已断开')) }
        this.pending.clear()
      })
    })
  }
  send (method, params = {}) {
    if (this.closed || !this.ws) return Promise.reject(new Error('CDP 未连接'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 调用超时：${method}`)) }, 8000)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  onEvent (fn) { this.listeners.push(fn) }
  close () { try { this.ws && this.ws.close() } catch { /* noop */ } this.closed = true }
}

async function cdpPages (cdpPort) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2500) })
  if (!res.ok) throw new Error(`CDP 端口 ${cdpPort} 返回 HTTP ${res.status}`)
  const pages = await res.json()
  return Array.isArray(pages) ? pages.filter((p) => p.type === 'page' && p.webSocketDebuggerUrl) : []
}

async function evaluate (cdp, expression, { awaitPromise = true } = {}) {
  const out = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true, allowUnsafeEvalBlockedByCSP: true,
  })
  if (out && out.exceptionDetails) throw new Error(out.exceptionDetails.text || '渲染层抛错')
  return out && out.result ? out.result.value : undefined
}

/** 恢复页（restoreSession）最先，其次 index.html；设置页等排最后。 */
function pickChatTargets (pages) {
  const rank = (url) => (/restoreSession=true/.test(url) ? 0 : 1) + (/index\.html/.test(url) ? 0 : 2)
  return [...pages].sort((a, b) => rank(a.url) - rank(b.url))
}

async function findChatPage (cdpPort) {
  const candidates = pickChatTargets(await cdpPages(cdpPort))
  for (const page of candidates) {
    const cdp = new Cdp(page.webSocketDebuggerUrl)
    try {
      await cdp.open()
      if (await evaluate(cdp, `!!document.querySelector('.chat-composer-input-surface')`)) return { page, cdp }
      cdp.close()
    } catch { cdp.close() }
  }
  if (!candidates.length) throw new Error('没有可注入的页面')
  const page = candidates[0]
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.open()
  return { page, cdp }
}

function rendererSource (port) {
  return fs.readFileSync(RENDERER_FILE, 'utf8').replaceAll('__MEOW_BADGE_PORT__', String(port))
}

async function ensureUi (cdp, port) {
  const version = await evaluate(cdp, `(window.__zcbMeowMemory && window.__zcbMeowMemory.version) || 0`)
  if (version !== RENDERER_VERSION) {
    await evaluate(cdp, `${rendererSource(port)}\n//# sourceURL=zcb-meow-memory.js`, { awaitPromise: false })
  }
  const mounted = await evaluate(cdp, `!!(window.__zcbMeowMemory && window.__zcbMeowMemory.isMounted && window.__zcbMeowMemory.isMounted())`)
  if (!mounted) await evaluate(cdp, `window.__zcbMeowMemory && window.__zcbMeowMemory.position()`)
  return !!(await evaluate(cdp, `!!window.__zcbMeowMemory`))
}

/* ------------------------------------------------------------------ *
 * 记忆库 API
 * ------------------------------------------------------------------ */

const SNIFF = /\.memo\.md$/

function snapshotPath (projectDir, name) {
  const clean = path.basename(String(name || ''))
  if (!clean || !SNIFF.test(clean)) return null
  const file = path.join(memoryDir(projectDir), 'handoffs', clean)
  return fs.existsSync(file) ? file : null
}

function readSnapshot (projectDir, name) {
  const file = snapshotPath(projectDir, name)
  if (!file) return null
  return { name: path.basename(file), content: readText(file) || '' }
}

function saveSnapshot (projectDir, name, content) {
  const file = snapshotPath(projectDir, name)
  if (!file) throw new Error(`快照不存在：${name}`)
  if (typeof content !== 'string' || !content.trim()) throw new Error('内容不能为空')
  if (!/^---\r?\n[\s\S]*?\r?\n---/.test(content)) throw new Error('内容缺少 frontmatter（必须以 --- 开头）')
  writeTextAtomic(file, content.replace(/\r\n/g, '\n'))
  syncIndex(projectDir)
  return { name: path.basename(file) }
}

function layerPath (projectDir, name) {
  const clean = path.basename(String(name || ''))
  if (!/^(INDEX|project|facts|decisions|lessons)\.md$/.test(clean)) return null
  return path.join(memoryDir(projectDir), clean)
}

function listLayers (projectDir) {
  return ['INDEX.md', 'project.md', 'facts.md', 'decisions.md', 'lessons.md'].map((name) => {
    const file = layerPath(projectDir, name)
    const exists = !!file && fs.existsSync(file)
    return { name, exists, bytes: exists ? fs.statSync(file).size : 0 }
  })
}

function snapshotDetail (projectDir, name) {
  const snap = readSnapshot(projectDir, name)
  if (!snap) return null
  const meta = listSnapshots(projectDir).find((s) => s.name === snap.name) || {}
  return { ...snap, ...meta }
}

/* ------------------------------------------------------------------ *
 * HTTP 服务
 * ------------------------------------------------------------------ */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

function readBody (req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

async function daemonHealth (port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1200) })
    return res.ok ? await res.json() : null
  } catch { return null }
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.cmd === 'ensure') return ensure(args)
  if (args.cmd === 'status') return statusCmd(args)
  if (args.cmd === 'finalize') return finalizeCmd(args)
  if (args.cmd === 'serve') return serve(args)
  if (args.cmd === 'stop') return stopCmd(args)
  process.stderr.write(`未知命令：${args.cmd}\n`)
  process.exitCode = 2
}

async function ensure (args) {
  const health = await daemonHealth(args.httpPort)
  if (health && health.service === 'meow-memory-badge' && health.version === DAEMON_VERSION) {
    if (args.json) process.stdout.write(JSON.stringify({ ok: true, alreadyRunning: true }) + '\n')
    return
  }
  // 旧版本还在跑：先让它退出再拉起新版本。否则新进程 bind 同一端口会
  // EADDRINUSE，而 listen 分支只对「同版本」静默接管——升级就永远不生效。
  if (health) {
    try { await fetch(`http://127.0.0.1:${args.httpPort}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1500) }) } catch { /* 已经不在 */ }
    for (let i = 0; i < 20; i++) {
      await sleep(100)
      if (!(await daemonHealth(args.httpPort))) break
    }
  }
  const envFile = path.join(stateDir(), 'badge-env.json')
  writeEnvSnapshot(envFile)
  const argv = [process.execPath, fileURLToPath(import.meta.url), 'serve',
    '--port', String(args.httpPort), '--cdp-port', String(args.cdpPort),
    '--interval', String(args.intervalMs), '--idle-ms', String(args.idleMs),
    '--env-file', envFile]
  const ok = spawnOutsideJob({ exe: process.execPath, args: argv.slice(1), cwd: HERE })
  if (!ok) {
    // 出作业启动失败（非 Windows 或 WMI 不可用）：退回普通后台进程，至少本次会话内可用。
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, argv.slice(1), { cwd: HERE, detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
  }
  if (args.json) process.stdout.write(JSON.stringify({ ok: true, started: true, outsideJob: ok }) + '\n')
}

async function statusCmd (args) {
  const health = await daemonHealth(args.httpPort)
  process.stdout.write(JSON.stringify({
    ok: !!health, daemon: health, expectedVersion: DAEMON_VERSION,
  }, null, 2) + '\n')
}

async function stopCmd (args) {
  try {
    await fetch(`http://127.0.0.1:${args.httpPort}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1500) })
  } catch { /* 已经不在运行 */ }
}

/** 手动归档：胶囊按钮 / 命令共用。默认取 ZCODE_PROJECT_DIR + 最近活动会话。 */
async function finalizeCmd (args) {
  const projectDir = projectDirOf(process.env.ZCODE_PROJECT_DIR)
  let sessionId = process.env.ZCODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || ''
  if (!sessionId) {
    const health = await daemonHealth(args.httpPort)
    sessionId = (health && health.lastSessionId) || ''
  }
  const result = await finalizeSession({ projectDir, sessionId, reason: 'manual' })
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

async function serve (args) {
  applyEnvSnapshot(args.envFile)
  // 守护进程常驻、跨会话跨工作区；当前工作区由 SessionStart 钩子通过 /workspace 上报，
  // 这里只用一个可变的基准值兜底（不写死成脚本目录）。
  let projectDir = process.env.ZCODE_PROJECT_DIR ? projectDirOf(process.env.ZCODE_PROJECT_DIR) : ''
  let cdp = null
  let shuttingDown = false
  let forceNext = false
  let lastSessionId = ''
  let lastSweep = 0
  let sweepBusy = false

  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
      // 胶囊/Hook 的请求随时可能中止（钩子只等 1.5s）：往已销毁的 socket 写会抛
      // ERR_STREAM_*，async handler 里抛出就成了 unhandled rejection → 进程静默消失。
      if (res.writableEnded || res.destroyed) return
      try {
        res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(body))
      } catch { /* 客户端已断开 */ }
    }
    // 响应流自身的 error（EPIPE/ECONNRESET）没有监听也会崩进程。
    res.on('error', () => { /* 忽略：客户端断开是常态 */ })
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return }
    const url = new URL(req.url, `http://127.0.0.1:${args.httpPort}`)
    try {
      if (url.pathname === '/health') {
        return reply(200, {
          ok: true, service: 'meow-memory-badge', version: DAEMON_VERSION,
          projectDir, cdp: !!(cdp && !cdp.closed), lastSessionId, uptime: process.uptime(),
        })
      }
      if (url.pathname === '/shutdown' && req.method === 'POST') {
        reply(200, { ok: true, stopping: true })
        badgeLog({ event: 'daemon-exit', reason: 'http-shutdown', uptime: Math.round(process.uptime()) })
        shuttingDown = true
        try { cdp && cdp.close() } catch { /* noop */ }
        server.close(() => process.exit(0))
        setTimeout(() => process.exit(0), 800).unref()
        return
      }
      if (url.pathname === '/state') {
        if (!projectDir) {
          // 还没收到 SessionStart 上报（例如用户先打开了胶囊）：给空状态，别去读脚本目录。
          return reply(200, {
            ok: true, projectDir: '', pending: true,
            digest: { projectDir: '', workspace: '', exists: false, tasks: [], next: [], snapshots: [], counts: { snapshots: 0, active: 0, auto: 0, archived: 0 }, layers: [] },
            layers: [],
          })
        }
        return reply(200, { ok: true, projectDir, digest: digest(projectDir), layers: listLayers(projectDir) })
      }
      if (url.pathname === '/snapshots') {
        if (!projectDir) return reply(200, { ok: true, snapshots: [], archived: 0 })
        const snaps = listSnapshots(projectDir)
        const archived = (() => {
          try { return fs.readdirSync(archiveDir(projectDir)).filter((n) => SNIFF.test(n)).length } catch { return 0 }
        })()
        return reply(200, { ok: true, snapshots: snaps, archived })
      }
      if (url.pathname === '/snapshot' && req.method === 'GET') {
        const detail = snapshotDetail(projectDir, url.searchParams.get('name'))
        return detail ? reply(200, { ok: true, snapshot: detail }) : reply(404, { ok: false, error: '快照不存在' })
      }
      if (url.pathname === '/snapshot' && req.method === 'POST') {
        const body = await readBody(req)
        const out = saveSnapshot(projectDir, body.name, body.content)
        return reply(200, { ok: true, ...out })
      }
      if (url.pathname === '/layer' && req.method === 'GET') {
        const file = layerPath(projectDir, url.searchParams.get('name'))
        if (!file || !fs.existsSync(file)) return reply(404, { ok: false, error: '分层文件不存在' })
        return reply(200, { ok: true, name: path.basename(file), content: readText(file) || '' })
      }
      if (url.pathname === '/layer' && req.method === 'POST') {
        const body = await readBody(req)
        const file = layerPath(projectDir, body.name)
        if (!file) return reply(400, { ok: false, error: '不允许的分层文件名' })
        if (typeof body.content !== 'string' || !body.content.trim()) return reply(400, { ok: false, error: '内容不能为空' })
        writeTextAtomic(file, body.content.replace(/\r\n/g, '\n'))
        return reply(200, { ok: true, name: path.basename(file) })
      }
      if (url.pathname === '/archive' && req.method === 'POST') {
        const body = await readBody(req)
        const file = snapshotPath(projectDir, body.name)
        if (!file) return reply(404, { ok: false, error: '快照不存在' })
        const target = path.join(archiveDir(projectDir), path.basename(file))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        const text = readText(file) || ''
        writeTextAtomic(target, updateFrontmatter(text, { status: 'archived', updated: stamp() }))
        try { fs.unlinkSync(file) } catch { /* 目标已写入，源删不掉时下次再试 */ }
        syncIndex(projectDir)
        return reply(200, { ok: true, archived: path.basename(target) })
      }
      if (url.pathname === '/finalize' && req.method === 'POST') {
        const body = await readBody(req)
        const sessionId = String(body.sessionId || lastSessionId || process.env.ZCODE_SESSION_ID || '')
        const out = await finalizeSession({ projectDir, sessionId, reason: 'manual' })
        if (out.ok && body.commit === true) {
          out.committed = gitCommitMemory(projectDir, `chore(memory): 自动快照 ${out.summary}`)
        }
        // 成功 200；跳过（太短/已归档/已有精炼快照）用 200 + ok:false 表达“没做事但没错”，
        // 只有真正的失败才是 5xx。渲染层直接读 result.reason 展示原因。
        return reply(200, { ok: out.ok, result: out, reason: out.reason || '' })
      }
      if (url.pathname === '/session' && req.method === 'POST') {
        const body = await readBody(req)
        if (body.sessionId) lastSessionId = String(body.sessionId)
        return reply(200, { ok: true })
      }
      if (url.pathname === '/workspace' && req.method === 'POST') {
        // SessionStart 钩子每次开窗/切换工作区都会上报：胶囊据此读对应仓库的记忆库。
        const body = await readBody(req)
        if (body.projectDir) {
          const next = path.resolve(String(body.projectDir))
          if (next !== projectDir) {
            projectDir = next
            badgeLog({ event: 'workspace-switched', projectDir })
          }
        }
        if (body.sessionId) lastSessionId = String(body.sessionId)
        forceNext = true
        void loop(true)
        return reply(200, { ok: true, projectDir })
      }
      if (url.pathname === '/refresh' && req.method === 'POST') {
        forceNext = true
        void loop(true)
        return reply(200, { ok: true })
      }
      reply(404, { ok: false, error: 'not found' })
    } catch (e) {
      reply(500, { ok: false, error: String((e && e.message) || e) })
    }
  })

  const listen = await new Promise((resolve) => {
    server.once('error', (err) => resolve(err && err.code === 'EADDRINUSE' ? 'busy' : 'error'))
    server.listen(args.httpPort, '127.0.0.1', () => resolve('ok'))
  })
  if (listen === 'busy') {
    const health = await daemonHealth(args.httpPort)
    if (health && health.service === 'meow-memory-badge' && health.version === DAEMON_VERSION) process.exit(0)
    process.stderr.write(`端口 ${args.httpPort} 已被占用，且不是当前版本的记忆胶囊（可用 --port 换一个）\n`)
    process.exit(3)
  }
  if (listen === 'error') process.exit(4)
  // once('error') 已被启动流程消费；运行期再出 server error 时没有监听会直接崩。
  server.on('error', (err) => badgeLog({ event: 'server-error', error: String((err && err.message) || err) }))

  const shutdown = (reason = 'signal') => {
    if (shuttingDown) return
    shuttingDown = true
    badgeLog({ event: 'daemon-exit', reason, uptime: Math.round(process.uptime()) })
    try { cdp && cdp.close() } catch { /* noop */ }
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 800).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  // 兜底：任何漏网的异常都留下日志再退出。守护进程由 WMI 拉起、stderr 无人接收，
  // 没有这两行时进程崩掉是「完全静默」的——这次 19:0x 的消失就是这么来的。
  process.on('uncaughtException', (err) => {
    badgeLog({ event: 'daemon-crash', kind: 'uncaughtException', error: String((err && err.stack) || err).slice(0, 1200) })
    process.exitCode = 1
    shutdown('crash')
  })
  process.on('unhandledRejection', (reason) => {
    const err = reason && reason.stack ? reason : { stack: String(reason) }
    badgeLog({ event: 'daemon-crash', kind: 'unhandledRejection', error: String(err.stack).slice(0, 1200) })
    // 不立即退出：单次漏网拒绝不代表状态坏了，留日志继续服务；连续出现说明真有问题。
  })

  const connect = async () => {
    if (cdp && !cdp.closed) return cdp
    try { cdp && cdp.close() } catch { /* noop */ }
    cdp = null
    // 胶囊可以单独关闭；关掉后守护进程仍负责空闲归档。
    if (!toggle('SHOW_BADGE', true)) return null
    let found = null
    try { found = await findChatPage(args.cdpPort) } catch { found = null }
    if (!found) return null
    cdp = found.cdp
    cdp.ws.addEventListener('close', () => {
      cdp = null
      void loop(true)
    })
    cdp.onEvent((msg) => {
      if (msg.method === 'Runtime.executionContextsCleared') {
        // 页面导航把注入的 DOM 清了：立即重新注入，不等下一轮轮询。
        forceNext = true
        void loop(true)
      }
    })
    try { await cdp.send('Runtime.enable') } catch { /* 老版本没有也不影响 */ }
    return cdp
  }

  let loopBusy = false
  let lastBeat = Date.now()
  async function loop (fast = false) {
    if (shuttingDown || loopBusy) return
    loopBusy = true
    try {
      // 心跳：每 10 分钟留一行，日志里出现「最后心跳」才能判断死亡时间窗。
      if (Date.now() - lastBeat > 10 * 60 * 1000) {
        lastBeat = Date.now()
        badgeLog({ event: 'daemon-alive', uptime: Math.round(process.uptime()), cdp: !!(cdp && !cdp.closed) })
      }
      const conn = await connect()
      if (conn) {
        const ok = await ensureUi(conn, args.httpPort)
        if (!ok) forceNext = true
        // 把当前会话 id 交给胶囊：手动归档时定位到正确会话。
        try {
          const sid = await evaluate(conn, `(() => { try { return (window.__zcbSessionId || (window.localStorage.getItem('zcode.sessionId') || '')) } catch { return '' } })()`)
          if (sid && typeof sid === 'string') lastSessionId = sid
        } catch { /* 取不到就用上一次的 */ }
      }
      // 空闲扫描：会话结束后落快照（每 interval 一次）。
      if (!sweepBusy && toggle('AUTO_HANDOFF', true) && Date.now() - lastSweep > args.intervalMs) {
        sweepBusy = true
        lastSweep = Date.now()
        try {
          const results = await sweepIdleSessions({ idleMs: args.idleMs })
          for (const r of results) if (r.ok) badgeLog({ event: 'auto-handoff', sessionId: r.sessionId, name: r.name, turns: r.turns })
        } catch (e) {
          badgeLog({ event: 'sweep-failed', error: String((e && e.message) || e) })
        } finally { sweepBusy = false }
      }
    } catch (e) {
      badgeLog({ event: 'loop-failed', error: String((e && e.message) || e) })
    } finally {
      loopBusy = false
      forceNext = false
      if (!shuttingDown) setTimeout(() => void loop(), fast ? FAST_RETRY_MS : args.intervalMs).unref()
    }
  }
  void loop()
  badgeLog({ event: 'daemon-started', version: DAEMON_VERSION, projectDir, port: args.httpPort })
}

main().catch((err) => {
  badgeLog({ event: 'daemon-crash', error: String((err && err.stack) || err) })
  process.stderr.write(String((err && err.stack) || err) + '\n')
  process.exitCode = 1
})
