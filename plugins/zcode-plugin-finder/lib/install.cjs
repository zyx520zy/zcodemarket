'use strict'
/**
 * One-click plugin installation into ZCode's plugin storage.
 *
 * A GitHub repository is not a marketplace, so the finder writes the same
 * files ZCode itself writes when installing from a directory marketplace:
 *   <storage>/cli/plugins/cache/github/<name>/<version>/   plugin files
 *   <storage>/cli/plugins/installed_plugins.json           install record
 *   <storage>/cli/config.json                              enabledPlugins entry
 *
 * The install record must use the plugin manifest's own `name`: ZCode derives
 * the plugin id from the manifest (name@marketplace), and a record name that
 * differs from it leaves the plugin disabled.
 *
 * Only the plugin directory is copied; nothing from the repository is run at
 * install time, and no file outside the plugin storage is modified.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { execFileSync } = require('child_process')

const MANIFEST_DIRS = ['.zcode-plugin', '.claude-plugin', '.codex-plugin']
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/
const SKIP_DIRS = new Set(['node_modules', '.git'])
const MAX_MANIFEST_BYTES = 512 * 1024

function pluginStorageRoot () {
  const base = process.env.ZCODE_STORAGE_DIR || path.join(os.homedir(), '.zcode')
  return path.join(base, 'cli', 'plugins')
}

function cliConfigPath (storageRoot) {
  return path.join(path.dirname(storageRoot || pluginStorageRoot()), 'config.json')
}

function installedPath (storageRoot) {
  return path.join(storageRoot || pluginStorageRoot(), 'installed_plugins.json')
}

const BRIDGE_SOURCE = path.join(__dirname, '..', 'scripts', 'mcp-stdio-bridge.cjs')
const BRIDGE_REL = '.zcf-compat/mcp-bridge.cjs'

function isInsideRoot (root, target) {
  const absRoot = path.resolve(root)
  const abs = path.resolve(target)
  return abs === absRoot || abs.startsWith(absRoot + path.sep)
}

/** Resolve a manifest/MCP arg inside the plugin root (supports both root vars). */
function resolveRootArg (root, value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const expanded = value.replace(/\$\{(?:ZCODE|CLAUDE)_PLUGIN_ROOT\}/g, root)
  if (path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded) || expanded.startsWith('\\\\')) {
    return isInsideRoot(root, expanded) ? path.resolve(expanded) : null
  }
  const abs = path.resolve(root, expanded)
  return isInsideRoot(root, abs) ? abs : null
}

/**
 * Detect a server that WRITES LSP-style frames (not merely parses them):
 * a Content-Length header, a CRLF pair right after it, and a stdout write.
 */
function looksLspFramed (code) {
  const idx = code.search(/Content-Length:/i)
  if (idx < 0) return false
  const near = code.slice(idx, idx + 240)
  if (!/\\r\\n|\\n\\n|\r\n/.test(near)) return false
  return /(process\.stdout\.write|console\.log)\s*\(/.test(code)
}

/**
 * Rewrite one MCP server definition so its stdio goes through the bridge.
 * Only local script servers are considered; npx/remote servers are left alone.
 */
function wrapMcpServer (root, server) {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return false
  const command = typeof server.command === 'string' ? server.command.trim() : ''
  if (!command) return false
  const args = Array.isArray(server.args) ? server.args.map((value) => String(value)) : []
  if (args.some((value) => value.includes('mcp-stdio-bridge'))) return false
  const candidates = []
  for (const value of args) {
    const abs = resolveRootArg(root, value)
    if (abs) candidates.push(abs)
  }
  const commandPath = resolveRootArg(root, command)
  if (commandPath) candidates.push(commandPath)
  let script = null
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate)
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue
      if (!/\.(?:mjs|cjs|js|py)$/i.test(candidate)) continue
      script = candidate
      break
    } catch { /* not a local script */ }
  }
  if (!script) return false
  let code
  try { code = fs.readFileSync(script, 'utf8') } catch { return false }
  if (!looksLspFramed(code)) return false
  server.command = 'node'
  server.args = ['${ZCODE_PLUGIN_ROOT}/' + BRIDGE_REL, '--', command, ...args]
  return true
}

/**
 * Wrap LSP-framed MCP servers in `.mcp.json` and in manifest-declared config
 * files; inline manifest server maps are patched in the manifest object.
 */
function applyMcpBridgeFixes (pluginRoot, manifest) {
  const fixes = []
  if (!fs.existsSync(BRIDGE_SOURCE)) return { fixes, manifestChanged: false }
  const seen = new Set()
  let manifestChanged = false

  const patchServerMap = (servers) => {
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return false
    let changed = false
    for (const [name, server] of Object.entries(servers)) {
      if (wrapMcpServer(pluginRoot, server)) {
        fixes.push(`mcp-bridge:${name}`)
        changed = true
      }
    }
    return changed
  }

  const patchConfigFile = (rel) => {
    const abs = resolveRootArg(pluginRoot, rel)
    if (!abs || !fs.existsSync(abs)) return
    const key = abs.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    let data
    try { data = JSON.parse(fs.readFileSync(abs, 'utf8')) } catch { return }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
      ? data.mcpServers
      : data
    if (patchServerMap(servers)) {
      try { fs.writeFileSync(abs, JSON.stringify(data, null, 2) + '\n', 'utf8') } catch { /* ignore */ }
    }
  }

  patchConfigFile('.mcp.json')

  const declared = manifest.mcpServers
  if (typeof declared === 'string') {
    patchConfigFile(declared)
  } else if (Array.isArray(declared)) {
    for (const item of declared) {
      if (typeof item === 'string') patchConfigFile(item)
      else if (item && typeof item === 'object') {
        const servers = item.mcpServers && typeof item.mcpServers === 'object' && !Array.isArray(item.mcpServers)
          ? item.mcpServers
          : item
        if (patchServerMap(servers)) manifestChanged = true
      }
    }
  } else if (declared && typeof declared === 'object') {
    const servers = declared.mcpServers && typeof declared.mcpServers === 'object' && !Array.isArray(declared.mcpServers)
      ? declared.mcpServers
      : declared
    if (patchServerMap(servers)) manifestChanged = true
  }

  if (fixes.length) {
    const dest = path.join(pluginRoot, BRIDGE_REL)
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(BRIDGE_SOURCE, dest)
    } catch {
      return { fixes: [], manifestChanged: false } // cannot vendor the bridge: leave the plugin untouched
    }
  }
  return { fixes, manifestChanged }
}

/**
 * ZCode 4.1.2 compatibility fixes applied to the installed copy only:
 *
 *  - `hooks` in a manifest is a FILE path. Plugins that write `"hooks": "hooks"`
 *    (a directory) make ZCode log `plugin_hook_read_failed`, even though
 *    `hooks/hooks.json` is still auto-discovered. Dropping the bad key keeps
 *    the hooks and removes the error.
 *  - `${user_config.x}` throws `plugin_variable_missing` when the option has
 *    neither a value nor a default. Optional options should therefore carry a
 *    default; an empty string is the least surprising one.
 *
 * Both changes are conservative and only touch the plugin's own manifest.
 */
function applyRuntimeManifestFixes (pluginRoot, manifestRelPath) {
  const fixes = []
  const file = path.join(pluginRoot, manifestRelPath)
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { return fixes }

  let changed = false
  if (typeof manifest.hooks === 'string' && manifest.hooks.trim()) {
    const abs = path.resolve(pluginRoot, manifest.hooks.trim())
    const inside = abs === path.resolve(pluginRoot) || abs.startsWith(path.resolve(pluginRoot) + path.sep)
    if (inside) {
      try {
        const stat = fs.statSync(abs)
        if (stat.isDirectory() && fs.existsSync(path.join(abs, 'hooks.json'))) {
          delete manifest.hooks
          fixes.push('hooks-dir')
          changed = true
        }
      } catch { /* nonexistent path: leave as-is */ }
    }
  }
  if (manifest.userConfig && typeof manifest.userConfig === 'object' && !Array.isArray(manifest.userConfig)) {
    for (const [key, cfg] of Object.entries(manifest.userConfig)) {
      if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && cfg.required !== true && cfg.default === undefined) {
        cfg.default = ''
        fixes.push(`default:${key}`)
        changed = true
      }
    }
  }
  const mcp = applyMcpBridgeFixes(pluginRoot, manifest)
  if (mcp.fixes.length) fixes.push(...mcp.fixes)
  if (mcp.manifestChanged) changed = true
  if (changed) {
    try { fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8') } catch { /* install still valid */ }
  }
  return fixes
}


const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* noop */ }
}

function atomicWriteJson (file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  // Windows can briefly lock the target while ZCode reads it; retry then fall
  // back to copy + unlink.
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch { sleepSync(40) }
  }
  fs.copyFileSync(tmp, file)
  try { fs.unlinkSync(tmp) } catch { /* noop */ }
}

function readInstalledState (storageRoot) {
  const file = installedPath(storageRoot)
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err && err.code === 'ENOENT') raw = { version: 1, plugins: [] }
    else throw new Error('无法读取 installed_plugins.json，已停止写入以保护现有插件：' + String((err && err.message) || err))
  }
  if (!raw || typeof raw !== 'object') throw new Error('installed_plugins.json 内容无效，已停止写入以保护现有插件')
  const plugins = Array.isArray(raw.plugins) ? raw.plugins : []
  return { version: 1, plugins: plugins.filter((p) => p && typeof p === 'object' && p.name && p.marketplace) }
}

function writeInstalledState (storageRoot, state) {
  const file = installedPath(storageRoot)
  const backup = file + '.zcf-backup'
  try { if (fs.existsSync(file) && !fs.existsSync(backup)) fs.copyFileSync(file, backup) } catch { /* noop */ }
  atomicWriteJson(file, state)
}

function readConfig (storageRoot) {
  const file = cliConfigPath(storageRoot)
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    if (err && err.code === 'ENOENT') raw = {}
    else throw new Error('无法读取 ZCode config.json，已停止写入：' + String((err && err.message) || err))
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('ZCode config.json 内容无效，已停止写入')
  if (!raw.plugins || typeof raw.plugins !== 'object') raw.plugins = {}
  if (!raw.plugins.enabledPlugins || typeof raw.plugins.enabledPlugins !== 'object') raw.plugins.enabledPlugins = {}
  return raw
}

function writeConfig (storageRoot, config) {
  const file = cliConfigPath(storageRoot)
  const backup = file + '.zcf-backup'
  try { if (fs.existsSync(file) && !fs.existsSync(backup)) fs.copyFileSync(file, backup) } catch { /* noop */ }
  atomicWriteJson(file, config)
}

/** Enable `<name>@github` without touching any other plugin. */
function setEnabled (storageRoot, name, enabled) {
  const config = readConfig(storageRoot)
  const id = name + '@github'
  if (enabled) config.plugins.enabledPlugins[id] = true
  else delete config.plugins.enabledPlugins[id]
  writeConfig(storageRoot, config)
}

// ---------- manifest helpers ----------

function validatePluginName (name) {
  const value = String(name || '').trim()
  if (!NAME_RE.test(value)) {
    throw new Error(`插件清单 name 不合法（需匹配 ${NAME_RE}）：${JSON.stringify(name)}`)
  }
  return value
}

/** Keep the version filesystem-safe; ZCode accepts free-form versions. */
function safeVersion (value) {
  const raw = String(value || '').trim()
  if (/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/.test(raw)) return raw
  return '0.0.0'
}

function readManifest (dir) {
  for (const sub of MANIFEST_DIRS) {
    const file = path.join(dir, sub, 'plugin.json')
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) continue
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (manifest && typeof manifest === 'object' && manifest.name) {
        return { manifest, manifestPath: `${sub}/plugin.json` }
      }
    } catch { /* try next manifest */ }
  }
  return null
}

/**
 * Find plugin roots inside an extracted repository. Depth 3 covers the common
 * `plugins/<name>/` layout while keeping scans cheap.
 */
function findPluginRoots (dir, maxDepth = 3) {
  const out = []
  const walk = (current, depth) => {
    const found = readManifest(current)
    if (found) {
      out.push({ dir: current, rel: path.relative(dir, current).split(path.sep).join('/'), ...found })
      return
    }
    if (depth >= maxDepth) return
    let entries = []
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      walk(path.join(current, entry.name), depth + 1)
    }
  }
  walk(dir, 0)
  return out
}

// ---------- zip extraction ----------

function findEocd (buf) {
  const min = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i
  }
  return -1
}

function safeZipTarget (dest, name) {
  const clean = String(name || '').replace(/\\/g, '/')
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return null
  const target = path.resolve(dest, clean)
  const root = path.resolve(dest)
  if (target !== root && !target.startsWith(root + path.sep)) return null
  return target
}

/** Dependency-free fallback extractor for stored/deflated zip entries. */
function extractZipJs (zipFile, dest) {
  const buf = fs.readFileSync(zipFile)
  const eocd = findEocd(buf)
  if (eocd < 0) throw new Error('不是有效的 zip 文件')
  const count = buf.readUInt16LE(eocd + 10)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  let p = cdOffset
  let written = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) break
    const method = buf.readUInt16LE(p + 10)
    const compSize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    const target = safeZipTarget(dest, name)
    if (!target) continue
    if (name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue }
    if (compSize === 0xffffffff) throw new Error('不支持 ZIP64 压缩包（仓库过大）')
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const data = buf.subarray(dataStart, dataStart + compSize)
    let body
    if (method === 0) body = data
    else if (method === 8) body = zlib.inflateRawSync(data)
    else continue
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
    written++
  }
  if (!written) throw new Error('zip 解压失败：没有写出任何文件')
}

function dirHasEntries (dir) {
  try { return fs.readdirSync(dir).length > 0 } catch { return false }
}

function rmDir (dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* noop */ }
}

function toolAttempts () {
  const attempts = []
  if (process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    if (fs.existsSync(sysTar)) attempts.push([sysTar, ['-xf', '{zip}', '-C', '{dest}']])
  } else if (process.platform === 'darwin') {
    attempts.push(['/usr/bin/tar', ['-xf', '{zip}', '-C', '{dest}']])
  }
  attempts.push(['unzip', ['-q', '{zip}', '-d', '{dest}']])
  if (process.platform !== 'win32') attempts.push(['tar', ['-xf', '{zip}', '-C', '{dest}']])
  return attempts
}

async function extractZip (zipFile, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const [cmd, template] of toolAttempts()) {
    const args = template.map((v) => v === '{zip}' ? zipFile : v === '{dest}' ? dest : v)
    try {
      execFileSync(cmd, args, { timeout: 120000, stdio: 'ignore', windowsHide: true })
      if (dirHasEntries(dest)) return 'tool'
    } catch { /* try the next extractor */ }
    rmDir(dest)
    fs.mkdirSync(dest, { recursive: true })
  }
  extractZipJs(zipFile, dest)
  return 'js'
}

// ---------- install / uninstall ----------

const MAX_TREE_BYTES = 500 * 1024 * 1024

/** Refuse zip-bomb style repositories: sum of regular files under root. */
function treeSize (root) {
  let total = 0
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size } catch { /* ignore */ }
        if (total > MAX_TREE_BYTES) return
      }
    }
  }
  walk(root)
  return total
}

function copyPluginTree (sourceDir, targetDir) {
  fs.mkdirSync(path.dirname(targetDir), { recursive: true })
  const stage = targetDir + '.stage-' + process.pid
  rmDir(stage)
  fs.cpSync(sourceDir, stage, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const base = path.basename(src)
      if (SKIP_DIRS.has(base) || base === '.DS_Store') return false
      try { if (fs.lstatSync(src).isSymbolicLink()) return false } catch { /* keep on stat failure */ }
      return true
    },
  })
  rmDir(targetDir)
  fs.renameSync(stage, targetDir)
}

function singleArchiveRoot (dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
  if (entries.length === 1) return path.join(dir, entries[0].name)
  return dir
}

function githubInstalled (storageRoot) {
  const state = readInstalledState(storageRoot)
  return state.plugins
    .filter((p) => p.marketplace === 'github')
    .map((p) => ({
      name: p.name,
      version: p.version,
      repo: p.source && typeof p.source === 'object' ? String(p.source.repo || '') : '',
      installedAt: p.installedAt || '',
      installPath: p.installPath || '',
    }))
}

/**
 * Install one plugin out of an already-downloaded zipball.
 *
 * Returns { installed: {name, version, repo, path} } on success, or
 * { needsChoice: true, plugins: [...] } when the repository contains several
 * plugins and `pluginPath` was not specified.
 */
async function installFromZipAsync ({ zipFile, repo, branch, pluginPath, storageRoot }) {
  const root = storageRoot || pluginStorageRoot()
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zcf-install-'))
  try {
    const extracted = path.join(tempRoot, 'extract')
    await extractZip(zipFile, extracted)
    const repoRoot = singleArchiveRoot(extracted)
    if (treeSize(repoRoot) > MAX_TREE_BYTES) throw new Error('仓库解压后超过 500 MB，已拒绝安装')
    const roots = findPluginRoots(repoRoot)
    if (!roots.length) throw new Error('仓库中没有找到 ZCode 插件清单（.zcode-plugin/plugin.json 等）')

    let chosen = null
    if (pluginPath !== undefined && pluginPath !== null) {
      const wanted = String(pluginPath).replace(/^\.?\/+/, '').replace(/\/+$/, '')
      chosen = wanted ? roots.find((r) => r.rel === wanted) : roots.find((r) => r.rel === '')
    }
    if (!chosen) {
      if (roots.length === 1) chosen = roots[0]
      else {
        return {
          needsChoice: true,
          plugins: roots.map((r) => ({
            name: String(r.manifest.name || ''),
            version: String(r.manifest.version || '0.0.0'),
            description: String(r.manifest.description || '').slice(0, 300),
            path: r.rel,
          })),
        }
      }
    }

    const manifest = chosen.manifest
    const name = validatePluginName(manifest.name)
    const version = safeVersion(manifest.version)
    const state = readInstalledState(root)
    const existing = state.plugins.find((p) => p.name === name)
    const sameRepo = existing && existing.marketplace === 'github' && existing.source &&
      String(existing.source.repo || '') === repo
    if (existing && !sameRepo) {
      throw new Error(`已存在同名插件 ${name}@${existing.marketplace}。为避免覆盖，请先在 ZCode 插件列表里移除它，或换一个插件。`)
    }

    const target = path.join(root, 'cache', 'github', name, version)
    copyPluginTree(chosen.dir, target)
    const runtimeFixes = applyRuntimeManifestFixes(target, chosen.manifestPath)

    const now = new Date().toISOString()
    const record = {
      id: `${name}@github`,
      name,
      marketplace: 'github',
      version,
      installPath: target,
      installedAt: existing && existing.installedAt ? existing.installedAt : now,
      updatedAt: now,
      scope: 'user',
      source: { source: 'github', repo, ref: branch || '', path: chosen.rel },
      ...runtimeFixes.length ? { runtimeFixes } : {},
    }
    const idx = state.plugins.findIndex((p) => p.id === record.id)
    if (idx >= 0) state.plugins[idx] = { ...state.plugins[idx], ...record }
    else state.plugins.push(record)
    writeInstalledState(root, state)
    setEnabled(root, name, true)

    // Drop the previous version directory once the new record is in place.
    if (existing && existing.installPath && path.resolve(existing.installPath) !== path.resolve(target)) {
      rmDir(existing.installPath)
    }
    return { installed: { name, version, repo, path: target, manifestPath: chosen.manifestPath, runtimeFixes } }
  } finally {
    rmDir(tempRoot)
  }
}

function uninstallPlugin ({ name, storageRoot }) {
  const root = storageRoot || pluginStorageRoot()
  const cleanName = String(name || '').trim()
  if (!cleanName) throw new Error('缺少插件名')
  const state = readInstalledState(root)
  const idx = state.plugins.findIndex((p) => p.name === cleanName && p.marketplace === 'github')
  if (idx < 0) throw new Error(`没有找到由本插件安装的 ${cleanName}@github`)
  const record = state.plugins[idx]
  state.plugins.splice(idx, 1)
  writeInstalledState(root, state)
  try { setEnabled(root, cleanName, false) } catch { /* config may be read-only; record removal still matters */ }
  if (record.installPath) rmDir(record.installPath)
  return { uninstalled: cleanName }
}

module.exports = {
  pluginStorageRoot,
  cliConfigPath,
  installedPath,
  readInstalledState,
  readConfig,
  githubInstalled,
  findPluginRoots,
  extractZip,
  extractZipJs,
  installFromZipAsync,
  uninstallPlugin,
  setEnabled,
  validatePluginName,
  safeVersion,
  treeSize,
  _internal: { findEocd, safeZipTarget, singleArchiveRoot },
}