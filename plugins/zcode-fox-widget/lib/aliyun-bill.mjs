// 阿里云百炼真实账单接入（只读）。
//
// 背景：走阿里云百炼网关的 DeepSeek 模型，本机库按 DeepSeek 官网峰谷价折算只是
// 「估算」——网关有自己的分档与 peak 计费口径，同日两者可能相差一倍。本模块复用
// zcode-aliyun-balance 插件已有的只读 AK/SK，查 BSS QueryInstanceBill 拿当日
// 百炼账单，用真实原价消耗覆盖本机估算。
//
// 设计约束：
//   - 凭据只读、现读：账号 AK/SK 全部来自 zcode-aliyun-balance 插件的共享配置
//     aliyun-balance.config.json（插件是唯一写入方），挂件只读、绝不复制进挂件
//     配置、不落日志、不回显（对外只给掩码）。
//   - 多候选路径 + mtime 取新：插件进程与挂件进程的 ZCODE_HOME 可能解析不同
//    （挂件由 ZCode 会话拉起、badge 守护由 WMI 拉起），所以按「显式覆盖 >
//     本进程 ZCODE_HOME > 用户主目录 ~/.zcode」探一遍，mtime 最新的那份即当作
//     插件当前写入的文件——插件以后新增账号，挂件下次读取自动可见，无需改动本文件。
//   - 出站白名单：只发往 business.aliyuncs.com（BSS OpenAPI），HTTPS。
//   - 失败静默：任何异常都返回 ok:false，调用方据此回退本机估算，绝不影响挂件。
//   - 缓存：5 分钟 TTL（账单日粒度数据，日内有折扣更新也够快）；凭据文件 mtime
//     变化（插件加了账号）会绕过 TTL 立即重查。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { ZCODE_HOME } from './paths.mjs'

const BSS_ENDPOINT = 'business.aliyuncs.com'
const BSS_VERSION = '2017-12-14'
const BILL_CONFIG_NAME = 'aliyun-balance.config.json'
const TTL_MS = 5 * 60_000

// 候选路径（去重）。插件的 stateDir() 是 ZCODE_HOME || ~/.zcode，这里覆盖
// 同一套可能性：本进程 ZCODE_HOME、以及用户主目录下的 .zcode。
// WHALE_BILL_CONFIG 显式指向具体文件时**只用它**（调试、隔离测试多 profile 用）。
export function billConfigCandidates(env = process.env) {
  const explicit = String(env.WHALE_BILL_CONFIG || '').trim()
  if (explicit) return [explicit]
  const files = [path.join(ZCODE_HOME, BILL_CONFIG_NAME), path.join(os.homedir(), '.zcode', BILL_CONFIG_NAME)]
  return [...new Set(files)]
}

// 参与报账的账号名可用环境变量 WHALE_BILL_ACCOUNT 指定。未指定时不写死任何账号
// 名：遍历配置里的所有账号，查哪一个当天有百炼消费就用哪一个（见 pickBillAccount）。
const BILL_ACCOUNT = String(process.env.WHALE_BILL_ACCOUNT || '').trim()
// 只统计百炼推理这几类按量条目（InstanceID 形如 ...;<model>;<tokenType>_<peak|>;0）
const BILL_PRODUCT_CODE = 'sfm'

const enc = (s) =>
  encodeURIComponent(String(s))
    .replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%7E/g, '~')
const sha256hex = (s) => createHash('sha256').update(s).digest('hex')
const hmac256hex = (key, s) => createHmac('sha256', key).update(s).digest('hex')
const isoUtc = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

function formEncode(params) {
  return Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k])}`)
    .join('&')
}

// BSS v3 签名（ACS3-HMAC-SHA256），移植自 zcode-aliyun-balance 的 bss-client.mjs。
// CanonicalHeaders 每行 name:value\n，末行也带 \n，不可额外追加空行。
function buildSignedRequest(ak, sk, action, params, atMs) {
  const queryString = formEncode(params)
  const headers = {
    host: BSS_ENDPOINT,
    'x-acs-action': action,
    'x-acs-version': BSS_VERSION,
    'x-acs-date': isoUtc(atMs),
    'x-acs-signature-nonce': randomBytes(16).toString('hex'),
    'x-acs-content-sha256': sha256hex(''),
  }
  const signedHeaders = Object.keys(headers).sort().join(';')
  const canonicalHeaders = Object.keys(headers)
    .sort()
    .map((n) => `${n}:${String(headers[n]).trim()}\n`)
    .join('')
  const canonicalRequest = ['POST', '/', queryString, canonicalHeaders, signedHeaders, headers['x-acs-content-sha256']].join('\n')
  const stringToSign = `ACS3-HMAC-SHA256\n${sha256hex(canonicalRequest)}`
  const signature = hmac256hex(sk, stringToSign)
  return {
    url: `https://${BSS_ENDPOINT}/?${queryString}`,
    headers: {
      ...headers,
      authorization: `ACS3-HMAC-SHA256 Credential=${ak},SignedHeaders=${signedHeaders},Signature=${signature}`,
    },
  }
}

// 从给定路径列表读账号配置。多份都存在时按 mtime 取最新那份（插件是唯一
// 写入方，最新的就是它当前在用的）；同名账号以更新文件里的凭据为准，新账号
// 由并集进入。返回 { accounts: {...}, mtimeMs, file } 或 null。
export function readBillAccountsFrom(files) {
  const found = []
  for (const file of files) {
    let cfg = null
    try {
      cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      continue
    }
    const accts = cfg && cfg.accounts && typeof cfg.accounts === 'object' ? cfg.accounts : null
    if (!accts || !Object.keys(accts).length) continue
    let mtimeMs = 0
    try {
      mtimeMs = fs.statSync(file).mtimeMs
    } catch {
      /* 拿不到 mtime 也接着用 */
    }
    found.push({ file, mtimeMs, accounts: accts })
  }
  if (!found.length) return null
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const accounts = {}
  for (const f of found) {
    // 新文件先占位（sort 后索引小 = 新）：旧文件同名账号不再覆盖
    for (const [name, a] of Object.entries(f.accounts)) {
      if (!(name in accounts)) accounts[name] = a
    }
  }
  return { accounts, mtimeMs: found[0].mtimeMs, file: found[0].file }
}

// 插件共享配置候选路径（去重）；显式 WHALE_BILL_CONFIG 优先。
export function readBillAccounts() {
  return readBillAccountsFrom(billConfigCandidates())
}

function todayStrings(atMs) {
  // 系统时区即北京时间；账单日期按北京时间自然日。
  const d = new Date(atMs)
  const p = (n) => String(n).padStart(2, '0')
  return {
    month: `${d.getFullYear()}-${p(d.getMonth() + 1)}`,
    date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
  }
}

async function fetchBill(ak, sk, billingCycle, billingDate) {
  const params = {
    BillingCycle: billingCycle,
    BillingDate: billingDate,
    Granularity: 'DAILY',
    PageNum: 1,
    MaxResults: 300,
  }
  const req = buildSignedRequest(ak, sk, 'QueryInstanceBill', params, Date.now())
  const headers = { ...req.headers }
  delete headers.host
  let res
  try {
    res = await fetch(req.url, { method: 'POST', headers })
  } catch (e) {
    return { ok: false, reason: 'network: ' + String((e && e.message) || e).slice(0, 120) }
  }
  let json = null
  try {
    json = await res.json()
  } catch {
    /* 非 JSON */
  }
  if (!res.ok || (json && json.Success === false)) {
    return { ok: false, reason: (json && json.Code) || `HTTP ${res.status}` }
  }
  return { ok: true, data: json }
}

// 把账单条目归集为「今日原价消耗 / 券抵 / 实付」。只认百炼推理按量行。
function summarizeBill(data) {
  const itemsRaw = ((((data || {}).Data || {}).Items) || {}).Item || []
  const items = Array.isArray(itemsRaw) ? itemsRaw : [itemsRaw]
  let gross = 0
  let coupons = 0
  let payable = 0
  let count = 0
  const models = {}
  for (const it of items) {
    if (String(it.ProductCode || '') !== BILL_PRODUCT_CODE) continue
    const instanceId = String(it.InstanceID || '')
    const parts = instanceId.split(';')
    const model = parts[2] || ''
    const tokenType = parts[3] || ''
    const g = Number(it.PretaxGrossAmount) || 0
    const c = Number(it.DeductedByCoupons) || 0
    const p = Number(it.PretaxAmount) || 0
    gross += g
    coupons += c
    payable += p
    count += 1
    if (model) {
      if (!models[model]) models[model] = { gross: 0, coupons: 0, payable: 0, peakTokens: 0 }
      models[model].gross += g
      models[model].coupons += c
      models[model].payable += p
      if (/peak/.test(tokenType)) models[model].peakTokens += 1
    }
  }
  return {
    gross: Math.round(gross * 1e6) / 1e6,
    coupons: Math.round(coupons * 1e6) / 1e6,
    payable: Math.round(payable * 1e6) / 1e6,
    count,
    models,
  }
}

let cache = null
// 同步可读的最新账单快照。usage-records / balance 的同步取数链读它（它们无法
// await 异步查询）；由 async 的 readAliyunBill() 成功时写入，失败的旧快照保留。
let snapshot = null

// 同步取最近一次成功的当日账单快照；日期不符（跨天）或不存在时返回 null。
// 只给金额，不含任何凭据。
export function getBillSnapshot() {
  if (!snapshot || !snapshot.ok || !snapshot.hasBill) return null
  const { date } = todayStrings(Date.now())
  if (snapshot.date !== date) return null
  return snapshot
}

// 主入口：返回当日百炼真实账单。任何失败都 ok:false，由调用方回退估算。
export async function readAliyunBill(force = false) {
  const now = Date.now()
  const cfg = readBillAccounts()
  // 凭据文件 mtime 变了（余额插件新增/删改账号）→ 忽略 TTL 立即重查，保证跟插件同步。
  const cfgKey = cfg ? `${cfg.file}:${cfg.mtimeMs}` : 'none'
  const cfgChanged = cache && cache.cfgKey !== undefined && cache.cfgKey !== cfgKey
  if (!force && !cfgChanged && cache && now - cache.at < TTL_MS && cache.payload) return cache.payload
  if (!force && !cfgChanged && cache && now - cache.at < TTL_MS && cache.inFlight) return cache.inFlight

  const inFlight = (async () => {
    if (!cfg) return { ok: false, reason: 'no-bill-config' }
    const accounts = cfg.accounts
    const { month, date } = todayStrings(now)

    // 未指定账号：遍历所有账号，取当天有百炼账单且金额最大的那个（消费账号会变，
    // 不写死）。账号名只用于内部匹配与状态回显，不进日志、不作为身份断言。
    const candidates = BILL_ACCOUNT
      ? [BILL_ACCOUNT].filter((n) => accounts[n] && accounts[n].ak && accounts[n].sk)
      : Object.keys(accounts).filter((n) => accounts[n] && accounts[n].ak && accounts[n].sk)
    if (!candidates.length) return { ok: false, reason: 'no-bill-account' }

    let best = null
    let lastReason = 'no-bill-data'
    for (const name of candidates) {
      const acct = accounts[name]
      const r = await fetchBill(acct.ak, acct.sk, month, date)
      if (!r.ok) {
        lastReason = r.reason
        continue
      }
      const sum = summarizeBill(r.data)
      if (!sum.count) continue
      if (!best || sum.gross > best.sum.gross) best = { name, sum }
    }
    if (!best) {
      // 明确指定了账号但该账号无账单：如实返回「当天无账单」，让调用方回退估算。
      return { ok: true, hasBill: false, date, amount: 0, coupons: 0, payable: 0, models: {}, reason: lastReason }
    }
    return {
      ok: true,
      hasBill: true,
      date,
      account: best.name,
      amount: best.sum.gross, // 报账口径：真实原价消耗（优惠券抵扣另记，不减掉）
      coupons: best.sum.coupons,
      payable: best.sum.payable,
      count: best.sum.count,
      models: best.sum.models,
      source: 'aliyun-bss',
    }
  })()

  cache = { at: now, inFlight, cfgKey }
  try {
    const payload = await inFlight
    cache = { at: Date.now(), payload, cfgKey }
    if (payload.ok && payload.hasBill) snapshot = payload
    return payload
  } catch (e) {
    cache = { at: now, payload: { ok: false, reason: 'exception: ' + String((e && e.message) || e).slice(0, 120) }, cfgKey }
    return cache.payload
  }
}

// ---------- 账户余额（QueryAccountBalance） ----------
//
// DeepSeek 官网余额与阿里云百炼计费是两个口径：本机没配 DeepSeek key（NO_KEY）
// 时，气泡的「余额」视图应回退到真正在计费的阿里云账户余额，而不是永远报错。
// 凭据仍复用 zcode-aliyun-balance 的共享只读 AK/SK：只读、不落日志、不回显。

// 从 QueryAccountBalance 响应取可用余额。Data 缺失或 AvailableAmount 缺失
// 返回 null（与「余额真的为 0」区分）。
export function parseAccountBalance(json) {
  const d = json && (json.Data || json.data)
  if (!d || d.AvailableAmount === undefined || d.AvailableAmount === null) return null
  const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return {
    available: num(d.AvailableAmount) ?? 0,
    cash: num(d.AvailableCashAmount) ?? 0,
    credit: num(d.CreditAmount) ?? 0,
    currency: String(d.Currency || 'CNY'),
  }
}

// 读哪个账号的余额：显式指定 > 今天有账单的那个（与报账口径同账号）> 唯一可用
// 账号 > null（多个账号又没账单时不知道读谁，绝不瞎显示）。
export function pickBalanceAccount(accounts, explicit, billAccount) {
  if (explicit && accounts[explicit] && accounts[explicit].ak && accounts[explicit].sk) return explicit
  if (billAccount && accounts[billAccount] && accounts[billAccount].ak && accounts[billAccount].sk) return billAccount
  const usable = Object.keys(accounts).filter((n) => accounts[n] && accounts[n].ak && accounts[n].sk)
  return usable.length === 1 ? usable[0] : null
}

/** 所有能读出余额的账号名（显式/账单账号优先，否则全部可用账号）。 */
export function usableBalanceAccounts(accounts, explicit, billAccount) {
  const one = pickBalanceAccount(accounts, explicit, billAccount)
  if (one) return [one]
  return Object.keys(accounts || {}).filter((n) => accounts[n] && accounts[n].ak && accounts[n].sk)
}

// 多账号合计（纯函数，供自检）：可用余额按分相加，返回 null 表示一个都没读到。
// 与 zcode-aliyun-balance 插件的「合计」同口径——本机四账号余额各自独立，
// 但都可用于百炼调用；只报其中某一个会低估，干脆按总计显示。
export function sumSpendableBalances(parts) {
  const ok = (parts || []).filter((p) => p && p.ok && Number.isFinite(Number(p.available)))
  if (!ok.length) return null
  let cents = 0
  let cash = 0
  let credit = 0
  let coupons = 0
  for (const p of ok) {
    cents += Math.round(Number(p.available) * 100)
    cash += Number(p.cash) || 0
    credit += Number(p.credit) || 0
    coupons += Number(p.coupons) || 0
  }
  return {
    ok: true,
    available: cents / 100,
    cash: Math.round(cash * 100) / 100,
    credit: Math.round(credit * 100) / 100,
    coupons: Math.round(coupons * 100) / 100,
    currency: ok[0].currency || 'CNY',
    accounts: ok.map((p) => p.account).filter(Boolean),
    failed: (parts || []).length - ok.length,
  }
}

async function fetchBssAction(ak, sk, action, params, fetchImpl = fetch) {
  const req = buildSignedRequest(ak, sk, action, params, Date.now())
  const headers = { ...req.headers }
  delete headers.host
  let res
  try {
    res = await fetchImpl(req.url, { method: 'POST', headers })
  } catch (e) {
    return { ok: false, reason: 'network: ' + String((e && e.message) || e).slice(0, 120) }
  }
  let json = null
  try {
    json = await res.json()
  } catch {
    /* 非 JSON */
  }
  if (!res.ok || (json && json.Success === false)) {
    return { ok: false, reason: (json && json.Code) || `HTTP ${res.status}` }
  }
  return { ok: true, data: json }
}

// 可用代金券合计（分整数累加，避免浮点误差）。与余额插件 normalizeCoupons
// 同口径：只累加 Status 为 available/availabletouse 的券。结构与插件一致：
// 券数组可能在 Data / Data.CashCoupon / Data.CashCoupon.CashCoupon / CashCouponList。
const AVAILABLE_COUPON_STATUS = new Set(['available', 'availabletouse'])
export function sumAvailableCoupons(json) {
  const d = (json && (json.Data || json.data)) || {}
  const candidates = [d, d.CashCoupon, d.CashCoupon && d.CashCoupon.CashCoupon, d.CashCouponList]
  let items = []
  for (const c of candidates) if (Array.isArray(c)) { items = c; break }
  let cents = 0
  for (const it of items) {
    const st = String((it && it.Status) || '').trim().toLowerCase()
    if (!AVAILABLE_COUPON_STATUS.has(st)) continue
    const n = Number(it.Balance)
    if (Number.isFinite(n)) cents += Math.round(n * 100)
  }
  return cents / 100
}

// 取账号的「可支配余额」：现金余额（QueryAccountBalance）+ 可用代金券
// （QueryCashCoupons）。本机四账号现金都为 0、余额全在券里，只取现金会显示 0。
// 券查询失败不致命——仍返回现金余额，只是 available 不含券。
async function fetchSpendableBalance(ak, sk, fetchImpl = fetch) {
  const [balRes, couponRes] = await Promise.all([
    fetchBssAction(ak, sk, 'QueryAccountBalance', {}, fetchImpl),
    fetchBssAction(ak, sk, 'QueryCashCoupons', {}, fetchImpl),
  ])
  if (!balRes.ok) return { ok: false, reason: balRes.reason }
  const b = parseAccountBalance(balRes.data)
  if (!b) return { ok: false, reason: 'balance-shape' }
  const coupons = couponRes.ok ? sumAvailableCoupons(couponRes.data) : 0
  const cents = Math.round((b.available + coupons) * 100)
  return {
    ok: true,
    available: cents / 100,
    cash: b.cash,
    credit: b.credit,
    coupons,
    currency: b.currency,
  }
}

let balCache = null
// 主入口：读阿里云账户余额。与账单同一套缓存/TTL/凭据变更感知。读不到
// （无凭据/无账单/网络失败）一律 ok:false，由调用方回退，绝不影响挂件。
export async function readAliyunBalance(force = false) {
  const now = Date.now()
  const cfg = readBillAccounts()
  const cfgKey = cfg ? `${cfg.file}:${cfg.mtimeMs}` : 'none'
  const cfgChanged = balCache && balCache.cfgKey !== undefined && balCache.cfgKey !== cfgKey
  if (!force && !cfgChanged && balCache && now - balCache.at < TTL_MS && balCache.payload) return balCache.payload
  if (!force && !cfgChanged && balCache && now - balCache.at < TTL_MS && balCache.inFlight) return balCache.inFlight

  const inFlight = (async () => {
    if (!cfg) return { ok: false, reason: 'no-bill-config' }
    const accounts = cfg.accounts
    // 账单快照决定「报账账号」；读余额跟着它走，避免账号张冠李戴。
    const bill = getBillSnapshot() || (await readAliyunBill())
    const billAccount = bill && bill.ok && bill.hasBill ? bill.account : null
    const names = usableBalanceAccounts(accounts, BILL_ACCOUNT, billAccount)
    if (!names.length) return { ok: false, reason: 'no-balance-account' }
    const parts = await Promise.all(names.map(async (name) => {
      const acct = accounts[name]
      try {
        const r = await fetchSpendableBalance(acct.ak, acct.sk)
        return { ...r, account: name }
      } catch (e) {
        return { ok: false, reason: String((e && e.message) || e).slice(0, 120), account: name }
      }
    }))
    // 多账号（账单未产生时无法判定报账账号）：按「合计」口径求和；单账号原样返回。
    const summed = sumSpendableBalances(parts)
    if (!summed) return { ok: false, reason: parts[0] ? parts[0].reason : 'no-balance-account' }
    return {
      ok: true,
      account: names.length === 1 ? names[0] : `合计(${summed.accounts.length}账号)`,
      available: summed.available,
      cash: summed.cash,
      credit: summed.credit,
      coupons: summed.coupons,
      currency: summed.currency,
      accounts: summed.accounts,
      source: 'aliyun-bss',
      updatedAt: new Date().toISOString(),
    }
  })()

  balCache = { at: now, inFlight, cfgKey }
  try {
    const payload = await inFlight
    balCache = { at: Date.now(), payload, cfgKey }
    return payload
  } catch (e) {
    balCache = { at: now, payload: { ok: false, reason: 'exception: ' + String((e && e.message) || e).slice(0, 120) }, cfgKey }
    return balCache.payload
  }
}

// 给诊断/面板用的只读摘要（只回账号名与金额，无密钥外泄）。
export async function aliyunBillStatus() {
  const cfg = readBillAccounts()
  const accounts = cfg ? cfg.accounts : {}
  const hasCfg = Object.keys(accounts).some((n) => accounts[n] && accounts[n].ak && accounts[n].sk)
  const bill = await readAliyunBill()
  return {
    ok: true,
    configured: hasCfg,
    account: BILL_ACCOUNT || (bill.ok && bill.hasBill ? bill.account : null),
    bill: bill.ok ? bill : { ok: false, reason: bill.reason },
  }
}
