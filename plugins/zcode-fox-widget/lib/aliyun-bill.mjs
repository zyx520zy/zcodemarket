// 阿里云百炼真实账单接入（只读）。
//
// 背景：走阿里云百炼网关的 DeepSeek 模型，本机库按 DeepSeek 官网峰谷价折算只是
// 「估算」——网关有自己的分档与 peak 计费口径，同日两者可能相差一倍。本模块复用
// zcode-aliyun-balance 插件已有的只读 AK/SK，查 BSS QueryInstanceBill 拿当日
// 百炼账单，用真实原价消耗覆盖本机估算。
//
// 设计约束：
//   - 凭据只读、现读：从 ~/.zcode/aliyun-balance.config.json 读 AK/SK，绝不复制进
//     挂件配置、不落日志、不回显（对外只给掩码）。
//   - 出站白名单：只发往 business.aliyuncs.com（BSS OpenAPI），HTTPS。
//   - 失败静默：任何异常都返回 ok:false，调用方据此回退本机估算，绝不影响挂件。
//   - 缓存：5 分钟 TTL（账单日粒度数据，日内有折扣更新也够快）。
import fs from 'node:fs'
import path from 'node:path'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { ZCODE_HOME } from './paths.mjs'

const BSS_ENDPOINT = 'business.aliyuncs.com'
const BSS_VERSION = '2017-12-14'
const BILL_CONFIG = path.join(ZCODE_HOME, 'aliyun-balance.config.json')
const TTL_MS = 5 * 60_000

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

function readBillAccounts() {
  try {
    const cfg = JSON.parse(fs.readFileSync(BILL_CONFIG, 'utf8'))
    return cfg && cfg.accounts && typeof cfg.accounts === 'object' ? cfg.accounts : null
  } catch {
    return null
  }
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
  if (!force && cache && now - cache.at < TTL_MS && cache.payload) return cache.payload
  if (!force && cache && now - cache.at < TTL_MS && cache.inFlight) return cache.inFlight

  const inFlight = (async () => {
    const accounts = readBillAccounts()
    if (!accounts) return { ok: false, reason: 'no-bill-config' }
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

  cache = { at: now, inFlight }
  try {
    const payload = await inFlight
    cache = { at: Date.now(), payload }
    if (payload.ok && payload.hasBill) snapshot = payload
    return payload
  } catch (e) {
    cache = { at: now, payload: { ok: false, reason: 'exception: ' + String((e && e.message) || e).slice(0, 120) } }
    return cache.payload
  }
}

// 给诊断/面板用的只读摘要（只回账号名与金额，无密钥外泄）。
export async function aliyunBillStatus() {
  const accounts = readBillAccounts()
  const hasCfg = !!accounts && Object.keys(accounts).some((n) => accounts[n] && accounts[n].ak && accounts[n].sk)
  const bill = await readAliyunBill()
  return {
    ok: true,
    configured: hasCfg,
    account: BILL_ACCOUNT || (bill.ok && bill.hasBill ? bill.account : null),
    bill: bill.ok ? bill : { ok: false, reason: bill.reason },
  }
}
