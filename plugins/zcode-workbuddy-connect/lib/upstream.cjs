'use strict'
/**
 * WorkBuddy upstream client — zero dependencies, Node 18+ built-ins only.
 * Faithful port of dsh-connect-workbuddy v5.38.0's network contract:
 *   CN  https://copilot.tencent.com  (catalog/chat/busy/credits)
 *   CN billing https://www.codebuddy.cn
 *   GLOBAL https://www.workbuddy.ai
 * Reference: _ref/package/lib/host-heartbeat-rvLHV3xr.js lines 3755-3909, 4860-4904, 8000-8924.
 */
const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
const APP_UA = 'WorkBuddy/5.8.3'
const TIMEOUT_MS = 20000

const BASES = {
  cn: { api: 'https://copilot.tencent.com', billing: 'https://www.codebuddy.cn' },
  global: { api: 'https://www.workbuddy.ai', billing: 'https://www.workbuddy.ai' },
}

class WorkBuddyError extends Error {
  constructor(message, code, status, data) {
    super(message); this.name = 'WorkBuddyError'
    this.code = code; this.status = status; this.data = data
  }
}

function baseOf(region, override = '') {
  const key = region === 'global' ? 'global' : 'cn'
  const b = BASES[key]
  return { api: String(override || '').trim().replace(/\/+$/, '') || b.api, billing: b.billing }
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
  if (uid) h['X-User-Id'] = uid; else h['X-User-Id'] = ''
  if (eid) h['X-Enterprise-Id'] = eid; else h['X-Enterprise-Id'] = ''
  if (region === 'global') {
    h['X-Tenant-Id'] = credential.tenantId || ''
    h['X-Domain'] = 'workbuddy.ai'
  } else {
    h['X-Domain'] = 'codebuddy.cn'
  }
  return { ...h, ...extra }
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
  const base = baseOf(region, cnBase)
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

async function fetchCredits(credential, region) {
  const base = baseOf(region)
  if (credential.enterpriseId) {
    const r = await request(base.billing + '/billing/meter/get-enterprise-user-usage', {
      method: 'POST', headers: authHeaders(credential, { region }), body: {},
    })
    const d = r.data || {}
    const inner = d.Data && typeof d.Data === 'object' ? d.Data : d
    const limit = Number(inner.limitNum), used = Number(inner.credit)
    if (!Number.isFinite(limit) || !Number.isFinite(used)) throw new WorkBuddyError('enterprise credit: no readable balance')
    return {
      region, total: Math.max(0, limit - used), expiringSoon: 0,
      packages: [{ packageName: '企业积分', remain: Math.max(0, limit - used), size: limit, monthly: true, refreshAt: inner.cycleResetTime }],
    }
  }
  const now = new Date()
  const r = await request(base.billing + '/v2/billing/meter/get-user-resource', {
    method: 'POST',
    headers: authHeaders(credential, { region }),
    body: {
      PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3],
      PackageEndTimeRangeBegin: formatInstant(now),
      PackageEndTimeRangeEnd: formatInstant(new Date(now.getTime() + 3185136e6)),
    },
  })
  const wrapper = r.data || {}
  const resp = wrapper.Response || wrapper
  const d = resp.Data && typeof resp.Data === 'object' ? resp.Data : resp
  const accounts = Array.isArray(d.Accounts) ? d.Accounts : []
  let total = 0, expiringSoon = 0
  const packages = []
  const nowMs = Date.now()
  for (const a of accounts) {
    const remain = Number(a.Remain ?? a.remain ?? a.Credit ?? a.credit ?? 0) || 0
    const size = Number(a.Size ?? a.size ?? a.Total ?? a.total ?? 0) || 0
    const endRaw = a.EndTime ?? a.PackageEndTime ?? a.packageEndTime
    const endMs = typeof endRaw === 'string' ? Date.parse(endRaw.replace(/-/g, '/')) : endRaw
    if (Number.isFinite(endMs) && endMs - nowMs < 7 * 86400000) expiringSoon++
    total += remain
    packages.push({ packageName: a.PackageName ?? a.packageName ?? '', remain, size, endAt: endRaw })
  }
  return { region, total, expiringSoon, packages }
}

async function fetchCheckinStatus(credential, region) {
  const base = baseOf(region)
  const r = await request(base.billing + '/v2/billing/meter/checkin-activity-status', {
    method: 'POST', headers: authHeaders(credential, { region }), body: {},
  })
  return r.data ?? r
}

async function dailyCheckin(credential, region) {
  const base = baseOf(region)
  const r = await request(base.billing + '/v2/billing/meter/daily-checkin', {
    method: 'POST', headers: authHeaders(credential, { region }), body: {},
  })
  return r.data ?? r
}

async function fetchBusy(credential, region, model = 'wb-lite') {
  const base = baseOf(region)
  const r = await request(base.api + '/v2/chat/busy', {
    method: 'POST', headers: authHeaders(credential, { region }), body: { model },
  })
  return r.data ?? r
}

/** Non-streaming chat completion (used by codebuddy_ask / pool probe). */
async function chat(credential, region, { model = 'wb-lite', messages = [], maxTokens = 1024, effort, baseUrl = '' } = {}) {
  const base = baseOf(region, baseUrl)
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
  BASES, CLIENT_UA, PRODUCT_UA, APP_UA, WorkBuddyError,
  baseOf, authHeaders, request, envelope,
  fetchCatalog, normalizeModel, parseMultiplier,
  fetchCredits, fetchCheckinStatus, dailyCheckin, fetchBusy, chat, formatInstant,
}
