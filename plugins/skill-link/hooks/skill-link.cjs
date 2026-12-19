#!/usr/bin/env node
'use strict'
/**
 * skill-link — lets plugins that ship same-named skills coexist.
 *
 * ZCode keeps every copy of a same-named skill (aegis:brainstorming,
 * superpowers-zh:brainstorming, speccode:brainstorming), but a bare name such
 * as `brainstorming` goes to whichever providing plugin was discovered first,
 * i.e. the install order. A workflow running in one plugin then drifts into
 * another plugin's implementation mid-flow. links.json declares which plugins
 * overlap; this script is the arbiter:
 *
 *   pre-skill       PreToolUse(Skill). A qualified name (plugin:skill) passes
 *                   through and is remembered as the session's current flow.
 *                   A bare name with one active provider passes through too.
 *                   With several it is rewritten to the plugin the current
 *                   flow belongs to, otherwise to the first in declared order.
 *   session-start   SessionStart. When two or more members of a family (or of
 *                   a declared note) are active, injects how to use them
 *                   together.
 *
 * Everything fails open: on any unexpected state the script prints nothing and
 * ZCode behaves exactly as it would without this plugin.
 *
 * Registry layout it reads (ZCode 4.1.2):
 *   ZCODE_PLUGIN_ROOT                              <storage>/cli/plugins/cache/<marketplace>/<plugin>/<version>
 *   <storage>/cli/plugins/installed_plugins.json   { plugins: [{ id, name, marketplace, version, installPath }] }
 *   <home>/.zcode/cli/config.json                  { plugins: { enabledPlugins: { "name@marketplace": true } } }
 *   — an installed plugin is only active with an explicit true.
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = process.env.ZCODE_PLUGIN_ROOT || path.resolve(__dirname, '..')
const STATE_FILE = 'last-skill.json'
const STATE_TTL_MS = 3 * 24 * 60 * 60 * 1000
const TAG = '[skill-link]'

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return undefined
  }
}

// ---------- registry ---------------------------------------------------------

// <storage>/cli/plugins/cache/<marketplace>/<plugin>/<version>
function storageRoot() {
  return path.resolve(ROOT, '..', '..', '..', '..', '..', '..')
}

function installedRecords() {
  const reg = readJson(path.join(storageRoot(), 'cli', 'plugins', 'installed_plugins.json'))
  const rows = reg && reg.plugins
  return (Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? Object.values(rows) : [])
    .filter(row => row && typeof row.name === 'string')
}

/** enabledPlugins from the file config, which lives under the home dir, not under storage. */
function enabledMap() {
  // ZCODE_HOME is a convention other plugins use, so it is only a fallback.
  const bases = process.env.ZCODE_HOME ? [os.homedir(), process.env.ZCODE_HOME] : [os.homedir()]
  for (const base of bases) {
    const cfg = readJson(path.join(base, '.zcode', 'cli', 'config.json'))
    const map = cfg && cfg.plugins && cfg.plugins.enabledPlugins
    if (map && typeof map === 'object') return map
  }
  return undefined
}

/** Active plugins by name -> install root; undefined when the enabled state cannot be read. */
function activePlugins() {
  const enabled = enabledMap()
  if (!enabled) return undefined
  const active = {}
  for (const row of installedRecords()) {
    // An installed plugin is only active with an explicit true entry.
    const id = row.id || `${row.name}@${row.marketplace}`
    if (enabled[id] !== true || active[row.name]) continue
    active[row.name] = row.installPath ||
      path.join(storageRoot(), 'cli', 'plugins', 'cache', row.marketplace, row.name, row.version)
  }
  return active
}

function frontmatterName(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1
  if (end === -1) return undefined
  const match = /^name:[ \t]*["']?([^"'\r\n#]+?)["']?[ \t]*$/m.exec(text.slice(3, end))
  return match ? match[1].trim() : undefined
}

/** True when the plugin rooted at `root` ships a skill whose frontmatter name is `skill`. */
function providesSkill(root, skill) {
  const manifest = readJson(path.join(root, '.zcode-plugin', 'plugin.json')) ||
    readJson(path.join(root, '.claude-plugin', 'plugin.json')) || {}
  const declared = manifest.skills === undefined ? ['skills'] : [].concat(manifest.skills)
  for (const item of declared) {
    if (typeof item !== 'string' || !item) continue
    const dir = path.resolve(root, item)
    if (!fs.existsSync(dir)) continue
    // A declared path is either a root of <name>/ skills or one skill by itself.
    if (frontmatterName(path.join(dir, 'SKILL.md')) === skill) return true
    if (frontmatterName(path.join(dir, skill, 'SKILL.md')) === skill) return true
    // Upstream authors sometimes name the folder differently from the frontmatter.
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory() && frontmatterName(path.join(dir, entry.name, 'SKILL.md')) === skill) return true
    }
  }
  return false
}

// ---------- per-session flow -------------------------------------------------

// Which plugin's skill a session loaded last. A workflow stays inside one
// plugin as long as its skills refer to each other by bare name.
class Flow {
  constructor(sessionId) {
    this.sessionId = sessionId
    this.file = path.join(process.env.ZCODE_PLUGIN_DATA || path.join(os.tmpdir(), 'skill-link'), STATE_FILE)
    const saved = readJson(this.file)
    const sessions = saved && saved.sessions
    this.sessions = sessions && typeof sessions === 'object' ? sessions : {}
    const last = sessionId ? this.sessions[sessionId] : undefined
    this.plugin = last && typeof last.plugin === 'string' && Date.now() - last.at < STATE_TTL_MS
      ? last.plugin : undefined
  }

  follow(plugin) {
    if (!this.sessionId || !plugin) return
    const now = Date.now()
    const sessions = {}
    for (const [id, entry] of Object.entries(this.sessions)) {
      if (id !== this.sessionId && entry && now - entry.at < STATE_TTL_MS) sessions[id] = entry
    }
    sessions[this.sessionId] = { plugin, at: now }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(`${this.file}.${process.pid}.tmp`, JSON.stringify({ sessions }))
      fs.renameSync(`${this.file}.${process.pid}.tmp`, this.file)
    } catch {
      // Advisory only: without the record the declared order still applies.
    }
  }
}

function emit(output) {
  process.stdout.write(JSON.stringify(output) + '\n')
}

function sessionStart(links, active) {
  const blocks = []
  for (const family of links.families || []) {
    const members = (family.members || []).filter(name => active[name])
    if (members.length < 2) continue
    blocks.push(
      `${TAG} 本会话同时启用了 ${members.join('、')}，它们带有同名的 skill：${family.skills.join('、')}。` +
      '这些是各插件各自的实现，不是同一份内容：\n' +
      `- 在某个插件的流程里，它引用的兄弟 skill 一律用该插件的限定名加载（如 ${members[0]}:${family.skills[0]}），` +
      '不要换成别的插件的同名实现；给子代理下发 skill 名时同样用限定名。\n' +
      `- 用户直接点名某个工作流而没说插件时，按 ${members.join(' → ')} 取第一个已启用的，并说明用的是哪一个。\n` +
      '- 不带插件前缀的 skill 名由 skill-link 钩子自动解析：优先当前流程所在的插件，否则按上面的顺序。',
    )
  }
  for (const note of links.notes || []) {
    if ((note.members || []).filter(name => active[name]).length >= 2) blocks.push(`${TAG} ${note.text}`)
  }
  if (blocks.length) {
    emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: blocks.join('\n\n') } })
  }
}

function preSkill(links, active, payload) {
  if (payload.tool_name && payload.tool_name !== 'Skill') return
  const input = payload.tool_input
  if (!input || typeof input !== 'object') return
  // The Skill tool takes `skill`, or `name` in its legacy shape; keep whichever came in.
  const key = typeof input.skill === 'string' ? 'skill' : typeof input.name === 'string' ? 'name' : undefined
  if (!key) return
  const requested = input[key].trim()
  if (!requested) return

  const flow = new Flow(payload.session_id || process.env.ZCODE_SESSION_ID)
  const colon = requested.indexOf(':')
  if (colon > 0) {
    // Qualified names are unambiguous: pass through and remember the flow.
    flow.follow(requested.slice(0, colon))
    return
  }
  const family = (links.families || []).find(f => Array.isArray(f.skills) && f.skills.includes(requested))
  if (!family) return
  const candidates = (family.members || []).filter(name => active[name] && providesSkill(active[name], requested))
  // With a single provider ZCode's own lookup already has the one right answer.
  if (candidates.length < 2) return
  const chosen = candidates.find(name => name === flow.plugin) || candidates[0]
  flow.follow(chosen)
  const via = chosen === flow.plugin ? '当前流程所在的插件' : `声明顺序（${candidates.join(' → ')}）`
  emit({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...input, [key]: `${chosen}:${requested}` },
      additionalContext: `${TAG}「${requested}」同时由 ${candidates.join(' / ')} 提供，已按${via}解析为 ` +
        `${chosen}:${requested}。同一流程里引用兄弟 skill 时请直接用「插件:skill」限定名。`,
    },
  })
}

function main() {
  const action = process.argv[2]
  if (action !== 'session-start' && action !== 'pre-skill') return
  let payload = {}
  if (!process.stdin.isTTY) {
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
    } catch {
      return
    }
  }
  const links = readJson(path.join(ROOT, 'links.json'))
  const active = activePlugins()
  // Without the declarations or the enabled state nothing can be decided.
  if (!links || !active) return
  if (action === 'session-start') return sessionStart(links, active)
  return preSkill(links, active, payload)
}

try {
  main()
} catch {
  // Fail open: an arbiter that cannot decide stays out of the way.
}
