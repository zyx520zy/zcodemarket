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

async function fetchCheckinStatus(credential, region) {
  const r = await request(billingBase(credential, region) + '/v2/billing/meter/checkin-activity-status', {
    method: 'POST', headers: billingHeaders(credential, { region }), body: {},
  })
  return r.data ?? r
}

async function dailyCheckin(credential, region) {
  const r = await request(billingBase(credential, region) + '/v2/billing/meter/daily-checkin', {
    method: 'POST', headers: billingHeaders(credential, { region }), body: {},
  })
  return r.data ?? r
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
  regionOfDomain, globalBase,
}
