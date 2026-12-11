#!/usr/bin/env node
'use strict'
/**
 * ZCode 钩子：按会话记录 WorkBuddy 积分消耗。
 *   UserPromptSubmit -> start：取账号池积分基线（每会话只打一次账单网关）
 *   Stop             -> end  ：再取积分，算出本轮消耗
 * 同一 session_id 分桶，不同对话互不串账。所有异常静默退出 0，绝不影响 ZCode。
 */
const CREDITS = require('../lib/session-credits.cjs')

function readStdin() {
  try {
    const raw = require('fs').readFileSync(0, 'utf8')
    return raw && raw.trim() ? JSON.parse(raw) : {}
  } catch (err) {
    return {}
  }
}

async function main() {
  const input = readStdin()
  const name = String(input.hook_event_name || input.hookEventName || '')
  const sessionId = String(input.session_id || input.sessionId || process.env.ZCODE_SESSION_ID || '')
  const event = name === 'Stop' ? 'end' : name === 'UserPromptSubmit' ? 'start' : null
  if (!event || !sessionId) return
  await CREDITS.apply({ event, sessionId })
}

main().catch(() => {})
process.exitCode = 0
