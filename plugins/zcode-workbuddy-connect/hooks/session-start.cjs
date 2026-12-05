#!/usr/bin/env node
'use strict'
/** SessionStart hook: emits a one-line, secret-free WorkBuddy sign-in hint. */
const { dispatch } = require('../lib/actions.cjs')

async function main() {
  // Auto-start the local free-model bridge first so ZCode can use WorkBuddy
  // free models immediately on launch, with no visit to the settings panel.
  // Best-effort: a cold start or a missing provider must never break a session.
  let proxyNote = ''
  try {
    const p = await dispatch('ensure_proxy')
    if (p && p.started) proxyNote = ' · 免费模型代理已自动启动'
    else if (p && p.alreadyRunning) proxyNote = ' · 免费模型代理已就绪'
    else if (p && p.reason === 'port-in-use') proxyNote = ' · 免费模型代理端口被占用'
  } catch { /* never break the session */ }

  let additionalContext = 'WorkBuddy 连接插件已就绪（未检测到登录状态）。'
  try {
    const data = await dispatch('status')
    const parts = Object.entries(data.regions || {}).map(([r, v]) =>
      `${r}:${v.signedIn ? '已登录' : '未登录'}${v.remainingCredits !== undefined ? ` 积分=${v.remainingCredits}` : ''}`)
    additionalContext = `WorkBuddy 连接状态 — ${parts.join(' · ')}。使用 /workbuddy 或「WorkBuddy 控制中心」面板管理账号、积分、模型与签到。${proxyNote}`
  } catch { /* never break the session */ }
  process.stdout.write(JSON.stringify({ additionalContext }) + '\n')
}
main().catch(() => process.stdout.write(JSON.stringify({ additionalContext: 'WorkBuddy 连接插件已加载。' }) + '\n'))
