'use strict'
/**
 * WorkBuddy QR / web sign-in (OAuth), ported from dsh-connect-workbuddy v5.38.1
 * (`src/oauth.ts`, MIT, Copyright (c) 2026 LaoDing).
 *
 * Flow (no QR image is generated here — the upstream sign-in page shows it):
 *   1. POST  {base}/v2/plugin/auth/state?platform=workbuddy   -> { state, authUrl }
 *   2. user opens authUrl and scans/confirms in the WorkBuddy website/app
 *   3. GET   {base}/v2/plugin/auth/token?state=...            -> { accessToken, ... }
 *   4. GET   {base}/v2/plugin/account (legacy /login/account fallback)
 *                                                            -> uid / nickname
 *
 * Sessions live only in this process: a restart cancels them, and a poll is
 * rejected before any I/O if it names the wrong region or an unknown session.
 * Tokens are returned to the caller for local vault storage only — never log
 * them and never include them in tool error messages.
 */
const crypto = require('crypto')

const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BILLING_BASE = 'https://www.workbuddy.ai'
const API_PREFIX = '/v2/plugin'
const SESSION_TTL_MS = 10 * 60 * 1000

/** loginId -> { region, base, state, expiresAtMs, done, error, pending } */
const sessions = new Map()

function normalizeBase(base) {
  return String(base || '').trim().replace(/\/+$/, '')
}

/** CN is single-homed; global can be pinned to workbuddy.ai or codebuddy.ai. */
function oauthBillingBase(region, explicitBase = '') {
  if (region === 'global') {
    const pinned = normalizeBase(explicitBase)
    return pinned || GLOBAL_BILLING_BASE
  }
  return CN_BILLING_BASE
}

function firstString(source, keys) {
  for (const key of keys) {
    const value = source && source[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return ''
}
function optionalString(source, keys) {
  const value = firstString(source, keys)
  return value === '' ? undefined : value
}
function envelopeData(document) {
  const data = document && document.data
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
}
async function readJson(response, doFetch) {
  try {
    const text = await response.text()
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch { /* non-JSON or malformed */ }
  return undefined
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

function expiryMs(source, absoluteKeys, ttlKeys) {
  for (const key of absoluteKeys) {
    const value = source && source[key]
    if (typeof value === 'number' && value > 0) return value > 0xe8d4a51000 ? value : value * 1000
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      const parsed = Number(value)
      return parsed > 0xe8d4a51000 ? parsed : parsed * 1000
    }
  }
  for (const key of ttlKeys) {
    const value = source && source[key]
    if (typeof value === 'number' && value > 0) return Date.now() + value * 1000
  }
  return undefined
}

/** Decode JWT claims ONLY as display metadata after the token was accepted. */
function jwtIdentityOf(token) {
  const empty = { sub: '', nickname: '', preferredUsername: '', uin: '' }
  if (typeof token !== 'string') return empty
  const parts = token.split('.')
  if (parts.length < 2) return empty
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return empty
    return {
      sub: firstString(payload, ['sub', 'Sub']),
      nickname: firstString(payload, ['nickname', 'NickName']),
      preferredUsername: firstString(payload, ['preferred_username', 'preferredUsername', 'PreferredUsername']),
      uin: firstString(payload, ['uin', 'Uin']),
    }
  } catch { return empty }
}

function hasIdentity(profile) {
  return firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) !== ''
}

/** Fetch identity for the freshly issued token; never treat claims as auth. */
async function collectAccount(session, accessToken, tokenData, doFetch) {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  const tokenDomain = firstString(tokenData, ['domain', 'Domain'])
  if (tokenDomain) headers['X-Domain'] = tokenDomain
  let profile = {}
  for (const path of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
    try {
      const doc = await readJson(await doFetch(`${session.base}${path}`, {
        method: 'GET', headers, signal: AbortSignal.timeout(30000),
      }), doFetch)
      if (!doc) continue
      const candidate = envelopeData(doc)
      if (hasIdentity(candidate)) { profile = candidate; break }
    } catch { /* try the next endpoint */ }
  }
  const jwt = jwtIdentityOf(accessToken)
  const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub
  if (!uid) {
    throw new Error('无法识别这个账号：上游没有返回账号资料，登录令牌里也没有可用的身份信息；请稍后重新登录。')
  }
  const nickname = optionalString(profile, ['nickname', 'NickName', 'ScreenName']) ||
    optionalString(jwt, ['nickname']) || optionalString(jwt, ['preferredUsername'])
  const uin = optionalString(profile, ['uin', 'Uin']) || optionalString(jwt, ['uin'])
  const enterpriseId = optionalString(profile, ['enterpriseId', 'EnterpriseId'])
  const domain = tokenDomain || firstString(profile, ['domain', 'Domain']) ||
    new URL(session.base).hostname
  const expiresAtMs = expiryMs(tokenData, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) || 0
  const refreshExpiresAtMs = expiryMs(tokenData, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in'])
  return {
    accessToken,
    refreshToken: firstString(tokenData, ['refreshToken', 'refresh_token', 'RefreshToken']),
    expiresAt: expiresAtMs,
    ...(refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs }),
    domain,
    uid,
    ...(nickname === undefined ? {} : { nickname }),
    ...(uin === undefined ? {} : { uin }),
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
  }
}

async function oauthStart(region, { base = '', platform = 'workbuddy', fetchImpl } = {}) {
  const regionKey = region === 'global' ? 'global' : 'cn'
  const resolvedBase = normalizeBase(oauthBillingBase(regionKey, base))
  const doFetch = fetchImpl || fetch
  let response
  try {
    response = await doFetch(`${resolvedBase}${API_PREFIX}/auth/state?platform=${encodeURIComponent(platform)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(30000),
    })
  } catch (e) {
    return { error: `无法连接登录服务 ${resolvedBase}（${messageOf(e)}）` }
  }
  const doc = await readJson(response, doFetch)
  if (!doc) return { error: `登录服务返回非 JSON 内容（HTTP ${response.status}）` }
  const data = envelopeData(doc)
  const state = firstString(data, ['state', 'State'])
  if (!state) return { error: `登录服务没有下发 state（HTTP ${response.status}）` }
  const verificationUri = firstString(data, ['authUrl', 'auth_url', 'url', 'Url']) ||
    `${resolvedBase}/login?state=${encodeURIComponent(state)}`
  const loginId = `wbo_${crypto.randomUUID().replace(/-/g, '')}`
  sessions.set(loginId, {
    region: regionKey, base: resolvedBase, state,
    expiresAtMs: Date.now() + SESSION_TTL_MS, done: false,
  })
  // No token is present at this stage; safe to return to the panel.
  return { loginId, verificationUri, expiresIn: Math.round(SESSION_TTL_MS / 1000), region: regionKey }
}

async function oauthPoll(loginId, region, { fetchImpl } = {}) {
  const session = sessions.get(String(loginId || ''))
  if (!session) return { done: true, error: '登录会话不存在，请重新扫码登录' }
  if (session.region !== (region === 'global' ? 'global' : 'cn')) {
    return { done: true, error: '登录会话属于另一个区域，请在对应标签页继续' }
  }
  if (session.done) {
    // The poll that just found the token is still collecting the account:
    // wait for its result rather than report a failure it is about to turn
    // into a sign-in (panel and badge poll every two seconds).
    if (session.pending) {
      try { return { done: true, account: await session.pending } } catch (e) { return { done: true, error: messageOf(e) } }
    }
    return { done: true, error: session.error || '登录已结束' }
  }
  if (Date.now() > session.expiresAtMs) {
    session.done = true
    session.error = '二维码已过期，请重新扫码登录'
    sessions.delete(loginId)
    return { done: true, error: session.error }
  }
  const doFetch = fetchImpl || fetch
  let response
  try {
    response = await doFetch(`${session.base}${API_PREFIX}/auth/token?state=${encodeURIComponent(session.state)}`, {
      method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000),
    })
  } catch { return { done: false } }
  const doc = await readJson(response, doFetch)
  if (!doc) return { done: false }
  const code = typeof doc.code === 'number' ? doc.code : -1
  if (code !== 0 && code !== 200) return { done: false }
  const data = envelopeData(doc)
  const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken'])
  if (!accessToken) return { done: false }
  session.done = true
  session.pending = collectAccount(session, accessToken, data, doFetch)
  try {
    const account = await session.pending
    sessions.delete(loginId)
    return { done: true, account }
  } catch (e) {
    session.error = messageOf(e)
    sessions.delete(loginId)
    return { done: true, error: session.error }
  }
}

function oauthCancel(loginId) {
  sessions.delete(String(loginId || ''))
  return { cancelled: true }
}

/** Test-only: clear all in-flight sessions. */
function resetSessions() { sessions.clear() }

module.exports = {
  CN_BILLING_BASE, GLOBAL_BILLING_BASE, API_PREFIX, SESSION_TTL_MS,
  oauthBillingBase, oauthStart, oauthPoll, oauthCancel, collectAccount,
  jwtIdentityOf, resetSessions,
}
