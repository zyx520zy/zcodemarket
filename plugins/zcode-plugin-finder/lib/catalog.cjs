'use strict'
/**
 * Glue between GitHub and ZCode's plugin storage:
 * search GitHub, inspect a repository from its zipball, install/uninstall.
 *
 * Repository zipballs are cached for a few minutes so "列出插件 → 安装"
 * downloads the repository only once.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const G = require('./github.cjs')
const I = require('./install.cjs')

const ZIP_TTL_MS = 10 * 60 * 1000
const INSPECT_TTL_MS = 5 * 60 * 1000
const MAX_ZIP_BYTES = 80 * 1024 * 1024

function dataDir () {
  if (process.env.ZCODE_PLUGIN_DATA) return String(process.env.ZCODE_PLUGIN_DATA)
  const root = path.join(I.pluginStorageRoot(), 'data')
  try {
    const hits = fs.readdirSync(root)
      .filter((n) => n === 'zcode-plugin-finder@zcodemarket' || n === 'zcode-plugin-finder@github' || n === 'zcode-plugin-finder')
      .sort((a, b) => (a.includes('@zcodemarket') ? -1 : b.includes('@zcodemarket') ? 1 : 0))
    if (hits.length) return path.join(root, hits[0])
  } catch { /* fresh install */ }
  return path.join(root, 'zcode-plugin-finder@zcodemarket')
}

function repoCacheDir () {
  const dir = path.join(dataDir(), 'repo-cache')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function cacheKey (owner, repo, branch) {
  const raw = `${owner}/${repo}@${branch}`.toLowerCase()
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8)
  const safe = raw.replace(/[^a-z0-9._-]+/g, '_').slice(0, 60)
  return `${safe}-${hash}.zip`
}

function zipPathFor (owner, repo, branch) {
  return path.join(repoCacheDir(), cacheKey(owner, repo, branch))
}

const inflight = new Map()

async function ensureZip ({ owner, repo, branch, force = false }) {
  const dest = zipPathFor(owner, repo, branch)
  try {
    const st = fs.statSync(dest)
    if (!force && st.size > 0 && Date.now() - st.mtimeMs < ZIP_TTL_MS) return dest
  } catch { /* download below */ }
  const key = dest.toLowerCase()
  if (inflight.has(key)) return inflight.get(key)
  const job = (async () => {
    const part = dest + '.part-' + process.pid
    try {
      await G.downloadZipball({ owner, repo, branch, dest: part, maxBytes: MAX_ZIP_BYTES })
      const st = fs.statSync(part)
      if (!st.size) throw new Error('仓库压缩包为空')
      if (st.size > MAX_ZIP_BYTES) throw new Error('仓库压缩包超过 80 MB，无法一键安装')
      fs.renameSync(part, dest)
      return dest
    } catch (err) {
      try { fs.unlinkSync(part) } catch { /* noop */ }
      throw err
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, job)
  return job
}

const inspectCache = new Map()

function inspectCached (owner, repo, branch) {
  const key = `${owner}/${repo}@${branch}`.toLowerCase()
  const hit = inspectCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > INSPECT_TTL_MS) { inspectCache.delete(key); return null }
  return hit.data
}

function inspectStore (owner, repo, branch, data) {
  inspectCache.set(`${owner}/${repo}@${branch}`.toLowerCase(), { at: Date.now(), data })
  if (inspectCache.size > 30) {
    const oldest = [...inspectCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) inspectCache.delete(oldest[0])
  }
}

/**
 * Resolve a user input (owner/repo, GitHub URL, or a pasted URL with a tree
 * path) to owner/repo/branch. Search results already carry a branch and skip
 * the extra API call.
 */
async function resolveRepo ({ input, owner, repo, branch }) {
  let parsed = null
  if (!owner || !repo) {
    parsed = G.parseRepoInput(input)
    if (!parsed) throw new Error('请输入插件关键词，或 owner/repo、GitHub 仓库链接')
    owner = parsed.owner
    repo = parsed.repo
    branch = branch || parsed.branch || ''
  }
  if (!branch) {
    const info = await G.getRepository({ owner, repo })
    branch = info.default_branch || 'main'
  }
  return { owner, repo, branch, full_name: `${owner}/${repo}`, html_url: `https://github.com/${owner}/${repo}` }
}

async function extractToTemp (zipFile) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zcf-inspect-'))
  const dest = path.join(temp, 'x')
  try {
    await I.extractZip(zipFile, dest)
    const entries = fs.readdirSync(dest, { withFileTypes: true }).filter((e) => e.isDirectory())
    return { temp, root: entries.length === 1 ? path.join(dest, entries[0].name) : dest }
  } catch (err) {
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch { /* noop */ }
    throw err
  }
}

/**
 * List installable plugins in a repository. Reads manifests from the zipball;
 * no repository code is executed.
 */
async function inspectRepo ({ input, owner, repo, branch, force = false } = {}) {
  const resolved = await resolveRepo({ input, owner, repo, branch })
  const cached = !force && inspectCached(resolved.owner, resolved.repo, resolved.branch)
  if (cached) return cached
  const zipFile = await ensureZip({ ...resolved, force })
  const extracted = await extractToTemp(zipFile)
  try {
    if (I.treeSize(extracted.root) > 500 * 1024 * 1024) throw new Error('仓库解压后超过 500 MB，已拒绝处理')
    const roots = I.findPluginRoots(extracted.root)
    if (!roots.length) {
      throw new Error('这个仓库里没有找到 ZCode 插件清单（.zcode-plugin/plugin.json、.claude-plugin/plugin.json 或 .codex-plugin/plugin.json）')
    }
    let hasMarketplace = false
    try {
      hasMarketplace = fs.existsSync(path.join(extracted.root, 'marketplace.json')) ||
        fs.existsSync(path.join(extracted.root, '.zcode-plugin', 'marketplace.json')) ||
        fs.existsSync(path.join(extracted.root, '.claude-plugin', 'marketplace.json'))
    } catch { /* ignore */ }
    const plugins = roots.map((r) => ({
      name: String(r.manifest.name || ''),
      version: String(r.manifest.version || '0.0.0'),
      description: String(r.manifest.description || '').slice(0, 320),
      path: r.rel,
      manifestDir: r.manifestPath.split('/')[0],
    }))
    const data = {
      full_name: resolved.full_name,
      owner: resolved.owner,
      repo: resolved.repo,
      branch: resolved.branch,
      html_url: resolved.html_url,
      marketplace: hasMarketplace,
      plugins,
    }
    inspectStore(resolved.owner, resolved.repo, resolved.branch, data)
    return data
  } finally {
    try { fs.rmSync(extracted.temp, { recursive: true, force: true }) } catch { /* noop */ }
  }
}

async function installRepo ({ input, owner, repo, branch, pluginPath } = {}) {
  const resolved = await resolveRepo({ input, owner, repo, branch })
  const inspected = await inspectRepo({ ...resolved, force: false })
  const zipFile = await ensureZip(resolved)
  const result = await I.installFromZipAsync({
    zipFile,
    repo: resolved.full_name,
    branch: resolved.branch,
    pluginPath,
    storageRoot: I.pluginStorageRoot(),
  })
  if (result && result.installed) inspectCache.clear()
  return { ...result, repo: resolved.full_name, branch: resolved.branch, inspected }
}

function installedIndex () {
  const map = new Map()
  for (const rec of I.githubInstalled()) {
    if (rec.repo) map.set(rec.repo.toLowerCase(), rec)
  }
  return map
}

function markInstalled (items, index) {
  return (items || []).map((item) => {
    const hit = index.get(String(item.full_name || '').toLowerCase())
    return hit ? { ...item, installed: { name: hit.name, version: hit.version } } : item
  })
}

/**
 * Search GitHub. A pasted owner/repo or URL is resolved directly to a single
 * repository card. When a text query has no topic-tagged hits, fall back to a
 * plain "zcode plugin" text search so untagged repositories still show up.
 */
async function search ({ query, page = 1, perPage = 20 } = {}) {
  const text = String(query || '').trim()
  const direct = G.parseRepoInput(text)
  if (direct) {
    const info = await G.getRepository({ owner: direct.owner, repo: direct.repo })
    const item = {
      ...info,
      html_url: info.html_url || direct.html_url,
      default_branch: direct.branch || info.default_branch || 'main',
    }
    const index = installedIndex()
    return {
      query: text,
      direct: true,
      total: 1,
      items: markInstalled([item], index),
      rate: info.rate || null,
    }
  }
  let data = await G.searchRepositories({ query: text, page, perPage })
  let fallback = false
  if (!data.total && text) {
    data = await G.searchRepositories({ query: text, page, perPage, fallback: true })
    fallback = true
  }
  return { ...data, fallback, items: markInstalled(data.items, installedIndex()) }
}

function listInstalled () {
  return I.githubInstalled()
}

function uninstall (name) {
  const result = I.uninstallPlugin({ name })
  inspectCache.clear()
  return result
}

module.exports = {
  dataDir,
  repoCacheDir,
  ensureZip,
  zipPathFor,
  inspectRepo,
  installRepo,
  search,
  listInstalled,
  uninstall,
  _internal: { cacheKey },
}