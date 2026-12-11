#!/usr/bin/env node
// meow-memorycarry 的 hook 入口。
//
//   session-start    SessionStart：把记忆库摘要注入每次会话开头（additionalContext）
//   user-prompt      UserPromptSubmit：记录用户消息到本会话日志，并（可选）注入一次记忆
//   stop             Stop：记录本轮助手回复；判定「对话已结束」时落一份草稿快照
//   finalize         手动/定时归档当前会话（胶囊与 /meow-memory 命令共用）
//
// 设计原则：
// - 任何异常都不能影响会话：所有分支 catch 后静默退出，stdout 只在需要注入时输出一行 JSON。
// - 自动快照是确定性抽取（不调模型），精炼交接仍归 /handoff。
// - 同一会话只落一次快照（sessions/<id>.json 的 finalizedAt 幂等标记）。
import fs from 'node:fs'
import {
  appendJournal, digestText, finalizeSession, gitCommitMemory, projectDirOf,
  readJson, sessionStateFile, writeJson,
} from './memory-lib.mjs'

const cmd = process.argv[2] || 'session-start'

/** 从 stdin 读取 hook payload（ZCode 会写一行 JSON 后关闭）。读不到就返回 {}。 */
function readStdin () {
  try {
    const raw = fs.readFileSync(0, 'utf8')
    const line = raw.split('\n').find((l) => l.trim())
    return line ? JSON.parse(line) : {}
  } catch { return {} }
}

/** 插件开关：环境变量 > ZCode 注入的 userConfig > 默认。 */
function toggle (name, fallback) {
  const env = process.env[`MEOW_MEMORY_${name}`]
  if (env === '1' || env === 'true') return true
  if (env === '0' || env === 'false') return false
  const cfg = process.env[`ZCODE_PLUGIN_CONFIG_${name}`]
  if (cfg === 'true' || cfg === '1') return true
  if (cfg === 'false' || cfg === '0') return false
  return fallback
}

function emit (obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function sessionIdOf (payload) {
  return payload.session_id || process.env.ZCODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || ''
}

/** 记录会话首次出现时间与所属工作区，供 sweep 判断空闲归档的目标。 */
function touchSession (sessionId, projectDir) {
  if (!sessionId) return {}
  const file = sessionStateFile(sessionId)
  const state = readJson(file, {})
  let dirty = false
  if (!state.startedAt) { state.startedAt = Date.now(); dirty = true }
  if (projectDir && state.projectDir !== projectDir) { state.projectDir = projectDir; dirty = true }
  if (dirty) {
    try { writeJson(file, state) } catch { /* 数据目录不可写时退化为无状态 */ }
  }
  return state
}

/**
 * 把当前工作区告诉常驻守护进程：它跨会话常驻，需要知道胶囊该读哪个仓库的记忆库。
 * 失败静默——守护进程不在时胶囊会退化成空状态，不影响会话。
 * 端口可用 MEOW_MEMORY_BADGE_PORT 覆盖：自检要打到一个空端口，不能动真实守护进程的工作区。
 */
function reportWorkspace (projectDir, sessionId, port = Number(process.env.MEOW_MEMORY_BADGE_PORT) || 57324) {
  const body = JSON.stringify({ projectDir, sessionId })
  fetch(`http://127.0.0.1:${port}/workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(1500),
  }).catch(() => {})
}

/** 最近一次「真正的用户输入」的时间：用于空闲判定，排除本插件自己注入的合成消息。 */
function noteActivity (sessionId) {
  if (!sessionId) return
  const file = sessionStateFile(sessionId)
  const state = readJson(file, {})
  writeJson(file, { ...state, lastActivityAt: Date.now() })
}

async function main () {
  if (cmd === 'session-start') {
    const payload = readStdin()
    const projectDir = projectDirOf(payload.cwd)
    const sessionId = sessionIdOf(payload)
    touchSession(sessionId, projectDir)
    reportWorkspace(projectDir, sessionId)
    if (!toggle('INJECT_ON_START', true)) return
    emit({ additionalContext: digestText(projectDir) })
    return
  }

  if (cmd === 'user-prompt') {
    const payload = readStdin()
    const sessionId = sessionIdOf(payload)
    const prompt = String(payload.prompt || '').trim()
    if (!prompt) return
    // ZCode 注入的上下文以 system-reminder 形式出现，不当作用户意图记录。
    const synthetic = /^<(?:system-reminder|command-name|local-command-stdout)/.test(prompt)
    if (!synthetic) {
      appendJournal(sessionId, { role: 'user', text: prompt.slice(0, 4000) })
      noteActivity(sessionId)
      touchSession(sessionId, projectDirOf(payload.cwd))
    }
    return
  }

  if (cmd === 'stop') {
    const payload = readStdin()
    const sessionId = sessionIdOf(payload)
    const text = String(payload.last_assistant_message || '').trim()
    if (text) appendJournal(sessionId, { role: 'assistant', text: text.slice(0, 6000) })
    // Stop 每轮都会触发，无法表达"会话真的结束了"：这里只记日志，
    // 空闲判定交由胶囊守护进程的 sweep（见 badge.mjs）或手动 finalize。
    touchSession(sessionId, projectDirOf(payload.cwd))
    return
  }

  if (cmd === 'finalize') {
    const projectDir = projectDirOf(process.env.ZCODE_PROJECT_DIR)
    const sessionId = process.env.ZCODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || ''
    const result = await finalizeSession({ projectDir, sessionId, reason: 'manual' })
    if (result.ok && toggle('AUTO_COMMIT', false)) {
      result.committed = gitCommitMemory(result.projectDir, `chore(memory): 自动快照 ${result.summary}`)
    }
    process.stdout.write(JSON.stringify(result) + '\n')
    return
  }

  process.stderr.write(`未知命令：${cmd}\n`)
  process.exitCode = 2
}

try {
  await main()
} catch {
  // 任何失败都静默：hook 绝不能打断会话。
  try { process.stdout.write('{}\n') } catch { /* noop */ }
}
