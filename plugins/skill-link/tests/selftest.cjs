#!/usr/bin/env node
'use strict'
/**
 * Self-test for skill-link. Builds a throwaway storage — skill-link in the
 * plugin cache, fake member plugins, a registry file and a private home —
 * then runs the real hook script against it. Never touches ~/.zcode.
 *
 * Run: node tests/selftest.cjs
 */
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const MARKET = 'zcodemarket'
const LINK = `skill-link@${MARKET}`
const created = []

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

const skillMd = (name, eol = '\n') =>
  `---${eol}name: ${name}${eol}description: fixture${eol}---${eol}${eol}# ${name}${eol}`

/**
 * A fake ZCode storage plus a private home.
 *   plugins   name -> skills it ships (a skill may also be { folder, name, eol })
 *   enabled   the enabledPlugins entries
 */
function world(plugins, enabled, extra = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-link-test-'))
  created.push(base)
  const cache = path.join(base, 'cli', 'plugins', 'cache', MARKET)
  const root = path.join(cache, 'skill-link', '0.1.0')
  for (const rel of ['hooks/skill-link.cjs', 'links.json']) {
    write(path.join(root, rel), fs.readFileSync(path.join(ROOT, rel)))
  }
  const records = [{ id: LINK, name: 'skill-link', marketplace: MARKET, version: '0.1.0', installPath: root }]
  for (const [name, skills] of Object.entries(plugins)) {
    const dir = path.join(cache, name, '1.0.0')
    write(path.join(dir, '.zcode-plugin', 'plugin.json'), JSON.stringify({ name, version: '1.0.0' }))
    for (const skill of skills) {
      const spec = typeof skill === 'string' ? { name: skill } : skill
      write(path.join(dir, 'skills', spec.folder || spec.name, 'SKILL.md'), skillMd(spec.name, spec.eol))
    }
    records.push({ id: `${name}@${MARKET}`, name, marketplace: MARKET, version: '1.0.0', installPath: dir })
  }
  for (const name of extra.installedWithoutFiles || []) {
    records.push({ id: `${name}@${MARKET}`, name, marketplace: MARKET, version: '1.0.0' })
  }
  write(path.join(base, 'cli', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 1, plugins: records }))
  const home = path.join(base, 'home')
  if (!extra.noConfig) {
    write(path.join(home, '.zcode', 'cli', 'config.json'), JSON.stringify({ plugins: { enabledPlugins: enabled } }))
  }
  return { root, home, data: path.join(base, 'cli', 'plugins', 'data', LINK) }
}

/** Run the hook the way ZCode does: one JSON event on stdin, the plugin env around it. */
function run(w, action, payload, extraEnv = {}) {
  const env = { ...process.env, USERPROFILE: w.home, HOME: w.home, ZCODE_PLUGIN_DATA: w.data, ...extraEnv }
  delete env.ZCODE_HOME
  delete env.ZCODE_PLUGIN_ROOT
  const done = spawnSync(process.execPath, [path.join(w.root, 'hooks', 'skill-link.cjs'), action],
    { input: JSON.stringify(payload), encoding: 'utf8', env })
  assert.strictEqual(done.status, 0, `${action} exited ${done.status}: ${done.stderr}`)
  return done.stdout.trim() ? JSON.parse(done.stdout) : undefined
}

const TRIO = {
  'superpowers-zh': ['using-superpowers', 'brainstorming', 'writing-plans', 'writing-skills'],
  aegis: ['using-aegis', 'brainstorming', 'writing-plans', 'writing-skills'],
  speccode: ['init', 'brainstorming', 'writing-plans'],
}
const PAIR = { 'auto-continue': [], 'zcode-auto-resume': [] }
const on = (...names) => Object.fromEntries(names.map((name) => [`${name}@${MARKET}`, true]))
const pre = (input, sessionId = 'sess-1') =>
  ({ hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: input, session_id: sessionId })
const bare = (skill, sessionId) => pre({ skill, args: 'a topic' }, sessionId)
const start = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'sess-1' }
const rewritten = (out) => out && out.hookSpecificOutput && out.hookSpecificOutput.updatedInput

let passed = 0
const failures = []
function test(name, fn) {
  try {
    fn()
    passed++
    console.log('ok  -', name)
  } catch (err) {
    failures.push(err)
    console.error('FAIL-', name, '\n ', (err && err.stack) || err)
  }
}

test('bare name, three providers, no flow yet: declared order, other input kept', () => {
  const w = world({ ...TRIO, ...PAIR }, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  const out = run(w, 'pre-skill', bare('writing-plans'))
  assert.deepStrictEqual(rewritten(out), { skill: 'superpowers-zh:writing-plans', args: 'a topic' })
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.match(out.hookSpecificOutput.additionalContext, /superpowers-zh \/ aegis \/ speccode.*声明顺序（superpowers-zh → aegis → speccode）/)
})

test('a qualified name passes through untouched and becomes the flow', () => {
  const w = world({ ...TRIO, ...PAIR }, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  assert.strictEqual(run(w, 'pre-skill', bare('aegis:using-aegis')), undefined)
  const out = run(w, 'pre-skill', bare('writing-plans'))
  assert.strictEqual(rewritten(out).skill, 'aegis:writing-plans')
  assert.match(out.hookSpecificOutput.additionalContext, /当前流程所在的插件/)
})

test('a bare name resolved by order also sets the flow', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  run(w, 'pre-skill', bare('brainstorming'))
  assert.strictEqual(rewritten(run(w, 'pre-skill', bare('writing-plans'))).skill, 'superpowers-zh:writing-plans')
})

test('a skill the flow plugin does not ship falls back to declared order', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  run(w, 'pre-skill', bare('speccode:init'))
  const out = run(w, 'pre-skill', bare('writing-skills'))
  assert.strictEqual(rewritten(out).skill, 'superpowers-zh:writing-skills')
  assert.match(out.hookSpecificOutput.additionalContext, /声明顺序（superpowers-zh → aegis）/)
})

test('one active provider: nothing to arbitrate', () => {
  const w = world(TRIO, on('skill-link', 'aegis'))
  assert.strictEqual(run(w, 'pre-skill', bare('writing-plans')), undefined)
})

test('a bare name outside every family passes through', () => {
  const w = world({ ...TRIO, 'zcode-rewind': ['zcode-rewind'] }, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  assert.strictEqual(run(w, 'pre-skill', bare('zcode-rewind')), undefined)
})

test('installed but not enabled does not count as a provider', () => {
  const w = world(TRIO, on('skill-link', 'aegis'))
  assert.strictEqual(run(w, 'pre-skill', bare('writing-plans')), undefined)
  const both = world(TRIO, on('skill-link', 'aegis', 'speccode'))
  assert.strictEqual(rewritten(run(both, 'pre-skill', bare('writing-plans'))).skill, 'aegis:writing-plans')
})

test('enabled state unreadable: never rewrite, never inject', () => {
  const w = world({ ...TRIO, ...PAIR }, {}, { noConfig: true })
  assert.strictEqual(run(w, 'pre-skill', bare('writing-plans')), undefined)
  assert.strictEqual(run(w, 'session-start', start), undefined)
})

test('a provider whose files are gone is skipped', () => {
  const w = world(TRIO, on('skill-link', 'aegis'), { installedWithoutFiles: ['superpowers-zh'] })
  assert.strictEqual(run(w, 'pre-skill', bare('writing-plans')), undefined)
})

test('legacy `name` input keeps its shape', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  assert.deepStrictEqual(rewritten(run(w, 'pre-skill', pre({ name: 'writing-plans', args: 'x' }))),
    { name: 'superpowers-zh:writing-plans', args: 'x' })
})

test('a corrupt state file does not break resolution', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  write(path.join(w.data, 'last-skill.json'), '{not json')
  assert.strictEqual(rewritten(run(w, 'pre-skill', bare('writing-plans'))).skill, 'superpowers-zh:writing-plans')
  assert.strictEqual(rewritten(run(w, 'pre-skill', bare('writing-plans'))).skill, 'superpowers-zh:writing-plans')
})

test('the flow is tracked per session', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  run(w, 'pre-skill', bare('aegis:using-aegis', 'sess-a'))
  assert.strictEqual(rewritten(run(w, 'pre-skill', bare('writing-plans', 'sess-b'))).skill, 'superpowers-zh:writing-plans')
})

test('CRLF and oddly foldered skills count as providers', () => {
  const w = world({
    'superpowers-zh': [{ name: 'writing-plans', eol: '\r\n' }],
    aegis: [{ folder: 'plan-writing', name: 'writing-plans' }],
  }, on('skill-link', 'superpowers-zh', 'aegis'))
  assert.strictEqual(rewritten(run(w, 'pre-skill', bare('writing-plans'))).skill, 'superpowers-zh:writing-plans')
})

test('ZCODE_PLUGIN_ROOT from ZCode overrides the script location', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  // Run the repo's copy of the script but point it at the fake storage, as ZCode's hooks.json does.
  const env = { ...process.env, USERPROFILE: w.home, ZCODE_PLUGIN_DATA: w.data, ZCODE_PLUGIN_ROOT: w.root }
  delete env.ZCODE_HOME
  const done = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'skill-link.cjs'), 'pre-skill'],
    { input: JSON.stringify(bare('writing-plans')), encoding: 'utf8', env })
  assert.strictEqual(rewritten(JSON.parse(done.stdout)).skill, 'superpowers-zh:writing-plans')
})

test('ZCODE_HOME is only a fallback when the real home has the config', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  const empty = path.join(w.home, 'elsewhere')
  assert.strictEqual(rewritten(run(w, 'pre-skill', bare('writing-plans'), { ZCODE_HOME: empty })).skill,
    'superpowers-zh:writing-plans')
})

test('other tools are ignored', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  assert.strictEqual(run(w, 'pre-skill', { ...bare('writing-plans'), tool_name: 'Bash' }), undefined)
})

test('SessionStart lists the active members, the shared skills and the rules', () => {
  const w = world({ ...TRIO, ...PAIR }, on('skill-link', 'superpowers-zh', 'aegis', 'speccode', 'auto-continue', 'zcode-auto-resume'))
  const out = run(w, 'session-start', start)
  const context = out.hookSpecificOutput.additionalContext
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'SessionStart')
  assert.match(context, /同时启用了 superpowers-zh、aegis、speccode/)
  assert.match(context, /brainstorming、dispatching-parallel-agents、executing-plans/)
  assert.match(context, /按 superpowers-zh → aegis → speccode 取第一个已启用的/)
  assert.match(context, /\/auto-continue 只属于 auto-continue/)
  assert.match(context, /\/auto-resume 控制/)
})

test('SessionStart lists only the active members', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'speccode'))
  const context = run(w, 'session-start', start).hookSpecificOutput.additionalContext
  assert.match(context, /同时启用了 superpowers-zh、speccode，/)
  assert.doesNotMatch(context, /aegis/)
})

test('SessionStart stays silent with a single family member', () => {
  const w = world(TRIO, on('skill-link', 'aegis'))
  assert.strictEqual(run(w, 'session-start', start), undefined)
})

test('SessionStart still notes the auto-continue pair on its own', () => {
  const w = world(PAIR, on('skill-link', 'auto-continue', 'zcode-auto-resume'))
  const context = run(w, 'session-start', start).hookSpecificOutput.additionalContext
  assert.match(context, /^\[skill-link\] auto-continue 与 zcode-auto-resume 同时启用/)
  assert.doesNotMatch(context, /brainstorming/)
})

test('a hook event that is not JSON fails open', () => {
  const w = world(TRIO, on('skill-link', 'superpowers-zh', 'aegis', 'speccode'))
  const env = { ...process.env, USERPROFILE: w.home, ZCODE_PLUGIN_DATA: w.data }
  delete env.ZCODE_HOME
  delete env.ZCODE_PLUGIN_ROOT
  const done = spawnSync(process.execPath, [path.join(w.root, 'hooks', 'skill-link.cjs'), 'pre-skill'],
    { input: 'not json', encoding: 'utf8', env })
  assert.strictEqual(done.status, 0)
  assert.strictEqual(done.stdout, '')
})

for (const dir of created) {
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failures.length} check(s) passed`)
process.exitCode = failures.length ? 1 : 0
