'use strict'
/**
 * GitHub access for the plugin finder.
 *
 * Only read-only public GitHub endpoints are used:
 *   - /search/repositories     plugin discovery (10 requests/min unauthenticated)
 *   - /repos/{owner}/{repo}    default branch for a pasted repo URL
 *   - codeload.github.com      zipball download (not API rate limited)
 *
 * Plugin manifests are read from the downloaded zipball, not from
 * raw.githubusercontent.com: that host is unreachable on some networks while
 * api.github.com and codeload.github.com still work.
 *
 * Node's bundled CA store sometimes cannot verify the corporate TLS proxy on
 * Windows (UNABLE_TO_VERIFY_LEAF_SIGNATURE). Every request falls back to
 * `node --use-system-ca scripts/net-fetch.cjs`, which uses the OS certificate
 * store. Requests never leave github.com.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const https = require('https')
const { spawn } = require('child_process')

const HELPER = path.join(__dirname, '..', 'scripts', 'net-fetch.cjs')
const DEFAULT_UA = 'zcode-plugin-finder/0.1.0'
const SEARCH_TTL_MS = 60 * 1000
const MAX_CACHE_ENTRIES = 60

class GitHubError extends Error {
  constructor (message, { status = 0, rate = null } = {}) {
    super(message)
    this.name = 'GitHubError'
    this.status = status
    this.rate = rate
  }
}

// ---------- low level transport ----------

let helperFlagOk = true
let tempCounter = 0
// Corporate proxies frequently reset stale keep-alive sockets; one request per
// connection is cheap for the handful of calls this plugin makes.
const noKeepAlive = new https.Agent({ keepAlive: false })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TRANSIENT = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|请求超时/i

function isCertError (err) {
  const code = String((err && (err.code || (err.cause && err.cause.code))) || '')
  const msg = String((err && err.message) || '')
  return /UNABLE_TO_VERIFY|SELF_SIGNED|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED|ERR_TLS|altnames|unable to verify/i.test(code + ' ' + msg)
}

function apiHeaders (accept) {
  const headers = {
    'User-Agent': DEFAULT_UA,
    Accept: accept || 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''
  if (token) headers.Authorization = 'Bearer ' + token
  return headers
}

function metaPath () {
  return path.join(os.tmpdir(), `zcf-meta-${process.pid}-${++tempCounter}.json`)
}

function readMeta (file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.unlinkSync(file)
    return j
  } catch { return null }
}

function directGet (url, { accept, timeoutMs = 20000, redirects = 6 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: apiHeaders(accept), timeout: timeoutMs, agent: noKeepAlive }, (res) => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume()
        const next = new URL(res.headers.location, url).toString()
        return directGet(next, { accept, timeoutMs, redirects: redirects - 1 }).then(resolve, reject)
      }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('GitHub 请求超时')))
    req.on('error', reject)
  })
}

function directDownload (url, dest, { accept, timeoutMs = 180000, redirects = 6, maxBytes = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: apiHeaders(accept), timeout: timeoutMs, agent: noKeepAlive }, (res) => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume()
        const next = new URL(res.headers.location, url).toString()
        return directDownload(next, dest, { accept, timeoutMs, redirects: redirects - 1, maxBytes }).then(resolve, reject)
      }
      if (status < 200 || status >= 300) {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }))
        return
      }
      let total = 0
      const out = fs.createWriteStream(dest)
      res.on('data', (chunk) => {
        total += chunk.length
        if (maxBytes && total > maxBytes) {
          req.destroy(new Error('仓库压缩包超过大小上限'))
        }
      })
      res.pipe(out)
      out.on('finish', () => resolve({ status, headers: res.headers, bytes: total }))
      out.on('error', reject)
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('GitHub 下载超时')))
    req.on('error', reject)
  })
}

function helperSpawn (url, { accept, outFile = '', toStdout = false } = {}) {
  return new Promise((resolve, reject) => {
    const meta = metaPath()
    const attempt = (withFlag) => {
      const args = [...(withFlag ? ['--use-system-ca'] : []), HELPER, url, toStdout ? '-' : outFile, meta]
      const child = spawn(process.execPath, args, {
        windowsHide: true,
        env: { ...process.env, ZCF_ACCEPT: accept || '', ZCF_USER_AGENT: DEFAULT_UA },
      })
      let stderr = ''
      const chunks = []
      child.stdout.on('data', (c) => { if (toStdout) chunks.push(c) })
      child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d.toString() })
      child.on('error', reject)
      child.on('close', (code) => {
        if (withFlag && code === 9 && /bad option/i.test(stderr)) {
          helperFlagOk = false
          return attempt(false)
        }
        const m = readMeta(meta)
        if (code === 0) {
          resolve({ status: (m && m.status) || 200, headers: (m && m.headers) || {}, body: toStdout ? Buffer.concat(chunks) : null })
        } else {
          reject(new GitHubError(stderr.trim() || `GitHub 请求失败（退出码 ${code}）`, { status: (m && m.status) || 0, rate: rateFromHeaders((m && m.headers) || {}) }))
        }
      })
    }
    attempt(helperFlagOk)
  })
}

async function getBuffer (url, opts = {}) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await directGet(url, opts)
    } catch (err) {
      lastErr = err
      if (isCertError(err)) return helperSpawn(url, { accept: opts.accept, toStdout: true })
      if (!TRANSIENT.test(String((err && err.message) || err))) throw err
      await sleep(300 * (attempt + 1))
    }
  }
  try {
    return await helperSpawn(url, { accept: opts.accept, toStdout: true })
  } catch (err) {
    throw lastErr || err
  }
}

async function download (url, dest, opts = {}) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await directDownload(url, dest, opts)
      if (res.status >= 400) throw httpError(res)
      return res
    } catch (err) {
      lastErr = err
      if (isCertError(err)) break
      if (err instanceof GitHubError) throw err
      if (!TRANSIENT.test(String((err && err.message) || err))) throw err
      await sleep(400 * (attempt + 1))
    }
  }
  try {
    const res = await helperSpawn(url, { accept: opts.accept, outFile: dest })
    if (res.status >= 400) throw httpError(res)
    return res
  } catch (err) {
    throw lastErr || err
  }
}

function rateFromHeaders (headers) {
  const remaining = Number(headers && headers['x-ratelimit-remaining'])
  const reset = Number(headers && headers['x-ratelimit-reset'])
  return {
    remaining: Number.isFinite(remaining) ? remaining : null,
    resetAt: Number.isFinite(reset) ? reset * 1000 : null,
  }
}

function httpError (res) {
  let message = ''
  try {
    const j = JSON.parse((res.body || Buffer.from('')).toString('utf8'))
    message = j && (j.message || j.error) ? String(j.message || j.error) : ''
  } catch { /* non-JSON body */ }
  const rate = rateFromHeaders(res.headers || {})
  if (res.status === 403 || res.status === 429) {
    if (rate.remaining === 0 || /rate limit/i.test(message)) {
      const waitSec = rate.resetAt ? Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000)) : 60
      return new GitHubError(`GitHub 接口限流：约 ${waitSec < 90 ? waitSec + ' 秒' : Math.ceil(waitSec / 60) + ' 分钟'}后可再试（未登录搜索 10 次/分钟）`, { status: res.status, rate })
    }
    return new GitHubError(message || 'GitHub 拒绝了请求（HTTP 403）', { status: res.status, rate })
  }
  if (res.status === 404) return new GitHubError('仓库或文件不存在（私有仓库无法检索）', { status: 404, rate })
  if (res.status === 422) return new GitHubError('搜索关键词无效：' + (message || 'HTTP 422'), { status: 422, rate })
  return new GitHubError(message || `GitHub 返回 HTTP ${res.status}`, { status: res.status, rate })
}

async function getJson (url, opts = {}) {
  const res = await getBuffer(url, opts)
  const rate = rateFromHeaders(res.headers)
  if (res.status >= 400) throw httpError(res)
  let json = null
  try { json = JSON.parse(res.body.toString('utf8')) } catch {
    throw new GitHubError('GitHub 返回了无法解析的数据', { status: res.status, rate })
  }
  return { json, rate, headers: res.headers }
}

// ---------- search ----------

const searchCache = new Map()

function cacheGet (key) {
  const hit = searchCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > SEARCH_TTL_MS) { searchCache.delete(key); return null }
  return hit.data
}

function cacheSet (key, data) {
  searchCache.set(key, { at: Date.now(), data })
  if (searchCache.size > MAX_CACHE_ENTRIES) {
    const oldest = [...searchCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) searchCache.delete(oldest[0])
  }
}

/**
 * Build the GitHub search expression. Empty input = browse the most starred
 * repositories tagged `zcode-plugin`. A user query is ANDed with the topic so
 * results stay "installable ZCode plugins", not random projects.
 */
function buildSearchQuery (input, { fallback = false } = {}) {
  const text = String(input || '').trim().replace(/\s+/g, ' ')
  if (!text) return 'topic:zcode-plugin'
  if (fallback) return `${text} zcode in:name,description,readme`
  return `${text} topic:zcode-plugin`
}

function mapSearchItem (item) {
  return {
    full_name: String(item.full_name || ''),
    owner: String((item.owner && item.owner.login) || String(item.full_name || '').split('/')[0] || ''),
    repo: String(item.name || String(item.full_name || '').split('/')[1] || ''),
    html_url: String(item.html_url || ''),
    description: String(item.description || ''),
    stars: Number(item.stargazers_count) || 0,
    language: String(item.language || ''),
    updated_at: String(item.updated_at || ''),
    topics: Array.isArray(item.topics) ? item.topics.slice(0, 6) : [],
    default_branch: String(item.default_branch || 'main'),
    archived: !!item.archived,
  }
}

async function searchRepositories ({ query, page = 1, perPage = 20, fallback = false } = {}) {
  const q = buildSearchQuery(query, { fallback })
  const key = `${q}|${page}|${perPage}`
  const cached = cacheGet(key)
  if (cached) return { ...cached, cached: true }
  const url = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(q) +
    `&sort=stars&order=desc&per_page=${Math.min(50, Math.max(1, perPage))}&page=${Math.max(1, page)}`
  const { json, rate } = await getJson(url)
  const data = {
    query: String(query || ''),
    expression: q,
    total: Number(json.total_count) || 0,
    incomplete: !!json.incomplete_results,
    items: (Array.isArray(json.items) ? json.items : []).map(mapSearchItem),
    rate,
  }
  cacheSet(key, data)
  return data
}

// ---------- repositories ----------

const REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/

/** Parse `owner/repo`, `github.com/owner/repo`, or a full GitHub URL. */
function parseRepoInput (input) {
  let text = String(input || '').trim()
  if (!text) return null
  text = text.replace(/[?#].*$/, '').replace(/\/+$/, '')
  text = text.replace(/^https?:\/\//i, '').replace(/^www\./i, '')
  let parts = text.split('/').filter(Boolean)
  if (/^github\.com$/i.test(parts[0] || '')) parts = parts.slice(1)
  if (parts.length < 2) return null
  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  const m = REPO_RE.exec(owner + '/' + repo)
  if (!m) return null
  const out = { owner: m[1], repo: m[2], full_name: `${m[1]}/${m[2]}`, html_url: `https://github.com/${m[1]}/${m[2]}` }
  // github.com/o/r/tree/<branch>/... → keep the branch when present.
  if (parts[2] === 'tree' && parts[3]) out.branch = parts.slice(3).join('/')
  return out
}

const repoInfoCache = new Map()

async function getRepository ({ owner, repo }) {
  const key = `${owner}/${repo}`.toLowerCase()
  const hit = repoInfoCache.get(key)
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.data
  const { json, rate } = await getJson(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)
  const data = { ...mapSearchItem(json), rate }
  repoInfoCache.set(key, { at: Date.now(), data })
  return data
}

function downloadZipball ({ owner, repo, branch, dest, maxBytes = 80 * 1024 * 1024 }) {
  const url = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip/refs/heads/` +
    String(branch || 'main').split('/').map(encodeURIComponent).join('/')
  return download(url, dest, { timeoutMs: 180000, maxBytes })
}

module.exports = {
  GitHubError,
  parseRepoInput,
  buildSearchQuery,
  mapSearchItem,
  searchRepositories,
  getRepository,
  downloadZipball,
  isCertError,
  _resetTransportForTests: () => { helperFlagOk = true; searchCache.clear(); repoInfoCache.clear() },
}