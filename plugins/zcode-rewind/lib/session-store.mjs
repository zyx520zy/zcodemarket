// Safe access to ZCode's SQLite session store.
// Conversation rewind = write the native `session.revert` JSON (mask, never
// delete). Messages and parts are NEVER deleted — ZCode filters them at read
// time using the revert marker we write here.

import path from 'node:path'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { defaultDbPath, defaultDataDir, safeDir, readJson, writeJsonAtomic, pick } from './common.mjs'

const BACKUP_KEEP = 20

/** Open a DB connection. WAL mode allows safe concurrent reads. */
export function openDb({ dbPath = defaultDbPath(), readOnly = false } = {}) {
  if (!readOnly && !fs.existsSync(dbPath)) throw new Error(`ZCode database not found: ${dbPath}`)
  const db = new DatabaseSync(dbPath, { readOnly })
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

/** Take a timestamped backup before any write. Keep the most recent N. */
export function backupDb(dbPath, dataDir = defaultDataDir()) {
  safeDir(path.join(dataDir, 'backups'))
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = path.join(dataDir, 'backups', `db-${stamp}.sqlite`)
  // DatabaseSync has a backup() helper; fall back to a plain copy.
  try {
    const src = new DatabaseSync(dbPath, { readOnly: true })
    src.backup(target)
    src.close()
  } catch {
    fs.copyFileSync(dbPath, target)
  }
  const dir = path.join(dataDir, 'backups')
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('db-') && f.endsWith('.sqlite')).sort()
  for (const old of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
    try { fs.rmSync(path.join(dir, old), { force: true }) } catch { /* ignore */ }
  }
  return target
}

/** Get a session row by id. */
export function getSession(db, sessionId) {
  return db.prepare('SELECT * FROM session WHERE id = ?').get(sessionId) || null
}

/**
 * List human user messages in a session, newest first.
 * Skips synthetic / hook_context / system-reminder messages so candidates
 * match what the user actually typed (dsh-rewind parity).
 */
export function listCandidates(db, sessionId, limit = 100) {
  const rows = db.prepare(
    `SELECT id, sequence, time_created, data FROM message
     WHERE session_id = ? ORDER BY sequence ASC`
  ).all(sessionId)
  const partsByMessage = new Map()
  for (const row of db.prepare(
    `SELECT message_id, sequence, data FROM part WHERE session_id = ? ORDER BY sequence ASC`
  ).all(sessionId)) {
    if (!partsByMessage.has(row.message_id)) partsByMessage.set(row.message_id, [])
    partsByMessage.get(row.message_id).push(row)
  }
  const candidates = []
  for (const row of rows) {
    const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
    if (data?.role !== 'user') continue
    const sem = data.semantics || {}
    const source = data.metadata?.source ?? data.metadata?.runtimeMessage?.source
    if (data.synthetic === true) continue
    if (sem.origin && sem.origin !== 'real_user') continue
    if (source === 'hook_context' || source === 'system_reminder') continue
    candidates.push({
      id: row.id,
      sequence: row.sequence,
      time: data.time?.created ?? row.time_created,
      preview: previewFromParts(partsByMessage.get(row.id) || []),
    })
  }
  return candidates.reverse().slice(0, limit)
}

function previewFromParts(parts) {
  let text = ''
  for (const part of parts) {
    let data = part.data
    if (typeof data === 'string') { try { data = JSON.parse(data) } catch { continue } }
    if (data?.type === 'text' && typeof data.text === 'string') { text = data.text; break }
  }
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > 80 ? text.slice(0, 80) + '…' : (text || '(no text)')
}

/** Return the ordered list of visible message ids (revert-aware). */
export function visibleMessages(db, sessionId) {
  const session = getSession(db, sessionId)
  const revert = session?.revert ? (typeof session.revert === 'string' ? JSON.parse(session.revert) : session.revert) : null
  const rows = db.prepare(
    `SELECT id, sequence, data FROM message WHERE session_id = ? ORDER BY sequence ASC`
  ).all(sessionId)
  const all = rows.map((row) => ({
    id: row.id,
    sequence: row.sequence,
    data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data,
  }))
  if (!revert?.targetMessageID) return all
  const byId = new Map(all.map((m) => [m.id, m]))
  const kept = (revert.keptMessageIDs || []).map((id) => byId.get(id)).filter(Boolean)
  let result = kept
  if (revert.branchCutAfterMessageID) {
    const idx = all.findIndex((m) => m.id === revert.branchCutAfterMessageID)
    if (idx >= 0) result = [...kept, ...all.slice(idx + 1)]
  } else if (revert.createdMessageID) {
    const idx = all.findIndex((m) => m.id === revert.createdMessageID)
    if (idx >= 0) result = [...kept, ...all.slice(idx)]
  }
  return result
}

/**
 * Build ZCode's native revert marker (exact field names and semantics).
 *
 * ZCode's read-time filter (wC/Bx) does:
 *   kept = keptMessageIDs resolved in order
 *   result = [...kept, ...all.slice(indexOf(branchCutAfterMessageID) + 1)]
 *
 * So branchCutAfterMessageID must be the HEAD of the persisted session at
 * rewind time: everything up to and including it is hidden, and only messages
 * appended later (the new branch) survive. This matches ZCode's own
 * `branchCutAfterMessageId: o.at(-1).info.id` verbatim.
 */
export function buildRevert(allMessages, targetMessageId, previousRevert = null, visibleIds = null) {
  const allById = new Map(allMessages.map((m) => [m.id, m]))
  const target = allById.get(targetMessageId)
  if (!target) throw new Error(`target message not found: ${targetMessageId}`)
  if (target.data?.role !== 'user') throw new Error('target is not a user message')
  // Kept prefix is taken from the CURRENTLY VISIBLE chain, so nested rewinds stack.
  const chain = visibleIds ? visibleIds.map((id) => allById.get(id)).filter(Boolean) : allMessages
  const idx = chain.findIndex((m) => m.id === targetMessageId)
  if (idx < 0) throw new Error('target is not on the visible conversation chain')
  const kept = chain.slice(0, idx)
  const generation = Number(previousRevert?.branchGeneration ?? 0) + 1
  return {
    keptMessageIDs: kept.map((m) => m.id),
    branchCutAfterMessageID: allMessages.at(-1)?.id ?? target.id,
    branchGeneration: generation,
    messageID: kept.at(-1)?.id ?? target.id,
    kind: 'conversation_rewind',
    scope: 'conversation',
    targetMessageID: target.id,
  }
}

/** Atomically write session.revert. Message/part rows are untouched. */
export function writeRevert(sessionId, revert, { dbPath = defaultDbPath(), dataDir = defaultDataDir(), backup = true } = {}) {
  if (backup) backupDb(dbPath, dataDir)
  const db = openDb({ dbPath })
  try {
    db.exec('BEGIN IMMEDIATE')
    const exists = db.prepare('SELECT 1 FROM session WHERE id = ?').get(sessionId)
    if (!exists) throw new Error(`session not found: ${sessionId}`)
    db.prepare('UPDATE session SET revert = ?, time_updated = ? WHERE id = ?')
      .run(JSON.stringify(revert), Date.now(), sessionId)
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  } finally {
    db.close()
  }
}

/** Clear a revert marker (undo a rewind). */
export function clearRevert(sessionId, { dbPath = defaultDbPath(), dataDir = defaultDataDir(), backup = true } = {}) {
  return writeRevert(sessionId, null, { dbPath, dataDir, backup })
}

/** Export a snapshot of a session's full message graph before destructive ops. */
export function exportSession(dbPath, sessionId, dataDir = defaultDataDir()) {
  const db = openDb({ dbPath, readOnly: true })
  try {
    const session = getSession(db, sessionId)
    if (!session) throw new Error(`session not found: ${sessionId}`)
    const messages = db.prepare('SELECT * FROM message WHERE session_id = ? ORDER BY sequence').all(sessionId)
    const parts = db.prepare('SELECT * FROM part WHERE session_id = ? ORDER BY sequence').all(sessionId)
    safeDir(path.join(dataDir, 'exports'))
    const file = path.join(dataDir, 'exports', `${sessionId}-${Date.now()}.json`)
    writeJsonAtomic(file, { session, messages, parts, exportedAt: Date.now() })
    return file
  } finally {
    db.close()
  }
}

/** Resolve a session for a cwd, preferring the most recently updated. */
export function resolveSession(db, cwd, sessionId) {
  if (sessionId) {
    const row = getSession(db, sessionId)
    if (!row) throw new Error(`session not found: ${sessionId}`)
    return row
  }
  if (!cwd) throw new Error('cwd is required to resolve a session')
  const row = db.prepare(
    `SELECT * FROM session WHERE directory = ? ORDER BY time_updated DESC LIMIT 1`
  ).get(cwd.replace(/\\/g, '/'))
  if (!row) {
    // Try the path with backslashes too (Windows mixed separators).
    const alt = db.prepare(`SELECT * FROM session WHERE directory = ? ORDER BY time_updated DESC LIMIT 1`).get(cwd)
    if (!alt) throw new Error(`no session found for cwd: ${cwd}`)
    return alt
  }
  return row
}

export { defaultDbPath, defaultDataDir, safeDir, readJson, writeJsonAtomic, pick }
