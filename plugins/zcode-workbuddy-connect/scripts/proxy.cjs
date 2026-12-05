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

function errorKind(status, code, msg) {
  const text = String(msg || '')
  if (code === 14018 || /credits? (exhausted|not enough)/i.test(text)) return { http: 402, type: 'hard_credit', code: 'hard_credit' }
  if (code === 14003 || /busy/i.test(text)) return { http: 429, type: 'model_busy', code: 'model_busy' }
  if (status === 429 || code === 6004 || /rate.?limit|频率限制/i.test(text)) return { http: 429, type: 'quota_exceeded', code: 'quota_exceeded' }
  if (code === 11128 || /unapproved channel|渠道校验|conversation id/i.test(text)) return { http: 400, type: 'channel_reject', code: 'channel_reject' }
  if (code === 11140 || /account restricted|账号受限/i.test(text)) return { http: 403, type: 'account_restricted', code: 'account_restricted' }
  if (/policy|策略|reject/i.test(text)) return { http: 403, type: 'policy_reject', code: 'policy_reject' }
  if (status === 401 || /auth|token|登录/i.test(text)) return { http: 401, type: 'session_dead', code: 'session_dead' }
  return { http: 502, type: 'server', code: 'server' }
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
 * Pool accounts come first (so accounts added in the settings panel are used
 * automatically), followed by the desktop/env credential. For a global model
 * with no genuine global credential, CN candidates are appended because most
 * "global free" models are credit=0 on the CN endpoint too.
 */
function candidatesFor(region, model) {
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
  return out.filter(c => { const t = c.credential.accessToken; if (seen.has(t)) return false; seen.add(t); return true })
}

// An account-switch can fix these; a malformed request or channel rejection cannot.
const SWITCHABLE = new Set(['hard_credit', 'quota_exceeded', 'session_dead', 'account_restricted', 'model_busy'])

function cooldownFor(kind, parsed) {
  if (kind === 'hard_credit' || kind === 'session_dead' || kind === 'account_restricted') return 0 // mark exhausted
  if (kind === 'model_busy') return 60
  if (kind === 'quota_exceeded') {
    const resetAt = Number(parsed?.data?.resetAt || parsed?.resetAt || 0)
    if (resetAt) return Math.max(30, Math.min(86400, Math.ceil((resetAt * 1000 - Date.now()) / 1000)))
    return 300
  }
  return 60
}

async function handleChat(req, res) {
  let body
  try { body = JSON.parse(await readBody(req)) } catch (e) { return sendError(res, 400, 'client', 'invalid_request', 'invalid JSON body') }
  let { region, model } = regionForModel(body.model)
  const streamRequested = body.stream !== false // default to streaming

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
      const k = errorKind(upstream.status, code, msg)
      lastErr = { http: k.http, type: k.type, code: k.code, message: msg }
      if (cand.accountId && SWITCHABLE.has(k.type)) {
        const secs = cooldownFor(k.type, parsed)
        if (secs === 0) P.markExhausted(cand.accountId); else P.markCooldown(cand.accountId, secs)
        if (process.env.PROXY_DEBUG) console.error(`[bridge] account ${cand.accountId} ${k.type}; trying next (${candidates.length} candidates)`)
        continue
      }
      return sendError(res, k.http, k.type, k.code, msg)
    }

    // Success — clear any previous cooldown for a pool account.
    if (cand.accountId) P.clearRuntime(cand.accountId)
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
