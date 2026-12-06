'use strict'
/**
 * 每日自动任务：自动签到、自动兑换成长奖励、自动点亮「今日活跃」。
 *
 * 三条安全性质，与上游一致：
 *   1. 幂等：签到先读状态、已签只记 already 不发写；成长只兑换上游标记
 *      available 的档位；今日已活跃的账号不发会话。重复运行不会重复写。
 *   2. 作用域 = 账号池成员：没勾进池的账号不会被领取/兑换/点亮。
 *   3. 可观测：每天的进度落在 <dataDir>/daily-status.json，供控制中心与聊天栏
 *      徽标读取；失败按账号记录，不中断整批。
 *
 * 本模块不持有定时器：守护进程（switch-badge.cjs）每轮调用 runDue()，面板/CLI
 * 调用 runManual()。状态按本地自然日推进（上游按本地午夜重置）。
 */
const path = require('path')
const S = require('./store.cjs')
const U = require('./upstream.cjs')
const P = require('./pool.cjs')

const CAPS = ['checkin', 'redeem', 'activate']
const CAP_LABELS = { checkin: '自动签到', redeem: '成长奖励', activate: '今日活跃' }
/** 只有国内版有每日签到；成长中心两区都可用。 */
const CHECKIN_REGIONS = ['cn']
const BATCH_GAP_MS = 400
const STATUS_VERSION = 1
const RUN_STALE_MS = 10 * 60 * 1000

/** 失败后的重试退避（毫秒），与上游同一形状：先快后慢，最后每半小时一次。 */
const BACKOFF_MS = [30 * 1000, 60 * 1000, 2 * 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000]
const TAIL_MS = 30 * 60 * 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 本地自然日 YYYY-MM-DD（不能用 toISOString，那是 UTC）。 */
function localDayKey(ms = Date.now()) {
  const date = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}

function emptyState(day = localDayKey()) {
  return { day, doneAccountIds: [], scopeSize: 0, failures: 0, credit: 0, rows: [] }
}

function statusPath() { return path.join(S.dataDir(), 'daily-status.json') }

function readStatus() {
  const raw = S.readJson(statusPath(), {}) || {}
  const capsRaw = raw.caps && typeof raw.caps === 'object' ? raw.caps : {}
  const out = { version: STATUS_VERSION, updatedAt: Number(raw.updatedAt) || 0, caps: {}, running: {} }
  for (const cap of CAPS) {
    const regions = capsRaw[cap] && typeof capsRaw[cap] === 'object' ? capsRaw[cap] : {}
    out.caps[cap] = {}
    for (const region of ['cn', 'global']) {
      const st = regions[region]
      if (!st || typeof st !== 'object' || typeof st.day !== 'string' || !Array.isArray(st.doneAccountIds)) continue
      out.caps[cap][region] = {
        ...emptyState(st.day),
        ...st,
        doneAccountIds: st.doneAccountIds.filter(id => typeof id === 'string'),
        rows: Array.isArray(st.rows) ? st.rows.filter(r => r && typeof r === 'object') : [],
      }
    }
  }
  const runningRaw = raw.running && typeof raw.running === 'object' ? raw.running : {}
  for (const [key, at] of Object.entries(runningRaw)) {
    if (typeof at === 'number' && Date.now() - at < RUN_STALE_MS) out.running[key] = at
  }
  return out
}

function writeStatus(status) {
  S.writeJson(statusPath(), {
    version: STATUS_VERSION,
    updatedAt: Date.now(),
    caps: status.caps || {},
    running: status.running || {},
  })
}

function saveState(cap, region, state) {
  const status = readStatus()
  if (!status.caps[cap]) status.caps[cap] = {}
  status.caps[cap][region] = state
  writeStatus(status)
}

function clearRunning(cap, region) {
  const status = readStatus()
  delete status.running[`${cap}:${region}`]
  writeStatus(status)
}

/** 进程间互斥：同一能力/区域同一时间只跑一批；超过 10 分钟的标记视为过期。 */
function acquire(cap, region) {
  const status = readStatus()
  const key = `${cap}:${region}`
  if (status.running[key]) return false
  status.running[key] = Date.now()
  writeStatus(status)
  return true
}

/* ------------------------------ 设置 ------------------------------ */

/** 四个开关的当前值；旧版本的 pool.autoCheckin 仍然认。 */
function settingsOf(state = S.readState()) {
  const pool = state.pool || {}
  return {
    pool: pool.enabled === true,
    checkin: state.autoCheckin === true || pool.autoCheckin === true,
    redeem: state.autoRedeemGrowth === true,
    activate: state.autoActivateToday === true,
  }
}

const TOGGLE_KEYS = ['pool', 'checkin', 'redeem', 'activate']

/** 写入一个开关；返回写入后的四个开关值。 */
function toggle(key, value) {
  if (!TOGGLE_KEYS.includes(key)) throw new Error(`unknown toggle: ${key}（可选 pool / checkin / redeem / activate）`)
  const on = value !== false
  const state = S.readState()
  const pool = { ...(state.pool || {}) }
  if (key === 'pool') {
    pool.enabled = on
    S.writeState({ pool })
  } else if (key === 'checkin') {
    pool.autoCheckin = on
    S.writeState({ autoCheckin: on, pool })
  } else if (key === 'redeem') {
    S.writeState({ autoRedeemGrowth: on })
  } else {
    S.writeState({ autoActivateToday: on })
  }
  return settingsOf(S.readState())
}

/* ------------------------------ 目标 ------------------------------ */

function targetsFor(region) {
  return P.poolAccounts(region).map((account) => ({
    accountId: String(account.accountId),
    accountName: account.nickname || '',
    enterprise: Boolean(account.enterpriseId),
    account,
  }))
}

function scopedTargets(cap, region) {
  const targets = targetsFor(region)
  // 企业账号没有消费级签到；放进批次只会每天报一次同样的拒绝。
  return cap === 'checkin' ? targets.filter(t => !t.enterprise) : targets
}

/* ------------------------------ 进度 ------------------------------ */

/**
 * 把一批结果折进当天进度。
 * - claimed / already / done / skipped 视为已处理（skipped 是「无需处理」，不是失败）
 * - failed 保持待处理，下一轮重试；连续失败驱动退避
 */
function foldAttempt(previous, rows, scopeSize, credit = 0) {
  const done = new Set(previous.doneAccountIds || [])
  let progressed = false
  let failures = 0
  let firstError = ''
  for (const row of rows) {
    if (row.status === 'claimed' || row.status === 'already' || row.status === 'done' || row.status === 'skipped') {
      if (!done.has(row.accountId)) { done.add(row.accountId); progressed = true }
    } else if (row.status === 'failed') {
      failures += 1
      if (!firstError) firstError = row.message || row.accountId
    }
  }
  return {
    ...previous,
    doneAccountIds: [...done],
    scopeSize,
    failures: progressed ? 0 : (Number(previous.failures) || 0) + (failures ? 1 : 0),
    lastAttemptAtMs: Date.now(),
    credit: (Number(previous.credit) || 0) + (Number(credit) || 0),
    lastError: failures ? firstError : '',
  }
}

function mergeRows(previousRows, rows) {
  const map = new Map()
  for (const row of [...(previousRows || []), ...rows]) {
    if (!row || !row.accountId) continue
    map.set(String(row.accountId), { ...(map.get(String(row.accountId)) || {}), ...row })
  }
  return [...map.values()]
}

/** 今天的状态（不是今天则 undefined）。 */
function stateToday(status, cap, region) {
  const st = status.caps[cap] && status.caps[cap][region]
  if (!st || st.day !== localDayKey()) return undefined
  return st
}

function summarize(st) {
  if (!st) return undefined
  const total = Math.max(0, Number(st.scopeSize) || 0)
  const done = Math.min((st.doneAccountIds || []).length, total)
  return {
    day: st.day,
    done,
    total,
    pending: Math.max(0, total - done),
    allDone: total > 0 && done >= total,
    credit: Number(st.credit) || 0,
    failures: Number(st.failures) || 0,
    lastAttemptAtMs: Number(st.lastAttemptAtMs) || 0,
    lastError: st.lastError || '',
    rows: Array.isArray(st.rows) ? st.rows : [],
  }
}

/** 是否到了下一次尝试的时间（只有仍待处理时才 due）。 */
function isDue(st, pending, now = Date.now()) {
  if (!pending) return false
  if (!st || !st.lastAttemptAtMs) return true
  const failures = Math.max(0, Number(st.failures) || 0)
  const step = failures >= BACKOFF_MS.length ? TAIL_MS : BACKOFF_MS[failures]
  return now - st.lastAttemptAtMs >= step
}

/** 供面板/徽标使用的完整快照（不含令牌）。 */
function statusSnapshot() {
  const status = readStatus()
  const settings = settingsOf()
  const regions = { cn: {}, global: {} }
  for (const region of ['cn', 'global']) {
    for (const cap of CAPS) {
      if (cap === 'checkin' && !CHECKIN_REGIONS.includes(region)) {
        regions[region][cap] = { supported: false, idle: true }
        continue
      }
      const summary = summarize(stateToday(status, cap, region))
      regions[region][cap] = summary ? { supported: true, ...summary } : { supported: true, idle: true }
    }
  }
  return {
    settings,
    regions,
    accounts: { cn: P.poolAccounts('cn').length, global: P.poolAccounts('global').length },
    running: Object.keys(status.running),
    updatedAt: status.updatedAt,
  }
}

/* ------------------------------ 执行 ------------------------------ */

function pickFromCatalog(list) {
  const usable = (Array.isArray(list) ? list : []).filter(m => m && m.id && !m.image && !m.video)
  return (usable.find(m => m.multiplier === 0) || usable[0] || {}).id || ''
}

/** 点亮「今日活跃」用的模型：优先缓存目录里的免费模型，再实时拉一次，最后用已知轻量模型。 */
async function pickPromptModel(region, credential) {
  const state = S.readState()
  let model = pickFromCatalog(state.catalog?.[region]?.lastCatalog)
  if (model) return model
  try {
    const cat = await U.fetchCatalog(credential, region, { identity: 'product' })
    model = pickFromCatalog(cat.models)
  } catch { /* best-effort */ }
  return model || (region === 'cn' ? 'hy4flash-free' : 'wb-lite')
}

function rowOf(target, status, extra = {}) {
  return {
    accountId: target.accountId,
    accountName: target.accountName || target.accountId,
    status,
    ...extra,
  }
}

/** 一个账号的一次尝试；永不抛异常，问题变成 failed 行。 */
async function runOne(cap, region, target) {
  const credential = S.normalizeCred(target.account, region) || target.account
  if (!credential || !credential.accessToken) return rowOf(target, 'failed', { message: '没有可用的 accessToken' })
  try {
    if (cap === 'checkin') {
      const before = await U.fetchCheckinStatus(credential, region)
      if (!before.active) return rowOf(target, 'failed', { message: '签到活动当前未开启' })
      if (before.todayCheckedIn) return rowOf(target, 'already', { message: `连签 ${before.streakDays} 天` })
      const claim = await U.dailyCheckin(credential, region)
      return rowOf(target, 'claimed', {
        credit: claim.credit,
        message: claim.streakDays ? `连签 ${claim.streakDays} 天` : '',
      })
    }
    if (cap === 'redeem') {
      const streak = await U.fetchGrowthStreak(credential, region)
      if (!streak) return rowOf(target, 'failed', { message: '读不到连签状态' })
      if (!streak.availableTiers.length) return rowOf(target, 'skipped', { message: '没有可兑档位' })
      let credit = 0
      const redeemed = []
      let failure = ''
      for (const tier of streak.availableTiers) {
        try {
          const result = await U.redeemGrowthTier(credential, region, tier)
          credit += result.credit || 0
          redeemed.push(tier)
        } catch (e) {
          failure = String((e && e.message) || e).slice(0, 200)
          break
        }
      }
      if (!redeemed.length && failure) return rowOf(target, 'failed', { message: failure })
      const gained = credit > 0 ? ` +${Math.round(credit * 100) / 100}` : ''
      return rowOf(target, 'done', {
        credit,
        message: `已兑换 ${redeemed.join(',')}${gained}${failure ? `（中断：${failure}）` : ''}`,
      })
    }
    if (cap === 'activate') {
      const model = await pickPromptModel(region, credential)
      const result = await U.activateGrowth(credential, region, { model, prompt: '你好' })
      if (result.status === 'already-active') return rowOf(target, 'skipped', { message: '今日已活跃' })
      if (result.status === 'activated') return rowOf(target, 'done', { message: `已点亮 · ${model}` })
      return rowOf(target, 'failed', { message: result.reason || '点亮失败' })
    }
    return rowOf(target, 'failed', { message: `未知任务 ${cap}` })
  } catch (e) {
    return rowOf(target, 'failed', { message: String((e && e.message) || e).slice(0, 300) })
  }
}

/**
 * 跑一批（只处理今天尚未完成的账号）。返回行、汇总或 busy/nothing-pending。
 * force 只影响调用方，不改变幂等性：已完成的账号依然不会重复写。
 */
async function runPass(cap, region, { force = false } = {}) {
  if (!CAPS.includes(cap)) throw new Error(`unknown capability: ${cap}`)
  if (cap === 'checkin' && !CHECKIN_REGIONS.includes(region)) {
    return { cap, region, supported: false, rows: [], reason: '该区域没有每日签到' }
  }
  const status = readStatus()
  let state = stateToday(status, cap, region) || emptyState()
  const scope = scopedTargets(cap, region)
  const scopeIds = new Set(scope.map(t => t.accountId))
  const done = new Set(state.doneAccountIds)
  const pending = scope.filter(t => !done.has(t.accountId))

  if (!pending.length) {
    // 人数可能变化（加号/退号）：刷新分母，供「N / M」显示。
    if (scope.length !== state.scopeSize) saveState(cap, region, { ...state, scopeSize: scope.length })
    return { cap, region, rows: [], reason: 'nothing-pending', summary: summarize({ ...state, scopeSize: scope.length }) }
  }
  if (!acquire(cap, region)) return { cap, region, rows: [], reason: 'busy', busy: true }

  const rows = []
  let credit = 0
  try {
    for (const [index, target] of pending.entries()) {
      if (index > 0) await sleep(BATCH_GAP_MS)
      const row = await runOne(cap, region, target)
      rows.push(row)
      if (row.credit) credit += Number(row.credit) || 0
    }
    state = foldAttempt(state, rows, scope.length, credit)
    state.rows = mergeRows(state.rows, rows).filter(r => scopeIds.has(String(r.accountId)))
    saveState(cap, region, state)
    return { cap, region, rows, summary: summarize(state), forced: force }
  } finally {
    clearRunning(cap, region)
  }
}

/** 守护进程的自动轮询：只跑「已开启且到了重试时间」的任务。 */
async function runDue() {
  const settings = settingsOf()
  const results = []
  for (const region of ['cn', 'global']) {
    for (const cap of CAPS) {
      if (cap === 'checkin' && region !== 'cn') continue
      if (!settings[cap]) continue
      const scope = scopedTargets(cap, region)
      if (!scope.length) continue
      const status = readStatus()
      const state = stateToday(status, cap, region)
      const done = new Set(state ? state.doneAccountIds : [])
      const pending = scope.filter(t => !done.has(t.accountId))
      if (!pending.length) {
        if (!state || state.scopeSize !== scope.length) {
          saveState(cap, region, { ...(state || emptyState()), scopeSize: scope.length, rows: (state && state.rows) || [] })
        }
        continue
      }
      if (!isDue(state, pending.length)) continue
      try { results.push(await runPass(cap, region)) }
      catch (e) { results.push({ cap, region, error: String((e && e.message) || e) }) }
    }
  }
  return results
}

/** 手动「立即运行」：不受自动开关影响；只跑今天未完成的账号。 */
async function runManual({ capability, region } = {}) {
  const caps = capability ? [capability] : CAPS
  const regions = region ? [region] : ['cn', 'global']
  const results = []
  for (const cap of caps) {
    if (!CAPS.includes(cap)) throw new Error(`unknown capability: ${cap}`)
    for (const r of regions) {
      if (cap === 'checkin' && r !== 'cn') continue
      results.push(await runPass(cap, r))
    }
  }
  return results
}

module.exports = {
  CAPS, CAP_LABELS, CHECKIN_REGIONS, BACKOFF_MS, TAIL_MS,
  localDayKey, emptyState, statusPath, readStatus, writeStatus,
  settingsOf, toggle, TOGGLE_KEYS,
  targetsFor, scopedTargets, foldAttempt, summarize, isDue,
  statusSnapshot, pickPromptModel, runOne, runPass, runDue, runManual,
}