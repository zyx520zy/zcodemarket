'use strict'
/**
 * 自动挑号 / 手动切换的结果记录（token-free）。
 *
 * 本地免费模型代理在某个账号触发限流冷却或额度耗尽而换号时，写入一条事件；
 * 聊天栏徽标（详情页）与控制中心读取它，显示「已从 A 切换到 B」及原因。
 * 只保存账号 ID、昵称、原因、触发方与时间，绝不保存令牌。
 */
const path = require('path')
const S = require('./store.cjs')

function eventsPath () { return path.join(S.dataDir(), 'switch-events.json') }

function empty () { return { version: 1, last: null, recent: [] } }

function read () {
  const raw = S.readJson(eventsPath(), null)
  if (!raw || typeof raw !== 'object') return empty()
  return {
    version: 1,
    last: raw.last && typeof raw.last === 'object' ? raw.last : null,
    recent: Array.isArray(raw.recent) ? raw.recent.slice(0, 20) : [],
  }
}

function write (data) { return S.writeJson(eventsPath(), { version: 1, ...data }) }

/**
 * 记录一条换号事件并置为最新。
 * @param {{region?:string, fromAccountId?:string, fromNickname?:string,
 *          toAccountId?:string, toNickname?:string, reason?:string,
 *          reasonCode?:string, trigger?:string, status?:string}} ev
 */
function record (ev = {}) {
  const data = read()
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    region: ev.region === 'global' ? 'global' : 'cn',
    from: { accountId: String(ev.fromAccountId || ''), nickname: String(ev.fromNickname || '') },
    to: { accountId: String(ev.toAccountId || ''), nickname: String(ev.toNickname || '') },
    reason: String(ev.reason || ''),
    reasonCode: String(ev.reasonCode || ''),
    trigger: ev.trigger === 'manual' ? 'manual' : 'auto',
    status: ['pending', 'ok', 'failed'].includes(ev.status) ? ev.status : 'pending',
    at: Date.now(),
  }
  const recent = [item, ...data.recent].slice(0, 20)
  write({ last: item, recent })
  return item
}

/**
 * 回填某条事件的结果（新账号成功服务 / 全部候选失败后调用）。
 * 按 id 匹配：并发请求各记各的事件，互不覆盖对方的状态。
 */
function resolve (id, status, extra = {}) {
  const data = read()
  const key = String(id || '')
  if (!['pending', 'ok', 'failed'].includes(status)) return data.last
  const patch = { status }
  for (const k of ['servedBy', 'servedByNickname', 'reason', 'reasonCode']) {
    if (extra[k] !== undefined) patch[k] = extra[k]
  }
  if (data.last && String(data.last.id) === key) data.last = { ...data.last, ...patch }
  data.recent = data.recent.map(e => (e && String(e.id) === key ? { ...e, ...patch } : e))
  write(data)
  return data.last
}

/** 兼容旧调用：只回填最新一条。 */
function resolveLast (status, extra = {}) {
  const data = read()
  return data.last ? resolve(data.last.id, status, extra) : null
}

function clear () { write(empty()) }

module.exports = { eventsPath, read, record, resolve, resolveLast, clear }
