'use strict'
/**
 * Account-pool selection helper shared by the proxy and the MCP actions.
 *
 * The pool is the list of accounts saved by `workbuddy_pool_add`. Each entry
 * lives in <dataDir>/workbuddy-vault/<region>/accounts.json and carries its own
 * accessToken (and optional uid / enterpriseId / domain). The optional
 * rotation order is stored in state.pool.orderAccountIds.
 *
 * Rotation state (exhausted / cooldown counters) is kept in the proxy's
 * runtime state file so it survives proxy restarts without ever writing a
 * token to a new location.
 */
const path = require('path')
const S = require('./store.cjs')

function poolAccounts(region) {
  const enabled = S.readAccounts(region).filter(a => (a.enabled !== false) && a.accessToken)
  const state = S.readState()
  const active = String(state.activeAccounts?.[region] || '')
  const order = (state.pool || {}).orderAccountIds || []
  return enabled.sort((a, b) => {
    const ida = String(a.accountId), idb = String(b.accountId)
    // The explicitly selected account always leads the rotation list, so a
    // one-click switch takes effect on the very next proxy request.
    if (active) {
      if (ida === active && idb !== active) return -1
      if (idb === active && ida !== active) return 1
    }
    const ia = order.indexOf(ida), ib = order.indexOf(idb)
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib)
  })
}

function runtimePath() { return path.join(S.dataDir(), 'pool-runtime.json') }

function readRuntime() {
  return S.readJson(runtimePath(), { version: 1, cooldownUntil: {}, exhausted: {} }) || { version: 1, cooldownUntil: {}, exhausted: {} }
}
function writeRuntime(rt) { return S.writeJson(runtimePath(), { version: 1, ...rt }) }

function markCooldown(accountId, seconds) {
  const rt = readRuntime()
  rt.cooldownUntil[String(accountId)] = Date.now() + (Number(seconds) || 60) * 1000
  writeRuntime(rt)
}
function markExhausted(accountId) {
  const rt = readRuntime()
  rt.exhausted[String(accountId)] = true
  writeRuntime(rt)
}
function clearRuntime(accountId) {
  const rt = readRuntime()
  delete rt.cooldownUntil[String(accountId)]
  delete rt.exhausted[String(accountId)]
  writeRuntime(rt)
}
function resetRuntime() { writeRuntime({ cooldownUntil: {}, exhausted: {} }) }

/**
 * Pick the best available pool credential.
 * @param {string} region  cn | global
 * @param {{ respectRuntime?: boolean }} opts
 * @returns {{ credential, source, owned } | null}
 */
function select(region, opts = {}) {
  const accounts = poolAccounts(region)
  if (!accounts.length) return null
  const rt = readRuntime()
  const now = Date.now()
  let fallback = null
  for (const a of accounts) {
    const id = String(a.accountId)
    if (opts.respectRuntime !== false) {
      if (rt.exhausted[id]) continue
      if (rt.cooldownUntil[id] && rt.cooldownUntil[id] > now) continue
    }
    const cred = S.normalizeCred(a, region) || a
    if (!cred.accessToken) continue
    if (!fallback) fallback = { credential: cred, source: `pool:${id}`, owned: true, accountId: id }
    // Prefer the first account not marked exhausted/cooldown.
    return { credential: cred, source: `pool:${id}`, owned: true, accountId: id }
  }
  // Everything is cooling down: use the first account anyway (user can still
  // get a clear 429/error rather than a confusing "no credential").
  return fallback
}

/** Build a safe, token-free view of the pool for status/config tools. */
function poolSummary(region) {
  const rt = readRuntime()
  const now = Date.now()
  const active = String(S.readState().activeAccounts?.[region] || '')
  return poolAccounts(region).map(a => {
    const id = String(a.accountId)
    const cooling = (rt.cooldownUntil[id] || 0) > now
    return {
      accountId: id,
      nickname: a.nickname || '',
      uid: a.uid || '',
      enabled: a.enabled !== false,
      active: id === active,
      hasToken: Boolean(a.accessToken),
      exhausted: Boolean(rt.exhausted[id]),
      cooldownRemainingMs: cooling ? rt.cooldownUntil[id] - now : 0,
    }
  })
}

module.exports = {
  poolAccounts, runtimePath, readRuntime, writeRuntime,
  markCooldown, markExhausted, clearRuntime, resetRuntime,
  select, poolSummary,
}
