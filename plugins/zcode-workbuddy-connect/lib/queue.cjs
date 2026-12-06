'use strict'
/**
 * WorkBuddy 模型排队（6020 / 6021 / 6022）识别。
 *
 * 上游把一次请求放进队列而不是直接失败时，会给出 6020（排队中，含位置）、
 * 6021（队列已满）或 6022（该用户排队任务已达上限）。这三种都不是账号问题：
 * 换号只会为同一个排队再花一次配额，而且队列跟的是模型而不是账号，换号也排不到
 * 更前面。所以它们必须与「可换号」的失败区分开。
 *
 * 这里只负责识别，不做排队轮询/重发——与上游实现保持一致：识别是今天能诚实
 * 做到的部分。
 */

const QUEUE_WAITING = 6020
const QUEUE_FULL = 6021
const QUEUE_USER_LIMIT = 6022
const QUEUE_CODES = [QUEUE_WAITING, QUEUE_FULL, QUEUE_USER_LIMIT]

function isQueueCode(value) {
  return typeof value === 'number' && QUEUE_CODES.includes(value)
}

function reportFrom(code, data) {
  if (!isQueueCode(code)) return undefined
  const body = data && typeof data === 'object' ? data : {}
  const num = (key) => (typeof body[key] === 'number' && Number.isFinite(body[key]) ? body[key] : undefined)
  const position = num('queue_position')
  const size = num('queue_size')
  return { code, ...(position === undefined ? {} : { position }), ...(size === undefined ? {} : { size }) }
}

/** `{code,data}` 顶层或向下包一层 data 的两种形状。 */
function readEnvelope(value) {
  if (!value || typeof value !== 'object') return undefined
  const top = reportFrom(value.code, value.data)
  if (top) return top
  const data = value.data
  if (data && typeof data === 'object') return reportFrom(data.code, data.data ?? data)
  return undefined
}

/**
 * 从上游响应体（已解析的对象或 JSON 字符串）识别排队条件。
 * 兼容 chat 错误信封、`data.code` 嵌套、以及 ACP `_meta` 里的字符串信封。
 */
function parseQueueReport(value) {
  let parsed = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { return undefined }
  }
  const direct = readEnvelope(parsed)
  if (direct) return direct
  if (parsed && typeof parsed === 'object' && parsed._meta && typeof parsed._meta === 'object') {
    const message = parsed._meta['codebuddy.ai/errorMessage']
    if (typeof message === 'string') {
      try { return readEnvelope(JSON.parse(message)) } catch { return undefined }
    }
  }
  return undefined
}

module.exports = { QUEUE_WAITING, QUEUE_FULL, QUEUE_USER_LIMIT, QUEUE_CODES, isQueueCode, parseQueueReport }