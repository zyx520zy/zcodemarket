#!/usr/bin/env node
// zcode-rewind — conversation rewind with workspace restoration for ZCode.
//
// Usage:
//   rewind.mjs list [--session <id>] [--json]
//   rewind.mjs status [--session <id>]
//   rewind.mjs preview <messageId|index> [--session <id>] [--workspace] [--json]
//   rewind.mjs commit <messageId|index> [--session <id>] [--workspace] [--apply] [--no-backup]
//   rewind.mjs undo [--session <id>] [--apply]
//   rewind.mjs checkpoint <messageId> [--prompt <text>] [--session <id>]
//   rewind.mjs touch <messageId> --path <file> [--path <file> ...] [--session <id>]
//   rewind.mjs export [--session <id>]
//
// SAFETY: preview/list/status/export are read-only. `commit` is dry-run by
// default; pass `--apply` to write session.revert and (optionally) restore
// workspace files. Every write takes a timestamped DB backup first.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SnapshotStore } from '../lib/snapshot-store.mjs'
import {
  openDb, getSession, listCandidates, visibleMessages, buildRevert, writeRevert,
  clearRevert, exportSession, resolveSession, defaultDbPath, defaultDataDir,
} from '../lib/session-store.mjs'
import { safeDir, readJson, pick } from '../lib/common.mjs'

function parseArgs(argv) {
  const args = { flags: {}, positional: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      if (['apply', 'json', 'workspace', 'no-backup', 'all'].includes(key)) {
        args.flags[key] = true
      } else {
        const next = argv[i + 1]
        const value = next !== undefined && !next.startsWith('--') ? (i++, next) : true
        if (key === 'path' && args.flags.path) {
          args.flags.path = [].concat(args.flags.path, value)
        } else {
          args.flags[key] = value
        }
      }
    } else {
      args.positional.push(a)
    }
  }
  return args
}

function sessionDb() {
  const dbPath = process.env.ZCODE_REWIND_DB || defaultDbPath()
  if (!fs.existsSync(dbPath)) throw new Error(`ZCode database not found: ${dbPath}`)
  return dbPath
}

function getStore() {
  return new SnapshotStore({ dataDir: defaultDataDir() })
}

function resolveSessionId(db, flags) {
  const row = resolveSession(db, flags.cwd || process.cwd(), flags.session || flags['session-id'])
  return row.id
}

function resolveTarget(candidates, token) {
  if (!token) throw new Error('target message id or index is required')
  const direct = candidates.find((c) => c.id === token)
  if (direct) return direct
  if (/^\d+$/.test(token)) {
    const c = candidates[Number(token)]
    if (c) return c
  }
  throw new Error(`target not found: ${token} (use 'list' to see candidates)`)
}

function timeLabel(ts) {
  if (!ts) return '--:--'
  const d = new Date(ts)
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
}

function printCandidates(candidates, { withWorkspace = false, store, sid } = {}) {
  const visible = new Set(visibleMessages(openDb({ dbPath: sessionDb(), readOnly: true }), sid).map((m) => m.id))
  console.log('Rewind candidates (newest first):')
  console.log('  #    TIME    MSG ID                                      PREVIEW')
  candidates.forEach((c, i) => {
    const hidden = visible.has(c.id) ? '' : ' [hidden]'
    console.log(`  ${String(i).padEnd(4)} ${timeLabel(c.time).padEnd(7)} ${c.id.padEnd(44)} ${c.preview}${hidden}`)
  })
}

function showStatus(db, sid) {
  const session = getSession(db, sid)
  const revert = session?.revert ? JSON.parse(session.revert) : null
  const store = getStore()
  const stats = store.stats(sid)
  console.log(`Session: ${sid}`)
  console.log(`Directory: ${session?.directory ?? '(unknown)'}`)
  console.log(`Revert: ${revert ? JSON.stringify(revert, null, 2) : 'none'}`)
  console.log(`Snapshots: ${JSON.stringify(stats, null, 2)}`)
}

function doPreview(db, sid, target, { workspace = false, json = false }) {
  const all = visibleMessages(db, sid)
  const session = getSession(db, sid)
  const previous = session?.revert ? JSON.parse(session.revert) : null
  const visibleIds = all.map((m) => m.id)
  let revert
  try { revert = buildRevert(all, target.id, previous, visibleIds) }
  catch (error) { console.error(`Cannot build revert: ${error.message}`); process.exit(1) }
  const store = getStore()
  const plan = workspace ? store.planRestore(sid, target.id) : null
  const result = {
    sessionId: sid,
    target: { id: target.id, preview: target.preview, time: target.time },
    conversation: {
      keptMessageCount: revert.keptMessageIDs.length,
      rewindFrom: revert.targetMessageID,
      branchGeneration: revert.branchGeneration,
      revert,
    },
    workspace: plan ? {
      noCheckpoint: plan.noCheckpoint,
      restoreCount: plan.actions.filter((a) => a.action === 'restore').length,
      deleteCount: plan.actions.filter((a) => a.action === 'delete').length,
      actions: plan.actions.map((a) => ({ action: a.action, path: a.path })),
      skipped: plan.skipped,
    } : null,
    note: 'DRY RUN — no changes written. Pass --apply to commit.',
  }
  if (json) { console.log(JSON.stringify(result, null, 2)); return }
  console.log(`DRY RUN — conversation rewind to before message ${target.id}`)
  console.log(`  Would keep ${revert.keptMessageIDs.length} message(s), bump branch to generation ${revert.branchGeneration}`)
  console.log(`  Revert marker: ${JSON.stringify(revert)}`)
  if (plan) {
    console.log(`\nWorkspace restore:`)
    if (plan.noCheckpoint) console.log('  No snapshots found — workspace files cannot be restored automatically.')
    else {
      console.log(`  Restore: ${plan.actions.filter((a) => a.action === 'restore').length} file(s)`)
      console.log(`  Delete:  ${plan.actions.filter((a) => a.action === 'delete').length} file(s)`)
      for (const a of plan.actions) console.log(`    ${a.action === 'delete' ? '-' : '+'} ${a.path}`)
      for (const s of plan.skipped) console.log(`    ! skip ${s.path} (${s.reason})`)
    }
  }
  console.log('\nNo changes written. Pass --apply to commit.')
}

function doCommit(db, sid, target, { workspace = false, apply = false, noBackup = false }) {
  const all = visibleMessages(db, sid)
  const session = getSession(db, sid)
  const previous = session?.revert ? JSON.parse(session.revert) : null
  const revert = buildRevert(all, target.id, previous, all.map((m) => m.id))
  const store = getStore()
  const plan = workspace ? store.planRestore(sid, target.id) : null
  if (!apply) {
    console.log('DRY RUN — pass --apply to actually rewind.')
    console.log(`  Conversation: keep ${revert.keptMessageIDs.length}, hide target ${target.id}`)
    if (workspace) console.log(`  Workspace: ${plan?.actions.length ?? 0} file action(s)`)
    return
  }
  // Snapshot state BEFORE the destructive write, for user recovery.
  const exportFile = exportSession(sessionDb(), sid, defaultDataDir())
  console.log(`Exported session snapshot: ${exportFile}`)
  writeRevert(sid, revert, { dbPath: sessionDb(), dataDir: defaultDataDir(), backup: !noBackup })
  console.log(`Conversation rewind applied to ${sid}. (messages kept in DB, masked via session.revert)`)
  if (workspace && plan && !plan.noCheckpoint) {
    const outcome = store.applyRestore(plan)
    console.log(`Workspace restored: ${outcome.restored.length} file(s), ${outcome.deleted.length} deletion(s).`)
    for (const f of outcome.failed) console.error(`  FAILED ${f.path}: ${f.reason}`)
    for (const s of outcome.skipped) console.log(`  SKIP ${s.path}: ${s.reason}`)
  } else if (workspace) {
    console.log('Workspace: no snapshots available; files were NOT changed.')
  }
  console.log('\nIMPORTANT: resume/reopen this session for the rewound history to appear.')
}

function doUndo(sid, apply = false) {
  const session = getSession(openDb({ dbPath: sessionDb(), readOnly: true }), sid)
  if (!session?.revert) { console.log('No revert marker to undo.'); return }
  if (!apply) { console.log(`DRY RUN — would clear revert: ${session.revert}`); return }
  const exportFile = exportSession(sessionDb(), sid, defaultDataDir())
  console.log(`Exported session snapshot: ${exportFile}`)
  clearRevert(sid, { dbPath: sessionDb(), dataDir: defaultDataDir(), backup: true })
  console.log('Revert marker cleared. Resume/reopen the session to see full history.')
}

function doCheckpoint(sid, messageId, prompt) {
  const store = getStore()
  const cp = store.createCheckpoint(sid, messageId, prompt)
  console.log(`Checkpoint for ${messageId}: ${Object.keys(cp.rows).length} tracked file(s).`)
}

function doTouch(sid, messageId, paths) {
  const store = getStore()
  const result = store.captureFirstTouch(sid, messageId, paths)
  console.log(`Captured pre-touch state for ${result.rows} file(s) at ${messageId}.`)
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const cmd = positional[0] || 'status'
  const db = openDb({ dbPath: sessionDb(), readOnly: true })
  let sid
  try { sid = resolveSessionId(db, flags) }
  catch (error) {
    // Some commands do not need a live session (none currently); fail cleanly.
    console.error(error.message)
    process.exit(1)
  }

  switch (cmd) {
    case 'list': {
      const candidates = listCandidates(db, sid, Number(flags.limit || 100))
      if (flags.json) { console.log(JSON.stringify(candidates, null, 2)); break }
      printCandidates(candidates, { store: getStore(), sid })
      break
    }
    case 'status':
      showStatus(db, sid)
      break
    case 'preview': {
      const candidates = listCandidates(db, sid, 100)
      const target = resolveTarget(candidates, positional[1])
      doPreview(db, sid, target, { workspace: !!flags.workspace, json: !!flags.json })
      break
    }
    case 'commit': {
      const candidates = listCandidates(db, sid, 100)
      const target = resolveTarget(candidates, positional[1])
      doCommit(db, sid, target, {
        workspace: !!flags.workspace,
        apply: !!flags.apply,
        noBackup: !!flags['no-backup'],
      })
      break
    }
    case 'undo':
      doUndo(sid, !!flags.apply)
      break
    case 'checkpoint':
      doCheckpoint(sid, positional[1], flags.prompt || '')
      break
    case 'touch':
      doTouch(sid, positional[1], flags.path ? (Array.isArray(flags.path) ? flags.path : [flags.path]) : [])
      break
    case 'export': {
      const file = exportSession(sessionDb(), sid, defaultDataDir())
      console.log(file)
      break
    }
    default:
      console.error(`Unknown command: ${cmd}`)
      process.exit(1)
  }
  db.close()
}

try { main() } catch (error) {
  console.error(`zcode-rewind: ${error.stack || error.message}`)
  process.exit(1)
}
