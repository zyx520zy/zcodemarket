'use strict'
/**
 * 按 ZCode 会话记录 WorkBuddy 积分消耗。
 *
 * 口径：只读余额差，不碰任何厂商计费密钥，也不猜单价。每回合结束取一次
 * credit_snapshot（账号池里每个账号的 CycleCapacityRemain 合计），与上次快照
 * 比对：每个账号只算「减少量」= 消耗，忽略增加量（签到 / 成长奖励 / 充值），
 * 跨账号求和即本轮消耗；按 session_id 分桶，不同对话互不串账。
 * 账号自动切换、多账号同时消耗都能覆盖；turn.failed（不触发 Stop）漏记的
 * 消耗在下一回合开始时补记到那条未闭合的 turn 上。
 *
 * 写盘 tmp + rename（S.writeJson），钩子与守护进程并发也不会截断。
 */
const path = require('path')
const S = require('./store.cjs')

const SCHEMA = 1
const MAX_TURNS = 120
const MAX_SESSIONS = 80
const KEEP_MS = 7 * 24 * 3600 * 1000

function file() { return path.join(S.dataDir(), 'session-credits.json') }
function empty() { return { version: SCHEMA, sessions: {} } }

function read() {
  const v = S.readJson(file(), null)
  if (!v || typeof v !== 'object' || !v.sessions || typeof v.sessions !== 'object') return empty()
  return { version: SCHEMA, sessions: v.sessions }
}

function write(state) {
  const data = { version: SCHEMA, sessions: (state && state.sessions) || {} }
  S.writeJson(file(), data)
  return data
}

function round3(n) { return Math.round((Number(n) || 0) * 1000) / 1000 }

/**
 * 把一次 credit_snapshot 快照折进会话状态（纯函数，不读写磁盘）。
 * event='start' 开一条新 turn 并把漏记消耗补到上一条未闭合 turn；
 * event='end' 闭合当前 turn 并记录 lastTurnConsumed。
 */
function fold(state, { sessionId, event, at, snapshot }) {
  const sid = String(sessionId || '')
  const out = (state && state.sessions && typeof state.sessions === 'object')
    ? { ...state, sessions: { ...state.sessions } }
    : empty()
  if (!sid) return out

  const now = Number(at) || Date.now()
  const prev = out.sessions[sid]
  const sel = prev
    ? { ...prev, accounts: { ...(prev.accounts || {}) }, turns: [...(prev.turns || [])] }
    : { createdAt: now, updatedAt: now, accounts: {}, consumed: 0, turns: [], lastTurnConsumed: null, openTurn: null }

  let delta = 0
  if (snapshot && snapshot.accounts) {
    const snapAccounts = snapshot.accounts
    const current = {}
    for (const region of ['cn', 'global']) {
      const group = snapAccounts[region] || {}
      for (const id of Object.keys(group)) {
        const v = group[id]
        if (v && Number.isFinite(Number(v.total))) current[region + ':' + id] = Number(v.total)
      }
    }
    if (Object.keys(current).length) {
      for (const key of Object.keys(sel.accounts)) {
        const before = Number(sel.accounts[key])
        const after = current[key]
        if (Number.isFinite(before) && Number.isFinite(after) && after < before) delta += before - after
      }
      sel.accounts = current
    }
  }
  delta = round3(delta)
  sel.consumed = round3((Number(sel.consumed) || 0) + delta)
  sel.updatedAt = now

  if (event === 'start') {
    // 上一回合因 turn.failed 没有 Stop：把漏记的消耗补到那条未闭合的 turn 上
    if (sel.openTurn !== null && sel.openTurn !== undefined && sel.turns[sel.openTurn]) {
      const t = sel.turns[sel.openTurn]
      t.delta = round3((Number(t.delta) || 0) + delta)
      t.endedAt = now
    }
    sel.turns.push({ startedAt: now, endedAt: null, delta: 0 })
    if (sel.turns.length > MAX_TURNS) sel.turns.splice(0, sel.turns.length - MAX_TURNS)
    sel.openTurn = sel.turns.length - 1
  } else {
    if (sel.openTurn !== null && sel.openTurn !== undefined && sel.turns[sel.openTurn]) {
      const t = sel.turns[sel.openTurn]
      t.delta = round3((Number(t.delta) || 0) + delta)
      t.endedAt = now
    } else {
      sel.turns.push({ startedAt: now, endedAt: now, delta })
      if (sel.turns.length > MAX_TURNS) sel.turns.splice(0, sel.turns.length - MAX_TURNS)
    }
    sel.lastTurnConsumed = delta
    sel.openTurn = null
  }

  out.sessions[sid] = sel

  // 只保留近期会话，避免文件无限增长；当前会话与仍在进行（未闭合）的会话保留
  const stale = Object.keys(out.sessions).filter(id => (out.sessions[id].updatedAt || 0) < now - KEEP_MS && id !== sid)
  for (const id of stale) delete out.sessions[id]
  const rest = Object.keys(out.sessions)
    .filter(id => id !== sid && out.sessions[id].openTurn === null)
    .sort((a, b) => (out.sessions[a].updatedAt || 0) - (out.sessions[b].updatedAt || 0))
  for (const id of rest.slice(0, Math.max(0, rest.length - MAX_SESSIONS + 1))) delete out.sessions[id]

  return out
}

/** 串行锁：start/end 两个异步子进程可能重叠，用排他建锁文件保证顺序一致。 */
const fs = require('fs')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function withLock(fn) {
  const lock = file() + '.lock'
  const deadline = Date.now() + 8000
  let fd = null
  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lock, 'wx')
      break
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 15000) fs.unlinkSync(lock) // 崩溃残留
        } catch (_) {}
        await new Promise((resolve) => setTimeout(resolve, 60))
        continue
      }
      return { ok: false, reason: 'lock-error' }
    }
  }
  if (fd === null) return { ok: false, reason: 'busy' }
  try {
    return await fn()
  } finally {
    try { fs.closeSync(fd); fs.unlinkSync(lock) } catch (_) {}
  }
}

/** 钩子调用：取快照 + 折叠 + 落盘。后续回合开始已有基线则跳过（不重复打网关）。 */
function apply(args) {
  return withLock(() => applyLocked(args))
}

async function applyLocked({ event, sessionId, gapMs = 0, timeoutMs = 12000 } = {}) {
  const sid = String(sessionId || '')
  if (!sid) return { ok: false, reason: 'no-session' }
  const state = read()
  const hasBaseline = !!(state.sessions[sid] && Object.keys(state.sessions[sid].accounts || {}).length)
  if (event === 'start' && hasBaseline) {
    // 已有基线：不再打账单网关，但记一个回合边界（turn.failed 漏记的消耗
    // 由下一次 Stop 的快照兜住，openTurn 保持指向上一条未闭合回合）。
    const next = fold(state, { sessionId: sid, event, at: Date.now(), snapshot: null })
    write(next)
    return { ok: true, skipped: true, sessionId: sid, consumed: next.sessions[sid].consumed }
  }

  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('credit snapshot timeout')), timeoutMs)
  })
  let snapshot
  try {
    // 延迟 require：actions.cjs 在本模块的 session_credits action 里反向 require 回来
    const { dispatch } = require('./actions.cjs')
    snapshot = await Promise.race([dispatch('credit_snapshot', { gapMs }), timeout])
  } catch (err) {
    return { ok: false, sessionId: sid, reason: String((err && err.message) || err).slice(0, 160) }
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (!snapshot || snapshot.ok === false) return { ok: false, sessionId: sid, reason: 'snapshot failed' }

  const next = fold(state, { sessionId: sid, event, at: Date.now(), snapshot })
  write(next)
  const s = next.sessions[sid]
  return {
    ok: true, sessionId: sid, consumed: s.consumed,
    lastTurnConsumed: s.lastTurnConsumed, accounts: Object.keys(s.accounts).length,
  }
}

/**
 * 当前会话 ID：MCP 服务进程里通常没有 ZCODE_SESSION_ID，所以不传 sessionId 时
 * 退到最近更新的未闭合会话（与挂件的 currentSessionId 口径一致），再退到最近会话。
 */
function currentSessionId(state) {
  const ids = Object.keys((state && state.sessions) || {})
  if (!ids.length) return ''
  const byRecent = (a, b) => ((state.sessions[b].updatedAt || 0) - (state.sessions[a].updatedAt || 0))
  const open = ids.filter(id => state.sessions[id].openTurn !== null && state.sessions[id].openTurn !== undefined)
  const pool = open.length ? open : ids
  pool.sort(byRecent)
  return pool[0] || ''
}

/** 单个会话的摘要（token-free，供 MCP / CLI / 面板读取）。 */
function summary(sessionId) {
  const state = read()
  const sid = String(sessionId || process.env.ZCODE_SESSION_ID || currentSessionId(state))
  if (!sid) return { ok: false, reason: 'no-session' }
  const s = state.sessions[sid]
  if (!s) return { ok: false, sessionId: sid, reason: 'not-tracked' }
  return {
    ok: true, sessionId: sid,
    createdAt: s.createdAt, updatedAt: s.updatedAt,
    consumed: s.consumed, lastTurnConsumed: s.lastTurnConsumed,
    turns: (s.turns || []).length, accounts: Object.keys(s.accounts || {}).length,
    open: s.openTurn !== null && s.openTurn !== undefined,
  }
}

/** 最近若干会话摘要（不含账号积分数值以外的敏感信息）。 */
function recent(limit = 20) {
  const state = read()
  const n = Math.max(1, Math.min(100, Number(limit) || 20))
  return Object.keys(state.sessions)
    .sort((a, b) => (state.sessions[b].updatedAt || 0) - (state.sessions[a].updatedAt || 0))
    .slice(0, n)
    .map(id => summary(id))
}

module.exports = { read, write, fold, apply, summary, recent, currentSessionId, file, empty }

// CLI: node lib/session-credits.cjs <hook-start|hook-end|summary|recent> [sessionId]
if (require.main === module) {
  const [cmd, sid] = process.argv.slice(2)
  const sessionId = sid || process.env.ZCODE_SESSION_ID || ''
  ;(async () => {
    if (cmd === 'hook-start' || cmd === 'hook-end') {
      const r = await apply({ event: cmd === 'hook-start' ? 'start' : 'end', sessionId })
      process.stdout.write(JSON.stringify(r) + '\n')
    } else if (cmd === 'summary') {
      process.stdout.write(JSON.stringify(summary(sessionId)) + '\n')
    } else if (cmd === 'recent') {
      process.stdout.write(JSON.stringify(recent(20)) + '\n')
    } else {
      process.stderr.write('usage: session-credits.cjs <hook-start|hook-end|summary|recent> [sessionId]\n')
      process.exitCode = 2
    }
  })()
}
