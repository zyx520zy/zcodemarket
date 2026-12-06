#!/usr/bin/env node
// ZCode 阿里云余额 CLI：零依赖（Node 18+ 内置 crypto / fetch / fs）。
// 移植自 dsh-aliyun-balance 的取数与组装逻辑；凭据与缓存在本机 ~/.zcode 下。支持多个账号。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { callBss } from './bss-client.mjs'
import { freshness } from './cache.mjs'
import { normalizeBalance, normalizeCoupons, buildOverview } from './normalize.mjs'
import { DEFAULT_ALIAS, validAlias, parseAccounts, selectAccounts } from './accounts.mjs'
import { buildReport, formatLine, formatDetail, formatReport, formatSessionLine } from './report.mjs'

const AK_ENV = 'ALIYUN_BILLING_AK'
const SK_ENV = 'ALIYUN_BILLING_SK'
const DEFAULT_ENDPOINT = 'business.aliyuncs.com'
const DEFAULT_REFRESH_MS = 300000
const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?'
const ENDPOINT_RE = new RegExp('^' + LABEL + '(?:\\.' + LABEL + ')*\\.aliyuncs\\.com$')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE_LABEL = { env: '环境变量', file: '配置文件', none: '未配置' }

export function stateDir() {
  return process.env.ZCODE_HOME ? path.resolve(process.env.ZCODE_HOME) : path.join(os.homedir(), '.zcode')
}
const configFile = () => path.join(stateDir(), 'aliyun-balance.config.json')
const logFile = () => path.join(stateDir(), 'aliyun-balance.log')

/** 每个账号一份缓存。默认账号沿用旧文件名；具名账号用别名的摘要，别名里的中文和大小写不敏感的文件系统都不会撞车。 */
export function cacheFileFor(alias) {
  if (alias === DEFAULT_ALIAS) return path.join(stateDir(), 'aliyun-balance.overview.json')
  const digest = createHash('sha256').update(alias).digest('hex').slice(0, 16)
  return path.join(stateDir(), `aliyun-balance.overview.${digest}.json`)
}

function readJson(file, fallback) {
  try {
    const buf = fs.readFileSync(file)
    // 记事本 / PowerShell 存出的文件可能带 BOM，JSON.parse 不认；UTF-16 文件按 BOM 解码。
    let text
    if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le')
    else if (buf[0] === 0xfe && buf[1] === 0xff) text = buf.subarray(2).swap16().toString('utf16le')
    else text = buf.toString('utf8').replace(/^\uFEFF/, '')
    return JSON.parse(text)
  } catch { return fallback }
}
function writeJson(file, value, { secret = false } = {}) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value, null, 2), secret ? { mode: 0o600 } : 'utf8')
    if (secret && process.platform !== 'win32') fs.chmodSync(file, 0o600)
    return true
  } catch { return false }
}
function logLine(obj) {
  try {
    const lines = fs.existsSync(logFile()) ? fs.readFileSync(logFile(), 'utf8').split('\n').filter(Boolean) : []
    lines.push(JSON.stringify({ ts: Date.now(), ...obj }))
    fs.writeFileSync(logFile(), lines.slice(-200).join('\n') + '\n', 'utf8')
  } catch { /* 日志失败不影响主流程 */ }
}

const str = (v) => (typeof v === 'string' ? v : '')

/** 配置文件的原始内容；写回时原样保留，不丢未知字段。 */
function readConfigRaw() {
  const raw = readJson(configFile(), {})
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

/** 凭据：环境变量优先，其次本机配置文件；绝不回显。accounts 的顺序与含义见 accounts.mjs。 */
export function loadConfig() {
  const src = readConfigRaw()
  const endpoint = str(src.endpoint) && ENDPOINT_RE.test(src.endpoint.trim())
    ? src.endpoint.trim() : DEFAULT_ENDPOINT
  const refreshMs = Number.isFinite(Number(src.refreshMs)) && Number(src.refreshMs) >= 30000
    ? Number(src.refreshMs) : DEFAULT_REFRESH_MS
  return {
    endpoint,
    paramLocation: src.paramLocation === 'body' ? 'body' : 'query',
    refreshMs,
    showOnSessionStart: src.showOnSessionStart !== false,
    accounts: parseAccounts({
      fileAk: str(src.ak), fileSk: str(src.sk), named: src.accounts,
      envAk: str(process.env[AK_ENV]), envSk: str(process.env[SK_ENV]),
    }),
  }
}

/** 读-改-写配置文件：mutate 拿到当前内容的副本，返回要写回的内容。 */
function updateConfig(mutate) {
  const next = mutate({ ...readConfigRaw() })
  if (next.accounts && !Object.keys(next.accounts).length) delete next.accounts
  return writeJson(configFile(), next, { secret: true })
}

/** 已保存账号的别名，用在提示里。 */
const configuredAliases = (cfg) => cfg.accounts.filter((a) => a.saved).map((a) => a.alias).join('、')

const isConfigured = (account) => !!(account.ak && account.sk)

function noCredentialsMessage(account) {
  return account.alias === DEFAULT_ALIAS
    ? `未配置阿里云只读 AK/SK：设置环境变量 ${AK_ENV}/${SK_ENV}，或运行 configure 命令`
    : `账号「${account.alias}」的 AK/SK 不完整：运行 configure --account ${account.alias} --ak ... --sk ... 补全`
}

/** 刷新一个账号的余额与代金券；券为空时再按 EffectiveOrNot true/false 取一次合并。 */
export async function refresh(account, cfg = loadConfig(), { fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const errors = []
  if (!isConfigured(account)) {
    errors.push({ scope: 'credentials', code: 'NoCredentials', message: noCredentialsMessage(account) })
    return { balance: null, coupons: null, at: {}, errors }
  }
  const base = {
    ak: account.ak, sk: account.sk, endpoint: cfg.endpoint, paramLocation: cfg.paramLocation,
    signal: AbortSignal.timeout(timeoutMs),
  }
  const call = (action, params = {}) => callBss({ ...base, action, params }, fetchImpl)
  const [balRes, couponRes] = await Promise.all([
    call('QueryAccountBalance'), call('QueryCashCoupons'),
  ])
  const at = {}
  const data = { balance: null, coupons: null }
  if (balRes.ok) { data.balance = normalizeBalance(balRes.data); at.balance = Date.now() }
  else errors.push({ scope: 'balance', code: balRes.code, message: balRes.message })

  if (couponRes.ok) {
    let couponData = couponRes.data
    if (!normalizeCoupons(couponData).items.length) {
      const [a, b] = await Promise.all([
        call('QueryCashCoupons', { EffectiveOrNot: 'true' }),
        call('QueryCashCoupons', { EffectiveOrNot: 'false' }),
      ])
      const merged = []
      for (const r of [a, b]) {
        if (!r.ok) continue
        const d = r.data && r.data.Data
        const arr = Array.isArray(d) ? d : Array.isArray(d && d.CashCoupon) ? d.CashCoupon : []
        merged.push(...arr)
      }
      if (merged.length) couponData = { Data: merged }
    }
    data.coupons = normalizeCoupons(couponData)
    at.coupons = Date.now()
  } else errors.push({ scope: 'coupons', code: couponRes.code, message: couponRes.message })

  if (errors.length) logLine({ event: 'refresh-fail', alias: account.alias, errors: errors.map((e) => `${e.scope}:${e.code}`) })
  return { ...data, at, errors }
}

/** 读取一个账号的缓存，必要时刷新；刷新失败但缓存可用时返回旧数据 + errors。 */
export async function overviewAccount({ force = false, account, cfg = loadConfig(), fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const file = cacheFileFor(account.alias)
  const cached = readJson(file, null)
  const now = Date.now()
  const hasCreds = isConfigured(account)
  const needBalance = force || !cached || freshness(cached.dataAsOf?.balance, now, cfg.refreshMs) !== 'fresh'
  const needCoupons = force || !cached || freshness(cached.dataAsOf?.coupons, now, cfg.refreshMs) !== 'fresh'

  let current = cached && cached.dataAsOf
    ? { balance: cached.balance, coupons: cached.coupons, at: { balance: cached.dataAsOf.balance, coupons: cached.dataAsOf.coupons }, errors: [] }
    : { balance: null, coupons: null, at: {}, errors: [] }

  if (hasCreds && (needBalance || needCoupons)) {
    const next = await refresh(account, { endpoint: cfg.endpoint, paramLocation: cfg.paramLocation }, { fetchImpl, timeoutMs })
    // 只覆盖这次真正刷新的分区：某一侧失败时保留另一侧旧数据。
    if (next.balance) { current.balance = next.balance; current.at.balance = next.at.balance }
    if (next.coupons) { current.coupons = next.coupons; current.at.coupons = next.at.coupons }
    current.errors = next.errors
    if (next.balance || next.coupons) {
      const payload = buildOverview({
        ok: true, stale: false, generatedAt: Date.now(), dataAsOf: current.at,
        balance: current.balance, coupons: current.coupons, errors: current.errors,
      })
      writeJson(file, payload)
    }
  } else if (!hasCreds) {
    current.errors = [{ scope: 'credentials', code: 'NoCredentials', message: noCredentialsMessage(account) }]
  }

  const stale = ['balance', 'coupons'].some((k) => current.at[k] && freshness(current.at[k], Date.now(), cfg.refreshMs) === 'stale')
  return {
    alias: account.alias,
    ...buildOverview({
      ok: hasCreds && !current.errors.some((e) => e.scope === 'credentials'),
      stale, generatedAt: Date.now(), dataAsOf: current.at,
      balance: current.balance, coupons: current.coupons, errors: current.errors,
    }),
  }
}

/** 并行查询多个账号并汇总；单个账号的异常只算它自己失败，不影响其他账号。 */
export async function overviewAccounts(accounts, { force = false, cfg = loadConfig(), fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const rows = await Promise.all(accounts.map(async (account) => {
    try {
      return await overviewAccount({ force, account, cfg, fetchImpl, timeoutMs })
    } catch (e) {
      return {
        alias: account.alias,
        ...buildOverview({ ok: false, generatedAt: Date.now(), errors: [{ scope: 'account', code: 'InternalError', message: String((e && e.message) || e) }] }),
      }
    }
  }))
  return buildReport(rows)
}

/** 一个账号都没配置时的结果：沿用单账号的「未配置」提示。 */
function emptyReport() {
  const message = noCredentialsMessage({ alias: DEFAULT_ALIAS })
  const row = buildOverview({ ok: false, generatedAt: Date.now(), errors: [{ scope: 'credentials', code: 'NoCredentials', message }] })
  return buildReport([row])
}

/** 校验数值字符串，避免把非法值写进配置。 */
function validEndpoint(v) { return typeof v === 'string' && ENDPOINT_RE.test(v.trim()) }

function usage() {
  return `用法：node aliyun-balance.mjs <命令> [选项]

命令：
  overview [--account <别名>] [--json] [--all] [--refresh]
                              查询余额；不带 --account 时查全部账号并给出合计（默认读 5 分钟缓存，--refresh 强制刷新）
  configure [--account <别名>] --ak <AK> --sk <SK> [--endpoint <域名>] [--refresh-ms <毫秒>]
                              保存只读 AK/SK 到 ~/.zcode（不回显）；不带 --account 时配置的是默认账号
  configure --remove-account <别名>
                              删除一个账号的凭据
  config [--json]             查看当前配置与账号列表（不显示密钥）
  test [--account <别名>]     测试连接：只读调 QueryAccountBalance，不写盘
  session-start               SessionStart：按开关输出 {"additionalContext":"..."} 余额行（默认开启）
  self-test                   运行内置签名黄金用例、归一化与多账号测试（不联网，不读写 ~/.zcode）

环境变量：${AK_ENV} / ${SK_ENV} 优先于配置文件，只作用于默认账号；ZCODE_HOME 可改配置与缓存目录；
ZCODE_ALIYUN_BALANCE_HOOK=1|0 强制开启/关闭会话余额行。`
}

/** 错误码 → 中文提示（悬浮窗快捷添加与 CLI 共用；绝不输出密钥）。 */
export function translateError(code, message = '') {
  const c = String(code || '')
  const hint = {
    NoCredentials: '未配置 AK/SK',
    Forbidden: '权限不足：需要只读策略 AliyunBSSReadOnlyAccess，或子账号未授权账单接口',
    NotAuthorized: '权限不足：RAM 策略缺少 AliyunBSSReadOnlyAccess（不是密钥错误）',
    SignatureDoesNotMatch: '密钥错误或 endpoint 不匹配，请核对 AK/SK',
    InvalidAccessKeyId: 'AccessKeyId 不存在或已禁用',
    NetworkError: '网络不通或请求超时',
  }[c]
  return hint ? `${c}：${hint}` : `${c || '未知错误'}${message ? '：' + String(message) : ''}`
}

/**
 * 悬浮窗快捷添加：先验连通性（只读 QueryAccountBalance），成功才保存密钥。
 * 不 console 输出、不返回任何密钥字段；别名与 endpoint 仍走 configure 的校验规则。
 */
export async function quickAddAccount({ alias, ak, sk, endpoint, cfg = loadConfig(), fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!validAlias(alias)) return { ok: false, code: 'InvalidAlias', message: `账号别名不合法：${JSON.stringify(alias)}（字母、数字或中文开头，可用 _ . -，最长 32）` }
  const cleanAk = str(ak).trim()
  const cleanSk = str(sk).trim()
  if (!cleanAk || !cleanSk) return { ok: false, code: 'NoCredentials', message: '需要 AK 与 SK' }
  const cleanEndpoint = str(endpoint).trim() || cfg.endpoint
  if (!validEndpoint(cleanEndpoint)) return { ok: false, code: 'InvalidEndpoint', message: `endpoint 只允许 *.aliyuncs.com：${cleanEndpoint}` }
  const account = {
    alias, ak: cleanAk, sk: cleanSk,
    endpoint: cleanEndpoint, paramLocation: cfg.paramLocation,
    signal: AbortSignal.timeout(timeoutMs),
  }
  const probe = await callBss({ ...account, action: 'QueryAccountBalance', params: {} }, fetchImpl)
  if (!probe.ok) return { ok: false, code: probe.code, message: translateError(probe.code, probe.message) }
  // 验通后立即写入；名称重复时覆盖旧密钥。
  const written = updateConfig((next) => {
    if (alias === DEFAULT_ALIAS) { next.ak = cleanAk; next.sk = cleanSk }
    else next.accounts = { ...(next.accounts || {}), [alias]: { ak: cleanAk, sk: cleanSk } }
    next.endpoint = cleanEndpoint
    return next
  })
  if (!written) return { ok: false, code: 'WriteFailed', message: `写入失败：${configFile()}` }
  const balance = normalizeBalance(probe.data)
  return { ok: true, alias, endpoint: cleanEndpoint, balance: { available: balance.available, currency: balance.currency } }
}

/** configure：保存默认账号或 --account 指定的账号；--remove-account 删除。只报告结果，不回显。 */
function configure({ flag, opt, stdout, stderr }) {
  const fail = (message) => { stderr(message); return 2 }
  const badAlias = (alias) => fail(`账号别名不合法：${JSON.stringify(alias)}（字母、数字或中文开头，可用 _ . -，最长 32）`)
  const cfg = loadConfig()

  const remove = opt('remove-account')
  if (remove !== undefined) {
    if (!validAlias(remove)) return badAlias(remove)
    const saved = cfg.accounts.find((a) => a.alias === remove && a.saved)
    if (!saved) return fail(`未配置的账号：${remove}（已配置：${configuredAliases(cfg) || '无'}）`)
    if (remove === DEFAULT_ALIAS && saved.source.ak !== 'file' && saved.source.sk !== 'file') {
      return fail(`默认账号的凭据来自环境变量 ${AK_ENV}/${SK_ENV}，清掉环境变量即可`)
    }
    if (!updateConfig((src) => {
      if (remove === DEFAULT_ALIAS) { delete src.ak; delete src.sk }
      else if (src.accounts) delete src.accounts[remove]
      return src
    })) return fail(`写入失败：${configFile()}`)
    stdout(`已移除账号「${remove}」的凭据`)
    return 0
  }

  const alias = opt('account') === undefined ? DEFAULT_ALIAS : opt('account')
  if (!validAlias(alias)) return badAlias(alias)
  const src = readConfigRaw()
  const prev = alias === DEFAULT_ALIAS
    ? { ak: str(src.ak), sk: str(src.sk) }
    : (src.accounts && src.accounts[alias]) || {}
  // 粘贴时带上的首尾空白会让签名对不上，这里去掉。
  const ak = str(opt('ak')).trim() || str(prev.ak)
  const sk = str(opt('sk')).trim() || str(prev.sk)
  if (!ak || !sk) return fail('需要 --ak 与 --sk（或已在配置中保存其中一侧）')
  const endpoint = opt('endpoint') || cfg.endpoint
  const refreshMs = opt('refresh-ms') ? Number(opt('refresh-ms')) : cfg.refreshMs
  const showOnSessionStart = flag('show-on-session-start') ? true
    : flag('hide-on-session-start') ? false : cfg.showOnSessionStart
  if (!validEndpoint(endpoint)) return fail(`endpoint 只允许 *.aliyuncs.com：${endpoint}`)
  if (!Number.isFinite(refreshMs) || refreshMs < 30000) return fail('refresh-ms 必须 >= 30000')
  // mode 0o600 在 Windows 上不生效，那里的保护来自用户目录本身的权限。
  const scope = process.platform === 'win32' ? '仅本机' : '仅本机，权限 600'
  if (!updateConfig((next) => {
    if (alias === DEFAULT_ALIAS) { next.ak = ak; next.sk = sk }
    else next.accounts = { ...(next.accounts || {}), [alias]: { ak, sk } }
    next.endpoint = endpoint.trim()
    next.refreshMs = refreshMs
    next.showOnSessionStart = showOnSessionStart
    return next
  })) return fail(`写入失败：${configFile()}`)
  stdout(alias === DEFAULT_ALIAS
    ? `已保存凭据到 ${configFile()}（${scope}；不会回显）`
    : `已保存账号「${alias}」的凭据到 ${configFile()}（${scope}；不会回显）`)
  return 0
}

/** 解析要操作的账号：不带 --account 是全部已保存的账号；出错时写 stderr 并返回 null。 */
function pickAccounts({ cfg, opt, stderr }) {
  const alias = opt('account')
  if (alias !== undefined && !validAlias(alias)) {
    stderr(`账号别名不合法：${JSON.stringify(alias)}（字母、数字或中文开头，可用 _ . -，最长 32）`)
    return null
  }
  const accounts = selectAccounts(cfg.accounts, alias)
  if (accounts === null) {
    stderr(`未配置的账号：${alias}（已配置：${configuredAliases(cfg) || '无'}）`)
    return null
  }
  return accounts
}

export async function run(argv, { stdout = console.log, stderr = console.error, fetchImpl = fetch } = {}) {
  const [cmd, ...rest] = argv
  const flag = (name) => rest.includes('--' + name)
  const opt = (name) => {
    const i = rest.indexOf('--' + name)
    return i >= 0 ? rest[i + 1] : undefined
  }

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { stdout(usage()); return 0 }

  if (cmd === 'self-test') {
    let failures
    try { failures = await (await import('./self-test.mjs')).runSelfTest() }
    catch (e) { failures = ['FAIL: self-test crashed: ' + String((e && e.stack) || e)] }
    if (failures.length) stderr(failures.join('\n'))
    else stdout('self-test: all passed')
    return failures.length ? 1 : 0
  }

  if (cmd === 'configure') return configure({ flag, opt, stdout, stderr })

  if (cmd === 'config') {
    const cfg = loadConfig()
    const accounts = cfg.accounts.filter((a) => a.saved).map((a) => ({
      alias: a.alias,
      akConfigured: !!a.ak,
      skConfigured: !!a.sk,
      // 只露出 AK 末 4 位，方便和 RAM 控制台里的密钥对上号；SK 完全不显示。
      akHint: a.ak ? `…${a.ak.slice(-4)}` : '',
      source: a.source,
    }))
    const def = cfg.accounts[0]
    const out = {
      // 顶层这两项描述默认账号，保持旧输出的形状。
      akConfigured: !!def.ak, skConfigured: !!def.sk, source: def.source,
      accounts,
      endpoint: cfg.endpoint, paramLocation: cfg.paramLocation,
      refreshMs: cfg.refreshMs, showOnSessionStart: cfg.showOnSessionStart,
      configFile: configFile(), cacheFile: cacheFileFor(DEFAULT_ALIAS),
    }
    if (flag('json')) { stdout(JSON.stringify(out, null, 2)); return 0 }
    const line = (a) => `  - ${a.alias}  AK ${a.akConfigured ? `${a.akHint}（${SOURCE_LABEL[a.source.ak]}）` : '未配置'}` +
      ` · SK ${a.skConfigured ? `已配置（${SOURCE_LABEL[a.source.sk]}）` : '未配置'}`
    stdout([
      `账号 ${accounts.length} 个（AK 只显示末 4 位）：`,
      ...accounts.map(line),
      `endpoint: ${cfg.endpoint}`,
      `刷新间隔: ${cfg.refreshMs}ms`,
      `会话启动显示: ${cfg.showOnSessionStart}`,
      `配置文件: ${configFile()}`,
    ].join('\n'))
    return 0
  }

  if (cmd === 'test') {
    const cfg = loadConfig()
    const accounts = pickAccounts({ cfg, opt, stderr })
    if (accounts === null) return 2
    if (!accounts.length) { stderr(`未配置凭据：设置 ${AK_ENV}/${SK_ENV} 或运行 configure`); return 2 }
    const results = await Promise.all(accounts.map(async (account) => {
      if (!isConfigured(account)) return { account, missing: true }
      const res = await callBss({
        ak: account.ak, sk: account.sk, action: 'QueryAccountBalance', params: {},
        endpoint: cfg.endpoint, paramLocation: cfg.paramLocation,
        signal: AbortSignal.timeout(10000),
      }, fetchImpl)
      return { account, res }
    }))
    let apiFailed = false
    let credsMissing = false
    for (const { account, missing, res } of results) {
      const prefix = accounts.length > 1 ? `[${account.alias}] ` : ''
      if (missing) { stderr(prefix + noCredentialsMessage(account)); credsMissing = true }
      else if (res.ok) {
        const b = normalizeBalance(res.data)
        stdout(`${prefix}连接正常 · 账户可用 ${b.available} ${b.currency} · 现金 ${b.cash}`)
      } else { stderr(`${prefix}连接失败：${res.code} ${res.message}`); apiFailed = true }
    }
    return apiFailed ? 1 : (credsMissing ? 2 : 0)
  }

  if (cmd === 'overview' || cmd === 'balance' || cmd === 'session-start' || cmd === 'hook') {
    const cfg = loadConfig()
    const isHook = cmd === 'session-start' || cmd === 'hook'
    if (isHook) {
      // 开关优先级：环境变量 > 插件 userConfig（写进本 CLI 配置）> 默认关闭。
      // 插件配置由 ZCode 注入 ZCODE_PLUGIN_ALIYUN_BALANCE_SHOW_ON_SESSION_START。
      const envToggle = process.env.ZCODE_ALIYUN_BALANCE_HOOK
      // ZCode 可能把 userConfig 以 ZCODE_PLUGIN_CONFIG_<KEY> 注入 hook 环境（Windows 上键名会被大写）。
      const pluginToggle = process.env.ZCODE_PLUGIN_ALIYUN_BALANCE_SHOW_ON_SESSION_START
        ?? process.env.ZCODE_PLUGIN_CONFIG_SHOW_ON_SESSION_START
      const enabled = envToggle === '1' || (envToggle !== '0' &&
        (pluginToggle === undefined ? cfg.showOnSessionStart : pluginToggle === 'true' || pluginToggle === '1'))
      if (!enabled) { stdout(JSON.stringify({})); return 0 }
    }
    const accounts = pickAccounts({ cfg, opt, stderr })
    if (accounts === null) return 2
    const report = accounts.length
      ? await overviewAccounts(accounts, { force: flag('refresh'), cfg, fetchImpl })
      : emptyReport()
    if (isHook) {
      stdout(JSON.stringify({ additionalContext: `【阿里云余额】${formatSessionLine(report)}` }))
      return 0
    }
    const single = report.accounts.length === 1 ? report.accounts[0] : null
    if (flag('json')) stdout(JSON.stringify(single || report, null, 2))
    else if (single) stdout(flag('all') ? formatDetail(single) : formatLine(single))
    else stdout(formatReport(report, { detail: flag('all') }))
    return 0
  }

  stderr(`未知命令：${cmd}\n${usage()}`)
  return 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(HERE, 'aliyun-balance.mjs')) {
  run(process.argv.slice(2))
    .then((code) => { if (code) process.exitCode = code })
    .catch((err) => { console.error(String(err && err.stack || err)); process.exitCode = 1 })
}
