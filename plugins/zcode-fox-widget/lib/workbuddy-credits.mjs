// 读取 zcode-workbuddy-connect 的积分数据（只读磁盘文件，不碰令牌、不打网关）。
//
// 挂载点是「按会话」的：本挂件从自己的 hook-state.json 拿到当前 sessionId，
// 再到连接器的 session-credits.json 取该会话的累计/本轮消耗；剩余积分取连接器
// 的 credits-cache.json 里当前活跃账号的值。不同会话用不同 key，互不串账。
//
// 这两份文件都在连接器插件数据目录（ZCode 的 plugins/data/zcode-workbuddy-connect@*），
// 与挂件数据目录不同，所以这里独立解析候选路径，取最新的一份。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DATA_DIR, ZCODE_HOME } from './paths.mjs'

const CONNECTOR_PREFIX = 'zcode-workbuddy-connect@'

function roots() {
  const out = []
  if (process.env.ZCODE_HOME) out.push(process.env.ZCODE_HOME)
  if (process.env.ZCODE_DATA_BASE_DIR) out.push(path.join(process.env.ZCODE_DATA_BASE_DIR, '.zcode'))
  out.push(ZCODE_HOME)
  out.push(path.join(os.homedir(), '.zcode'))
  return out.filter((v, i, a) => v && a.indexOf(v) === i)
}

/** 连接器数据目录：所有候选根里找 zcode-workbuddy-connect@*，取 credits-cache 最新者。 */
export function connectorDataDir() {
  if (process.env.WHALE_WORKBUDDY_DATA) return process.env.WHALE_WORKBUDDY_DATA
  let best = null
  let bestAt = -1
  for (const root of roots()) {
    const parent = path.join(root, 'cli', 'plugins', 'data')
    let names = []
    try { names = fs.readdirSync(parent) } catch (err) { continue }
    for (const name of names) {
      if (!name.startsWith(CONNECTOR_PREFIX)) continue
      const dir = path.join(parent, name)
      let at = 0
      try { at = fs.statSync(path.join(dir, 'credits-cache.json')).mtimeMs } catch (err) { at = 0 }
      if (at > bestAt) { best = dir; bestAt = at }
    }
  }
  return best
}

function readJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? v : null
  } catch (err) {
    return null
  }
}

function hookPath() { return path.join(DATA_DIR, 'hook-state.json') }

/** 当前会话 ID：优先挂件自己的 hook-state（UserPromptSubmit/SessionStart 写入），
 *  其次连接器 session-credits 文件里最近更新的未闭合会话（窗口刚打开时）。 */
export function currentSessionId(explicit) {
  if (explicit) return String(explicit)
  const hook = readJson(hookPath())
  const fromHook = hook && String(hook.sessionId || '')
  const dir = connectorDataDir()
  const credits = dir ? readJson(path.join(dir, 'session-credits.json')) : null
  const sessions = (credits && credits.sessions) || {}
  if (fromHook && sessions[fromHook]) return fromHook
  // hook-state 可能是上一会话残留：只在它对应的记录存在时才采用，否则挑最近的
  const ids = Object.keys(sessions)
  if (!ids.length) return fromHook
  const open = ids.filter((id) => sessions[id] && sessions[id].openTurn !== null && sessions[id].openTurn !== undefined)
  if (open.length) {
    open.sort((a, b) => (sessions[b].updatedAt || 0) - (sessions[a].updatedAt || 0))
    return open[0]
  }
  ids.sort((a, b) => (sessions[b].updatedAt || 0) - (sessions[a].updatedAt || 0))
  return ids[0] || fromHook
}

/** 当前活跃账号的剩余积分（credits-cache + state.activeAccounts.cn）。 */
function remainingCredits(dir, state) {
  const cache = readJson(path.join(dir, 'credits-cache.json'))
  if (!cache || !cache.accounts) return null
  const cn = cache.accounts.cn || {}
  const active = String((state && state.activeAccounts && state.activeAccounts.cn) || '')
  let id = active
  if (!id || !cn[id]) {
    // 兜底：取最近刷新成功的账号
    id = Object.keys(cn).sort((a, b) => (cn[b].at || 0) - (cn[a].at || 0))[0] || ''
  }
  const row = id ? cn[id] : null
  if (!row || row.error || !Number.isFinite(Number(row.total))) return null
  return { accountId: id, total: Number(row.total), at: Number(row.at) || 0, stale: !!row.stale }
}

/** 聚合出挂件要显示的载荷；任何一步失败都返回 ok:false + reason，绝不影响其它显示。 */
export function readWorkBuddyCredits(sessionId) {
  const dir = connectorDataDir()
  if (!dir) return { ok: false, reason: 'connector-data-dir-not-found' }
  const sid = currentSessionId(sessionId)
  const state = readJson(path.join(dir, 'state.json'))
  const rem = remainingCredits(dir, state)
  const credits = readJson(path.join(dir, 'session-credits.json'))
  const rec = (credits && credits.sessions && sid) ? credits.sessions[sid] : null

  const out = {
    ok: true,
    sessionId: sid || '',
    total: rem ? rem.total : null,
    accountId: rem ? rem.accountId : '',
    accountAt: rem ? rem.at : 0,
    accountStale: rem ? rem.stale : false,
    consumed: rec && Number.isFinite(Number(rec.consumed)) ? Number(rec.consumed) : null,
    lastTurnConsumed: rec && Number.isFinite(Number(rec.lastTurnConsumed)) ? Number(rec.lastTurnConsumed) : null,
    turns: rec && Array.isArray(rec.turns) ? rec.turns.length : 0,
    sessionOpen: !!(rec && rec.openTurn !== null && rec.openTurn !== undefined),
    sessionUpdatedAt: rec ? Number(rec.updatedAt) || 0 : 0,
    at: Date.now(),
  }
  if (out.total === null && out.consumed === null && out.lastTurnConsumed === null) {
    return { ...out, ok: false, reason: 'no-credit-data' }
  }
  return out
}

/** 供自检引用：判定 session.json 的 source 是否为 WorkBuddy。 */
export const SOURCE = 'workbuddy'
