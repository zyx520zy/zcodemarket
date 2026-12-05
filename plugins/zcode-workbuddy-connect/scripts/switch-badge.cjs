#!/usr/bin/env node
'use strict'
/**
 * WorkBuddy 账号切换控件：把 switch-badge-renderer.js 通过 CDP 注入 ZCode 渲染进程，
 * 并作为单实例守护进程定时刷新账号池。点击渲染进程里的账号 → HTTP /switch →
 * dispatch('pool_activate')，下一次免费模型请求即使用新账号。
 *
 * 只读展示账号（不回显令牌）；不修改 ZCode 安装文件。与阿里云余额悬浮窗共存：
 * 独立 HOST_ID / localStorage key / window 全局 / 控制端口（57322）。
 */
const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')
const { dispatch } = require('../lib/actions.cjs')

const HERE = __dirname
const SELF = __filename
const RENDERER_FILE = path.join(HERE, 'switch-badge-renderer.js')
const RENDERER_VERSION = 1
const DEFAULT_HTTP_PORT = 57322
const DEFAULT_CDP_PORT = 9222
const DEFAULT_INTERVAL_MS = 60000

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
    cdpPort: num(opt('cdp-port'), num(process.env.ZCODE_SWITCH_CDP_PORT, DEFAULT_CDP_PORT)),
    intervalMs: Math.max(15000, num(opt('interval'), DEFAULT_INTERVAL_MS)),
    json: flag('json'),
    quiet: flag('quiet'),
  }
}

// ---------- CDP ----------

class Cdp {
  constructor (url) {
    this.url = url
    this.id = 0
    this.pending = new Map()
    this.ws = null
    this.closed = true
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

async function findChatPage (cdpPort) {
  const pages = await cdpPages(cdpPort)
  const ordered = pages.slice().sort((a, b) => {
    const score = (t) => (/restoreSession=true/.test(t.url) ? 0 : 1) + (/index\.html/.test(t.url) ? 0 : 2)
    return score(a) - score(b)
  })
  for (const page of ordered) {
    const cdp = new Cdp(page.webSocketDebuggerUrl)
    try {
      await cdp.open()
      if (!await evaluate(cdp, `!!document.querySelector('.chat-composer-input-surface')`)) { cdp.close(); continue }
      return { page, cdp }
    } catch { cdp.close() }
  }
  return null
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

/** dispatch('pool_overview') 是 token-free 的账号视图，直接给渲染进程用。 */
async function snapshot () {
  const data = await dispatch('pool_overview', {})
  return {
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

function spawnDaemon ({ httpPort, cdpPort, intervalMs }) {
  const child = spawn(process.execPath, [SELF, 'daemon', '--port', String(httpPort), '--cdp-port', String(cdpPort), '--interval', String(intervalMs)], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, ZCODE_WORKBUDDY_SWITCH_DAEMON: '1' },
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

/** 开关优先级：插件 state.showSwitch（面板/配置写入）> 默认开启。 */
async function switchEnabled () {
  try {
    const cfg = await dispatch('config_get', {})
    return cfg.state && cfg.state.showSwitch !== false
  } catch { return true }
}

async function cmdEnsure (args) {
  try {
    if (!await switchEnabled()) return 0
    if (await daemonHealth(args.httpPort)) return 0
    spawnDaemon(args) // 钩子只负责拉起，不等健康检查结果，避免拖慢会话启动
  } catch { /* 钩子失败不能阻塞会话 */ }
  return 0
}

// ---------- 守护进程 ----------

async function runDaemon ({ httpPort, cdpPort, intervalMs }) {
  const startedAt = Date.now()
  let latest = null
  let cdp = null
  let lastError = ''
  let lastOkAt = 0
  let loopBusy = false
  let forceNext = false
  let shuttingDown = false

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
      return reply(200, { ok: true, service: 'workbuddy-switch-badge', pid: process.pid, since: startedAt, cdp: !!cdp, injected: !!(cdp && latest), lastOkAt, lastError })
    }
    if (url.pathname === '/accounts') {
      if (!latest) return reply(503, { ok: false, error: lastError || '还没有数据' })
      return reply(200, { ok: true, data: latest })
    }
    if (url.pathname === '/switch' && req.method === 'POST') {
      const region = payload.region === 'global' ? 'global' : 'cn'
      const accountId = String(payload.accountId || '')
      if (!accountId) return reply(400, { ok: false, error: 'accountId required' })
      try {
        const result = await dispatch('pool_activate', { region, accountId })
        forceNext = true
        void loop(true)
        return reply(200, { ok: true, region, activeAccountId: result.activeAccountId })
      } catch (err) {
        return reply(400, { ok: false, error: String((err && err.message) || err).slice(0, 200) })
      }
    }
    if (url.pathname === '/refresh' && req.method === 'POST') {
      forceNext = true
      void loop(true)
      return reply(202, { ok: true, refreshing: true })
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
      if (health && health.service === 'workbuddy-switch-badge') process.exit(0)
      process.stderr.write(`端口 ${httpPort} 已被占用，且不是 WorkBuddy 账号切换控件（可用 --port 换一个）\n`)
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
    const found = await findChatPage(cdpPort)
    if (!found) return null
    cdp = found.cdp
    cdp.ws.addEventListener('close', () => { cdp = null })
    return cdp
  }

  const loop = async (force = false) => {
    if (loopBusy || shuttingDown) return
    loopBusy = true
    try {
      const conn = await connect()
      if (!conn) {
        lastError = `连不上 ZCode 调试端口 127.0.0.1:${cdpPort}（需要以 --remote-debugging-port=${cdpPort} 启动）`
        return
      }
      const payload = await snapshot()
      forceNext = false
      latest = payload
      lastOkAt = Date.now()
      lastError = ''
      try {
        await ensureUi(conn, httpPort)
        await pushUi(conn, payload)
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

  await loop(true)
  const timer = setInterval(() => { void loop(false) }, intervalMs)
  timer.unref && timer.unref()
}

// ---------- 终端命令 ----------

function usage () {
  return `用法：node switch-badge.cjs <命令> [选项]

命令：
  start                 启动账号切换控件守护进程（已在跑则复用）
  ensure                钩子用：没在跑就在后台拉起，立即返回
  stop                  停止守护进程
  status                查看守护进程与当前账号
  inject                只注入一次并刷新（不常驻），用于验证位置
  help                  显示本帮助

选项：
  --port <端口>         控制服务端口，默认 ${DEFAULT_HTTP_PORT}
  --cdp-port <端口>     ZCode 调试端口，默认 ${DEFAULT_CDP_PORT}
  --interval <毫秒>     刷新检查间隔，默认 ${DEFAULT_INTERVAL_MS}
  --json                status 输出结构化 JSON

环境变量：ZCODE_SWITCH_CDP_PORT 改调试端口；控制中心设置可关闭 showSwitch。`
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
  out(`账号切换控件运行中 · PID ${health.pid} · CDP ${health.cdp ? '已连接' : '未连接'} · 最近成功 ${health.lastOkAt ? new Date(health.lastOkAt).toLocaleString('zh-CN', { hour12: false }) : '—'}`)
  if (health.lastError) out(`最近错误：${health.lastError}`)
  if (data) {
    for (const [region, list] of Object.entries(data.regions || {})) {
      for (const a of list) out(`  - [${region}] ${a.nickname || a.accountId.slice(0, 8)}${a.active ? '（使用中）' : ''}${a.exhausted ? '（已耗尽）' : ''}`)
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
