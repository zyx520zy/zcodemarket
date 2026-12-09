#!/usr/bin/env node
// 阿里云余额悬浮窗：把 badge-renderer.js 通过 CDP 注入 ZCode 渲染进程，并作为单实例守护进程
// 定时刷新（默认 60s 检查一次；底层仍走 aliyun-balance 的 5 分钟缓存，--refresh 才真正调 API）。
// 只读，不修改 ZCode 安装文件。
//
// 守护进程由 SessionStart 钩子（badge ensure）经 WMI 在 ZCode 的作业之外拉起（Windows：
// 会话钩子进程在 KILL_ON_JOB_CLOSE 作业里，普通 spawn 的「后台」进程会随 ZCode 退出一起被杀）。
// 出作业后守护进程常驻：CDP 断开时以 3s 快节奏重连，ZCode 重新打开后几秒内自动重新注入，
// 不等下一次会话/生成事件。
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadConfig, overviewAccounts, quickAddAccount, stateDir } from './aliyun-balance.mjs'
import { buildReport } from './report.mjs'
import { centsToMoney, spendableCents } from './normalize.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SELF = fileURLToPath(import.meta.url)
const RENDERER_FILE = path.join(HERE, 'badge-renderer.js')
const RENDERER_VERSION = 4
/** 守护进程协议版本：ensure 发现健康检查的版本不一致时替换旧进程。 */
const BADGE_DAEMON_VERSION = '0.3.4'
const DEFAULT_HTTP_PORT = 57321
const DEFAULT_CDP_PORT = 9222
const DEFAULT_INTERVAL_MS = 60000
/** 连不上 CDP 时的重连节奏：ZCode 一打开就注入，而不是等下一轮 60s 轮询。 */
const FAST_RETRY_MS = 3000
const REFRESH_EVENT = '[zcb-aliyun-badge:refresh]'
/** WMI 出作业启动时带进新进程的环境变量白名单（WMI 新进程拿不到钩子里注入的变量）。 */
const ENV_SNAPSHOT_KEYS = ['ZCODE_HOME', 'ZCODE_PLUGIN_DATA', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATH', 'SystemRoot']

function badgeLog (obj) {
  try {
    const file = path.join(stateDir(), 'aliyun-balance.badge.log')
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
    lines.push(JSON.stringify({ ts: Date.now(), ...obj }))
    fs.writeFileSync(file, lines.slice(-300).join('\n') + '\n', 'utf8')
  } catch { /* 日志失败不影响悬浮窗 */ }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback)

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
    intervalMs: Math.max(15000, num(opt('interval'), DEFAULT_INTERVAL_MS)),
    envFile: String(opt('env-file', '') || ''),
    json: flag('json'),
    quiet: flag('quiet'),
  }
}

// ---------- 窗口打开即注入：出作业常驻 + 快节奏重连 ----------

/** 把出作业的新进程需要的环境变量快照交给 hook 写的 JSON（--env-file），由守护进程启动时补上。 */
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

/** 启动时读回快照：只补本进程缺失的变量，不覆盖真实环境。 */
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

/**
 * 经 WMI `Win32_Process.Create` 把守护进程提到 ZCode 会话作业之外（Windows）。
 * 由 WmiPrvSE 创建的新进程不随 ZCode 退出被杀；WMI 只传命令行+工作目录，环境是
 * 用户注册表环境 —— 需要传递的变量走 --env-file 快照。返回是否创建成功（PID 非 0）。
 */
function spawnOutsideJob ({ exe, args, cwd }) {
  if (process.platform !== 'win32') return false
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (!fs.existsSync(ps)) return false
    // 命令行整体包双引号；内嵌双引号转义（与子进程 spawn 一致，两端有引号才归 CreateProcess）。
    const cmdLine = [exe, ...args].map((a) => '"' + String(a).replace(/"/g, '\\"') + '"').join(' ')
    // PowerShell 单引号字符串里唯一的转义就是把 ' 写成 ''；反斜杠无需处理。
    const script =
      "$ErrorActionPreference = 'Stop'\n" +
      "$ProgressPreference = 'SilentlyContinue'\n" +
      "$su = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }\n" +
      "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '" +
      cmdLine.replace(/'/g, "''") + "'; CurrentDirectory = '" + String(cwd).replace(/'/g, "''") +
      "'; ProcessStartupInformation = $su }\n" +
      "'PID=' + $r.ProcessId + ' RV=' + $r.ReturnValue\n"
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    // 超时给足 3s：钩子的 timeoutMs 只有 4s，WMI 冷启动约 0.4s。
    const out = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      timeout: 3000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })
    const m = /PID=(\d+)\s+RV=0/.exec(out || '')
    return Boolean(m && Number(m[1]) > 0)
  } catch { return false }
}

// ---------- CDP ----------

class Cdp {
  constructor (url) {
    this.url = url
    this.id = 0
    this.pending = new Map()
    this.ws = null
    this.closed = true
    this.listeners = new Set()
  }

  async open () {
    this.ws = new WebSocket(this.url)
    this.ws.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id)
        clearTimeout(timer)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
        return
      }
      for (const fn of this.listeners) {
        try { fn(msg) } catch { /* 监听器自己兜底 */ }
      }
    })
    this.ws.addEventListener('close', () => {
      this.closed = true
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new Error('CDP 连接已断开'))
      }
      this.pending.clear()
    })
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 4000)
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')) }, { once: true })
    })
    this.closed = false
  }

  send (method, params = {}, timeoutMs = 10000) {
    if (this.closed) return Promise.reject(new Error('CDP 未连接'))
    return new Promise((resolve, reject) => {
      const id = ++this.id
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 调用超时：${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  onEvent (fn) { this.listeners.add(fn) }

  close () {
    try { this.ws && this.ws.close() } catch { /* noop */ }
    this.closed = true
  }
}

async function cdpPages (cdpPort) {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json`, { signal: AbortSignal.timeout(2500) })
  if (!res.ok) throw new Error(`CDP 端口 ${cdpPort} 返回 HTTP ${res.status}`)
  return (await res.json()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
}

async function evaluate (cdp, expression, { awaitPromise = true } = {}) {
  const out = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
    userGesture: false,
  })
  if (out && out.exceptionDetails) {
    const d = out.exceptionDetails
    throw new Error((d.exception && d.exception.description) || d.text || '页面脚本执行失败')
  }
  return out && out.result ? out.result.value : undefined
}

/** 聊天页候选排序：restoreSession 的恢复页最先，其次是 index.html；设置页等排最后。 */
export function rankChatPage (t) {
  const url = String((t && t.url) || '')
  return (/restoreSession=true/.test(url) ? 0 : 1) + (/index\.html/.test(url) ? 0 : 2)
}

/** 从 /json 页面列表挑出 CDP 页面并按聊天页优先排序（纯函数，供自测）。 */
export function pickChatTargets (pages) {
  return (pages || [])
    .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
    .sort((a, b) => rankChatPage(a) - rankChatPage(b))
}

/**
 * 找到聊天窗口：优先带 composer 的页面（会话已挂载的正常情况）；全部没有时退而注入
 * 排序最靠前的聊天页 —— 恢复期聊天页在第一条消息发出前还没有 composer，若不注入，
 * 悬浮窗要等「发起对话」后才出现。渲染脚本自带 1.2s 定位轮询，composer 出现后自动
 * 对齐默认位置。
 */
async function findChatPage (cdpPort, { createConnection = true } = {}) {
  const candidates = pickChatTargets(await cdpPages(cdpPort))
  for (const page of candidates) {
    const cdp = new Cdp(page.webSocketDebuggerUrl)
    try {
      await cdp.open()
      const hasComposer = await evaluate(cdp, `!!document.querySelector('.chat-composer-input-surface')`)
      if (hasComposer) {
        if (!createConnection) { cdp.close(); return page }
        return { page, cdp }
      }
      cdp.close()
    } catch {
      cdp.close()
    }
  }
  if (!candidates.length) return null
  if (!createConnection) return candidates[0]
  const cdp = new Cdp(candidates[0].webSocketDebuggerUrl)
  try {
    await cdp.open()
    return { page: candidates[0], cdp }
  } catch {
    cdp.close()
    return null
  }
}

const rendererSource = () => fs.readFileSync(RENDERER_FILE, 'utf8')

async function ensureBadgeUi (cdp, httpPort = DEFAULT_HTTP_PORT) {
  const version = await evaluate(cdp, `(window.__zcbAliyunBadge && window.__zcbAliyunBadge.version) || 0`)
  if (version !== RENDERER_VERSION) {
    const source = rendererSource().replace('__ZCB_BADGE_PORT__', String(httpPort))
    await evaluate(cdp, `${source}\n//# sourceURL=zcb-aliyun-balance-badge.js`, { awaitPromise: false })
    badgeLog({ event: 'inject', from: version, to: RENDERER_VERSION })
  }
  const mounted = await evaluate(cdp, `!!(window.__zcbAliyunBadge && window.__zcbAliyunBadge.isMounted && window.__zcbAliyunBadge.isMounted())`)
  if (!mounted) {
    await evaluate(cdp, `window.__zcbAliyunBadge && window.__zcbAliyunBadge.position()`)
  }
  return !!(await evaluate(cdp, `!!window.__zcbAliyunBadge`))
}

async function pushBadge (cdp, payload) {
  return evaluate(cdp, `window.__zcbAliyunBadge.update(${JSON.stringify(payload)})`, { awaitPromise: false })
}

async function failBadge (cdp, message) {
  return evaluate(cdp, `window.__zcbAliyunBadge.fail(${JSON.stringify(String(message))})`, { awaitPromise: false })
}

// ---------- 数据 ----------

/** 把 overview 报表压成悬浮窗要的小结构；金额字符串全程按分累加，不引入浮点误差。 */
export function toBadgePayload (report) {
  const accounts = (report.accounts || []).map((r) => {
    const c = spendableCents(r)
    const err = (r.errors || [])[0]
    return {
      alias: r.alias,
      ok: c !== null,
      currency: r.currency || 'CNY',
      total: c === null ? null : centsToMoney(c),
      coupon: r.coupons ? r.coupons.availableBalance : null,
      cash: r.balance ? r.balance.available : null,
      stale: !!r.stale,
      error: c === null ? (err ? `${err.message}（${err.code || 'NoData'}）` : '无数据') : '',
      updatedAt: r.generatedAt || null,
    }
  })
  return {
    total: report.total === undefined ? null : report.total,
    currency: report.currency || 'CNY',
    stale: !!report.stale,
    missing: report.missing || [],
    generatedAt: report.generatedAt || Date.now(),
    accounts,
  }
}

// overviewAccounts 返回的就是 buildReport 的结果；单独包一层是为了兼容未来返回裸 rows 的版本。
function normalizeReport (value) {
  if (value && Array.isArray(value.accounts) && Array.isArray(value.missing)) return value
  return buildReport(Array.isArray(value) ? value : [])
}

async function snapshotSafe (opts) {
  const cfg = loadConfig()
  // Only saved accounts belong in the badge: parseAccounts always synthesizes
  // a `default` entry, and an unsaved one would otherwise resurface its stale
  // cache after the default credentials are removed or renamed.
  const accounts = cfg.accounts.filter((a) => a.saved)
  const value = await overviewAccounts(accounts, { force: !!opts.force, cfg })
  return toBadgePayload(normalizeReport(value))
}

// ---------- 控制服务 ----------

function httpGetJson (port, pathName, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }) } catch { resolve({ status: res.statusCode, json: null }) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}

async function daemonHealth (port) {
  try {
    const { status, json } = await httpGetJson(port, '/health')
    return status === 200 && json && json.ok ? json : null
  } catch { return null }
}

function spawnDaemon ({ httpPort, cdpPort, intervalMs, envFile }) {
  const args = [SELF, 'daemon', '--port', String(httpPort), '--cdp-port', String(cdpPort), '--interval', String(intervalMs)]
  if (envFile) args.push('--env-file', envFile)
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, ZCODE_ALIYUN_BADGE_DAEMON: '1' },
  })
  child.unref()
  return child
}

async function startDaemon ({ httpPort, cdpPort, intervalMs, quiet }) {
  const running = await daemonHealth(httpPort)
  if (running) return { started: false, health: running }
  spawnDaemon({ httpPort, cdpPort, intervalMs })
  for (let i = 0; i < 20; i++) {
    await sleep(250)
    const health = await daemonHealth(httpPort)
    if (health) return { started: true, health }
  }
  if (!quiet) throw new Error('悬浮窗进程启动超时：检查 node 是否可用、端口 ' + httpPort + ' 是否被占用')
  return { started: false, health: null }
}

async function stopDaemon (port) {
  const health = await daemonHealth(port)
  if (!health) return false
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/shutdown', method: 'POST', timeout: 1500 }, (res) => {
      res.resume(); res.on('end', resolve)
    })
    req.on('timeout', () => { req.destroy(); resolve() })
    req.on('error', resolve)
    req.end()
  })
  for (let i = 0; i < 12; i++) {
    await sleep(150)
    if (!(await daemonHealth(port))) return true
  }
  return true
}

// ---------- 守护进程 ----------

async function runDaemon ({ httpPort, cdpPort, intervalMs, envFile }) {
  applyEnvSnapshot(envFile) // 出作业启动时补回 ZCODE_HOME 等环境，必须先于 stateDir() 的第一次调用
  const startedAt = Date.now()
  let latest = null
  let cdp = null
  let lastError = ''
  let lastOkAt = 0
  let loopBusy = false
  let forceNext = false
  let shuttingDown = false

  const server = http.createServer(async (req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }
    const reply = (code, body) => {
      res.writeHead(code, cors)
      res.end(JSON.stringify(body))
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
    let body = ''
    if (req.method === 'POST') {
      try {
        for await (const chunk of req) body += chunk
      } catch { /* 空请求体按 {} 处理 */ }
    }
    let payload = {}
    try { payload = body ? JSON.parse(body) : {} } catch { payload = {} }
    if (url.pathname === '/health') {
      return reply(200, { ok: true, version: BADGE_DAEMON_VERSION, pid: process.pid, since: startedAt, cdp: !!cdp, injected: !!(cdp && latest), lastOkAt, lastError })
    }
    if (url.pathname === '/balance') {
      if (!latest) return reply(503, { ok: false, error: lastError || '还没有数据' })
      return reply(200, { ok: true, data: latest })
    }
    if (url.pathname === '/refresh') {
      forceNext = true
      void loop(true)
      return reply(202, { ok: true, refreshing: true })
    }
    // 悬浮窗快捷添加：先验连通性再保存；请求体里的 AK/SK 只在内存里，绝不写日志或响应。
    if (url.pathname === '/add-account' && req.method === 'POST') {
      try {
        const result = await quickAddAccount({
          alias: payload.alias, ak: payload.ak, sk: payload.sk, endpoint: payload.endpoint,
        })
        if (!result.ok) return reply(400, { ok: false, code: result.code, error: result.message })
        badgeLog({ event: 'account-added', alias: result.alias, endpoint: result.endpoint })
        forceNext = true
        void loop(true)
        return reply(200, { ok: true, alias: result.alias, endpoint: result.endpoint, balance: result.balance })
      } catch (err) {
        return reply(400, { ok: false, code: 'InternalError', error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/shutdown' && req.method === 'POST') {
      reply(200, { ok: true, stopping: true })
      shuttingDown = true
      try { cdp && cdp.close() } catch { /* noop */ }
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 800).unref()
      return
    }
    reply(404, { ok: false, error: 'not found' })
  })

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE') resolve('busy')
      else reject(err)
    })
    server.listen(httpPort, '127.0.0.1', () => resolve('ok'))
  }).then(async (state) => {
    if (state === 'busy') {
      // 已有实例：确认是健康的本插件进程就安静退出，否则报端口冲突。
      const health = await daemonHealth(httpPort)
      badgeLog({ event: 'daemon-busy', health: !!health })
      if (health) process.exit(0)
      process.stderr.write(`端口 ${httpPort} 已被占用，且不是 aliyun-balance badge（可用 --port 换一个）\n`)
      process.exit(3)
    }
  })

  const shutdown = () => { if (!shuttingDown) { shuttingDown = true; try { cdp && cdp.close() } catch { /* noop */ } server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 800).unref() } }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  process.on('exit', () => badgeLog({ event: 'daemon-exit', pid: process.pid }))

  badgeLog({ event: 'daemon-start', pid: process.pid, httpPort, cdpPort, intervalMs })

  const connect = async () => {
    if (cdp && !cdp.closed) return cdp
    try { cdp && cdp.close() } catch { /* noop */ }
    cdp = null
    const found = await findChatPage(cdpPort)
    if (!found) return null
    cdp = found.cdp
    // 点击悬浮窗刷新 → 渲染进程 console.debug → 这里收到事件后强制刷新。
    cdp.onEvent((msg) => {
      if (msg.method === 'Runtime.executionContextsCleared') {
        // 页面导航把注入的 DOM 清了（恢复页 → 会话页等）：立即重新注入，不等下一轮轮询。
        forceNext = true
        void loop(true)
        return
      }
      if (msg.method !== 'Runtime.consoleAPICalled') return
      const values = (msg.params && msg.params.args || []).map((a) => a && (a.value ?? a.description)).filter((v) => typeof v === 'string')
      if (values.some((v) => v.includes(REFRESH_EVENT))) {
        forceNext = true
        void loop(true)
      }
    })
    cdp.ws.addEventListener('close', () => {
      cdp = null
      void loop(true) // 页面/进程消失立即重连，ZCode 重开时不用等下一轮轮询
    })
    try { await cdp.send('Runtime.enable') } catch { /* 老版本没有也不影响 */ }
    badgeLog({ event: 'cdp-connected', target: found.page.id, title: found.page.title })
    return cdp
  }

  const loop = async (force = false) => {
    if (loopBusy || shuttingDown) return
    loopBusy = true
    try {
      const conn = await connect()
      if (!conn) {
        lastError = `连不上 ZCode 的调试端口 127.0.0.1:${cdpPort}（需要以 --remote-debugging-port=${cdpPort} 启动 ZCode）`
        return
      }
      const payload = await snapshotSafe({ force: force || forceNext })
      forceNext = false
      latest = payload
      lastOkAt = Date.now()
      lastError = ''
      try {
        await ensureBadgeUi(conn, httpPort)
        await pushBadge(conn, payload)
      } catch (err) {
        setError(err)
      }
    } catch (err) {
      setError(err)
    } finally {
      loopBusy = false
    }
  }

  function setError (err) {
    lastError = String((err && err.message) || err)
    badgeLog({ event: 'loop-error', error: lastError })
    ;(async () => {
      try {
        const conn = cdp && !cdp.closed ? cdp : await connect()
        if (conn) await failBadge(conn, lastError)
      } catch { /* 页面也不可用时只留日志 */ }
    })()
  }

  // 先出一版数据，再进入定时循环：CDP 在线时按常规节奏轮询，
  // 断开后自动换 3s 快节奏，ZCode 重新打开（调试端口恢复）后几秒内重新注入。
  await loop(true)
  let nextTimer = null
  const schedule = () => {
    const delay = (cdp && !cdp.closed) ? intervalMs : FAST_RETRY_MS
    nextTimer = setTimeout(() => { void loop(false); schedule() }, delay)
    nextTimer.unref && nextTimer.unref()
  }
  schedule()
}

// ---------- 终端命令 ----------

function usage () {
  return `用法：node badge.mjs <命令> [选项]

命令：
  start                 启动悬浮窗守护进程（已在跑则复用）
  ensure                钩子用：没在跑就在 ZCode 作业之外拉起（常驻，开窗即注入），立即返回
  stop                  停止守护进程
  status                查看守护进程与最近一次余额
  inject                只注入一次并刷新（不常驻），用于验证位置
  help                  显示本帮助

选项：
  --port <端口>         控制服务端口，默认 ${DEFAULT_HTTP_PORT}
  --cdp-port <端口>     ZCode 调试端口，默认 ${DEFAULT_CDP_PORT}
  --interval <毫秒>     刷新检查间隔，默认 ${DEFAULT_INTERVAL_MS}（底层仍有 5 分钟缓存）
  --json                status 输出结构化 JSON

环境变量：ZCODE_ALIYUN_BALANCE_BADGE=0 可关闭悬浮窗自动启动；ZCODE_BADGE_CDP_PORT 改调试端口。`
}

async function cmdStart (args, out) {
  const { started, health } = await startDaemon(args)
  const data = health && health.lastOkAt ? await httpGetJson(args.httpPort, '/balance').catch(() => null) : null
  const payload = data && data.json && data.json.data
  if (args.json) { out(JSON.stringify({ started, health, balance: payload }, null, 2)); return 0 }
  out(started ? '悬浮窗已启动（后台运行）' : '悬浮窗已在运行')
  if (!health || !health.cdp) out(`提示：暂未连上 ZCode 调试端口 127.0.0.1:${args.cdpPort}，窗口会在连上后自动出现`)
  if (payload) out(`当前可用合计：${payload.total === null ? '币种不一致' : payload.total}（${payload.accounts.length} 个账号）`)
  return 0
}

function badgeEnabled () {
  // 开关优先级：插件 userConfig（ZCode 以环境变量注入）> 本插件环境变量 > ZCode 配置文件 > 默认开启。
  const envToggle = process.env.ZCODE_PLUGIN_ALIYUN_BALANCE_SHOW_BADGE ??
    process.env.ZCODE_PLUGIN_CONFIG_SHOW_BADGE ??
    process.env.ZCODE_ALIYUN_BALANCE_BADGE
  if (envToggle !== undefined) return !(envToggle === '0' || envToggle === 'false')
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir(), 'cli', 'config.json'), 'utf8').replace(/^\uFEFF/, ''))
    const opts = (raw && raw.plugins && raw.plugins.options) || {}
    const key = Object.keys(opts).find((k) => k.startsWith('zcode-aliyun-balance@'))
    if (key && opts[key] && opts[key].show_badge === false) return false
  } catch { /* 配置不存在或读取失败：按默认开启 */ }
  return true
}

async function cmdEnsure (args) {
  if (!badgeEnabled()) return 0
  try {
    const health = await daemonHealth(args.httpPort)
    if (health && health.version === BADGE_DAEMON_VERSION) return 0
    if (health) await stopDaemon(args.httpPort) // 旧版守护进程：先停再起，否则聊天栏还是旧控件
    // 出作业启动：守护进程常驻、ZCode 退出也不被杀，下次打开窗口立刻重新注入。
    // 钩子只负责拉起，不等健康检查结果，避免拖慢会话启动；WMI 不可用时退回作业内 spawn。
    const envFile = path.join(stateDir(), 'aliyun-badge-env.json')
    writeEnvSnapshot(envFile)
    const daemonArgs = ['daemon', '--port', String(args.httpPort), '--cdp-port', String(args.cdpPort), '--interval', String(args.intervalMs), '--env-file', envFile]
    const outside = spawnOutsideJob({ exe: process.execPath, args: [SELF, ...daemonArgs], cwd: HERE })
    badgeLog({ event: 'ensure-spawn', outsideJob: !!outside })
    if (!outside) spawnDaemon({ ...args, envFile })
  } catch { /* 钩子失败不能阻塞会话 */ }
  return 0
}

async function cmdStop (args, out) {
  const stopped = await stopDaemon(args.httpPort)
  out(stopped ? '悬浮窗已停止' : '悬浮窗没有在运行')
  return 0
}

async function cmdStatus (args, out) {
  const health = await daemonHealth(args.httpPort)
  let balance = null
  if (health) {
    const res = await httpGetJson(args.httpPort, '/balance').catch(() => null)
    balance = res && res.json && res.json.data
  }
  if (args.json) { out(JSON.stringify({ running: !!health, health, balance }, null, 2)); return 0 }
  if (!health) { out('悬浮窗未运行（用 node badge.mjs start 启动）'); return 0 }
  out(`悬浮窗运行中 · PID ${health.pid} · CDP ${health.cdp ? '已连接' : '未连接'} · 最近成功 ${health.lastOkAt ? new Date(health.lastOkAt).toLocaleString('zh-CN', { hour12: false }) : '—'}`)
  if (health.lastError) out(`最近错误：${health.lastError}`)
  if (balance) {
    out(`可用合计 ${balance.currency === 'CNY' ? '¥' : balance.currency + ' '}${balance.total === null ? '（币种不一致）' : balance.total}`)
    for (const a of balance.accounts) {
      out(`  - ${a.alias}：${a.ok ? (a.currency === 'CNY' ? '¥' : a.currency + ' ') + a.total : '读取失败（' + a.error + '）'}`)
    }
  }
  return 0
}

async function cmdInject (args, out) {
  const payload = await snapshotSafe({ force: false })
  const found = await findChatPage(args.cdpPort)
  if (!found) throw new Error(`找不到 ZCode 聊天窗口：确认 ZCode 正以 --remote-debugging-port=${args.cdpPort} 启动`)
  try {
    await ensureBadgeUi(found.cdp, args.httpPort)
    await pushBadge(found.cdp, payload)
  } finally {
    found.cdp.close()
  }
  if (args.json) { out(JSON.stringify(payload, null, 2)); return 0 }
  out(`已注入聊天栏悬浮窗：可用合计 ${payload.currency === 'CNY' ? '¥' : payload.currency + ' '}${payload.total === null ? '（币种不一致）' : payload.total}，${payload.accounts.length} 个账号`)
  return 0
}

export async function run (argv, { stdout = console.log, stderr = console.error } = {}) {
  const args = parseArgs(argv)
  try {
    switch (args.cmd) {
      case 'start': return await cmdStart(args, stdout)
      case 'ensure': return await cmdEnsure(args)
      case 'stop': return await cmdStop(args, stdout)
      case 'status': return await cmdStatus(args, stdout)
      case 'inject': return await cmdInject(args, stdout)
      case 'daemon': await runDaemon(args); return 0
      case 'help':
      case '--help':
      case '-h': stdout(usage()); return 0
      default: stderr(`未知命令：${args.cmd}\n${usage()}`); return 2
    }
  } catch (err) {
    stderr(String((err && err.message) || err))
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
  run(process.argv.slice(2)).then((code) => { if (code) process.exitCode = code })
    .catch((err) => { console.error(String((err && err.stack) || err)); process.exitCode = 1 })
}