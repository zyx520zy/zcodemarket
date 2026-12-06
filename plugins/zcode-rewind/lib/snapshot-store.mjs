// Partial file tracking + dense per-message checkpoints, adapted from dsh-rewind.
// No git, no whole-tree snapshot. Only files touched by write-class tools enter
// tracking; each checkpoint records a dense path -> FileState manifest and
// shares raw content bytes via content-addressed version blobs.
//
// Layout (under dataDir/snapshots/<sessionKey>):
//   meta.json
//   current.json                     { messageId, prompt, updatedAt }
//   first-touch/<messageId>.json     pre-touch FileStates for files first touched in that turn
//   checkpoints/<messageId>-<hash>.json  workspace state at the start of that message's turn
//   versions/<pathHash16>@<contentHash12>
//
// FileState = { blob, size, mode, parent }
//   blob: version filename, or null meaning the file did not exist.

import fs from 'node:fs'
import path from 'node:path'
import {
  defaultDataDir, safeDir, readJson, writeJsonAtomic, sha256, shortHash,
  sessionKey, normalizePath, isUnsafeTarget, parentPin,
} from './common.mjs'

const STORE_VERSION = 1
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024
const RETAIN_CHECKPOINTS = 100

export class SnapshotStore {
  constructor({ dataDir = defaultDataDir(), maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
    this.dataDir = dataDir
    this.root = path.join(dataDir, 'snapshots')
    this.maxFileBytes = maxFileBytes
  }

  sessionDir(sid) { return path.join(this.root, sessionKey(sid)) }
  checkpointsDir(sid) { return path.join(this.sessionDir(sid), 'checkpoints') }
  firstTouchDir(sid) { return path.join(this.sessionDir(sid), 'first-touch') }
  versionsDir(sid) { return path.join(this.sessionDir(sid), 'versions') }
  metaFile(sid) { return path.join(this.sessionDir(sid), 'meta.json') }
  currentFile(sid) { return path.join(this.sessionDir(sid), 'current.json') }

  init(sid) {
    safeDir(this.checkpointsDir(sid))
    safeDir(this.firstTouchDir(sid))
    safeDir(this.versionsDir(sid))
    const file = this.metaFile(sid)
    if (!fs.existsSync(file)) writeJsonAtomic(file, { store: STORE_VERSION, createdAt: Date.now() })
  }

  safeName(value) { return String(value || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_') }

  checkpointFile(sid, messageId) {
    return path.join(this.checkpointsDir(sid), `${this.safeName(messageId)}-${shortHash(messageId, 8)}.json`)
  }

  firstTouchFile(sid, messageId) {
    return path.join(this.firstTouchDir(sid), `${this.safeName(messageId)}-${shortHash(messageId, 8)}.json`)
  }

  /** Set the current boundary message id (called at UserPromptSubmit). */
  setCurrent(sid, messageId, prompt = '') {
    this.init(sid)
    writeJsonAtomic(this.currentFile(sid), { messageId, prompt: prompt.slice(0, 200), updatedAt: Date.now() })
  }

  getCurrent(sid) { return readJson(this.currentFile(sid), null) }

  checkpoints(sid) {
    this.init(sid)
    const dir = this.checkpointsDir(sid)
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const file = path.join(dir, f)
        return { file, mtime: fs.statSync(file).mtimeMs, data: readJson(file) }
      })
      .filter((x) => x.data && typeof x.data === 'object')
      .sort((a, b) => (b.data.createdAt ?? b.mtime) - (a.data.createdAt ?? a.mtime))
  }

  checkpointFor(sid, messageId) {
    return readJson(this.checkpointFile(sid, messageId), null)
  }

  firstTouchFor(sid, messageId) {
    return readJson(this.firstTouchFile(sid, messageId), null)
  }

  /** Read the raw state of a path. */
  readFileState(absPath) {
    const normalized = normalizePath(absPath)
    if (!normalized) return null
    const unsafe = isUnsafeTarget(normalized)
    if (unsafe) return { skipped: unsafe }
    try {
      const st = fs.statSync(normalized)
      if (!st.isFile()) return { skipped: 'non-regular' }
      if (st.size > this.maxFileBytes) return { skipped: 'oversized', size: st.size }
      const bytes = fs.readFileSync(normalized)
      return {
        blob: sha256(bytes).slice(0, 12), // placeholder; writeVersion assigns the real name
        bytes,
        size: bytes.length,
        mode: st.mode & 0o777,
        parent: parentPin(normalized),
      }
    } catch (error) {
      if (error.code === 'ENOENT') return { blob: null, size: 0, parent: parentPin(normalized) }
      return { skipped: 'stat-failed' }
    }
  }

  writeVersion(sid, normalizedPath, bytes) {
    const name = `${shortHash(normalizedPath, 16)}@${sha256(bytes).slice(0, 12)}`
    const file = path.join(this.versionsDir(sid), name)
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes)
    return { blob: name, size: bytes.length }
  }

  versionFile(sid, blob) { return path.join(this.versionsDir(sid), blob) }

  /**
   * Persist the pre-touch state of the paths a write-class tool is about to
   * change. Called from PreToolUse. Durable immediately (survives session end).
   */
  captureFirstTouch(sid, messageId, paths) {
    if (!messageId) return { rows: 0 }
    this.init(sid)
    const file = this.firstTouchFile(sid, messageId)
    const manifest = readJson(file, { messageId, createdAt: Date.now(), rows: {} })
    let added = 0
    for (const raw of paths) {
      const abs = normalizePath(raw)
      if (!abs || manifest.rows[abs]) continue
      const state = this.readFileState(abs)
      if (!state || state.skipped) continue
      const row = { blob: state.blob ?? null, size: state.size ?? 0, mode: state.mode, parent: state.parent }
      if (state.bytes) {
        const version = this.writeVersion(sid, abs, state.bytes)
        row.blob = version.blob
        row.size = version.size
      }
      manifest.rows[abs] = row
      added++
    }
    if (added > 0) writeJsonAtomic(file, manifest)
    return { rows: added }
  }

  /** All paths ever tracked for a session (union of checkpoints + first-touch). */
  trackedPaths(sid) {
    const paths = new Set()
    for (const cp of this.checkpoints(sid)) for (const p of Object.keys(cp.data.rows || {})) paths.add(p)
    try {
      for (const f of fs.readdirSync(this.firstTouchDir(sid))) {
        const m = readJson(path.join(this.firstTouchDir(sid), f), null)
        for (const p of Object.keys(m?.rows || {})) paths.add(p)
      }
    } catch { /* ignore */ }
    return [...paths]
  }

  /**
   * Roll a dense checkpoint at a message boundary: the workspace state at the
   * START of message M's turn (before the tools M triggered ran). This is what
   * "rewind to before M" must restore.
   *
   * The authoritative pre-edit state for files touched in M's turn is the
   * firstTouch manifest (captured durably at PreToolUse, before any write).
   * NEVER re-read a first-touched path here — at Stop it already holds M's
   * edits, which would make a rewind restore the post-edit state (wrong).
   * Un-touched paths are re-read to pick up external edits between turns.
   */
  createCheckpoint(sid, messageId, prompt = '') {
    this.init(sid)
    const previous = this.checkpointFor(sid, messageId) || this.checkpoints(sid)[0]?.data || {}
    const previousRows = previous.rows || {}
    const firstTouch = this.firstTouchFor(sid, messageId)?.rows || {}
    // Dense baseline: inherit the previous checkpoint's state for all paths.
    const rows = {}
    for (const [abs, row] of Object.entries(previousRows)) rows[abs] = { ...row }
    // Override with M's pre-touch state (authoritative for files M edited).
    for (const [abs, row] of Object.entries(firstTouch)) rows[abs] = { ...row }
    // Re-read only paths NOT touched this turn (their start-of-turn state == now).
    for (const abs of this.trackedPaths(sid)) {
      if (firstTouch[abs]) continue
      const state = this.readFileState(abs)
      if (!state || state.skipped) continue
      if (state.blob === null) {
        rows[abs] = { blob: null, size: 0, parent: state.parent }
        continue
      }
      const prior = rows[abs]
      if (prior?.blob && this.sameVersionBlob(sid, prior.blob, state.bytes)) continue
      const version = this.writeVersion(sid, abs, state.bytes)
      rows[abs] = { blob: version.blob, size: version.size, mode: state.mode, parent: state.parent }
    }
    const checkpoint = { messageId, prompt: String(prompt).slice(0, 200), createdAt: Date.now(), rows }
    writeJsonAtomic(this.checkpointFile(sid, messageId), checkpoint)
    this.gc(sid)
    return checkpoint
  }

  sameVersionBlob(sid, blob, bytes) {
    try {
      const file = this.versionFile(sid, blob)
      return fs.existsSync(file) && fs.readFileSync(file).equals(bytes)
    } catch { return false }
  }

  /**
   * Plan a restore to the state before target message M.
   * Row precedence: checkpoint(M) -> firstTouch(M) -> earliest later row (v1 fallback).
   */
  planRestore(sid, targetMessageId) {
    const cps = this.checkpoints(sid)
    if (cps.length === 0) return { noCheckpoint: true, actions: [], skipped: [] }
    const targetCp = this.checkpointFor(sid, targetMessageId)
    const targetTouch = this.firstTouchFor(sid, targetMessageId)?.rows || {}
    const ordered = cps.slice().reverse() // oldest -> newest
    const actions = []
    const skipped = []
    for (const absPath of this.trackedPaths(sid)) {
      let row = targetCp?.rows?.[absPath] || targetTouch[absPath]
      if (!row) {
        for (const cp of ordered) {
          if (cp.data.rows?.[absPath]) { row = cp.data.rows[absPath]; break }
        }
      }
      if (!row) { skipped.push({ path: absPath, reason: 'missing' }); continue }
      if (row.blob === null) {
        actions.push({ action: 'delete', path: absPath, parent: row.parent })
        continue
      }
      const source = this.versionFile(sid, row.blob)
      if (!fs.existsSync(source)) { skipped.push({ path: absPath, reason: 'missing-blob' }); continue }
      const unsafe = isUnsafeTarget(absPath)
      if (unsafe) { skipped.push({ path: absPath, reason: unsafe }); continue }
      if (row.parent && parentPin(absPath) !== row.parent) {
        skipped.push({ path: absPath, reason: 'parent' })
        continue
      }
      let current = null
      try { current = fs.statSync(absPath) } catch { /* ENOENT => restore */ }
      if (current && current.size === row.size && this.sameBytes(source, absPath)) continue
      actions.push({ action: 'restore', path: absPath, source, size: row.size, mode: row.mode, parent: row.parent })
    }
    return { noCheckpoint: false, actions, skipped }
  }

  sameBytes(a, b) {
    try {
      if (fs.statSync(a).size !== fs.statSync(b).size) return false
      const fa = fs.openSync(a, 'r'); const fb = fs.openSync(b, 'r')
      const ba = Buffer.allocUnsafe(64 * 1024); const bb = Buffer.allocUnsafe(64 * 1024)
      try {
        let na, nb
        do {
          na = fs.readSync(fa, ba, 0, ba.length, null)
          nb = fs.readSync(fb, bb, 0, bb.length, null)
          if (na !== nb || !ba.subarray(0, na).equals(bb.subarray(0, nb))) return false
        } while (na > 0)
        return true
      } finally { fs.closeSync(fa); fs.closeSync(fb) }
    } catch { return false }
  }

  applyRestore(plan) {
    const restored = [], deleted = [], failed = []
    for (const action of plan.actions) {
      if (action.parent && parentPin(action.path) !== action.parent) {
        failed.push({ path: action.path, reason: 'parent-changed' }); continue
      }
      if (action.action === 'delete') {
        try { fs.unlinkSync(action.path); deleted.push(action.path) }
        catch (error) { if (error.code !== 'ENOENT') failed.push({ path: action.path, reason: error.message }) }
        continue
      }
      try {
        safeDir(path.dirname(action.path))
        const tmp = `${action.path}.rewind-tmp`
        try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
        fs.copyFileSync(action.source, tmp, fs.constants.COPYFILE_EXCL)
        if (fs.statSync(tmp).size !== action.size) throw new Error('version changed size during restore')
        fs.renameSync(tmp, action.path)
        if (action.mode !== undefined) { try { fs.chmodSync(action.path, action.mode) } catch { /* ignore */ } }
        restored.push(action.path)
      } catch (error) {
        failed.push({ path: action.path, reason: error.message })
      } finally {
        try { fs.rmSync(`${action.path}.rewind-tmp`, { force: true }) } catch { /* ignore */ }
      }
    }
    return { restored, deleted, skipped: plan.skipped, failed, noCheckpoint: plan.noCheckpoint }
  }

  restore(sid, targetMessageId) {
    return this.applyRestore(this.planRestore(sid, targetMessageId))
  }

  gc(sid) {
    const cps = this.checkpoints(sid)
    for (const old of cps.slice(RETAIN_CHECKPOINTS)) {
      try { fs.rmSync(old.file, { force: true }) } catch { /* ignore */ }
    }
    const referenced = new Set()
    for (const cp of cps.slice(0, RETAIN_CHECKPOINTS)) {
      for (const row of Object.values(cp.data.rows || {})) if (row?.blob) referenced.add(row.blob)
    }
    try {
      for (const f of fs.readdirSync(this.versionsDir(sid))) {
        if (!referenced.has(f)) fs.rmSync(path.join(this.versionsDir(sid), f), { force: true })
      }
    } catch { /* ignore */ }
  }

  stats(sid) {
    const cps = this.checkpoints(sid)
    return {
      checkpoints: cps.length,
      trackedFiles: this.trackedPaths(sid).length,
      latestMessageId: cps[0]?.data?.messageId ?? null,
      storeVersion: STORE_VERSION,
    }
  }
}
