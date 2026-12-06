'use strict'
/**
 * 上游失败的分类与「换不换号」判定，代理与测试共用。
 *
 * 账号池开启时（自动挑号），只有**换一个账号就可能成功**的失败才换下一个：
 *   - 额度耗尽 / 限流（配额按账号计）
 *   - 登录失效 / 账号受限（换号可绕开）
 * 以下四类不换号，因为换号只会为同一个拒绝再烧一次配额：
 *   1. 请求本身不合法（400 / invalid_request）
 *   2. 模型繁忙（14003 / busy）
 *   3. 平台排队（6020 / 6021 / 6022）
 *   4. 渠道校验（11128 / unapproved channel）
 * 内容策略拒绝（policy）也只针对这一条请求，不换号。
 *
 * 账号池关闭时，调用方只会拿到「你选的那个账号」，这里仍返回分类用于如实报错。
 */
const { parseQueueReport } = require('./queue.cjs')

/** 失败种类 → { http, type, code }。 */
function errorKind(status, code, msg, parsedBody) {
  const text = String(msg || '')
  // 排队是业务码而不是 HTTP 状态，必须先于其它分支判断：否则它会以 500/429
  // 掉进 server / quota_exceeded，被当成可换号的失败。
  if (parseQueueReport(parsedBody) || (typeof code === 'number' && /^60(20|21|22)$/.test(String(code)))) {
    return { http: 429, type: 'model_queue', code: 'model_queue' }
  }
  if (code === 14018 || /credits? (exhausted|not enough)/i.test(text)) return { http: 402, type: 'hard_credit', code: 'hard_credit' }
  if (code === 14003 || /busy/i.test(text)) return { http: 429, type: 'model_busy', code: 'model_busy' }
  if (code === 11128 || /unapproved channel|渠道校验|conversation id/i.test(text)) {
    return { http: 400, type: 'channel_reject', code: 'channel_reject' }
  }
  if (code === 11140 || /account restricted|账号受限/i.test(text)) {
    return { http: 403, type: 'account_restricted', code: 'account_restricted' }
  }
  if (status === 400 || code === 400 || /invalid (request|parameter)|请求不合法|参数错误/i.test(text)) {
    return { http: 400, type: 'invalid_request', code: 'invalid_request' }
  }
  if (status === 429 || code === 6004 || /rate.?limit|频率限制/i.test(text)) {
    return { http: 429, type: 'quota_exceeded', code: 'quota_exceeded' }
  }
  if (/policy|策略|reject/i.test(text)) return { http: 403, type: 'policy_reject', code: 'policy_reject' }
  if (status === 401 || /auth|token|登录/i.test(text)) return { http: 401, type: 'session_dead', code: 'session_dead' }
  return { http: 502, type: 'server', code: 'server' }
}

/**
 * 自动挑号时允许换下一个账号的失败种类。
 * 四类「不换号」中的模型繁忙 / 平台排队 / 渠道校验 / 请求不合法都不在此集合里。
 */
const SWITCHABLE = new Set(['hard_credit', 'quota_exceeded', 'session_dead', 'account_restricted'])

function isSwitchable(kind) { return SWITCHABLE.has(String(kind || '')) }

/** 失败后该账号的冷却秒数；0 表示标记为耗尽。 */
function cooldownFor(kind, parsed) {
  if (kind === 'hard_credit' || kind === 'session_dead' || kind === 'account_restricted') return 0
  if (kind === 'quota_exceeded') {
    const resetAt = Number(parsed?.data?.resetAt || parsed?.resetAt || 0)
    if (resetAt) return Math.max(30, Math.min(86400, Math.ceil((resetAt * 1000 - Date.now()) / 1000)))
    return 300
  }
  // 不换号的失败不应被调用；给一个短冷却只为防误用。
  return 60
}

module.exports = { errorKind, SWITCHABLE, isSwitchable, cooldownFor }