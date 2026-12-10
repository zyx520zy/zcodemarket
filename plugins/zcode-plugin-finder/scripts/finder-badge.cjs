#!/usr/bin/env node
'use strict'
/**
 * ZCode 插件检索胶囊守护进程。
 *
 * 通过 CDP 把 finder-badge-renderer.js 注入 ZCode 渲染进程（聊天输入框上方
 * 的胶囊）。胶囊里搜索 GitHub 上的 ZCode 插件并一键安装 —— 安装由本进程
 * 完成：下载仓库 zipball、读取插件清单、写入 ZCode 的插件缓存/安装记录/
 * enabledPlugins，全程不执行仓库代码。
 *
 * 守护进程由 SessionStart 钩子（finder-badge ensure）经 WMI 在 ZCode 会话
 * 作业之外拉起（Windows：会话钩子进程在 KILL_ON_JOB_CLOSE 作业里，普通
 * spawn 的后台进程会随 ZCode 退出一起被杀）。出作业后常驻：CDP 断开时以
 * 3s 快节奏重连，ZCode 重新打开后几秒内自动重新注入。
 *
 * 只监听 127.0.0.1，只访问 github.com / api.github.com / codeload.github.com。
 */
const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn, execFileSync } = require('child_process')
const C = require('../lib/catalog.cjs')
const I = require('../lib/install.cjs')

const HERE = __dirname
const SELF = __filename
const RENDERER_FILE = path.join(HERE, 'finder-badge-renderer.js')
const RENDERER_VERSION = 3
const DAEMON_VERSION = '0.1.1'
const DEFAULT_HTTP_PORT = 57323
const DEFAULT_CDP_PORT = 9222
const DEFAULT_INTERVAL_MS = 30000
/** 连不上 CDP 时的重连节奏：ZCode 一打开就注入，而不是等下一轮轮询。 */
const FAST_RETRY_MS = 3000
const ENV_SNAPSHOT_KEYS = [
  'ZCODE_HOME', 'ZCODE_STORAGE_DIR', 'ZCODE_PLUGIN_DATA',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATH', 'SystemRoot',
  'GITHUB_TOKEN', 'GH_TOKEN',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
const text = (v, max = 300) => String(v == null ? '' : v).slice(0, max)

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
    cdpPort: num(opt('cdp-port'), num(process.env.ZCODE_FINDER_CDP_PORT, DEFAULT_CDP_PORT)),
    intervalMs: Math.max(5000, num(opt('interval'), DEFAULT_INTERVAL_MS)),
    envFile: String(opt('env-file', '') || ''),
    json: flag('json'),
    quiet: flag('quiet'),
  }
}

// ---------- 出作业启动 ----------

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

/**
 * 经 WMI `Win32_Process.Create` 把守护进程提到 ZCode 会话作业之外（Windows）。
 * 由 WmiPrvSE 创建的新进程不随 ZCode 退出被杀；WMI 只传命令行+工作目录，
 * 环境是用户注册表环境 —— 需要传递的变量走 --env-file 快照。
 */
function spawnOutsideJob ({ exe, args, cwd }) {
  if (process.platform !== 'win32') return false
  try {
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (!fs.existsSync(ps)) return false
    const cmdLine = [exe, ...args].map((a) => '"' + String(a).replace(/"/g, '\\"') + '"').join(' ')
    const script =
      "$ErrorActionPreference = 'Stop'\n" +
      "$ProgressPreference = 'SilentlyContinue'\n" +
      "$su = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }\n" +
      "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '" +
      cmdLine.replace(/'/g, "''") + "'; CurrentDirectory = '" + String(cwd).replace(/'/g, "''") +
      "'; ProcessStartupInformation = $su }\n" +
      "'PID=' + $r.ProcessId + ' RV=' + $r.ReturnValue\n"
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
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

  onEvent (fn) { this.listeners.add(fn) }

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
    expression, returnByValue: true, awaitPromise, userGesture: false,
  })
  if (out && out.exceptionDetails) {
    const d = out.exceptionDetails
    throw new Error((d.exception && d.exception.description) || d.text || '页面脚本执行失败')
  }
  return out && out.result ? out.result.value : undefined
}

function rankChatPage (t) {
  const url = String((t && t.url) || '')
  return (/restoreSession=true/.test(url) ? 0 : 1) + (/index\.html/.test(url) ? 0 : 2)
}

function pickChatTargets (pages) {
  return (pages || [])
    .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
    .sort((a, b) => rankChatPage(a) - rankChatPage(b))
}

/**
 * 找到聊天窗口：优先带 composer 的页面；全部没有时退而注入排序最靠前的
 * 聊天页 —— 恢复期聊天页在第一条消息发出前还没有 composer，渲染脚本自带
 * 1.2s 定位轮询，composer 出现后自动对齐默认位置。
 */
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
  if (!candidates.length) return null
  const cdp = new Cdp(candidates[0].webSocketDebuggerUrl)
  try {
    await cdp.open()
    return { page: candidates[0], cdp }
  } catch {
    cdp.close()
    return null
  }
}

function rendererSource (port) {
  return fs.readFileSync(RENDERER_FILE, 'utf8').replace('__FINDER_PORT__', String(port))
}

async function ensureUi (cdp, port) {
  const version = await evaluate(cdp, `(window.__zcbPluginFinder && window.__zcbPluginFinder.version) || 0`)
  if (version !== RENDERER_VERSION) {
    await evaluate(cdp, `${rendererSource(port)}\n//# sourceURL=zcb-plugin-finder.js`, { awaitPromise: false })
  }
  const mounted = await evaluate(cdp, `!!(window.__zcbPluginFinder && window.__zcbPluginFinder.isMounted && window.__zcbPluginFinder.isMounted())`)
  if (!mounted) await evaluate(cdp, `window.__zcbPluginFinder && window.__zcbPluginFinder.position()`)
  return !!(await evaluate(cdp, `!!window.__zcbPluginFinder`))
}

async function pushUi (cdp, payload) {
  return evaluate(cdp, `window.__zcbPluginFinder.update(${JSON.stringify(payload)})`, { awaitPromise: false })
}

// ---------- 控制服务 ----------

function httpGetJson (port, pathName, timeoutMs = 3000) {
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

function httpPostJson (port, pathName, payload, timeoutMs = 4000) {
  const body = JSON.stringify(payload || {})
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathName, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let result = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { result += chunk })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(result) }) } catch { resolve({ status: res.statusCode, json: null }) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

async function daemonHealth (port) {
  try {
    const { status, json } = await httpGetJson(port, '/health')
    return status === 200 && json && json.ok ? json : null
  } catch { return null }
}

function openCommand (platform, url) {
  const target = String(url || '')
  if (platform === 'win32') return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target] }
  if (platform === 'darwin') return { cmd: 'open', args: [target] }
  return { cmd: 'xdg-open', args: [target] }
}

function spawnOpen (command) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(command.cmd, command.args, { stdio: 'ignore', windowsHide: true }) } catch (err) {
      resolve({ ok: false, error: String((err && err.message) || err) }); return
    }
    child.once('error', (err) => resolve({ ok: false, error: String((err && err.message) || err) }))
    child.once('spawn', () => resolve({ ok: true }))
  })
}

/** 只允许打开 GitHub 的 http(s) 链接，避免把任意字符串交给协议处理器。 */
async function openExternal (url) {
  const target = String(url || '')
  if (!/^https:\/\/(www\.)?github\.com\//i.test(target)) return { ok: false, error: '只允许打开 GitHub 链接' }
  return spawnOpen(openCommand(process.platform, target))
}

function spawnDaemon ({ httpPort, cdpPort, intervalMs, envFile }) {
  const args = [SELF, 'daemon', '--port', String(httpPort), '--cdp-port', String(cdpPort), '--interval', String(intervalMs)]
  if (envFile) args.push('--env-file', envFile)
  const child = spawn(process.execPath, args, {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ZCODE_PLUGIN_FINDER_DAEMON: '1' },
  })
  child.unref()
  return child
}

async function startDaemon ({ httpPort, cdpPort, intervalMs, quiet }) {
  const running = await daemonHealth(httpPort)
  if (running && running.version === DAEMON_VERSION) return { started: false, health: running }
  if (running) await stopDaemon(httpPort)
  spawnDaemon({ httpPort, cdpPort, intervalMs })
  for (let i = 0; i < 20; i++) {
    await sleep(250)
    const health = await daemonHealth(httpPort)
    if (health) return { started: true, health }
  }
  if (!quiet) throw new Error('插件检索胶囊进程启动超时：端口 ' + httpPort + ' 可能被占用')
  return { started: false, health: null }
}

async function stopDaemon (port) {
  const health = await daemonHealth(port)
  if (!health) return false
  await httpPostJson(port, '/shutdown', {}).catch(() => {})
  for (let i = 0; i < 12; i++) {
    await sleep(150)
    if (!(await daemonHealth(port))) return true
  }
  return true
}

async function cmdEnsure (args) {
  try {
    const health = await daemonHealth(args.httpPort)
    if (health && health.version === DAEMON_VERSION) return 0
    if (health) await stopDaemon(args.httpPort)
    let envFile = ''
    try {
      const dir = C.dataDir()
      fs.mkdirSync(dir, { recursive: true })
      envFile = path.join(dir, 'finder-env.json')
    } catch { /* 数据目录拿不到时仍可启动 */ }
    if (envFile) writeEnvSnapshot(envFile)
    const daemonArgs = ['daemon', '--port', String(args.httpPort), '--cdp-port', String(args.cdpPort), '--interval', String(args.intervalMs)]
    if (envFile) daemonArgs.push('--env-file', envFile)
    const outside = spawnOutsideJob({ exe: process.execPath, args: [SELF, ...daemonArgs], cwd: HERE })
    if (!outside) spawnDaemon({ ...args, envFile })
  } catch { /* 钩子失败不能阻塞会话 */ }
  return 0
}

// ---------- 守护进程 ----------

async function runDaemon ({ httpPort, cdpPort, intervalMs, envFile }) {
  applyEnvSnapshot(envFile) // 出作业启动时补回 ZCODE_STORAGE_DIR 等环境
  const startedAt = Date.now()
  let latest = null
  let cdp = null
  let lastError = ''
  let lastOkAt = 0
  let loopBusy = false
  let shuttingDown = false
  let lastInstallAt = 0
  let lastInstallError = ''
  let installBusy = false

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }
  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => { res.writeHead(code, cors); res.end(JSON.stringify(body)) }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
    let body = ''
    if (req.method === 'POST') {
      try { for await (const chunk of req) body += chunk } catch { /* empty */ }
    }
    let payload = {}
    try { payload = body ? JSON.parse(body) : {} } catch { payload = {} }

    if (url.pathname === '/health') {
      return reply(200, {
        ok: true, service: 'zcode-plugin-finder', version: DAEMON_VERSION, pid: process.pid, since: startedAt,
        cdp: !!cdp, injected: !!(cdp && latest), lastOkAt, lastError,
        installedCount: safeInstalledCount(),
        installing: installBusy, lastInstallAt, lastInstallError,
      })
    }
    if (url.pathname === '/search') {
      const query = text(url.searchParams.get('q') || '', 120)
      const page = Math.max(1, num(url.searchParams.get('page'), 1))
      try {
        const data = await C.search({ query, page, perPage: 20 })
        return reply(200, { ok: true, ...data })
      } catch (err) {
        return reply(502, { ok: false, error: text((err && err.message) || err, 400), status: err && err.status })
      }
    }
    if (url.pathname === '/installed') {
      try {
        return reply(200, { ok: true, installed: C.listInstalled() })
      } catch (err) {
        return reply(500, { ok: false, error: text((err && err.message) || err, 400) })
      }
    }
    if (url.pathname === '/inspect' && req.method === 'POST') {
      try {
        const data = await C.inspectRepo({
          input: text(payload.input || payload.repo || '', 400),
          owner: text(payload.owner || '', 80) || undefined,
          repo: text(payload.repo || '', 120) || undefined,
          branch: text(payload.branch || '', 120) || undefined,
        })
        return reply(200, { ok: true, ...data })
      } catch (err) {
        return reply(400, { ok: false, error: text((err && err.message) || err, 400) })
      }
    }
    if (url.pathname === '/install' && req.method === 'POST') {
      if (installBusy) return reply(409, { ok: false, error: '已有插件正在安装，请稍候' })
      installBusy = true
      try {
        const result = await C.installRepo({
          input: text(payload.input || payload.repo || '', 400),
          owner: text(payload.owner || '', 80) || undefined,
          repo: text(payload.repo || '', 120) || undefined,
          branch: text(payload.branch || '', 120) || undefined,
          pluginPath: typeof payload.path === 'string' ? payload.path : undefined,
        })
        lastInstallAt = Date.now()
        lastInstallError = ''
        if (result && result.installed) latest = { installed: C.listInstalled() }
        return reply(200, { ok: true, ...result })
      } catch (err) {
        lastInstallError = text((err && err.message) || err, 400)
        return reply(400, { ok: false, error: lastInstallError })
      } finally {
        installBusy = false
      }
    }
    if (url.pathname === '/uninstall' && req.method === 'POST') {
      try {
        const result = C.uninstall(text(payload.name || '', 128))
        latest = { installed: C.listInstalled() }
        return reply(200, { ok: true, ...result, installed: latest.installed })
      } catch (err) {
        return reply(400, { ok: false, error: text((err && err.message) || err, 400) })
      }
    }
    if (url.pathname === '/open' && req.method === 'POST') {
      const opened = await openExternal(text(payload.url || '', 500))
      return reply(200, { ok: opened.ok, error: opened.error })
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

  function safeInstalledCount () {
    try { return C.listInstalled().length } catch { return 0 }
  }

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err && err.code === 'EADDRINUSE') resolve('busy')
      else reject(err)
    })
    server.listen(httpPort, '127.0.0.1', () => resolve('ok'))
  }).then(async (state) => {
    if (state === 'busy') {
      const health = await daemonHealth(httpPort)
      if (health && health.service === 'zcode-plugin-finder' && health.version === DAEMON_VERSION) process.exit(0)
      process.stderr.write(`端口 ${httpPort} 已被占用，且不是当前版本的插件检索胶囊（可用 --port 换一个）\n`)
      process.exit(3)
    }
  })

  const shutdown = () => {
    if (!shuttingDown) {
      shuttingDown = true
      try { cdp && cdp.close() } catch { /* noop */ }
      server.close(() => process.exit(0))
      setTimeout(() => process.exit(0), 800).unref()
    }
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  const connect = async () => {
    if (cdp && !cdp.closed) return cdp
    try { cdp && cdp.close() } catch { /* noop */ }
    cdp = null
    let found = null
    try { found = await findChatPage(cdpPort) } catch { found = null }
    if (!found) return null
    cdp = found.cdp
    cdp.ws.addEventListener('close', () => {
      cdp = null
      void loop(true) // 页面/进程消失立即重连，ZCode 重开时不用等下一轮轮询
    })
    cdp.onEvent((msg) => {
      if (msg.method === 'Runtime.executionContextsCleared') {
        // 页面导航把注入的 DOM 清了：立即重新注入。
        void loop(true)
      }
    })
    try { await cdp.send('Runtime.enable') } catch { /* 老版本没有也不影响 */ }
    return cdp
  }

  const loop = async (force = false) => {
    if (loopBusy || shuttingDown) return
    loopBusy = true
    try {
      try {
        latest = { installed: C.listInstalled() }
        lastOkAt = Date.now()
      } catch (err) { setError(err); return }
      const conn = await connect()
      if (!conn) {
        lastError = `连不上 ZCode 调试端口 127.0.0.1:${cdpPort}（需要以 --remote-debugging-port=${cdpPort} 启动）`
        return
      }
      lastError = ''
      try {
        await ensureUi(conn, httpPort)
        await pushUi(conn, latest)
      } catch (err) { setError(err) }
    } catch (err) { setError(err) } finally { loopBusy = false }
  }

  function setError (err) {
    lastError = String((err && err.message) || err)
    ;(async () => {
      try {
        const conn = cdp && !cdp.closed ? cdp : await connect()
        if (conn) await evaluate(conn, `window.__zcbPluginFinder && window.__zcbPluginFinder.fail(${JSON.stringify(lastError)})`, { awaitPromise: false })
      } catch { /* 页面也不可用时留 health 里的错误 */ }
    })()
  }

  await loop(true)
  const schedule = () => {
    const delay = (cdp && !cdp.closed) ? intervalMs : FAST_RETRY_MS
    const timer = setTimeout(() => { void loop(false); schedule() }, delay)
    timer.unref && timer.unref()
  }
  schedule()
}

// ---------- 终端命令 ----------

function usage () {
  return `用法：node finder-badge.cjs <命令> [选项]

命令：
  start                 启动插件检索胶囊守护进程（已在跑则复用）
  ensure                钩子用：没在跑就在 ZCode 作业之外拉起（常驻，开窗即注入），立即返回
  stop                  停止守护进程
  status                查看守护进程与已安装插件
  search <关键词>       在终端里搜索 GitHub 插件
  install <owner/repo>  在终端里安装插件（可加 --path <插件目录>）
  uninstall <插件名>    移除由本插件安装的 GitHub 插件
  inject                只注入一次 UI（验证位置），不常驻
  help                  显示本帮助

选项：
  --port <端口>         控制服务端口，默认 ${DEFAULT_HTTP_PORT}
  --cdp-port <端口>     ZCode 调试端口，默认 ${DEFAULT_CDP_PORT}
  --interval <毫秒>     注入检查间隔，默认 ${DEFAULT_INTERVAL_MS}
  --path <目录>         仓库内插件子目录（多插件仓库）
  --json                status/search 输出结构化 JSON

环境变量：ZCODE_FINDER_CDP_PORT 改调试端口；GITHUB_TOKEN / GH_TOKEN
可提高 GitHub 限流额度（只读公开仓库，不需要任何权限）。`
}

async function cmdStatus (args, out) {
  const health = await daemonHealth(args.httpPort)
  let installed = []
  try { installed = C.listInstalled() } catch { /* ignore */ }
  if (args.json) { out(JSON.stringify({ running: !!health, health, installed }, null, 2)); return 0 }
  if (!health) { out('插件检索胶囊未运行（用 node finder-badge.cjs start 启动）'); return 0 }
  out(`插件检索胶囊运行中 · v${health.version || '?'} · PID ${health.pid} · CDP ${health.cdp ? '已连接' : '未连接'} · 已安装 ${installed.length} 个 GitHub 插件`)
  if (health.lastError) out(`最近错误：${health.lastError}`)
  if (health.lastInstallError) out(`最近安装错误：${health.lastInstallError}`)
  for (const p of installed) out(`  - ${p.name}@${p.version} ← ${p.repo}`)
  return 0
}

async function cmdInject (args, out) {
  const installed = C.listInstalled()
  const found = await findChatPage(args.cdpPort)
  if (!found) throw new Error(`找不到 ZCode 聊天窗口：确认 ZCode 正以 --remote-debugging-port=${args.cdpPort} 启动`)
  try {
    await ensureUi(found.cdp, args.httpPort)
    await pushUi(found.cdp, { installed })
  } finally { found.cdp.close() }
  out(`已注入插件检索胶囊（已安装 ${installed.length} 个 GitHub 插件）`)
  return 0
}

async function run (argv, { stdout = console.log, stderr = console.error } = {}) {
  const args = parseArgs(argv)
  try {
    switch (args.cmd) {
      case 'start': {
        const { started, health } = await startDaemon(args)
        if (args.json) { stdout(JSON.stringify({ started, health }, null, 2)); return 0 }
        stdout(started ? '插件检索胶囊已启动（后台运行）' : '插件检索胶囊已在运行')
        if (!health || !health.cdp) stdout(`提示：暂未连上 ZCode 调试端口 127.0.0.1:${args.cdpPort}，窗口会在连上后自动出现`)
        return 0
      }
      case 'ensure': return await cmdEnsure(args)
      case 'stop': {
        const stopped = await stopDaemon(args.httpPort)
        stdout(stopped ? '插件检索胶囊已停止' : '插件检索胶囊没有在运行')
        return 0
      }
      case 'status': return await cmdStatus(args, stdout)
      case 'search': {
        const query = argv.slice(1).filter((a) => !a.startsWith('--')).join(' ')
        const data = await C.search({ query, page: 1, perPage: 20 })
        if (args.json) { stdout(JSON.stringify(data, null, 2)); return 0 }
        stdout(`GitHub 命中 ${data.total} 个 ZCode 插件${data.fallback ? '（已放宽为全文搜索）' : ''}`)
        for (const it of data.items) stdout(`- ${it.full_name} ★${it.stars}${it.installed ? `（已安装 v${it.installed.version}）` : ''}\n  ${it.description || '(无描述)'}`)
        return 0
      }
      case 'install': {
        const input = argv[1] && !argv[1].startsWith('--') ? argv[1] : ''
        if (!input) { stderr('用法：finder-badge.cjs install <owner/repo> [--path <插件目录>]'); return 2 }
        const optPath = (() => { const i = argv.indexOf('--path'); return i >= 0 ? argv[i + 1] : undefined })()
        const result = await C.installRepo({ input, pluginPath: optPath })
        if (args.json) { stdout(JSON.stringify(result, null, 2)); return 0 }
        if (result.needsChoice) {
          stdout('这个仓库包含多个插件，请用 --path 指定：')
          for (const p of result.plugins) stdout(`  - ${p.name} v${p.version}  --path ${p.path || '.'}`)
          return 0
        }
        stdout(`已安装 ${result.installed.name} v${result.installed.version} → ${result.installed.path}`)
        stdout('已写入 enabledPlugins；新开对话或重启 ZCode 后生效。')
        return 0
      }
      case 'uninstall': {
        const name = argv[1] || ''
        if (!name) { stderr('用法：finder-badge.cjs uninstall <插件名>'); return 2 }
        const result = C.uninstall(name)
        stdout(`已卸载 ${result.uninstalled}（安装记录、enabledPlugins 与缓存目录已移除）`)
        return 0
      }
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

// 供测试复用。
module.exports = { pickChatTargets, openCommand }

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
  run(process.argv.slice(2)).then((code) => { if (code) process.exitCode = code })
    .catch((err) => { console.error(String((err && err.stack) || err)); process.exitCode = 1 })
}