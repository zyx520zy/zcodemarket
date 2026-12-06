#!/usr/bin/env node
// zcode-rewind hooks. Reads one hook event from stdin, never writes stdout
// except an optional strict-schema control object.
//
// - UserPromptSubmit: record the current boundary message id (future checkpoints)
// - PreToolUse: capture pre-touch file state for write-class tools (durable)
// - Stop: roll a dense checkpoint for the last user message (workspace state
//   at the start of that turn, before the writes it triggered)

import fs from 'node:fs'
import path from 'node:path'
import { readStdin, pick, defaultDataDir, debug, normalizePath } from '../lib/common.mjs'
import { SnapshotStore } from '../lib/snapshot-store.mjs'

/** Latest human user message id visible in the DB for this session. */
async function latestUserMessage(sessionId) {
  try {
    const { openDb } = await import('../lib/session-store.mjs')
    const db = openDb({ readOnly: true })
    try {
      const rows = db.prepare(
        `SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 40`
      ).all(sessionId)
      for (const row of rows) {
        const d = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
        if (d?.role !== 'user' || d.synthetic === true) continue
        const sem = d.semantics || {}
        const source = d.metadata?.source ?? d.metadata?.runtimeMessage?.source
        if (sem.origin && sem.origin !== 'real_user') continue
        if (source === 'hook_context' || source === 'system_reminder') continue
        return { id: row.id, time: row.time_created }
      }
    } finally { db.close() }
  } catch { /* best effort */ }
  return null
}

/** Extract file paths from a tool input for write-class tools. */
function extractToolPaths(toolName, input) {
  const out = new Set()
  const add = (p) => { if (typeof p === 'string' && p.length > 0) { const n = normalizePath(p); if (n) out.add(n) } }
  const name = String(toolName || '').toLowerCase()
  if (!input || typeof input !== 'object') return [...out]
  if (name === 'write' || name === 'edit' || name === 'notebookedit') {
    add(input.file_path ?? input.filePath ?? input.path ?? input.notebook_path)
  } else if (name === 'applypatch' || name === 'apply_patch' || name === 'multiedit') {
    // ApplyPatch / MultiEdit patch text
    const patch = input.patch ?? input.input ?? ''
    const re = /\*\*\* (?:Add|Update|Delete) File: (.+)$/gm
    let m
    while ((m = re.exec(patch))) add(m[1]?.trim())
    const move = /\*\*\* Move to: (.+)$/gm
    while ((m = move.exec(patch))) add(m[1]?.trim())
    if (Array.isArray(input.edits)) for (const e of input.edits) add(e.file_path ?? e.filePath)
  } else if (name === 'bash' || name === 'powershell') {
    // Conservative: only capture explicit redirections/write paths we can see.
    // Do not guess from arbitrary shell text (avoids malicious path injection).
  }
  return [...out]
}

async function main() {
  const raw = await readStdin()
  const event = String(pick(raw, 'hook_event_name', 'hookEventName') || '')
  const sessionId = String(pick(raw, 'session_id', 'sessionId') || 'unknown')
  const cwd = String(pick(raw, 'cwd') || process.cwd())
  const dataDir = defaultDataDir()
  const store = new SnapshotStore({ dataDir })

  if (sessionId === 'unknown' || sessionId.startsWith('sess_subagent_')) return

  if (event === 'UserPromptSubmit') {
    const prompt = String(pick(raw, 'prompt', 'userPrompt') ?? '')
    // Slash commands arrive expanded; ignore them for boundary tracking.
    if (/^Run custom command \//.test(prompt)) return
    const user = await latestUserMessage(sessionId)
    if (user) store.setCurrent(sessionId, user.id, prompt)
    return
  }

  if (event === 'PreToolUse') {
    const toolName = String(pick(raw, 'tool_name', 'toolName') || '')
    const input = pick(raw, 'tool_input', 'toolInput') || {}
    const paths = extractToolPaths(toolName, input)
    if (paths.length === 0) return
    const current = store.getCurrent(sessionId)
    const user = await latestUserMessage(sessionId)
    const messageId = current?.messageId || user?.id
    if (!messageId) return
    const result = store.captureFirstTouch(sessionId, messageId, paths)
    debug(dataDir, `pretool ${toolName} paths=${paths.length} captured=${result.rows} msg=${messageId}`)
    return
  }

  if (event === 'Stop') {
    // Roll the checkpoint for the last user message: workspace state at turn
    // start. The next message boundary (UserPromptSubmit) or Stop triggers it;
    // use the current boundary if set, else infer from DB.
    const current = store.getCurrent(sessionId)
    const user = await latestUserMessage(sessionId)
    const messageId = current?.messageId || user?.id
    if (!messageId) return
    // Avoid rolling twice for the same message.
    if (store.checkpointFor(sessionId, messageId)) return
    store.createCheckpoint(sessionId, messageId, current?.prompt || '')
    debug(dataDir, `stop checkpoint rolled msg=${messageId}`)
    // Rotate current forward so the next prompt sets a fresh boundary.
    try { fs.rmSync(store.currentFile(sessionId), { force: true }) } catch { /* ignore */ }
    return
  }
}

try { await main() } catch (error) {
  try { debug(defaultDataDir(), `hook error: ${error.stack || error.message}`) } catch { /* ignore */ }
  // Hooks must never break the host; exit 0 with no stdout.
}
