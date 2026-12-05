'use strict'
/**
 * Inject the WorkBuddy local bridge as a custom OpenAI-compatible provider
 * into ZCode's provider configuration, and write the proxy config file.
 *
 * Usage:
 *   node scripts/inject-provider.cjs                # inject
 *   node scripts/inject-provider.cjs --remove        # remove provider again
 *   node scripts/inject-provider.cjs --port 8787 --region cn
 *
 * It writes BOTH effective config roots:
 *   <dataBaseDir>/.zcode/v2/provider_config.json  (new schema, strict)
 *   <dataBaseDir>/.zcode/v2/config.json            (legacy IDE model list)
 * dataBaseDir is read from ~/.zcode/v2/setting.json (default "D:\Zcode-market").
 * Originals are backed up to <dataBaseDir>/.zcode/v2/backups/ with a timestamp.
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const S = require('../lib/store.cjs')

const argv = process.argv.slice(2)
const has = f => argv.includes(`--${f}`)
function arg(name, def) {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def
}
const REMOVE = has('remove')
const PORT = Number(arg('port', 8787))
const REGION = ['cn', 'global'].includes(arg('region', 'cn')) ? arg('region', 'cn') : 'cn'
const HOST = arg('host', '127.0.0.1')
const PROVIDER_ID = 'workbuddy-free'
const PROVIDER_NAME = 'WorkBuddy 免费模型'
// Keep the existing proxy API key stable when re-injecting, so ZCode's stored
// provider credential does not need to be re-entered.
const existingProxy = (() => { try { return JSON.parse(fs.readFileSync(path.join(S.dataDir(), 'proxy.json'), 'utf8')) } catch { return {} } })()
const API_KEY = process.env.PROXY_API_KEY || arg('api-key', '') || existingProxy.apiKey || crypto.randomBytes(16).toString('hex')
const BASE_URL = `http://${HOST}:${PORT}/v1`

/* ------------------------------ paths -------------------------------- */
const homeSetting = path.join(os.homedir(), '.zcode', 'v2', 'setting.json')
let dataBaseDir = process.env.ZCODE_DATA_BASE_DIR || os.homedir()
try {
  const setting = JSON.parse(fs.readFileSync(homeSetting, 'utf8'))
  if (setting.dataBaseDir) dataBaseDir = setting.dataBaseDir
} catch { /* fall back to env/home */ }
const effectiveDir = path.join(dataBaseDir, '.zcode', 'v2')
const legacyDir = path.join(os.homedir(), '.zcode', 'v2') // CLI fallback mirror
const providerConfigPath = path.join(effectiveDir, 'provider_config.json')
const legacyConfigPath = path.join(effectiveDir, 'config.json')

const DEFAULT_FREE_MODELS = [
  { id: 'hy4flash-free', label: 'Hy4 flash (免费)', region: 'cn', context: 960000 },
  { id: 'quick-answer', label: 'Quick Answer (免费)', region: 'cn', context: 200000 },
  { id: 'wb-lite', label: 'WB Lite (免费)', region: 'cn', context: 200000 },
  { id: 'wbglobal:deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash (免费·国际)', region: 'global', context: 1000000 },
  { id: 'wbglobal:hy4flash-free', label: 'Hy4 flash (免费·国际)', region: 'global', context: 960000 },
  { id: 'wbglobal:quick-answer', label: 'Quick Answer (免费·国际)', region: 'global', context: 200000 },
]
/**
 * Whether the machine actually has an international credential. A CN token is
 * rejected by the international billing/chat gateway, so advertising
 * `wbglobal:*` models without one only produces a dropdown that fails on
 * selection (the catalog endpoint's 200 is not a usable credential).
 */
function hasGlobalCredential() {
  try {
    const resolved = S.resolveCredential('global')
    if (resolved && resolved.credential && resolved.credential.accessToken) return true
  } catch { /* fall through to the pool */ }
  try {
    const accounts = S.readAccounts('global') || []
    return accounts.some(a => a && a.accessToken && a.enabled !== false &&
      (!a.domain || S.regionOfDomain(a.domain) === 'global'))
  } catch { return false }
}

// A discovered model list (written by workbuddy_free_models_refresh) can
// override the defaults so newly-detected free models appear in the dropdown.
const discoveredFile = path.join(S.dataDir(), 'free-models.json')
const discovered = readJson(discoveredFile, null)
const CANDIDATE_MODELS = (discovered && Array.isArray(discovered.models) && discovered.models.length)
  ? discovered.models
  : DEFAULT_FREE_MODELS
const GLOBAL_AVAILABLE = hasGlobalCredential()
const DROPPED_GLOBAL = GLOBAL_AVAILABLE ? 0 : CANDIDATE_MODELS.filter(m => m.region === 'global').length
const filtered = CANDIDATE_MODELS.filter(m => GLOBAL_AVAILABLE || m.region !== 'global')
// If a discovered list consisted only of international models, fall back to the
// built-in CN models instead of injecting an empty provider.
const FREE_MODELS = filtered.length
  ? filtered
  : DEFAULT_FREE_MODELS.filter(m => GLOBAL_AVAILABLE || m.region !== 'global')

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function backup(file) {
  if (!fs.existsSync(file)) return
  const dir = path.join(path.dirname(file), 'backups')
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = path.join(dir, `${path.basename(file)}.${stamp}.bak`)
  fs.copyFileSync(file, dest)
  console.log(`backup: ${dest}`)
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, file)
  console.log(`wrote: ${file}`)
}

/* --------------------------- provider_config -------------------------- */
function patchProviderConfig(file) {
  const cfg = readJson(file, { schemaVersion: 1, config: {} })
  cfg.schemaVersion = 1
  cfg.config = cfg.config || {}
  cfg.config.providerOrder = Array.isArray(cfg.config.providerOrder) ? cfg.config.providerOrder : []
  cfg.config.providerConfigRules = cfg.config.providerConfigRules || {}
  const rules = cfg.config.providerConfigRules.providerRules = Array.isArray(cfg.config.providerConfigRules.providerRules)
    ? cfg.config.providerConfigRules.providerRules : []
  cfg.config.modelConfigRules = cfg.config.modelConfigRules || {}
  const modelRules = cfg.config.modelConfigRules.providerModelRules = Array.isArray(cfg.config.modelConfigRules.providerModelRules)
    ? cfg.config.modelConfigRules.providerModelRules : []
  const manual = cfg.config.modelConfigRules.manualProviderModelRules = Array.isArray(cfg.config.modelConfigRules.manualProviderModelRules)
    ? cfg.config.modelConfigRules.manualProviderModelRules : []

  const removeProvider = arr => {
    for (let i = arr.length - 1; i >= 0; i--) if (arr[i] && arr[i].providerId === PROVIDER_ID) arr.splice(i, 1)
  }
  removeProvider(rules)
  removeProvider(modelRules)
  removeProvider(manual)
  cfg.config.providerOrder = cfg.config.providerOrder.filter(id => id !== PROVIDER_ID)

  if (!REMOVE) {
    const ids = FREE_MODELS.map(m => m.id)
    rules.push({
      providerId: PROVIDER_ID,
      providerName: PROVIDER_NAME,
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: API_KEY },
        api: { type: 'openai-chat-completions', baseUrl: BASE_URL },
        personalModelIds: ids,
        modelOrder: ids,
      },
    })
    cfg.config.providerOrder.push(PROVIDER_ID)
    for (const m of FREE_MODELS) {
      modelRules.push({
        providerId: PROVIDER_ID,
        modelId: m.id,
        config: { enabled: true, properties: { contextWindow: m.context } },
      })
    }
  }
  backup(file)
  writeJson(file, cfg)
}

/* ------------------------------ config.json --------------------------- */
function patchLegacyConfig(file) {
  const cfg = readJson(file, { provider: {} })
  cfg.provider = cfg.provider || {}
  delete cfg.provider[PROVIDER_ID]
  if (!REMOVE) {
    const models = {}
    for (const m of FREE_MODELS) {
      models[m.id] = {
        limit: { context: m.context, output: 16384 },
        modalities: { input: ['text'], output: ['text'] },
      }
    }
    cfg.provider[PROVIDER_ID] = {
      name: PROVIDER_NAME,
      kind: 'openai-compatible',
      source: 'custom',
      options: { baseURL: BASE_URL, apiKey: API_KEY },
      models,
    }
  }
  backup(file)
  writeJson(file, cfg)
}

/* ------------------------------ proxy.json ---------------------------- */
function writeProxyConfig() {
  const file = path.join(S.dataDir(), 'proxy.json')
  const cfg = readJson(file, {}) || {}
  const modelRegionMap = {}
  for (const m of FREE_MODELS) modelRegionMap[m.id] = m.region
  if (REMOVE) {
    console.log(`proxy config left in place: ${file} (remove manually if no longer needed)`)
    return
  }
  Object.assign(cfg, {
    apiKey: API_KEY,
    host: HOST,
    port: PORT,
    region: REGION,
    baseURL: BASE_URL,
    freeModels: FREE_MODELS.map(m => m.id),
    modelRegionMap,
    updatedAt: new Date().toISOString(),
    note: 'WorkBuddy free models exposed to ZCode via local OpenAI-compatible bridge. Restart the bridge with: node <plugin>/scripts/proxy.cjs',
  })
  backup(file)
  writeJson(file, cfg)
  console.log(`API key for ZCode and proxy: ${API_KEY}`)
}

async function checkBridge() {
  if (REMOVE) return
  try {
    const res = await fetch(`http://${HOST}:${PORT}/healthz`, { signal: AbortSignal.timeout(800) })
    const health = await res.json()
    if (!health || health.service !== 'workbuddy-openai-bridge') return
    const expected = crypto.createHash('sha256').update(String(API_KEY)).digest('hex').slice(0, 12)
    if (health.apiKeyHash && health.apiKeyHash !== expected) {
      console.log(`WARNING: the running bridge (pid ${health.pid}) holds a different API key; restart it or ZCode will report invalid API key.`)
      console.log(`         node ${path.join(__dirname, 'proxy.cjs')} --port ${PORT}`)
    }
  } catch { /* bridge not running — nothing to compare */ }
}

/* -------------------------------- main -------------------------------- */
async function main() {
  console.log(`effective config dir: ${effectiveDir}`)
  console.log(`dataBaseDir source: ${homeSetting}`)
  if (!GLOBAL_AVAILABLE && DROPPED_GLOBAL > 0) {
    console.log(`international credential: none — ${DROPPED_GLOBAL} wbglobal model(s) omitted (log in to WorkBuddy/CodeBuddy international and re-run to add them)`)
  }
  patchProviderConfig(providerConfigPath)
  patchLegacyConfig(legacyConfigPath)
  writeProxyConfig()
  // Mirror provider_config.json to the CLI/home fallback root so both paths agree.
  const mirror = path.join(legacyDir, 'provider_config.json')
  if (fs.existsSync(path.dirname(mirror)) && path.resolve(mirror) !== path.resolve(providerConfigPath)) {
    patchProviderConfig(mirror)
  }
  await checkBridge()
  console.log(REMOVE ? 'WorkBuddy provider removed. Restart ZCode (or wait ~1s for hot reload).'
    : `Injected ${FREE_MODELS.length} free models. Restart ZCode (or wait ~1s for hot reload), then start the bridge: node ${path.join(__dirname, 'proxy.cjs')}`)
}

main().catch((err) => { console.error(String((err && err.message) || err)); process.exitCode = 1 })
