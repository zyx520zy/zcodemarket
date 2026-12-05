#!/usr/bin/env node
'use strict'
/**
 * configure-zcode-provider.cjs — 把 TokenBank 的免费模型注册成 ZCode 原生供应商。
 *
 * 做完的事：
 *   1. 读取本插件保存的 TokenBank 会话，reveal 完整 access key（不打印）
 *   2. 用 key 拉一次网关 /v1/models，确认哪些模型真正可用
 *   3. 先备份、再原子写入 ZCode 的两份配置：
 *        <dataBaseDir>/.zcode/v2/provider_config.json   （权威规则）
 *        <dataBaseDir>/.zcode/v2/config.json            （旧格式视图）
 *   4. 写完后完全退出并重启 ZCode，模型即出现在输入框旁的模型选择器里。
 *
 * 用法：
 *   node scripts/configure-zcode-provider.cjs --dry-run   # 只看计划，不写盘
 *   node scripts/configure-zcode-provider.cjs             # 应用
 *   node scripts/configure-zcode-provider.cjs --remove    # 摘除 tokenbank 供应商
 *
 * 可选环境变量：
 *   ZCODE_PLUGIN_DATA        本插件的身份目录（默认自动探测常见位置）
 *   TOKENBANK_ZCODE_V2_DIR   直接指定 ZCode 的 v2 配置目录（测试用）
 *   TOKENBANK_BASE_URL       门户/网关地址（默认 https://bank.skillpie.cn）
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const P = require('../lib/portal.cjs')

const PROVIDER_ID = 'tokenbank'
const PROVIDER_NAME = 'TokenBank 免费模型'
const BASE_URL = P.normalizeBaseUrl(process.env.TOKENBANK_BASE_URL || P.DEFAULT_BASE_URL)
const GATEWAY_BASE = BASE_URL.replace(/\/+$/, '') + '/v1'

// 网关实际可用且验证过的模型（kimi-k3 上游 403，已排除）
const MODEL_ALLOWLIST = ['GLM-5.4', 'GLM-5.3-Flash', 'glm-5.3-flash', 'Efficient']
const MODEL_META = {
  'GLM-5.4': { context: 204800, output: 131072, image: true, reasoning: true },
  'GLM-5.3-Flash': { context: 1000000, output: 131072, image: true, reasoning: true },
  'glm-5.3-flash': { context: 1000000, output: 131072, image: true, reasoning: true },
  'Efficient': { context: 128000, output: 8192, image: false, reasoning: false },
}

const REASONING_SPEC = {
  reasoningLevel: {
    values: ['off', 'low', 'high', 'max'],
    map: "{'reasoning_effort':reasoningLevel}",
  },
}

/* ── 路径与身份 ─────────────────────────────────────────────────────── */

function zcodeV2Dir() {
  if (process.env.TOKENBANK_ZCODE_V2_DIR) return process.env.TOKENBANK_ZCODE_V2_DIR
  const home = os.homedir()
  let base = home
  try {
    const setting = JSON.parse(fs.readFileSync(path.join(home, '.zcode', 'v2', 'setting.json'), 'utf8'))
    if (setting && typeof setting.dataBaseDir === 'string' && setting.dataBaseDir.trim()) {
      base = setting.dataBaseDir.trim()
    }
  } catch { /* 没有 setting.json 时用 home */ }
  return path.join(base, '.zcode', 'v2')
}

function findIdentity() {
  const candidates = []
  if (process.env.ZCODE_PLUGIN_DATA) candidates.push(path.join(process.env.ZCODE_PLUGIN_DATA, 'identity.json'))
  candidates.push(path.join(os.homedir(), '.zcode', 'zcode-tokenbank', 'identity.json'))
  const dataRoots = [
    path.join(os.homedir(), '.zcode', 'cli', 'plugins', 'data'),
    path.join(os.homedir(), '.zcode', 'plugins', 'data'),
  ]
  for (const root of dataRoots) {
    try {
      for (const dir of fs.readdirSync(root)) {
        if (/tokenbank/i.test(dir)) candidates.push(path.join(root, dir, 'identity.json'))
      }
    } catch { /* 目录不存在 */ }
  }
  for (const file of candidates) {
    try {
      const identity = JSON.parse(fs.readFileSync(file, 'utf8'))
      const live = identity && identity.sessionToken && (!identity.expiresAtMS || identity.expiresAtMS > Date.now())
      if (live) return identity
    } catch { /* 继续找 */ }
  }
  return null
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function atomicWriteJson(file, value) {
  const tmp = file + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

function backup(file, stamp) {
  if (!fs.existsSync(file)) return ''
  const dest = file + '.tokenbank-bak-' + stamp
  fs.copyFileSync(file, dest)
  return dest
}

function maskKey(key) {
  const s = String(key || '')
  if (s.length <= 12) return '***'
  return s.slice(0, 8) + '…' + s.slice(-4)
}

/* ── 远端数据 ───────────────────────────────────────────────────────── */

async function resolveKey(identity) {
  const base = BASE_URL
  const list = await P.api.accessKeys(base, identity.sessionToken)
  const keys = Array.isArray(list) ? list : (list?.keys || [])
  const active = keys.find((k) => k && k.status === 'active') || keys[0]
  if (!active || !active.id) throw new Error('账户下没有可用的 access key')
  const revealed = await P.api.revealAccessKey(base, identity.sessionToken, active.id)
  const key = revealed?.key || revealed?.access_key || ''
  if (!key) throw new Error('门户没有返回完整 key')
  return { key, keyId: active.id }
}

async function listGatewayModels(key) {
  const response = await fetch(GATEWAY_BASE + '/models', {
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error(`/v1/models HTTP ${response.status}`)
  const payload = await response.json()
  return Array.isArray(payload?.data) ? payload.data.map((m) => m.id || m.name || '').filter(Boolean) : []
}

/* ── 配置构造 ───────────────────────────────────────────────────────── */

function pickModels(available) {
  const set = new Set(available)
  return MODEL_ALLOWLIST.filter((id) => set.has(id))
}

function buildRule(models, apiKey) {
  return {
    providerId: PROVIDER_ID,
    providerName: PROVIDER_NAME,
    config: {
      group: 'standard-personal',
      access: { type: 'api-key', apiKey },
      api: { type: 'openai-chat-completions', baseUrl: GATEWAY_BASE },
      personalModelIds: models.slice(),
      modelOrder: models.slice(),
    },
  }
}

function buildLegacyProvider(models, apiKey) {
  const modelEntries = {}
  for (const id of models) {
    const meta = MODEL_META[id]
    const entry = {
      limit: { context: meta.context, output: meta.output },
      modalities: {
        input: meta.image ? ['text', 'image'] : ['text'],
        output: ['text'],
      },
      zcode: { modalitiesConfigured: true, modified: true },
    }
    if (meta.reasoning) entry.optionSpecs = JSON.parse(JSON.stringify(REASONING_SPEC))
    modelEntries[id] = entry
  }
  return {
    name: PROVIDER_NAME,
    kind: 'openai-compatible',
    source: 'custom',
    options: { baseURL: GATEWAY_BASE, apiKey },
    models: modelEntries,
  }
}

function applyProviderConfig(providerConfig, rule, models) {
  const cfg = providerConfig && typeof providerConfig === 'object' ? providerConfig : {}
  cfg.schemaVersion = cfg.schemaVersion || 1
  cfg.config = cfg.config && typeof cfg.config === 'object' ? cfg.config : {}
  const c = cfg.config

  const order = Array.isArray(c.providerOrder) ? c.providerOrder.filter((id) => id !== PROVIDER_ID) : []
  order.push(PROVIDER_ID)
  c.providerOrder = order

  c.providerConfigRules = c.providerConfigRules && typeof c.providerConfigRules === 'object' ? c.providerConfigRules : {}
  const rules = Array.isArray(c.providerConfigRules.providerRules) ? c.providerConfigRules.providerRules : []
  const nextRules = rules.filter((r) => !(r && r.providerId === PROVIDER_ID))
  nextRules.push(rule)
  c.providerConfigRules.providerRules = nextRules

  c.modelConfigRules = c.modelConfigRules && typeof c.modelConfigRules === 'object' ? c.modelConfigRules : {}
  const modelRules = Array.isArray(c.modelConfigRules.providerModelRules) ? c.modelConfigRules.providerModelRules : []
  const nextModelRules = modelRules.filter((r) => !(r && r.providerId === PROVIDER_ID))
  for (const id of models) {
    nextModelRules.push({
      modelId: id,
      providerId: PROVIDER_ID,
      config: { properties: { contextWindow: MODEL_META[id].context } },
    })
  }
  c.modelConfigRules.providerModelRules = nextModelRules
  if (!Array.isArray(c.modelConfigRules.manualProviderModelRules)) c.modelConfigRules.manualProviderModelRules = []

  return cfg
}

function applyLegacyConfig(legacyConfig, providerEntry) {
  const cfg = legacyConfig && typeof legacyConfig === 'object' ? legacyConfig : {}
  cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {}
  cfg.provider[PROVIDER_ID] = providerEntry
  return cfg
}

function removeFromConfigs(providerConfig, legacyConfig) {
  if (providerConfig && providerConfig.config) {
    const c = providerConfig.config
    if (Array.isArray(c.providerOrder)) c.providerOrder = c.providerOrder.filter((id) => id !== PROVIDER_ID)
    const rules = c.providerConfigRules && c.providerConfigRules.providerRules
    if (Array.isArray(rules)) c.providerConfigRules.providerRules = rules.filter((r) => !(r && r.providerId === PROVIDER_ID))
    const modelRules = c.modelConfigRules && c.modelConfigRules.providerModelRules
    if (Array.isArray(modelRules)) c.modelConfigRules.providerModelRules = modelRules.filter((r) => !(r && r.providerId === PROVIDER_ID))
  }
  if (legacyConfig && legacyConfig.provider && legacyConfig.provider[PROVIDER_ID]) {
    delete legacyConfig.provider[PROVIDER_ID]
  }
  return { providerConfig, legacyConfig }
}

/* ── 主流程 ─────────────────────────────────────────────────────────── */

async function main() {
  const args = new Set(process.argv.slice(2))
  if (args.has('--help') || args.has('-h')) {
    console.log('用法: node scripts/configure-zcode-provider.cjs [--dry-run|--remove]')
    return
  }

  const dryRun = args.has('--dry-run')
  const remove = args.has('--remove')
  const v2Dir = zcodeV2Dir()
  const providerPath = path.join(v2Dir, 'provider_config.json')
  const legacyPath = path.join(v2Dir, 'config.json')
  console.log(`[i] ZCode v2 目录: ${v2Dir}`)

  const providerConfig = readJson(providerPath)
  const legacyConfig = readJson(legacyPath)

  if (remove) {
    const next = removeFromConfigs(providerConfig, legacyConfig)
    if (!dryRun) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const b1 = backup(providerPath, stamp)
      const b2 = backup(legacyPath, stamp)
      if (b1) console.log('[i] 备份: ' + b1)
      if (b2) console.log('[i] 备份: ' + b2)
      atomicWriteJson(providerPath, next.providerConfig)
      atomicWriteJson(legacyPath, next.legacyConfig)
    }
    console.log(`[✓] ${dryRun ? '将摘除' : '已摘除'}供应商 "${PROVIDER_ID}"（重启 ZCode 后生效）`)
    return
  }

  const identity = findIdentity()
  if (!identity) {
    throw new Error('没有找到 TokenBank 登录会话；请先在 ZCode 里运行 /tokenbank 完成配对登录')
  }
  const { key, keyId } = await resolveKey(identity)
  console.log(`[i] 使用 access key #${keyId} (${maskKey(key)})`)

  let available = []
  try {
    available = await listGatewayModels(key)
    console.log('[i] 网关模型: ' + available.join(', '))
  } catch (error) {
    console.warn(`[!] 拉取 /v1/models 失败（${error.message}），按内置可用清单继续`)
    available = MODEL_ALLOWLIST.slice()
  }

  const models = pickModels(available)
  if (!models.length) throw new Error('网关没有返回任何允许清单内的模型')
  console.log('[i] 写入模型: ' + models.join(', '))

  const rule = buildRule(models, key)
  const legacyProvider = buildLegacyProvider(models, key)
  const nextProviderConfig = applyProviderConfig(providerConfig, rule, models)
  const nextLegacyConfig = applyLegacyConfig(legacyConfig, legacyProvider)

  if (dryRun) {
    console.log('\n[dry-run] provider_config.json 将写入:')
    console.log(JSON.stringify({ providerId: PROVIDER_ID, models, baseUrl: GATEWAY_BASE, providerOrder: nextProviderConfig.config.providerOrder }, null, 2))
    console.log('\n[dry-run] config.json 将新增 provider.tokenbank 的模型:')
    console.log('  ' + Object.keys(legacyProvider.models).join(', '))
    return
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const b1 = backup(providerPath, stamp)
  const b2 = backup(legacyPath, stamp)
  if (b1) console.log('[i] 备份: ' + b1)
  if (b2) console.log('[i] 备份: ' + b2)

  atomicWriteJson(providerPath, nextProviderConfig)
  atomicWriteJson(legacyPath, nextLegacyConfig)

  // 回读校验
  const check = readJson(providerPath)
  const checkLegacy = readJson(legacyPath)
  const ruleWritten = check?.config?.providerConfigRules?.providerRules?.some((r) => r && r.providerId === PROVIDER_ID)
  const legacyWritten = Boolean(checkLegacy?.provider?.[PROVIDER_ID]?.models)
  if (!ruleWritten || !legacyWritten) throw new Error('写入校验失败：配置回读缺少 tokenbank 条目')

  console.log('\n[✓] 已写入 TokenBank 供应商配置')
  console.log('    模型: ' + models.join(', '))
  console.log('    下一步: 完全退出 ZCode（托盘 → 退出）后重新启动，在输入框旁的模型选择器里选「TokenBank 免费模型」')
  console.log('    回滚: node scripts/configure-zcode-provider.cjs --remove')
}

main().catch((error) => {
  console.error('[✗] ' + (error && error.message ? error.message : String(error)))
  process.exit(1)
})