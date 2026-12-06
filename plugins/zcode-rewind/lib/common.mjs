// Shared helpers for zcode-rewind.
// All paths are absolute; Windows drive letters and UNC paths are preserved.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const HOME = process.env.ZCODE_HOME || os.homedir()

/** ZCode's live session database (WAL mode). */
export function defaultDbPath() {
  const override = process.env.ZCODE_REWIND_DB
  if (override) return path.resolve(override)
  return path.join(HOME, 'cli', 'db', 'db.sqlite')
}

/** Persistent data dir for this plugin. */
export function defaultDataDir() {
  const override = process.env.ZCODE_REWIND_DATA || process.env.ZCODE_PLUGIN_DATA
  if (override) return path.resolve(override)
  return path.join(HOME, 'cli', 'plugins', 'data', 'zcode-rewind@zcodemarket')
}

export function safeDir(p) {
  fs.mkdirSync(p, { recursive: true })
  return p
}

export function readJson(file, fallback = undefined) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

/** Crash-safe JSON write: sibling temp file + rename. */
export function writeJsonAtomic(file, value) {
  safeDir(path.dirname(file))
  const temp = `${file}.${process.pid}.tmp`
  const body = JSON.stringify(value, null, 2)
  try {
    fs.writeFileSync(temp, body, 'utf8')
    fs.renameSync(temp, file)
  } finally {
    try { fs.rmSync(temp, { force: true }) } catch { /* best effort */ }
  }
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function shortHash(value, length = 16) {
  return sha256(value).slice(0, length)
}

/** Stable short key for a session id, safe as a directory name. */
export function sessionKey(sessionId) {
  return String(sessionId || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

/** Normalize a path for use as a manifest key. */
export function normalizePath(p) {
  if (typeof p !== 'string' || p.length === 0) return null
  const abs = path.resolve(p)
  return process.platform === 'win32' ? abs.replace(/\//g, '\\') : abs
}

/** True when `child` is inside `root` (path boundary aware, case-insensitive on Windows). */
export function isInside(root, child) {
  const norm = process.platform === 'win32' ? (p) => p.toLowerCase() : (p) => p
  const r = norm(path.resolve(root))
  const c = norm(path.resolve(child))
  return c === r || c.startsWith(r + path.sep)
}

/**
 * Reject targets that could escape the workspace through a symlink or a
 * hard link. Mirrors dsh-rewind's isUnsafeTarget.
 */
export function isUnsafeTarget(absPath) {
  try {
    const st = fs.lstatSync(absPath)
    if (st.isSymbolicLink()) return 'symlink'
    if (st.isDirectory()) return 'directory'
    if (!st.isFile()) return 'non-regular'
    if (st.nlink > 1) return 'hardlink'
    return null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    return 'stat-failed'
  }
}

/** Parent directory realpath pin — detect a repointed ancestor before restore. */
export function parentPin(absPath) {
  try {
    return fs.realpathSync(path.dirname(absPath))
  } catch {
    return null
  }
}

/** Extract a human preview from a message part list. */
export function previewOf(parts, limit = 80) {
  let text = ''
  for (const part of parts || []) {
    const data = typeof part?.data === 'string' ? safeParse(part.data) : part?.data
    if (data?.type === 'text' && typeof data.text === 'string') {
      text += data.text
      break
    }
  }
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit) + '…' : text || '(no text)'
}

export function safeParse(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

/** Read stdin fully (hooks receive a single JSON object). */
export async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try { return JSON.parse(text) } catch { return {} }
}

/** Accept both camelCase and snake_case hook fields. */
export function pick(obj, ...keys) {
  for (const key of keys) {
    if (obj?.[key] !== undefined && obj?.[key] !== null) return obj[key]
  }
  return undefined
}

/** Append a line to a session-scoped debug log (never stdout). */
export function debug(dataDir, message) {
  try {
    const line = `[${new Date().toISOString()}] ${message}\n`
    fs.appendFileSync(path.join(safeDir(dataDir), 'rewind.log'), line, 'utf8')
  } catch { /* logging must never break a hook */ }
}
