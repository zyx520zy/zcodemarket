'use strict'
/**
 * WorkBuddy → OpenAI-compatible local proxy.
 *
 * Exposes http://127.0.0.1:<port>/v1/chat/completions so ZCode's built-in
 * "openai-chat-completions" custom provider can talk to WorkBuddy's free
 * models. The proxy resolves the WorkBuddy desktop credential (including
 * at-rest decryption), adds the official client's header set, forces SSE
 * (the upstream rejects non-streaming), and relays frames verbatim.
 *
 * Zero dependencies. Node 18+.
 *   node scripts/proxy.cjs [--port 8787] [--region cn|global]
 *
 * Config is read from <dataDir>/proxy.json (created by inject-provider.cjs):
 *   { apiKey, port, region, host, freeModels:[...], defaultRegion }
 * Env overrides: PROXY_API_KEY, PROXY_PORT, PROXY_REGION, PROXY_HOST,
 *   WORKBUDDY_CN_ACCESS_TOKEN / WORKBUDDY_GLOBAL_ACCESS_TOKEN.
 */
const http = require('http')
const crypto = require('crypto')
const path = require('path')
const S = require('../lib/store.cjs')
const U = require('../lib/upstream.cjs')
const P = require('../lib/pool.cjs')
const F = require('../lib/failures.cjs')
const E = require('../lib/switch-events.cjs')

/* ------------------------------- config ------------------------------- */
const argv = process.argv.slice(2)
function arg(name, def) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def
}
const proxyConfig = S.readJson(path.join(S.dataDir(), 'proxy.json'), {}) || {}

const HOST = process.env.PROXY_HOST || proxyConfig.host || '127.0.0.1'
const PORT = Number(process.env.PROXY_PORT || arg('port', proxyConfig.port) || 8787)
const DEFAULT_REGION = process.env.PROXY_REGION || arg('region', proxyConfig.region) || 'cn'
const API_KEY = process.env.PROXY_API_KEY || proxyConfig.apiKey || ''
const API_KEY_HASH = crypto.createHash('sha256').update(String(API_KEY)).digest('hex').slice(0, 12)

const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const uuid = () => crypto.randomUUID()
const strip = s => String(s || '').replace(/\/+$/, '')

/* --------------------------- upstream helpers -------------------------- */
function regionForModel(model) {
  // Optional routing prefixes: "wbglobal:model" or "global:model" → global,
  // "wbcn:model" / "cn:model" → cn. Otherwise the configured default.
  const m = String(model || '')
  if (/^wb?global:/i.test(m) || /^global:/i.test(m)) return { region: 'global', model: m.replace(/^[^:]+:/, '') }
  if (/^wbcn:/i.test(m) || /^cn:/i.test(m)) return { region: 'cn', model: m.replace(/^[^:]+:/, '') }
  const mapped = (proxyConfig.modelRegionMap || {})[m]
  if (mapped === 'global' || mapped === 'cn') return { region: mapped, model: m }
  return { region: DEFAULT_REGION, model: m }
}

function officialHeaders(credential, region) {
  const domain = credential.domain || (region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn')
  // Origin/Referer must match the host this request actually goes to; the
  // international gateway has two brand hosts and tokens are not portable.
  const origin = strip(U.baseOf(region, S.readState().cnBase || '', credential.domain || '').api)
  const h = {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': origin,
    'Referer': `${origin}/`,
    'User-Agent': CLIENT_UA,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': region === 'global' ? 'en-US' : 'zh-CN',
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${credential.accessToken || ''}`,
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': '5.8.3',
    'X-Product': 'WorkBuddy',
    'X-Conversation-ID': uuid(),
    'X-Conversation-Request-ID': uuid(),
    'X-Root-Request-ID': uuid(),
    'X-Conversation-Message-ID': uuid(),
  }
  if (credential.uid) h['X-User-Id'] = credential.uid
  else h['X-No-User-Id'] = '1'
  if (credential.enterpriseId) h['X-Enterprise-Id'] = credential.enterpriseId
  else h['X-No-Enterprise-Id'] = '1'
  h['X-Domain'] = domain
  return h
}

function prepareMessages(messages) {
  const out = Array.isArray(messages) ? messages.map(m => {
    if (m && m.role === 'developer') return { ...m, role: 'system' }
    return m
  }) : []
  const head = out[0]
  if (!head || String(head.role || '').toLowerCase() !== 'system') {
    out.unshift({ role: 'system', content: 'You are a helpful assistant.' })
  }
  return out
}

function errorKind(status, code, msg, parsed) { return F.errorKind(status, code, msg, parsed) }

/** 冷却原因的中文短标签，用于聊天栏详情页的换号结果。 */
function reasonLabel(kind) {
  return ({
    quota_exceeded: '限流冷却',
    hard_credit: '额度耗尽',
    session_dead: '登录失效',
    account_restricted: '账号受限',
  })[String(kind || '')] || '不可用'
}

function sendError(res, status, type, code, message, extra = {}) {
  if (res.headersSent) { try { res.end() } catch {} ; return }
  const body = { error: { message: String(message || type), type, code: code || type } }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Should-Retry': type === 'quota_exceeded' || type === 'model_busy' ? 'false' : 'false',
    ...extra,
  })
  res.end(JSON.stringify(body))
}

function authorized(req) {
  if (!API_KEY) return true // no key configured → open on loopback only
  const auth = String(req.headers.authorization || '')
  const bearer = auth.match(/^Bearer\s+(.+)$/i)
  const key = bearer ? bearer[1] : String(req.headers['x-api-key'] || '')
  return key === API_KEY
}

/* ------------------------------ handlers ------------------------------ */
async function handleModels(req, res) {
  const models = []
  for (const region of ['cn', 'global']) {
    const resolved = S.resolveCredential(region)
    if (!resolved.credential) continue
    try {
      const cat = await U.fetchCatalog(resolved.credential, region, { identity: 'product' })
      for (const m of cat.models) {
        if (m.multiplier !== 0) continue
        if (m.image || m.video) continue
        const id = region === 'cn' ? m.id : `wbglobal:${m.id}`
        models.push({ id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: `workbuddy-${region}`, _region: region })
      }
    } catch { /* catalog is best-effort */ }
  }
  // Always include the known lightweight models even if catalog lookup failed.
  const known = ['hy4flash-free', 'quick-answer', 'wb-lite']
  for (const id of known) if (!models.some(m => m.id === id)) {
    models.push({ id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'workbuddy-cn' })
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ object: 'list', data: models }))
}

/**
 * Build an ordered list of credentials to try for a request.
 *
 * 账号池「自动挑号」开启时（state.pool.enabled === true），池内账号按顺序轮用，
 * 失败时只对可换号的失败切下一个（见 lib/failures.cjs）。
 *
 * 关闭时，只用用户选中的那个账号（activeAccounts）——池里第一个作为未选时的
 * 默认，再退到桌面端/环境变量凭证；不轮用、不换号，失败如实回报。
 */
function chosenCandidate(region) {
  const state = S.readState()
  const active = String(state.activeAccounts?.[region] || '')
  const members = P.poolAccounts(region)
  const chosen = (active && members.find(a => String(a.accountId) === active)) || members[0]
  if (chosen) {
    const cred = S.normalizeCred(chosen, region) || chosen
    if (cred && cred.accessToken) {
      return { credential: cred, source: `pool:${chosen.accountId}`, owned: true, accountId: String(chosen.accountId), effectiveRegion: region }
    }
  }
  const found = S.resolveCredential(region)
  if (found && found.credential && found.credential.accessToken) return { ...found, effectiveRegion: region }
  return null
}

function candidatesFor(region, model) {
  const state = S.readState()
  if (state.pool?.enabled !== true) {
    const chosen = chosenCandidate(region) || (region === 'global' ? chosenCandidate('cn') : null)
    return chosen ? [chosen] : []
  }
  const out = []
  const pushPool = r => {
    for (const a of P.poolAccounts(r)) {
      const cred = S.normalizeCred(a, r) || a
      if (cred && cred.accessToken) out.push({ credential: cred, source: `pool:${a.accountId}`, owned: true, accountId: String(a.accountId), effectiveRegion: r })
    }
  }
  const pushBase = r => {
    const found = S.resolveCredential(r)
    if (found && found.credential && found.credential.accessToken) out.push({ ...found, effectiveRegion: r })
  }
  if (region === 'global') {
    const g = S.resolveCredential('global')
    const looksGlobal = /workbuddy\.ai|global/i.test(String(g.credential?.domain || ''))
    if (looksGlobal) { pushPool('global'); pushBase('global') }
    else if (process.env.PROXY_DEBUG) console.error('[bridge] no genuine global credential, appending cn candidates for', model)
    pushPool('cn'); pushBase('cn')
  } else {
    pushPool('cn'); pushBase('cn')
  }
  const seen = new Set()
  const unique = out.filter(c => { const t = c.credential.accessToken; if (seen.has(t)) return false; seen.add(t); return true })
  // 正在冷却/已耗尽的账号排到最后：下次请求直接用健康账号，不再先用冷却账号
  // 撞一次 429 才换号。
  return P.availableFirst(unique)
}

// 自动挑号只对「换一个账号就可能成功」的失败生效；模型繁忙、平台排队、
// 渠道校验、请求不合法四类不换号（见 lib/failures.cjs 的判定表）。

/** 失败账号之后、同一区域内第一个未冷却/未耗尽的池账号；没有则返回 null。 */
function nextHealthyAfter(candidates, failed, region) {
  const list = (candidates || []).filter(c => c.accountId && c.effectiveRegion === region)
  const from = list.findIndex(c => c.accountId === failed.accountId)
  for (let i = Math.max(0, from + 1); i < list.length; i++) {
    if (list[i].accountId !== failed.accountId && !P.isCooling(list[i].accountId)) return list[i]
  }
  return null
}

/**
 * 账号池开启时，若该区域的当前账号已经在冷却/耗尽，先把它切到第一个健康账号。
 * 覆盖两类情况：上次失败时池里没有健康账号（之后恢复了），以及旧版代理留下的
 * 冷却记录。返回是否发生了切换。
 */
function promoteCoolingActive(region) {
  try {
    const state = S.readState()
    if (state.pool?.enabled !== true) return false
    const active = String(state.activeAccounts?.[region] || '')
    if (!active || !P.isCooling(active)) return false
    const next = P.poolAccounts(region).find(a =>
      a.accessToken && String(a.accountId) !== active && !P.isCooling(a.accountId))
    if (!next) return false
    const rt = P.readRuntime()
    const wasExhausted = Boolean((rt.exhausted || {})[active])
    P.setActive(region, String(next.accountId))
    E.record({
      region,
      fromAccountId: active, fromNickname: P.nicknameFor(region, active),
      toAccountId: String(next.accountId), toNickname: P.nicknameFor(region, next.accountId),
      reason: wasExhausted ? '账号不可用' : '限流冷却',
      reasonCode: wasExhausted ? 'exhausted' : 'quota_exceeded',
      trigger: 'auto', status: 'ok',
    })
    return true
  } catch { return false }
}

async function handleChat(req, res) {
  let body
  try { body = JSON.parse(await readBody(req)) } catch (e) { return sendError(res, 400, 'client', 'invalid_request', 'invalid JSON body') }
  let { region, model } = regionForModel(body.model)
  const streamRequested = body.stream !== false // default to streaming

  const poolEnabled = S.readState().pool?.enabled === true
  if (poolEnabled) {
    // 国际区请求会回退到国内池，所以两个区域的当前账号都要保证不是冷却中的那个。
    for (const r of region === 'global' ? ['global', 'cn'] : [region]) promoteCoolingActive(r)
  }

  const candidates = candidatesFor(region, model)
  if (!candidates.length) {
    return sendError(res, 401, 'session_dead', 'session_dead', 'WorkBuddy credential not found — add an account in the WorkBuddy 控制中心 panel')
  }

  const upstreamBody = {
    model,
    messages: prepareMessages(body.messages),
    stream: true, // upstream hard-rejects stream:false (code 11101)
    max_tokens: Number(body.max_tokens || body.max_completion_tokens) || 4096,
  }
  if (body.temperature !== undefined) upstreamBody.temperature = body.temperature
  const effort = body.reasoning_effort ?? (body.reasoning && body.reasoning.effort)
  if (effort && effort !== 'auto') upstreamBody.reasoning_effort = effort
  if (Array.isArray(body.tools) && body.tools.length) {
    upstreamBody.tools = body.tools
    let tc = body.tool_choice
    if (tc && typeof tc === 'object' && tc.type) tc = tc.type === 'none' ? undefined : tc.function?.name || tc.type
    if (tc) upstreamBody.tool_choice = tc
  }

  let lastErr = { http: 502, type: 'server', code: 'server', message: 'no credential succeeded' }
  let failoverEvent = null // 本请求内因冷却/耗尽而发生的换号事件（结果需回填）
  const settle = (status, extra) => {
    if (!failoverEvent) return
    try { E.resolve(failoverEvent.id, status, extra) } catch { /* 记录失败不影响请求 */ }
    failoverEvent = null
  }
  for (const cand of candidates) {
    const effRegion = cand.effectiveRegion
    const base = strip(U.baseOf(effRegion, S.readState().cnBase || '', cand.credential?.domain || '').api)
    const url = `${base}/v2/chat/completions`
    let upstream
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers: officialHeaders(cand.credential, effRegion),
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(Number(process.env.PROXY_TIMEOUT_MS) || 180000),
      })
    } catch (e) {
      lastErr = { http: 502, type: 'server', code: 'server', message: `network error: ${e.message}` }
      continue
    }

    if (!upstream.ok || !upstream.body) {
      let msg = `upstream HTTP ${upstream.status}`, code = 0, parsed = null
      try {
        const t = await upstream.text()
        parsed = JSON.parse(t)
        msg = parsed.msg || parsed.message || parsed.error?.message || msg
        code = Number(parsed.code || 0) || 0
      } catch {}
      const k = errorKind(upstream.status, code, msg, parsed)
      lastErr = { http: k.http, type: k.type, code: k.code, message: msg }
      if (cand.accountId && F.isSwitchable(k.type)) {
        const secs = F.cooldownFor(k.type, parsed)
        if (secs === 0) P.markExhausted(cand.accountId); else P.markCooldown(cand.accountId, secs)
        // 上一次换号的目标账号也倒了：先把那条事件标成未成功，再记新的一条。
        settle('failed', { reason: reasonLabel(k.type) })
        // 账号池开启时，找到本区域内下一个健康的池账号，真正把当前账号切过去并记一条
        // 事件，这样「自动挑号」的结果在聊天栏详情页立即可见。
        const next = poolEnabled ? nextHealthyAfter(candidates, cand, effRegion) : null
        if (next && next.accountId !== cand.accountId) {
          P.setActive(effRegion, next.accountId)
          failoverEvent = E.record({
            region: effRegion,
            fromAccountId: cand.accountId,
            fromNickname: P.nicknameFor(effRegion, cand.accountId),
            toAccountId: next.accountId,
            toNickname: P.nicknameFor(effRegion, next.accountId),
            reason: reasonLabel(k.type),
            reasonCode: k.code,
            trigger: 'auto',
            status: 'pending',
          })
        }
        if (process.env.PROXY_DEBUG) console.error(`[bridge] account ${cand.accountId} ${k.type}; trying next (${candidates.length} candidates)`)
        continue
      }
      // 不换号的失败（模型繁忙/排队/请求不合法等）：请求到此为止。
      settle('failed', { reason: String(msg || k.type).slice(0, 120) })
      return sendError(res, k.http, k.type, k.code, msg)
    }

    // Success — clear any previous cooldown for a pool account.
    if (cand.accountId) P.clearRuntime(cand.accountId)
    settle('ok', {
      servedBy: String(cand.accountId || cand.source || ''),
      servedByNickname: cand.accountId ? P.nicknameFor(effRegion, cand.accountId) : '',
    })
    if (process.env.PROXY_DEBUG) console.error(`[bridge] served by ${cand.source} (${effRegion})`)

    // Non-streaming client: collect the upstream SSE and return one completion.
    if (!streamRequested) return relayNonStream(upstream.body, res, model, upstreamBody.messages)

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()
    return await relaySSE(upstream.body, res, model, upstreamBody.messages)
  }
  settle('failed', { reason: `${lastErr.message || '所有账号均不可用'}`.slice(0, 120) })
  return sendError(res, lastErr.http, lastErr.type, lastErr.code, lastErr.message)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => { size += c.length; if (size > 32 * 1024 * 1024) { reject(new Error('body too large')); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Relay upstream SSE frames, repairing broken \n\n boundaries. */
async function relaySSE(src, res, model, messages) {
  const reader = src.getReader ? src.getReader() : null
  const decoder = new TextDecoder()
  let buffer = ''
  let sawDone = false
  const push = chunk => {
    buffer += decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      let frame = buffer.slice(0, idx + 2)
      buffer = buffer.slice(idx + 2)
      // Normalise lines: upstream occasionally emits data:{...}\n without \n\n.
      frame = frame.replace(/\r/g, '')
      if (frame.includes('[DONE]')) sawDone = true
      if (!res.write(frame)) throw new Error('client closed')
    }
  }
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        push(value)
      }
    } else {
      for await (const chunk of src) push(chunk)
    }
    if (buffer.trim()) {
      if (buffer.includes('[DONE]')) sawDone = true
      res.write(buffer.endsWith('\n\n') ? buffer : `${buffer.replace(/\s+$/, '')}\n\n`)
    }
    if (!sawDone) res.write('data: [DONE]\n\n')
  } catch (e) {
    // best-effort: client likely disconnected
  } finally {
    try { res.end() } catch {}
  }
}

/** Collect upstream SSE and emit one non-streaming chat.completion. */
async function relayNonStream(src, res, model, messages) {
  const reader = src.getReader ? src.getReader() : null
  const decoder = new TextDecoder()
  let buffer = '', content = '', reasoning = '', toolCalls = [], usage = null, gotModel = model
  const toolMap = new Map()
  const processFrame = frame => {
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      let j
      try { j = JSON.parse(payload) } catch { continue }
      if (j.model) gotModel = j.model
      if (j.usage) usage = j.usage
      for (const c of j.choices || []) {
        const d = c.delta || c.message || {}
        if (d.content) content += d.content
        if (d.reasoning_content) reasoning += d.reasoning_content
        for (const tc of d.tool_calls || []) {
          const idx = tc.index ?? 0
          const cur = toolMap.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.function.name += tc.function.name
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
          toolMap.set(idx, cur)
        }
      }
    }
  }
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let i
        while ((i = buffer.indexOf('\n\n')) >= 0) { processFrame(buffer.slice(0, i)); buffer = buffer.slice(i + 2) }
      }
    } else {
      for await (const chunk of src) {
        buffer += decoder.decode(chunk, { stream: true })
        let i
        while ((i = buffer.indexOf('\n\n')) >= 0) { processFrame(buffer.slice(0, i)); buffer = buffer.slice(i + 2) }
      }
    }
    if (buffer.trim()) processFrame(buffer)
    const message = { role: 'assistant', content }
    if (reasoning) message.reasoning_content = reasoning
    toolCalls = [...toolMap.values()]
    if (toolCalls.length) message.tool_calls = toolCalls
    const out = {
      id: `chatcmpl-${uuid().replace(/-/g, '').slice(0, 24)}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: gotModel,
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
      usage,
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(out))
  } catch (e) {
    sendError(res, 502, 'server', 'server', e.message)
  }
}

/* ------------------------------- server ------------------------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`)
  // Public, localhost-only probe: lets the injector / proxy_start confirm which
  // key THIS process is holding before ZCode gets a 401 on the first message.
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({
      ok: true, service: 'workbuddy-openai-bridge', pid: process.pid,
      region: DEFAULT_REGION, apiKeyHash: API_KEY_HASH,
      modelCount: (proxyConfig.freeModels || []).length,
      pool: { cn: P.poolSummary('cn'), global: P.poolSummary('global') },
      switchEvent: E.read().last,
    }))
  }
  if (!authorized(req)) return sendError(res, 401, 'session_dead', 'invalid_api_key', 'invalid API key')
  try {
    if (url.pathname === '/v1/models' && req.method === 'GET') return await handleModels(req, res)
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') return await handleChat(req, res)
    sendError(res, 404, 'client', 'not_found', `unknown endpoint ${url.pathname}`)
  } catch (e) {
    sendError(res, 500, 'server', 'server', e.message)
  }
})

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`port ${PORT} is already in use — another WorkBuddy bridge may be running; stop it and retry`)
    process.exit(0)
  }
  throw e
})

server.listen(PORT, HOST, () => {
  console.log(`WorkBuddy OpenAI bridge listening on http://${HOST}:${PORT}/v1`)
  console.log(`default region: ${DEFAULT_REGION}; apiKey configured: ${API_KEY ? 'yes' : 'no'}`)
  console.log(`credential (cn): ${S.resolveCredential('cn').source || 'none'}`)
})
