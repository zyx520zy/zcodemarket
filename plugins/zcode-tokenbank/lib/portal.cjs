'use strict'
/**
 * portal.cjs — TokenBank portal client shared by the MCP server and the CLI.
 *
 * Pure Node 18+ (built-in fetch / crypto / fs); zero dependencies.
 * Mirrors lib/tb.js from skillpie/dsh-plugins (dsh-tokenbank):
 *   - all routes live under `${baseUrl}/api/portal`
 *   - responses are wrapped as { code, message, data }; code 0 = success
 *   - session is a cookie `tb_portal_session`, stored locally as a token string
 */
const fs = require('fs')
const path = require('path')
const os = require('os')

const PORTAL_PREFIX = '/api/portal'
const SESSION_COOKIE = 'tb_portal_session'
const DEFAULT_BASE_URL = 'https://bank.skillpie.cn'

class PortalError extends Error {
  constructor(message, code, status, data) {
    super(message)
    this.name = 'PortalError'
    this.code = code
    this.status = status
    this.data = data
  }
}

function normalizeBaseUrl(raw) {
  const value = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!value) return DEFAULT_BASE_URL
  let url
  try { url = new URL(value) } catch { throw new PortalError('baseUrl must be an absolute http(s) URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new PortalError('baseUrl must use http or https')
  return value
}

function dataDir() {
  if (process.env.ZCODE_PLUGIN_DATA) return process.env.ZCODE_PLUGIN_DATA
  return path.join(os.homedir(), '.zcode', 'zcode-tokenbank')
}
function identityPath() { return path.join(dataDir(), 'identity.json') }

function readIdentity() {
  try {
    const raw = JSON.parse(fs.readFileSync(identityPath(), 'utf8'))
    if (raw && typeof raw.sessionToken === 'string') return raw
  } catch { /* no identity yet */ }
  return null
}
function writeIdentity(patch) {
  const prev = readIdentity() || {}
  const next = { ...prev, ...patch }
  fs.mkdirSync(dataDir(), { recursive: true })
  const tmp = identityPath() + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, identityPath())
  return next
}
function clearIdentity() { try { fs.unlinkSync(identityPath()) } catch { /* absent */ } }
function identityLive(identity) {
  return Boolean(identity?.sessionToken) && (!identity.expiresAtMS || identity.expiresAtMS > Date.now())
}

function sessionTokenFromResponse(response) {
  const cookies = typeof response?.headers?.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  for (const cookie of cookies) {
    const pair = cookie.split(';', 1)[0]
    const eq = pair.indexOf('=')
    if (eq > 0 && pair.slice(0, eq).trim() === SESSION_COOKIE) return pair.slice(eq + 1).trim()
  }
  return ''
}

async function callRaw(baseUrl, route, { method = 'GET', body, sessionToken, timeoutMs = 20000 } = {}) {
  const url = normalizeBaseUrl(baseUrl) + PORTAL_PREFIX + route
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (sessionToken) headers['Cookie'] = `${SESSION_COOKIE}=${sessionToken}`
  let response
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new PortalError(`network error: ${error.message || error}`)
  }
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch {
    throw new PortalError(`portal returned non-JSON (HTTP ${response.status})`, undefined, response.status)
  }
  if (payload && typeof payload === 'object' && 'code' in payload && payload.code !== 0) {
    const error = new PortalError(payload.message || `portal error ${payload.code}`, payload.code, response.status, payload.data)
    throw error
  }
  return { data: payload && typeof payload === 'object' && 'code' in payload ? payload.data : payload, response }
}
async function call(baseUrl, route, options) { return (await callRaw(baseUrl, route, options)).data }
function requireToken() {
  const identity = readIdentity()
  if (!identityLive(identity)) throw new PortalError('not logged in — run tokenbank_pair_start + browser login + tokenbank_pair_poll first')
  return identity.sessionToken
}

/* ── portal endpoints (thin wrappers, 1:1 with tb.js) ───────────────── */
const api = {
  sendCode: (b, email, purpose = 'register') => call(b, '/register/send-code', { method: 'POST', body: { email, purpose } }),
  verifyCode: (b, email, code, purpose = 'register') => call(b, '/register/verify-code', { method: 'POST', body: { email, code, purpose } }),
  registerWithSession: async (b, { email, code, password, displayName }) => {
    const { data, response } = await callRaw(b, '/register', { method: 'POST', body: { email, code, password, display_name: displayName ?? '' } })
    return { user: data.user, accessKey: data.access_key, sessionExpiresMS: Number(data.session_expires_ms ?? 0), sessionToken: sessionTokenFromResponse(response) }
  },
  captcha: (b) => call(b, '/captcha'),
  loginWithSession: async (b, { email, password, captchaId, captchaCode }) => {
    const { data, response } = await callRaw(b, '/login', { method: 'POST', body: { email, password, captcha_id: captchaId, captcha_code: captchaCode } })
    return { user: data.user, sessionExpiresMS: Number(data.session_expires_ms ?? 0), sessionToken: sessionTokenFromResponse(response) }
  },
  pairStart: (b) => call(b, '/login/pair', { method: 'POST' }),
  pairPoll: (b, code) => call(b, '/login/pair?code=' + encodeURIComponent(String(code ?? ''))),
  logout: (b, token) => call(b, '/logout', { method: 'POST', sessionToken: token }),
  me: (b, token) => call(b, '/me', { sessionToken: token }),
  accessKeys: (b, token) => call(b, '/access-keys', { sessionToken: token }),
  revealAccessKey: (b, token, id) => call(b, '/access-keys/' + encodeURIComponent(id) + '/key', { sessionToken: token }),
  notifications: (b, token, page = 1, pageSize = 10) => call(b, `/notifications?page=${page}&page_size=${pageSize}`, { sessionToken: token }),
  unreadCount: (b, token) => call(b, '/notifications/unread-count', { sessionToken: token }),
  markRead: (b, token, id) => call(b, `/notifications/${encodeURIComponent(id)}/read`, { method: 'POST', sessionToken: token }),
  groups: (b, token) => call(b, '/groups', { sessionToken: token }),
  deposits: (b, token) => call(b, '/deposits', { sessionToken: token }),
  addDeposit: (b, token, groupId, keys) => call(b, '/deposits', { method: 'POST', sessionToken: token, body: { group_id: groupId, keys } }),
  autoDeposit: (b, token, key) => call(b, '/deposits/auto', { method: 'POST', sessionToken: token, body: { key } }),
  removeDeposit: (b, token, id) => call(b, `/deposits/${encodeURIComponent(id)}`, { method: 'DELETE', sessionToken: token }),
  setDepositStatus: (b, token, id, enabled) => call(b, `/deposits/${encodeURIComponent(id)}/status`, { method: 'PUT', sessionToken: token, body: { enabled } }),
  models: (b, token) => call(b, '/models', { sessionToken: token }),
  gatewayModels: async (b, accessKey) => {
    const url = normalizeBaseUrl(b) + '/v1/models'
    const response = await fetch(url, { headers: { Authorization: `Bearer ${accessKey}` }, signal: AbortSignal.timeout(20000) })
    if (!response.ok) throw new PortalError(`/v1/models HTTP ${response.status}`, undefined, response.status)
    const payload = await response.json()
    return Array.isArray(payload?.data) ? payload.data : []
  },
  rechargeConfig: (b, token) => call(b, '/recharge/config', { sessionToken: token }),
  checkinStatus: (b, token) => call(b, '/checkin/status', { sessionToken: token }),
  checkin: (b, token) => call(b, '/checkin', { method: 'POST', sessionToken: token }),
  market: (b, token, buckets = 0) => call(b, '/wordcoin/market' + (buckets > 0 ? `?history_buckets=${Math.floor(buckets)}` : ''), { sessionToken: token }),
  wordAccount: (b, token) => call(b, '/wordcoin/account', { sessionToken: token }),
  ledger: (b, token, page = 1, pageSize = 20) => call(b, `/wordcoin/ledger?page=${page}&page_size=${pageSize}`, { sessionToken: token }),
  leaderboard: (b, token, period = 'week') => call(b, `/wordcoin/leaderboard?period=${period === 'all' ? 'all' : 'week'}`, { sessionToken: token }),
  buy: (b, token, nanoUsd) => call(b, '/wordcoin/buy', { method: 'POST', sessionToken: token, body: { amount_nano_usd: Math.floor(nanoUsd) } }),
  sell: (b, token, nanoWc) => call(b, '/wordcoin/sell', { method: 'POST', sessionToken: token, body: { amount_nano_wc: Math.floor(nanoWc) } }),
  promo: (b, token) => call(b, '/promo/summary', { sessionToken: token }),
  feedback: (b, token, type, content) => call(b, '/feedback', { method: 'POST', sessionToken: token, body: { type, content } }),
}

module.exports = {
  PORTAL_PREFIX, SESSION_COOKIE, DEFAULT_BASE_URL, PortalError, normalizeBaseUrl,
  dataDir, identityPath, readIdentity, writeIdentity, clearIdentity, identityLive,
  sessionTokenFromResponse, callRaw, call, requireToken, api,
}
