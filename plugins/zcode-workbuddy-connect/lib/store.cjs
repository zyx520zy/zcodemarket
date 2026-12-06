'use strict'
/**
 * Local credential / profile store — mirrors dsh-connect-workbuddy's vault layout:
 *   <data>/auth.<region>.json      plugin-owned credential copy (0600)
 *   <data>/workbuddy-vault/<region>/accounts.json  per-account pool members
 *   <data>/state.json              user preferences / model selections
 * Desktop credentials are discovered but never rewritten.
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const { regionOfDomain } = require('./region.cjs')

const AUTH_FILES = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info']

/* ------------------------------------------------------------------ *
 * WorkBuddy at-rest decryption.
 * The desktop app stores accessToken/nickname as {$wbEncrypted:1,envelope}.
 * The AES-256-GCM key is derived from the secret the app itself exposes via
 * process._linkedBinding('electron_browser_workbuddy_storage').loggerGet()
 * when launched with ELECTRON_RUN_AS_NODE=1. We never write that secret to
 * disk; it is read into memory and cached for the lifetime of the process.
 * ------------------------------------------------------------------ */
let _atRestKey = null
let _atRestTried = false

function candidateWorkBuddyExecutables() {
  const out = []
  if (process.env.WORKBUDDY_APP_EXECUTABLE) out.push(process.env.WORKBUDDY_APP_EXECUTABLE)
  const local = process.env.LOCALAPPDATA
  if (local) {
    out.push(path.join(local, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'))
    out.push(path.join(local, 'WorkBuddy', 'WorkBuddy.exe'))
  }
  for (const pf of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (pf) out.push(path.join(pf, 'WorkBuddy', 'WorkBuddy.exe'))
  }
  if (process.platform === 'darwin') {
    out.push('/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy')
  }
  // Common non-default install locations seen in the wild (e.g. D:\workbuddy).
  for (const drive of ['C:', 'D:', 'E:']) {
    out.push(path.join(`${drive}\\`, 'workbuddy', 'WorkBuddy.exe'))
    out.push(path.join(`${drive}\\`, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'))
  }
  return [...new Set(out)].filter(p => { try { return fs.statSync(p).isFile() } catch { return false } })
}

function loadAtRestKey() {
  if (_atRestTried) return _atRestKey
  _atRestTried = true
  for (const exe of candidateWorkBuddyExecutables()) {
    try {
      const out = execFileSync(exe,
        ['-e', "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}catch(e){process.exit(3)}"],
        { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString('utf8').trim()
      const payload = JSON.parse(out)
      if (payload && payload.atRestSecretKey) {
        _atRestKey = crypto.createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest()
        return _atRestKey
      }
    } catch { /* try next candidate */ }
  }
  return null
}

function openAtRestField(field) {
  if (!field || typeof field !== 'object' || field.$wbEncrypted !== 1 || !field.envelope) return null
  const key = loadAtRestKey()
  if (!key) return null
  let env
  try { env = JSON.parse(Buffer.from(field.envelope, 'base64').toString('utf8')) } catch { return null }
  const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)
  if (env.keyId !== keyId) return null
  const lp = s => { const b = Buffer.from(s, 'utf8'), h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]) }
  const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b }
  const aad = Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]),
    lp('WBEV1'), lp('sym-v1'), u32(env.suite), lp(env.keyId),
    Buffer.from([2]), Buffer.from([0]), Buffer.from([0]),
  ])
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.nonce, 'base64'), { authTagLength: 16 })
    d.setAAD(aad)
    d.setAuthTag(Buffer.from(env.authTag, 'base64'))
    return Buffer.concat([d.update(Buffer.from(env.ciphertext, 'base64')), d.final()]).toString('utf8')
  } catch { return null }
}

/** Unwrap a value that may be a WorkBuddy encrypted envelope. */
function decryptValue(v) {
  if (v && typeof v === 'object' && v.$wbEncrypted === 1) return openAtRestField(v) || ''
  return typeof v === 'string' ? v : ''
}

function dataDir() {
  if (process.env.ZCODE_PLUGIN_DATA) return String(process.env.ZCODE_PLUGIN_DATA)
  // ZCode's MCP/panel/hook processes get ZCODE_PLUGIN_DATA; a standalone CLI
  // run does not. Left alone they read different vaults, proxy keys and state
  // — the proxy then rejects the key the provider config was injected with
  // ("invalid API key"). Resolve ZCode's own plugin data directory instead of
  // inventing a second one.
  try {
    const root = path.join(os.homedir(), '.zcode', 'cli', 'plugins', 'data')
    const hits = fs.readdirSync(root).filter(n => n.startsWith('zcode-workbuddy-connect@')).sort()
    if (hits.length) return path.join(root, hits[0])
  } catch { /* plugin data dir absent (fresh install) */ }
  return path.join(os.homedir(), '.zcode', 'zcode-workbuddy-connect')
}
function authPath(region) { return path.join(dataDir(), `auth.${region}.json`) }
function vaultDir(region) { return path.join(dataDir(), 'workbuddy-vault', region) }
function accountsPath(region) { return path.join(vaultDir(region), 'accounts.json') }
function statePath() { return path.join(dataDir(), 'state.json') }

function readJson(file, fallback = null) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    return raw && typeof raw === 'object' ? raw : fallback
  } catch { return fallback }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, file)
  return value
}
function removeFile(file) { try { fs.unlinkSync(file) } catch { /* absent */ } }

function discoveryDirs() {
  const dirs = []
  if (process.env.WORKBUDDY_AUTH_FILE) dirs.push(path.dirname(path.resolve(process.env.WORKBUDDY_AUTH_FILE)))
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA, roaming = process.env.APPDATA
    if (local) dirs.push(path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    if (roaming) dirs.push(path.join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
  } else if (process.platform === 'darwin') {
    dirs.push(path.join(os.homedir(), 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
  } else {
    if (process.env.XDG_CONFIG_HOME) dirs.push(path.join(process.env.XDG_CONFIG_HOME, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    if (process.env.XDG_DATA_HOME) dirs.push(path.join(process.env.XDG_DATA_HOME, 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    dirs.push(path.join(os.homedir(), '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
  }
  return [...new Set(dirs)]
}

/** Read the desktop app's credential file without modifying it. */
function readDesktopAuth(region) {
  const candidates = []
  const wanted = region === 'global' ? AUTH_FILES[1] : AUTH_FILES[0]
  for (const dir of discoveryDirs()) {
    candidates.push(path.join(dir, wanted))
    candidates.push(path.join(dir, 'workbuddy-desktop.info'))
  }
  for (const candidate of candidates) {
    const raw = readJson(candidate)
    if (!raw) continue
    const cred = normalizeCred(raw, region)
    if (cred && cred.accessToken) return { credential: cred, source: candidate }
  }
  const legacy = process.env.WORKBUDDY_AUTH_FILE
    ? path.resolve(process.env.WORKBUDDY_AUTH_FILE)
    : path.join(os.homedir(), '.workbuddy-auth.json')
  const raw = readJson(legacy)
  if (raw) {
    const cred = normalizeCred(raw, region)
    if (cred && cred.accessToken) return { credential: cred, source: legacy }
  }
  return { credential: null, source: '' }
}

function normalizeCred(raw, region) {
  // Desktop file splits the token (auth) from the identity (account). Merge the
  // two so uid/nickname are available for the chat headers.
  const merged = { ...(raw && raw.auth), ...(raw && raw.account) }
  const candidates = [merged, raw, raw.auth, raw.account, raw.Data, raw.data]
  if (Array.isArray(raw.allAccounts)) candidates.push(...raw.allAccounts)
  if (Array.isArray(raw.accounts)) {
    const found = raw.accounts.find(a => String(a.region || a.type || '').toLowerCase() === region)
    if (found) candidates.push(found)
  }
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue
    const rawToken = c.accessToken ?? c.access_token ?? c.token
    // Desktop tokens arrive as {$wbEncrypted:1,envelope}. Decrypt them.
    const accessToken = decryptValue(rawToken)
    if (!accessToken) continue
    const domain = String(c.domain ?? merged.domain ?? '')
    // A desktop file holds the CURRENT sign-in, which may belong to the other
    // region. Accepting it here made `global` reuse the CN token and report a
    // false "signed-in", then 401 on every billing call. An empty domain cannot
    // be classified and is left to the caller (env / hand-saved tokens).
    if (region && domain && regionOfDomain(domain) !== region) continue
    return {
      accessToken,
      refreshToken: decryptValue(c.refreshToken ?? c.refresh_token ?? ''),
      expiresAt: c.expiresAt ?? c.expires_at ?? c.tokenExpiresAt ?? 0,
      refreshExpiresAt: c.refreshExpiresAt ?? c.refresh_expires_at ?? 0,
      uid: decryptValue(c.uid ?? c.userId ?? c.user_id ?? ''),
      enterpriseId: c.enterpriseId ?? c.enterprise_id ?? '',
      domain,
      accountId: c.accountId ?? c.uid ?? '',
      nickname: decryptValue(c.nickname ?? ''),
      rawSourceKeys: Object.keys(c).slice(0, 20),
    }
  }
  return null
}

/** Resolve a credential with precedence: environment > owned copy > desktop file. */
function resolveCredential(region, { allowDesktop = true } = {}) {
  const key = region === 'global' ? 'WORKBUDDY_GLOBAL_ACCESS_TOKEN' : 'WORKBUDDY_CN_ACCESS_TOKEN'
  const envToken = process.env[key]
  if (envToken) {
    return {
      credential: {
        accessToken: envToken,
        refreshToken: '',
        uid: process.env.WORKBUDDY_UID || '',
        enterpriseId: process.env.WORKBUDDY_ENTERPRISE_ID || '',
        accountId: process.env.WORKBUDDY_ACCOUNT_ID || '',
      },
      source: `env:${key}`,
      owned: false,
    }
  }
  const owned = readJson(authPath(region))
  if (owned && owned.accessToken) return { credential: normalizeCred(owned, region), source: authPath(region), owned: true }
  if (allowDesktop) {
    const d = readDesktopAuth(region)
    if (d.credential) return { credential: d.credential, source: d.source, owned: false }
  }
  return { credential: null, source: '', owned: false }
}

function saveCredential(region, patch) {
  const prev = readJson(authPath(region)) || {}
  const next = { ...prev, ...patch, savedAt: new Date().toISOString() }
  writeJson(authPath(region), next)
  return next
}
function clearCredential(region) { removeFile(authPath(region)) }

function readState() {
  return readJson(statePath(), {
    schemaVersion: 1,
    cnBase: '', enabled: { cn: true, global: true },
    showCredits: true, autoRefreshMultipliers: true, multiplierRefreshHours: 6,
    imageToolEnabled: false, videoToolEnabled: false,
    // Start the local free-model bridge automatically when ZCode opens a
    // session, so the injected provider works without visiting the panel.
    autoStartProxy: true,
    // Show the click-to-switch account badge above the chat composer.
    showSwitch: true,
    // 每日自动任务（写入用户账号，全部默认关闭，由用户显式开启）。
    autoCheckin: false,
    autoRedeemGrowth: false,
    autoActivateToday: false,
    pool: { enabled: false, memberAccountIds: [], orderAccountIds: [], autoCheckin: false },
    activeAccounts: { cn: '', global: '' },
    catalog: {}, lastRefresh: {},
  })
}
function writeState(patch) {
  const next = { ...readState(), ...patch, schemaVersion: 1 }
  writeJson(statePath(), next)
  return next
}

function readAccounts(region) { return readJson(accountsPath(region), []) }
function saveAccounts(region, accounts) { writeJson(accountsPath(region), accounts); return accounts }
function upsertAccount(region, account) {
  const accounts = readAccounts(region)
  const id = String(account.accountId || account.uid || '')
  if (!id) throw new Error('account id required')
  const idx = accounts.findIndex(a => String(a.accountId || a.uid) === id)
  const record = { ...account, accountId: id, updatedAt: Date.now() }
  if (idx >= 0) accounts[idx] = { ...accounts[idx], ...record }; else accounts.push(record)
  return saveAccounts(region, accounts)
}
function removeAccount(region, id) {
  return saveAccounts(region, readAccounts(region).filter(a => String(a.accountId || a.uid) !== String(id)))
}

function poolOrder(region) {
  const state = readState()
  const ids = state.pool?.orderAccountIds || []
  const accounts = readAccounts(region)
  return accounts.sort((a, b) => {
    const ia = ids.indexOf(String(a.accountId)), ib = ids.indexOf(String(b.accountId))
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib)
  })
}

function fingerprint() {
  return crypto.createHash('sha256').update(JSON.stringify({ dir: dataDir(), platform: process.platform })).digest('hex').slice(0, 12)
}

module.exports = {
  AUTH_FILES, dataDir, authPath, vaultDir, accountsPath, statePath,
  readJson, writeJson, removeFile, discoveryDirs,
  readDesktopAuth, normalizeCred, resolveCredential, saveCredential, clearCredential,
  regionOfDomain,
  readState, writeState, readAccounts, saveAccounts, upsertAccount, removeAccount, poolOrder,
  fingerprint, decryptValue,
}
