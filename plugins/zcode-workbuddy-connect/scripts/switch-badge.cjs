#!/usr/bin/env node
'use strict'
/**
 * WorkBuddy 账号切换控件：把 switch-badge-renderer.js 通过 CDP 注入 ZCode 渲染进程，
 * 并作为单实例守护进程定时刷新账号池。点击渲染进程里的账号 → HTTP /switch →
 * dispatch('pool_activate')，下一次免费模型请求即使用新账号。
 *
 * 只读展示账号（不回显令牌）；不修改 ZCode 安装文件。与阿里云余额悬浮窗共存：
 * 独立 HOST_ID / localStorage key / window 全局 / 控制端口（57322）。
 *
 * 守护进程由 SessionStart 钩子（switch-badge ensure）经 WMI 在 ZCode 的作业之外拉起
 * （Windows：会话钩子进程在 KILL_ON_JOB_CLOSE 作业里，普通 spawn 的后台进程会随
 * ZCode 退出一起被杀）。出作业后守护进程常驻：CDP 断开时以 3s 快节奏重连，ZCode
 * 重新打开后几秒内自动重新注入，不等下一次会话/生成事件；每日任务也因此不受 ZCode
 * 开关影响。WMI 新进程只有用户注册表环境，ZCODE_PLUGIN_DATA 等靠 --env-file 快照补回。
 */
const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn, execFileSync } = require('child_process')
const { dispatch } = require('../lib/actions.cjs')
const S = require('../lib/store.cjs')
const E = require('../lib/switch-events.cjs')

const HERE = __dirname
const SELF = __filename
const RENDERER_FILE = path.join(HERE, 'switch-badge-renderer.js')
const RENDERER_VERSION = 8
/** 守护进程协议版本：与旧版不同，ensure 会替换旧进程。 */
const DAEMON_VERSION = '0.5.1'
const DEFAULT_HTTP_PORT = 57322
const DEFAULT_CDP_PORT = 9222
const DEFAULT_INTERVAL_MS = 60000
/** 连不上 CDP 时的重连节奏：ZCode 一打开就注入，而不是等下一轮 60s 轮询。 */
const FAST_RETRY_MS = 3000
/** 积分后台刷新间隔：不要太勤，账单网关按账号计时。 */
const CREDITS_REFRESH_MS = 5 * 60 * 1000
/** 换号事件文件轮询间隔：只 stat 一个本地文件，足够轻，保证详情页近实时。 */
const EVENT_POLL_MS = 2000
/** WMI 出作业启动时带进新进程的环境变量白名单（WMI 新进程拿不到钩子里注入的变量）。 */
const ENV_SNAPSHOT_KEYS = ['ZCODE_HOME', 'ZCODE_PLUGIN_DATA', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATH', 'SystemRoot']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback)

/** switch-events.json 的 mtime；文件不存在记 0。 */
function eventMtime () {
  try { return fs.statSync(E.eventsPath()).mtimeMs } catch { return 0 }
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
    cdpPort: num(opt('cdp-port'), num(process.env.ZCODE_SWITCH_CDP_PORT, DEFAULT_CDP_PORT)),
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

/** 聊天页候选排序：restoreSession 的恢复页最先，其次是 index.html；设置页等排最后。 */
function rankChatPage (t) {
  const url = String((t && t.url) || '')
  return (/restoreSession=true/.test(url) ? 0 : 1) + (/index\.html/.test(url) ? 0 : 2)
}

/** 从 /json 页面列表挑出 CDP 页面并按聊天页优先排序（纯函数，供自测）。 */
function pickChatTargets (pages) {
  return (pages || [])
    .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
    .sort((a, b) => rankChatPage(a) - rankChatPage(b))
}

/**
 * 找到聊天窗口：优先带 composer 的页面（会话已挂载的正常情况）；全部没有时退而注入
 * 排序最靠前的聊天页 —— 恢复期聊天页在第一条消息发出前还没有 composer，若不注入，
 * 徽标要等「发起对话」后才出现。渲染脚本自带 1.2s 定位轮询，composer 出现后自动
 * 对齐默认位置。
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
  return fs.readFileSync(RENDERER_FILE, 'utf8').replace('__SWITCH_PORT__', String(port))
}

async function ensureUi (cdp, port) {
  const version = await evaluate(cdp, `(window.__zcbWorkbuddySwitch && window.__zcbWorkbuddySwitch.version) || 0`)
  if (version !== RENDERER_VERSION) {
    await evaluate(cdp, `${rendererSource(port)}\n//# sourceURL=zcb-workbuddy-switch.js`, { awaitPromise: false })
  }
  const mounted = await evaluate(cdp, `!!(window.__zcbWorkbuddySwitch && window.__zcbWorkbuddySwitch.isMounted && window.__zcbWorkbuddySwitch.isMounted())`)
  if (!mounted) await evaluate(cdp, `window.__zcbWorkbuddySwitch && window.__zcbWorkbuddySwitch.position()`)
  return !!(await evaluate(cdp, `!!window.__zcbWorkbuddySwitch`))
}

async function pushUi (cdp, payload) {
  return evaluate(cdp, `window.__zcbWorkbuddySwitch.update(${JSON.stringify(payload)})`, { awaitPromise: false })
}

// ---------- 数据 ----------

/** 积分快照缓存：按账号存剩余积分，最后成功值在失败时保留。 */
function creditsPath () { return path.join(S.dataDir(), 'credits-cache.json') }
function readCreditsCache () {
  const raw = S.readJson(creditsPath(), {}) || {}
  const accounts = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {}
  return {
    at: Number(raw.at) || 0,
    accounts: {
      cn: accounts.cn && typeof accounts.cn === 'object' ? accounts.cn : {},
      global: accounts.global && typeof accounts.global === 'object' ? accounts.global : {},
    },
  }
}
function writeCreditsCache (cache) {
  S.writeJson(creditsPath(), { version: 1, at: cache.at, accounts: cache.accounts })
}

/** dispatch('pool_overview') + dispatch('daily_status') + 积分缓存，全部 token-free。 */
async function snapshot () {
  const data = await dispatch('pool_overview', {})
  let daily = null
  try {
    const d = await dispatch('daily_status', {})
    daily = { settings: d.settings, regions: d.regions, accounts: d.accounts, running: d.running, updatedAt: d.updatedAt }
  } catch { /* 日常任务不可用时徽标仍要显示账号 */ }
  const credits = readCreditsCache()
  const state = S.readState()
  const switchEvent = E.read().last
  return {
    switchEvent,
    regions: {
      cn: (data.cn || []).map((a) => ({
        accountId: a.accountId, nickname: a.nickname, active: !!a.active,
        exhausted: !!a.exhausted, cooldownRemainingMs: a.cooldownRemainingMs || 0,
      })),
      global: (data.global || []).map((a) => ({
        accountId: a.accountId, nickname: a.nickname, active: !!a.active,
        exhausted: !!a.exhausted, cooldownRemainingMs: a.cooldownRemainingMs || 0,
      })),
    },
    daily,
    credits: { at: credits.at, accounts: credits.accounts },
    showCredits: state.showCredits !== false,
    generatedAt: Date.now(),
  }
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

function httpPostJson (port, pathName, payload, timeoutMs = 4000) {
  const body = JSON.stringify(payload || {})
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: pathName, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(text) }) } catch { resolve({ status: res.statusCode, json: null }) }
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

/**
 * 在系统默认浏览器里打开授权链接（扫码登录页）的命令。
 *
 * Windows 上不能用 `cmd /c start "" <url>`：Node 只给含空格的参数加引号，
 * 而授权链接形如 `https://www.codebuddy.cn/login?platform=workbuddy&state=...`，
 * cmd 会把 `&` 当成命令分隔符，浏览器只收到 `?platform=workbuddy`，官方页因此报
 * 「登录链接不完整」。rundll32 的 FileProtocolHandler 直接接收 URL 作为一个独立
 * 参数，不经过 cmd 解析，`&` 原样保留。
 */
function openCommand (platform, url) {
  const target = String(url || '')
  if (platform === 'win32') return { cmd: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', target] }
  if (platform === 'darwin') return { cmd: 'open', args: [target] }
  return { cmd: 'xdg-open', args: [target] }
}

function spawnOpen (command, url) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(command.cmd, command.args, { stdio: 'ignore', windowsHide: true }) } catch (err) {
      resolve({ ok: false, error: String((err && err.message) || err) }); return
    }
    child.once('error', (err) => resolve({ ok: false, error: String((err && err.message) || err) }))
    // 浏览器是 fire-and-forget：进程一拉起就算成功，退出码不代表浏览器状态。
    child.once('spawn', () => resolve({ ok: true }))
  })
}

/**
 * 用系统默认浏览器打开授权链接。链接来自上游 oauth 服务、state 已编码，这里仍只
 * 接受 http(s)，避免把任意字符串交给 shell/协议处理器。打不开也不影响流程——UI
 * 里仍有可点击链接和「复制 / 重新打开」兜底。
 */
async function openExternal (url) {
  const target = String(url || '')
  if (!/^https?:\/\//i.test(target)) return { ok: false, error: '只允许打开 http(s) 登录链接' }
  const first = await spawnOpen(openCommand(process.platform, target), target)
  if (first.ok || process.platform !== 'win32') return first
  // 极少数环境没有 url.dll 处理器：退回 explorer.exe（同样不经过 cmd）。
  return spawnOpen({ cmd: 'explorer.exe', args: [target] }, target)
}

function spawnDaemon ({ httpPort, cdpPort, intervalMs, envFile }) {
  const args = [SELF, 'daemon', '--port', String(httpPort), '--cdp-port', String(cdpPort), '--interval', String(intervalMs)]
  if (envFile) args.push('--env-file', envFile)
  const child = spawn(process.execPath, args, {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ZCODE_WORKBUDDY_SWITCH_DAEMON: '1' },
  })
  child.unref()
  return child
}

async function startDaemon ({ httpPort, cdpPort, intervalMs, quiet }) {
  const running = await daemonHealth(httpPort)
  if (running && running.version === DAEMON_VERSION) return { started: false, health: running }
  if (running) await stopDaemon(httpPort) // 旧版守护进程：先停再起，避免继续服务旧 payload
  spawnDaemon({ httpPort, cdpPort, intervalMs })
  for (let i = 0; i < 20; i++) {
    await sleep(250)
    const health = await daemonHealth(httpPort)
    if (health) return { started: true, health }
  }
  if (!quiet) throw new Error('账号切换控件进程启动超时：端口 ' + httpPort + ' 可能被占用')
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

/** 聊天栏控件开关：state.showSwitch（面板/配置写入）> 默认开启。 */
async function switchEnabled () {
  try {
    const cfg = await dispatch('config_get', {})
    return cfg.state && cfg.state.showSwitch !== false
  } catch { return true }
}

/**
 * 守护进程是否该存在：聊天栏控件开着，或任一每日自动任务开着。
 * 每日任务不依赖 CDP，因此控件关闭时进程仍要活着跑任务。
 */
async function daemonWanted () {
  try {
    const cfg = await dispatch('config_get', {})
    const s = cfg.state || {}
    const pool = s.pool || {}
    return s.showSwitch !== false
      || s.autoCheckin === true || pool.autoCheckin === true
      || s.autoRedeemGrowth === true
      || s.autoActivateToday === true
  } catch { return true }
}

async function cmdEnsure (args) {
  try {
    if (!await daemonWanted()) return 0
    const health = await daemonHealth(args.httpPort)
    if (health && health.version === DAEMON_VERSION) return 0
    if (health) await stopDaemon(args.httpPort) // 旧版：让新进程接管，否则聊天栏还是旧控件
    // 出作业启动：守护进程常驻、ZCode 退出也不被杀，下次打开窗口立刻重新注入。
    // 钩子只负责拉起，不等健康检查结果，避免拖慢会话启动；WMI 不可用时退回作业内 spawn。
    let envFile = ''
    try { envFile = path.join(S.dataDir(), 'switch-env.json') } catch { /* 数据目录拿不到时仍可启动 */ }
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
  applyEnvSnapshot(envFile) // 出作业启动时补回 ZCODE_PLUGIN_DATA 等环境，必须先于 dataDir() 的第一次调用
  const startedAt = Date.now()
  let latest = null
  let cdp = null
  let lastError = ''
  let lastOkAt = 0
  let loopBusy = false
  let forceNext = false
  let shuttingDown = false
  let dailyBusy = false
  let lastDailyError = ''
  let lastDailyAt = 0
  let creditsBusy = false
  let lastCreditsError = ''
  /** loginId -> verificationUri，只存在于本进程内存；用于「重新打开」而不让渲染层传任意 URL。 */
  const loginLinks = new Map()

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
      try {
        for await (const chunk of req) body += chunk
      } catch { /* empty */ }
    }
    let payload = {}
    try { payload = body ? JSON.parse(body) : {} } catch { payload = {} }

    if (url.pathname === '/health') {
      return reply(200, {
        ok: true, service: 'workbuddy-switch-badge', version: DAEMON_VERSION, pid: process.pid, since: startedAt,
        cdp: !!cdp, injected: !!(cdp && latest), lastOkAt, lastError,
        dailyBusy, lastDailyAt, lastDailyError,
        creditsBusy, creditsAt: readCreditsCache().at, lastCreditsError,
        switchEvent: (latest && latest.switchEvent) || null,
      })
    }
    if (url.pathname === '/accounts') {
      if (!latest) return reply(503, { ok: false, error: lastError || '还没有数据' })
      return reply(200, { ok: true, data: latest })
    }
    // 当前会话的积分消耗（fox 挂件/面板读取；sessionId 可显式传，缺省用 ZCODE_SESSION_ID）
    if (url.pathname === '/session-credits') {
      const sid = String(payload.sessionId || url.searchParams.get('sessionId') || process.env.ZCODE_SESSION_ID || '')
      try {
        const s = require('../lib/session-credits.cjs').summary(sid)
        return reply(200, { ok: true, data: s })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/switch' && req.method === 'POST') {
      const region = payload.region === 'global' ? 'global' : 'cn'
      const accountId = String(payload.accountId || '')
      if (!accountId) return reply(400, { ok: false, error: 'accountId required' })
      try {
        const result = await dispatch('pool_activate', { region, accountId })
        forceNext = true
        void loop(true)
        void refreshCredits(true) // 切号后尽快让胶囊显示新账号的积分
        return reply(200, { ok: true, region, activeAccountId: result.activeAccountId })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/refresh' && req.method === 'POST') {
      forceNext = true
      void loop(true)
      void maybeRefreshCredits() // 只在超过刷新间隔时重新取，避免频繁打账单接口
      return reply(202, { ok: true, refreshing: true })
    }
    if (url.pathname === '/login/start' && req.method === 'POST') {
      const region = payload.region === 'global' ? 'global' : 'cn'
      try {
        // dispatch 走与 MCP / 面板完全相同的 oauthStart；link 在本进程内存登记会话。
        const started = await dispatch('login_start', { region })
        if (started.error) throw new Error(started.error)
        loginLinks.set(started.loginId, started.verificationUri)
        const opened = await openExternal(started.verificationUri)
        return reply(200, {
          ok: true, region: started.region, loginId: started.loginId,
          verificationUri: started.verificationUri, expiresIn: started.expiresIn,
          opened: opened.ok,
        })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/login/poll' && req.method === 'POST') {
      const region = payload.region === 'global' ? 'global' : 'cn'
      const loginId = String(payload.loginId || '')
      if (!loginId) return reply(400, { ok: false, error: 'loginId required' })
      try {
        const result = await dispatch('login_poll', { region, loginId })
        if (result.done) loginLinks.delete(loginId) // 成功/失败/过期：会话结束，链接不再可重开
        if (result.done && result.added) {
          // 新账号入池：立刻刷新账号列表与积分，徽标马上显示新账号。
          forceNext = true
          void loop(true)
          void refreshCredits(true)
        }
        return reply(200, { ok: true, ...result })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/login/cancel' && req.method === 'POST') {
      const loginId = String(payload.loginId || '')
      if (!loginId) return reply(400, { ok: false, error: 'loginId required' })
      try {
        const result = await dispatch('login_cancel', { loginId })
        loginLinks.delete(loginId)
        return reply(200, { ok: true, ...result })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/login/reopen' && req.method === 'POST') {
      const loginId = String(payload.loginId || '')
      const link = loginLinks.get(loginId)
      if (!link) return reply(404, { ok: false, error: '登录会话不存在或已结束' })
      const opened = await openExternal(link)
      return reply(200, { ok: true, verificationUri: link, opened: opened.ok })
    }
    if (url.pathname === '/toggle' && req.method === 'POST') {
      const key = String(payload.key || '')
      try {
        const result = await dispatch('daily_toggle', { key, value: payload.value !== false })
        forceNext = true
        void loop(true)
        // 刚打开一个每日任务：立刻尝试一次，不用等到下一个轮询周期。
        if (payload.value !== false && key !== 'pool') void dailyTick()
        return reply(200, { ok: true, key: result.key, value: result.value, settings: result.settings })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/daily/run' && req.method === 'POST') {
      const capability = String(payload.capability || '') || undefined
      const region = payload.region === 'global' ? 'global' : payload.region === 'cn' ? 'cn' : undefined
      reply(202, { ok: true, started: true, capability, region })
      ;(async () => {
        try {
          await dispatch('daily_run', { capability, region })
          lastDailyError = ''
        } catch (err) {
          lastDailyError = String((err && err.message) || err).slice(0, 200)
        } finally {
          lastDailyAt = Date.now()
          forceNext = true
          void loop(true)
          void refreshCredits(true) // 签到/兑换/点亮会改变积分
        }
      })()
      return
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
      const health = await daemonHealth(httpPort)
      if (health && health.service === 'workbuddy-switch-badge' && health.version === DAEMON_VERSION) process.exit(0)
      process.stderr.write(`端口 ${httpPort} 已被占用，且不是当前版本的 WorkBuddy 账号切换控件（可用 --port 换一个）\n`)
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
        // 页面导航把注入的 DOM 清了（恢复页 → 会话页等）：立即重新注入，不等下一轮轮询。
        forceNext = true
        void loop(true)
      }
    })
    try { await cdp.send('Runtime.enable') } catch { /* 老版本没有也不影响 */ }
    return cdp
  }

  /**
   * 账号池积分快照：5 分钟一次。上次失败时保留每个账号最后一次成功值，
   * 避免一次网络抖动把胶囊上的数字抹掉。
   */
  async function refreshCredits (force = false) {
    if (creditsBusy || shuttingDown) return
    if (S.readState().showCredits === false) return
    const cache = readCreditsCache()
    if (!force && Date.now() - cache.at < CREDITS_REFRESH_MS) return
    creditsBusy = true
    try {
      const out = await dispatch('credit_snapshot', {})
      const merged = { cn: {}, global: {} }
      for (const region of ['cn', 'global']) {
        const prev = cache.accounts[region] || {}
        const fresh = out.accounts && out.accounts[region] ? out.accounts[region] : {}
        for (const [id, value] of Object.entries(fresh)) {
          if (value && typeof value.total === 'number') merged[region][id] = value
          else if (prev[id] && typeof prev[id].total === 'number') merged[region][id] = { ...prev[id], stale: true }
        }
      }
      writeCreditsCache({ at: Date.now(), accounts: merged })
      lastCreditsError = ''
      forceNext = true
      void loop(true)
    } catch (err) {
      lastCreditsError = String((err && err.message) || err).slice(0, 200)
    } finally {
      creditsBusy = false
    }
  }

  async function maybeRefreshCredits () {
    if (creditsBusy || shuttingDown) return
    if (S.readState().showCredits === false) return
    if (Date.now() - readCreditsCache().at >= CREDITS_REFRESH_MS) void refreshCredits(false)
  }

  /**
   * 每日自动任务：与 CDP 无关，即使聊天栏控件关闭、ZCode 没开调试端口，
   * 只要任一自动任务开启，也会按重试节奏在后台执行。
   */
  async function dailyTick () {
    if (dailyBusy || shuttingDown) return
    dailyBusy = true
    try {
      const out = await dispatch('daily_run', { auto: true })
      lastDailyAt = Date.now()
      lastDailyError = ''
      const ran = Array.isArray(out.results) && out.results.some((r) => r && !r.reason && !r.busy && !r.error && Array.isArray(r.rows) && r.rows.length > 0)
      if (ran) { forceNext = true; void loop(true); void refreshCredits(true) }
    } catch (err) {
      lastDailyError = String((err && err.message) || err).slice(0, 200)
    } finally {
      dailyBusy = false
    }
  }

  const loop = async (force = false) => {
    if (loopBusy || shuttingDown) return
    loopBusy = true
    try {
      void dailyTick()
      void maybeRefreshCredits()
      // 数据快照先算好：即使没有 CDP（徽标不出现），/accounts 与控制中心仍能
      // 读到账号与今日任务进度。
      try {
        latest = await snapshot()
        lastOkAt = Date.now()
      } catch (err) { setError(err); return }
      // 聊天栏控件关闭时，进程仍要活着跑每日任务，但不注入 UI。
      if (!await switchEnabled()) {
        lastError = ''
        return
      }
      const conn = await connect()
      if (!conn) {
        lastError = `连不上 ZCode 调试端口 127.0.0.1:${cdpPort}（需要以 --remote-debugging-port=${cdpPort} 启动）`
        return
      }
      forceNext = false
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
        if (conn) await evaluate(conn, `window.__zcbWorkbuddySwitch && window.__zcbWorkbuddySwitch.fail(${JSON.stringify(lastError)})`, { awaitPromise: false })
      } catch { /* 页面也不可用时留 health 里的错误 */ }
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

  // 自动挑号由免费模型代理进程写入 switch-events.json（tmp + rename 原子替换）。
  // fs.watch 在文件被替换后会失效（Linux 上监听的是旧 inode），所以改为轻量轮询
  // mtime：变了就立刻刷新徽标，让详情页在几秒内显示换号结果，不必等下一次 60s 轮询。
  let lastEventMtime = eventMtime()
  const eventTimer = setInterval(() => {
    if (shuttingDown || loopBusy) return
    const m = eventMtime()
    if (m !== lastEventMtime) {
      lastEventMtime = m
      void loop(true)
    }
  }, EVENT_POLL_MS)
  eventTimer.unref && eventTimer.unref()
}

// ---------- 终端命令 ----------

function usage () {
  return `用法：node switch-badge.cjs <命令> [选项]

命令：
  start                 启动账号切换控件守护进程（已在跑则复用）
  ensure                钩子用：没在跑就在 ZCode 作业之外拉起（常驻，开窗即注入），立即返回
  stop                  停止守护进程
  status                查看守护进程、当前账号与今日任务进度
  daily                 立即执行一次已开启的每日任务（签到/兑换/点亮）
  inject                只注入一次并刷新（不常驻），用于验证位置
  help                  显示本帮助

选项：
  --port <端口>         控制服务端口，默认 ${DEFAULT_HTTP_PORT}
  --cdp-port <端口>     ZCode 调试端口，默认 ${DEFAULT_CDP_PORT}
  --interval <毫秒>     刷新检查间隔，默认 ${DEFAULT_INTERVAL_MS}
  --json                status 输出结构化 JSON

环境变量：ZCODE_SWITCH_CDP_PORT 改调试端口；控制中心设置可关闭 showSwitch。
聊天栏徽标内的「添加账号」扫码登录走守护进程 /login/start、/login/poll、/login/reopen、/login/cancel，
与 MCP / 控制中心共用同一套 oauth 会话与入池逻辑，令牌不进渲染层。`
}

async function cmdStatus (args, out) {
  const health = await daemonHealth(args.httpPort)
  let data = null
  if (health) {
    const res = await httpGetJson(args.httpPort, '/accounts').catch(() => null)
    data = res && res.json && res.json.data
  }
  if (args.json) { out(JSON.stringify({ running: !!health, health, data }, null, 2)); return 0 }
  if (!health) { out('账号切换控件未运行（用 node switch-badge.cjs start 启动）'); return 0 }
  out(`账号切换控件运行中 · v${health.version || '?'} · PID ${health.pid} · CDP ${health.cdp ? '已连接' : '未连接'} · 最近成功 ${health.lastOkAt ? new Date(health.lastOkAt).toLocaleString('zh-CN', { hour12: false }) : '—'}`)
  if (health.lastError) out(`最近错误：${health.lastError}`)
  if (health.lastDailyError) out(`每日任务错误：${health.lastDailyError}`)
  if (data) {
    for (const [region, list] of Object.entries(data.regions || {})) {
      for (const a of list) out(`  - [${region}] ${a.nickname || a.accountId.slice(0, 8)}${a.active ? '（使用中）' : ''}${a.exhausted ? '（已耗尽）' : a.cooldownRemainingMs > 0 ? `（冷却 ${Math.ceil(a.cooldownRemainingMs / 1000)}s）` : ''}`)
    }
    const ev = data.switchEvent
    if (ev && ev.to && ev.to.accountId) {
      const who = (x) => (x && (x.nickname || String(x.accountId || '').slice(0, 8))) || '—'
      const stateText = ev.status === 'ok' ? '已生效' : ev.status === 'failed' ? '未成功' : '切换中'
      out(`最近换号（${ev.trigger === 'manual' ? '手动' : '自动'}）：${who(ev.from)} → ${who(ev.to)} · ${ev.reason || '—'} · ${stateText} · ${new Date(ev.at).toLocaleString('zh-CN', { hour12: false })}`)
    }
    const daily = data.daily
    if (daily && daily.settings) {
      const s = daily.settings
      out(`日常任务：账号池 ${s.pool ? '开' : '关'} · 签到 ${s.checkin ? '开' : '关'} · 兑换 ${s.redeem ? '开' : '关'} · 点亮 ${s.activate ? '开' : '关'}`)
      for (const [region, caps] of Object.entries(daily.regions || {})) {
        for (const [cap, st] of Object.entries(caps)) {
          if (!st || st.supported === false || st.idle) continue
          out(`  - [${region}] ${cap}：${st.done}/${st.total}${st.lastError ? ` · 上次失败：${st.lastError}` : ''}`)
        }
      }
    }
  }
  return 0
}

async function cmdInject (args, out) {
  const payload = await snapshot()
  const found = await findChatPage(args.cdpPort)
  if (!found) throw new Error(`找不到 ZCode 聊天窗口：确认 ZCode 正以 --remote-debugging-port=${args.cdpPort} 启动`)
  try {
    await ensureUi(found.cdp, args.httpPort)
    await pushUi(found.cdp, payload)
  } finally { found.cdp.close() }
  if (args.json) { out(JSON.stringify(payload, null, 2)); return 0 }
  const count = Object.values(payload.regions || {}).reduce((n, list) => n + list.length, 0)
  out(`已注入聊天栏账号切换控件：${count} 个账号`)
  return 0
}

async function run (argv, { stdout = console.log, stderr = console.error } = {}) {
  const args = parseArgs(argv)
  try {
    switch (args.cmd) {
      case 'start': {
        const { started, health } = await startDaemon(args)
        const data = health && health.lastOkAt ? await httpGetJson(args.httpPort, '/accounts').catch(() => null) : null
        if (args.json) { stdout(JSON.stringify({ started, health, data: data && data.json && data.json.data }, null, 2)); return 0 }
        stdout(started ? '账号切换控件已启动（后台运行）' : '账号切换控件已在运行')
        if (!health || !health.cdp) stdout(`提示：暂未连上 ZCode 调试端口 127.0.0.1:${args.cdpPort}，窗口会在连上后自动出现`)
        return 0
      }
      case 'ensure': return await cmdEnsure(args)
      case 'stop': {
        const stopped = await stopDaemon(args.httpPort)
        stdout(stopped ? '账号切换控件已停止' : '账号切换控件没有在运行')
        return 0
      }
      case 'status': return await cmdStatus(args, stdout)
      case 'daily': {
        const result = await dispatch('daily_run', { auto: true })
        if (args.json) { stdout(JSON.stringify(result, null, 2)); return 0 }
        const rows = (result.results || []).flatMap((r) => r.rows || [])
        if (!rows.length) stdout('没有到期的每日任务（或全部已完成）。')
        for (const row of rows) stdout(`- ${row.accountName || row.accountId}: ${row.status}${row.credit ? ` +${row.credit}` : ''}${row.message ? ` · ${row.message}` : ''}`)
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

// 供测试复用（纯命令构造，不会真的打开浏览器）。
module.exports = { openCommand, openExternal, pickChatTargets }

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF)) {
  run(process.argv.slice(2)).then((code) => { if (code) process.exitCode = code })
    .catch((err) => { console.error(String((err && err.stack) || err)); process.exitCode = 1 })
}
