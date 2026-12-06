'use strict'
/**
 * WorkBuddy upstream client — zero dependencies, Node 18+ built-ins only.
 * Faithful port of dsh-connect-workbuddy v5.38.1's network contract:
 *   CN  https://copilot.tencent.com  (catalog/chat/busy/credits)
 *   CN billing https://www.codebuddy.cn
 *   GLOBAL https://www.workbuddy.ai or https://www.codebuddy.ai (follows the
 *   credential's own domain; tokens are not interchangeable across brands)
 * Reference: dsh-connect-workbuddy src/upstream.ts (credits, billing headers).
 */
const crypto = require('crypto')
const { CN_BILLING_BASE, CN_CHAT_BASE, globalBase, regionOfDomain } = require('./region.cjs')

const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
const APP_UA = 'WorkBuddy/5.8.3'
const APP_VERSION = '5.8.3'
const TIMEOUT_MS = 20000

const BASES = {
  cn: { api: CN_CHAT_BASE, billing: CN_BILLING_BASE },
  global: { api: 'https://www.workbuddy.ai', billing: 'https://www.workbuddy.ai' },
}

class WorkBuddyError extends Error {
  constructor(message, code, status, data) {
    super(message); this.name = 'WorkBuddyError'
    this.code = code; this.status = status; this.data = data
  }
}

function baseOf(region, override = '', domain = '') {
  const key = region === 'global' ? 'global' : 'cn'
  if (key === 'global') {
    const base = globalBase(domain)
    return { api: base, billing: base }
  }
  const b = BASES.cn
  return { api: String(override || '').trim().replace(/\/+$/, '') || b.api, billing: b.billing }
}

/** Billing host follows the credential's own domain (CN override still applies to CN). */
function billingBase(credential, region, cnBase = '') {
  return baseOf(region, cnBase, (credential && credential.domain) || '').billing
}

function authHeaders(credential, { region = 'cn', identity = 'cli', extra = {} } = {}) {
  const h = {
    'User-Agent': identity === 'app' ? APP_UA : identity === 'product' ? PRODUCT_UA : CLIENT_UA,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    Authorization: `Bearer ${credential.accessToken || ''}`,
  }
  const uid = credential.uid || credential.accountId || ''
  const eid = credential.enterpriseId || ''
  if (uid) h['X-User-Id'] = uid
  if (eid) { h['X-Enterprise-Id'] = eid; h['X-Tenant-Id'] = eid }
  // Send the credential's own domain. Hardcoding `codebuddy.cn` here while the
  // token was issued for `www.workbuddy.cn` (and vice versa) makes the gateway
  // answer as the wrong tenant.
  h['X-Domain'] = String(credential.domain || '').trim() || (region === 'global' ? 'workbuddy.ai' : 'codebuddy.cn')
  return { ...h, ...extra }
}

/**
 * Billing request headers. The official app's billing path carries a browser-
 * shaped identity (UA, Origin/Referer, X-CodeBuddy-Request, Accept-Language)
 * in addition to the bearer token. Without it the international gateway
 * answers an HTML 401 at the openresty edge even for a valid token.
 */
function billingHeaders(credential, { region = 'cn', cnBase = '' } = {}) {
  const base = billingBase(credential, region, cnBase)
  return {
    ...authHeaders(credential, { region }),
    'User-Agent': APP_UA,
    'Origin': base,
    'Referer': base + '/',
    'Accept-Language': region === 'global' ? 'en-US' : 'zh-CN',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': APP_VERSION,
    'X-Product': 'WorkBuddy',
  }
}

async function envelope(response) {
  const text = await response.text()
  let body
  try { body = JSON.parse(text) } catch { throw new WorkBuddyError(`non-JSON response (HTTP ${response.status})`, undefined, response.status) }
  if (!response.ok) throw new WorkBuddyError(`HTTP ${response.status}: ${body.msg || body.message || text.slice(0, 200)}`, body.code, response.status, body)
  if (body.code !== undefined && body.code !== 0) {
    if (body.code === 14018 || /credits? (exhausted|not enough)/i.test(body.msg || '')) {
      throw new WorkBuddyError('账号额度已用尽，请购买加量包或更换账号。', body.code, response.status, body)
    }
    throw new WorkBuddyError(body.msg || body.message || `upstream error ${body.code}`, body.code, response.status, body)
  }
  return body
}

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = TIMEOUT_MS } = {}) {
  let response
  try {
    response = await fetch(url, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) { throw new WorkBuddyError(`network error: ${e.message || e}`) }
  return envelope(response)
}

async function fetchCatalog(credential, region, { cnBase = '', identity = 'product', path = '' } = {}) {
  const base = baseOf(region, cnBase, (credential && credential.domain) || '')
  const route = path || '/v3/config'
  const body = await request(base.api + route, { headers: authHeaders(credential, { region, identity }) })
  const data = body.data && typeof body.data === 'object' ? body.data : body
  const models = Array.isArray(data.models) ? data.models : Array.isArray(data.data?.models) ? data.data.models : []
  return { raw: body, models: models.map(normalizeModel), promotions: data.promotions || data.promotion || [] }
}

function parseMultiplier(raw) {
  if (typeof raw === 'number') return raw
  const m = String(raw ?? '').match(/x?\s*([0-9]*\.?[0-9]+)/)
  return m ? Number(m[1]) : undefined
}

function normalizeModel(raw) {
  const id = String(raw.id ?? raw.model ?? raw.name ?? '')
  const caps = raw.capabilities || raw.tags || []
  const capList = Array.isArray(caps) ? caps.map(String) : []
  return {
    id,
    name: String(raw.name ?? raw.displayName ?? id),
    multiplier: parseMultiplier(raw.credits ?? raw.multiplier ?? raw.credit),
    contextWindow: raw.contextWindow ?? raw.context_window,
    maxTokens: raw.maxTokens ?? raw.max_tokens,
    capabilities: capList,
    image: capList.some(c => /image/i.test(c)),
    video: capList.some(c => /video/i.test(c)),
    raw,
  }
}

function formatInstant(date) {
  const p = n => String(n).padStart(2, '0')
  return `${date.getFullYear().toString().padStart(4, '0')}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

const CREDIT_SOON_MS = 7 * 86400000
const round2 = (n) => Math.round(n * 100) / 100

function parseDateValue(raw) {
  if (typeof raw === 'number' && raw > 1000000000000) return raw
  if (typeof raw === 'string' && raw !== '') {
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

/**
 * Parse `/v2/billing/meter/get-user-resource`.
 *
 * The balance is the CYCLE family (`CycleCapacityRemain`), not `Remain`: the
 * old port read `Remain`/`Credit`, which the response does not carry, and
 * reported 0 on an account with 1481.8 credits. `*Precise` strings keep the
 * fraction the integer field drops. `CapacityType === 4` is a monthly
 * resource (never expires, resets at CycleEndTime); anything else is a
 * one-off gift whose `ExpiredTime` decides usefulness.
 */
function parseCreditAccounts(payload, nowMs = Date.now()) {
  const wrapper = payload && payload.data && typeof payload.data === 'object' ? payload.data : (payload || {})
  const resp = wrapper.Response && typeof wrapper.Response === 'object' ? wrapper.Response : wrapper
  const d = resp.Data && typeof resp.Data === 'object' ? resp.Data : resp
  const accounts = Array.isArray(d.Accounts) ? d.Accounts : []
  const numberField = (account, key) => (typeof account[key] === 'number' ? account[key] : 0)
  const preciseField = (account, key) => {
    const precise = account[`${key}Precise`]
    if (typeof precise === 'string' && precise !== '') {
      const parsed = Number.parseFloat(precise)
      if (Number.isFinite(parsed)) return parsed
    }
    if (typeof precise === 'number' && Number.isFinite(precise)) return precise
    return numberField(account, key)
  }
  let total = 0
  let expiringSoon = 0
  let nearestExpiryMs
  const packages = []
  for (const raw of accounts) {
    if (!raw || typeof raw !== 'object') continue
    const monthly = numberField(raw, 'CapacityType') === 4
    const size = preciseField(raw, 'CycleCapacitySize') || preciseField(raw, 'CapacitySize')
    const hasCycle = raw.CycleCapacityRemain !== undefined || raw.CycleCapacityRemainPrecise !== undefined
    const remain = Math.max(0, hasCycle ? preciseField(raw, 'CycleCapacityRemain') : preciseField(raw, 'CapacityRemain'))
    const cycleEndMs = parseDateValue(raw.CycleEndTime)
    const expiresAtMs = monthly ? undefined : parseDateValue(raw.ExpiredTime) ?? cycleEndMs
    const refreshAtMs = monthly && cycleEndMs !== undefined ? cycleEndMs + 1000 : undefined
    // Drop exhausted or expired one-off gifts; monthly resources are always kept.
    if (!monthly && (remain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) continue
    total += remain
    if (expiresAtMs !== undefined) {
      if (nearestExpiryMs === undefined || expiresAtMs < nearestExpiryMs) nearestExpiryMs = expiresAtMs
      if (expiresAtMs - nowMs <= CREDIT_SOON_MS) expiringSoon += remain
    }
    packages.push({
      packageName: typeof raw.PackageName === 'string' && raw.PackageName ? raw.PackageName : '(unnamed)',
      remain: round2(remain),
      size: round2(size),
      monthly,
      capacityType: numberField(raw, 'CapacityType'),
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      ...(refreshAtMs === undefined ? {} : { refreshAtMs }),
      ...(typeof raw.ExpiredTime === 'string' && raw.ExpiredTime ? { endAt: raw.ExpiredTime } : {}),
      ...(monthly && typeof raw.CycleEndTime === 'string' && raw.CycleEndTime ? { endAt: raw.CycleEndTime } : {}),
    })
  }
  return {
    total: round2(total),
    expiringSoon: round2(expiringSoon),
    packages,
    ...(nearestExpiryMs === undefined ? {} : { nearestExpiryMs }),
  }
}

async function fetchCredits(credential, region, { cnBase = '' } = {}) {
  const base = billingBase(credential, region, cnBase)
  const headers = billingHeaders(credential, { region, cnBase })
  if (credential.enterpriseId) {
    const r = await request(base + '/billing/meter/get-enterprise-user-usage', {
      method: 'POST', headers, body: {},
    })
    const d = r.data || {}
    const inner = d.Data && typeof d.Data === 'object' ? d.Data : d
    const limit = Number(inner.limitNum), used = Number(inner.credit)
    if (!Number.isFinite(limit) || !Number.isFinite(used)) throw new WorkBuddyError('enterprise credit: no readable balance')
    const remain = Math.max(0, limit - used)
    return {
      region, total: round2(remain), expiringSoon: 0,
      packages: [{
        packageName: '企业积分', remain: round2(remain), size: round2(limit), monthly: true,
        ...(typeof inner.cycleResetTime === 'string' ? { endAt: inner.cycleResetTime } : {}),
      }],
    }
  }
  const now = new Date()
  const r = await request(base + '/v2/billing/meter/get-user-resource', {
    method: 'POST',
    headers,
    body: {
      PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3],
      PackageEndTimeRangeBegin: formatInstant(now),
      // Upstream uses a 100-year window; a shorter one silently drops packages
      // whose expiry lies beyond it.
      PackageEndTimeRangeEnd: formatInstant(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
    },
  })
  return { region, ...parseCreditAccounts(r, Date.now()) }
}

/**
 * `/v2/billing/meter/checkin-activity-status`：今天的签到状态（只读）。
 * 字段名与上游一致（snake_case）；解析成 camelCase，另保留 raw。
 */
async function fetchCheckinStatus(credential, region, { cnBase = '' } = {}) {
  const r = await request(billingBase(credential, region, cnBase) + '/v2/billing/meter/checkin-activity-status', {
    method: 'POST', headers: billingHeaders(credential, { region, cnBase }), body: {},
  })
  const data = r.data && typeof r.data === 'object' ? r.data : {}
  const n = (key) => (typeof data[key] === 'number' ? data[key] : 0)
  return {
    active: data.active === true,
    todayCheckedIn: data.today_checked_in === true,
    streakDays: n('streak_days'),
    dailyCredit: n('daily_credit'),
    todayCredit: n('today_credit'),
    isStreakDay: data.is_streak_day === true,
    nextStreakDay: n('next_streak_day'),
    streakBonusDays: n('streak_bonus_days'),
    streakBonusCredit: n('streak_bonus_credit'),
    ...(typeof data.claim_button_text === 'string' && data.claim_button_text
      ? { claimButtonText: data.claim_button_text } : {}),
    raw: data,
  }
}

/** `/v2/billing/meter/daily-checkin`：领取今日签到。 */
async function dailyCheckin(credential, region, { cnBase = '' } = {}) {
  const r = await request(billingBase(credential, region, cnBase) + '/v2/billing/meter/daily-checkin', {
    method: 'POST', headers: billingHeaders(credential, { region, cnBase }), body: {},
  })
  const data = r.data && typeof r.data === 'object' ? r.data : {}
  const n = (key) => (typeof data[key] === 'number' ? data[key] : 0)
  return {
    credit: n('credit'),
    streakDays: n('streak_days'),
    isStreakDay: data.is_streak_day === true,
    raw: data,
  }
}

/* ------------------------------------------------------------------------- *
 * 成长中心（国内版/国际版共用，宿主跟凭证域走）
 *   GET  /v2/activity/growth/heatmap   → data.today.{is_active,score,date,status_text}
 *   GET  /activity/growth/streak       → data.{streak,makeup_cards,redemption_status}
 *   POST /activity/growth/redeem       body {"tier":"7d"|"14d"|"28d","client_token":"<uuid>"}
 * 读接口先试 /v2 前缀、404 再试裸路径；兑换（写）固定裸路径。
 * ------------------------------------------------------------------------- */

/** 读取一个成长中心只读接口；两种前缀都失败时返回 undefined。 */
async function readGrowthData(credential, region, barePath, { cnBase = '', fetchImpl } = {}) {
  const base = billingBase(credential, region, cnBase)
  const doFetch = fetchImpl || fetch
  for (const path of [`/v2${barePath}`, barePath]) {
    let response
    try {
      response = await doFetch(base + path, {
        method: 'GET',
        headers: billingHeaders(credential, { region, cnBase }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch { continue }
    if (!response.ok) {
      if (response.status === 404) continue
      return undefined
    }
    let body
    try { body = JSON.parse(await response.text()) } catch { return undefined }
    if (!body || body.code !== 0) return undefined
    return body.data && typeof body.data === 'object' ? body.data : {}
  }
  return undefined
}

/** 今天的活跃热力格：是否已活跃、得分。读不到返回 undefined。 */
async function fetchGrowthToday(credential, region, opts = {}) {
  const data = await readGrowthData(credential, region, '/activity/growth/heatmap', opts)
  if (!data) return undefined
  const today = data.today && typeof data.today === 'object' ? data.today : undefined
  if (!today) return undefined
  return {
    date: typeof today.date === 'string' ? today.date : '',
    isActive: today.is_active === true,
    score: typeof today.score === 'number' ? today.score : 0,
    ...(typeof today.status_text === 'string' && today.status_text ? { statusText: today.status_text } : {}),
  }
}

/** 连签与可兑档位：availableTiers 只含上游标记为 available 的档位。 */
async function fetchGrowthStreak(credential, region, opts = {}) {
  const data = await readGrowthData(credential, region, '/activity/growth/streak', opts)
  if (!data) return undefined
  const streak = data.streak && typeof data.streak === 'object' ? data.streak : {}
  const redemption = data.redemption_status && typeof data.redemption_status === 'object' ? data.redemption_status : {}
  const cards = data.makeup_cards && typeof data.makeup_cards === 'object' ? data.makeup_cards : {}
  const n = (obj, key) => (typeof obj[key] === 'number' ? obj[key] : 0)
  const availableTiers = ['7d', '14d', '28d'].filter(tier => redemption[`tier_${tier}_status`] === 'available')
  return {
    days: n(streak, 'days'),
    monthTotalDays: n(streak, 'month_total_days'),
    monthConsumedDays: n(streak, 'month_consumed_days'),
    ...(typeof streak.next_tier === 'string' && streak.next_tier ? { nextTier: streak.next_tier } : {}),
    nextTierRemaining: n(streak, 'next_tier_remaining'),
    availableTiers,
    makeupCardBalance: n(cards, 'balance'),
  }
}

/**
 * 兑换一个连签档位。调用方只应传入上游标记 available 的档位。
 * 必须带 client_token（幂等键）：没有它网关在参数校验阶段就 400，且不会真正兑换。
 */
async function redeemGrowthTier(credential, region, tier, { cnBase = '' } = {}) {
  const r = await request(billingBase(credential, region, cnBase) + '/activity/growth/redeem', {
    method: 'POST',
    headers: billingHeaders(credential, { region, cnBase }),
    body: { tier: String(tier), client_token: crypto.randomUUID() },
  })
  const data = r.data && typeof r.data === 'object' ? r.data : {}
  const n = (key) => (typeof data[key] === 'number' ? data[key] : 0)
  return {
    tier: String(tier),
    credit: n('credit_granted') || n('credit'),
    energy: n('energy_granted') || n('energy'),
    cards: n('cards_granted'),
    chances: n('chances_granted'),
    raw: data,
  }
}

/** 把会话链接规范成 ACP 端点；已带 /acp 或 /api/v1/acp 时不重复追加。 */
function resolveAcpEndpoint(link) {
  const value = String(link || '').trim().replace(/^http:\/\//i, 'https://').replace(/\/+$/, '')
  if (!value) return ''
  if (/\/api\/v1\/acp$/.test(value) || /\/acp$/.test(value)) return value
  return `${value}/api/v1/acp`
}

/** 从 SSE 文本里找指定 id 的 JSON-RPC 结果；有 error 则抛出。 */
function rpcResultFromSse(text, id) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    let message
    try { message = JSON.parse(trimmed.slice(5).trim()) } catch { continue }
    if (!message || typeof message !== 'object' || message.id !== id) continue
    if (message.error !== undefined) throw new Error(`ACP RPC error: ${String(message.error).slice(0, 200)}`)
    return message.result && typeof message.result === 'object' ? message.result : {}
  }
  return undefined
}

/**
 * 通过控制台 ACP 会话发一条短对话，点亮「今日活跃」。
 * 这是唯一被上游计为「真实对话」从而点亮热力图的通道；普通 /v2/chat 不计。
 */
async function sendAcpSession(credential, region, { cnBase = '', model, prompt = '你好', fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch
  const host = billingBase(credential, region, cnBase)
  const headers = (token) => ({
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'x-codebuddy-request': '1',
    'x-client-platform': 'web',
    'user-agent': APP_UA,
    authorization: `Bearer ${token}`,
    origin: host,
    referer: `${host}/`,
  })

  // 1) 创建会话。部分版本不接受 plugins 字段，400/404 时去掉重试一次。
  let created
  let lastError = ''
  for (const withPlugins of [true, false]) {
    const body = { prompt, model }
    if (withPlugins) body.plugins = []
    try {
      const response = await doFetch(`${host}/console/as/conversations/`, {
        method: 'POST', headers: headers(credential.accessToken), body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      })
      if (response.ok) {
        let parsed
        try { parsed = await response.json() } catch { parsed = undefined }
        created = parsed && typeof parsed === 'object' ? parsed : undefined
        break
      }
      lastError = `HTTP ${response.status}`
      if (response.status !== 400 && response.status !== 404) break
    } catch (e) { lastError = String(e && e.message || e); break }
  }
  if (!created) throw new Error(`ACP create conversation failed: ${lastError || 'unknown'}`)

  const data = created.data && typeof created.data === 'object' ? created.data : created
  const id = String(data.id ?? data.conversationId ?? (data.info && data.info.id) ?? '')
  if (!id) throw new Error('ACP create response had no conversation id')

  // 2) 创建响应没带 session 时，单独取一次。
  let session = data.session && typeof data.session === 'object' ? data.session : undefined
  if (!session || typeof session.link !== 'string' || typeof session.token !== 'string') {
    const response = await doFetch(`${host}/console/as/conversations/${encodeURIComponent(id)}/session`, {
      method: 'GET', headers: headers(credential.accessToken), signal: AbortSignal.timeout(60000),
    })
    if (!response.ok) throw new Error(`ACP fetch session failed: HTTP ${response.status}`)
    const parsed = await response.json().catch(() => ({}))
    session = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
  }

  const link = resolveAcpEndpoint(session?.link ?? session?.endpoint ?? '')
  const sessionToken = String(session?.token ?? session?.accessToken ?? '')
  const sessionId = String(session?.sessionId ?? session?.session_id ?? '')
  if (!link || !sessionToken || !sessionId) throw new Error('ACP session response missing link/token/sessionId')

  // 3) 打开 SSE 连接，从响应头拿 acp-connection-id。
  const openResponse = await doFetch(link, {
    method: 'GET',
    headers: { ...headers(sessionToken), accept: 'text/event-stream' },
    signal: AbortSignal.timeout(60000),
  })
  const connectionId = openResponse.headers.get('acp-connection-id') || ''
  try { await openResponse.body?.cancel() } catch { /* 只要响应头 */ }
  if (!connectionId) throw new Error('ACP SSE response missing acp-connection-id')

  // 4) initialize + session/prompt。
  const rpc = async (method, params, rpcId) => {
    const response = await doFetch(link, {
      method: 'POST',
      headers: { ...headers(sessionToken), accept: 'application/json, text/event-stream', 'acp-connection-id': connectionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }),
      signal: AbortSignal.timeout(60000),
    })
    if (!response.ok) throw new Error(`ACP RPC ${method} failed: HTTP ${response.status}`)
    rpcResultFromSse(await response.text(), rpcId)
  }
  await rpc('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'zcode-workbuddy-connect', version: '0.4.5' },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      _meta: { 'codebuddy.ai': { question: false, terminalOutput: false } },
    },
  }, 1)
  await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, 2)

  // 关闭连接是尽力而为：失败不能把一次已点亮的会话变失败。
  try {
    await doFetch(link, {
      method: 'DELETE',
      headers: { ...headers(sessionToken), 'acp-connection-id': connectionId },
      signal: AbortSignal.timeout(10000),
    })
  } catch { /* ignore */ }

  return id
}

/**
 * 确保账号今天活跃。已活跃则不发会话；发完轮询热力图确认落库。
 * 返回 { status: 'already-active'|'activated'|'failed', score?, conversationId?, reason? }。
 */
async function activateGrowth(credential, region, opts = {}) {
  const { cnBase = '', model = 'wb-lite', prompt = '你好', fetchImpl, verifyAttempts = 3, verifyIntervalMs = 1500 } = opts
  const sleep = opts.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)))
  let before
  try { before = await fetchGrowthToday(credential, region, { cnBase, fetchImpl }) } catch { before = undefined }
  if (before && before.isActive === true) return { status: 'already-active', score: before.score }
  let conversationId
  try {
    conversationId = await sendAcpSession(credential, region, { cnBase, model, prompt, fetchImpl })
  } catch (e) {
    return { status: 'failed', reason: String(e && e.message || e) }
  }
  for (let i = 0; i < Math.max(1, verifyAttempts); i += 1) {
    if (i > 0) await sleep(verifyIntervalMs)
    let now
    try { now = await fetchGrowthToday(credential, region, { cnBase, fetchImpl }) } catch { now = undefined }
    if (now && now.isActive === true) return { status: 'activated', score: now.score, conversationId }
  }
  return { status: 'failed', conversationId, reason: '会话已发送，但今日热力图仍显示未活跃' }
}

async function fetchBusy(credential, region, models = 'wb-lite') {
  const base = baseOf(region, '', (credential && credential.domain) || '')
  const list = (Array.isArray(models) ? models : [models]).map(String).filter(Boolean)
  const r = await request(base.api + '/v2/chat/busy', {
    method: 'POST', headers: authHeaders(credential, { region }), body: { models: list },
  })
  // Upstream: { data: [{ model, busy_level }] }; CN only (global answers 404).
  const entries = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.data) ? r.data.data : []
  const levels = {}
  for (const entry of entries) {
    if (entry && typeof entry.model === 'string' && entry.model) levels[entry.model] = entry.busy_level
  }
  return { models: list, levels, raw: entries }
}

/** Non-streaming chat completion (used by codebuddy_ask / pool probe). */
async function chat(credential, region, { model = 'wb-lite', messages = [], maxTokens = 1024, effort, baseUrl = '' } = {}) {
  const base = baseOf(region, baseUrl, (credential && credential.domain) || '')
  const body = { model, messages, stream: false, max_tokens: maxTokens }
  if (effort) body.reasoning_effort = effort
  const r = await request(base.api + '/v2/chat/completions', {
    method: 'POST', headers: authHeaders(credential, { region, identity: 'product' }), body,
    timeoutMs: 120000,
  })
  const d = r.data ?? r
  const choices = Array.isArray(d.choices) ? d.choices : []
  const text = choices.map(c => c.message?.content ?? c.text ?? '').join('\n').trim()
  return { text, usage: d.usage, model: d.model || model, raw: d }
}

module.exports = {
  BASES, CLIENT_UA, PRODUCT_UA, APP_UA, APP_VERSION, WorkBuddyError,
  baseOf, billingBase, authHeaders, billingHeaders, request, envelope,
  fetchCatalog, normalizeModel, parseMultiplier, parseCreditAccounts,
  fetchCredits, fetchCheckinStatus, dailyCheckin, fetchBusy, chat, formatInstant,
  fetchGrowthToday, fetchGrowthStreak, redeemGrowthTier,
  resolveAcpEndpoint, rpcResultFromSse, sendAcpSession, activateGrowth,
  regionOfDomain, globalBase,
}
