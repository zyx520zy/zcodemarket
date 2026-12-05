// 阿里云 BSS 响应 → overview 契约（移植自 dsh-aliyun-balance）
// 约定：
// - 金额一律为字符串且保留两位小数；字段缺失/非法一律按 '0.00'（可空字段按 null）。
// - 金额求和以「分」为整数累加，避免浮点误差。
// - 不抛异常：任何异常输入都退化为 0 / 空数组。

function money(v) {
  const n = Number(v)
  return (Number.isFinite(n) ? n : 0).toFixed(2)
}

function moneyOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(2) : null
}

export function cents(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}

export function centsToMoney(c) {
  const sign = c < 0 ? '-' : ''
  const abs = Math.abs(Math.round(c))
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

function moneySum(values) {
  let c = 0
  for (const v of values) c += cents(v)
  return centsToMoney(c)
}

function asArray(v) {
  return Array.isArray(v) ? v : []
}

function expiryTs(it) {
  const t = Date.parse(it && it.expiryTime ? it.expiryTime : '')
  return Number.isFinite(t) ? t : Infinity
}

const AVAILABLE_STATUS = new Set(['available', 'availabletouse'])
function isAvailableStatus(status) {
  return AVAILABLE_STATUS.has(String(status || '').trim().toLowerCase())
}

/** QueryAccountBalance → balance：available/cash/credit/currency 等 */
export function normalizeBalance(res) {
  const d = (res && (res.Data || res.data)) || {}
  return {
    available: money(d.AvailableAmount),
    cash: money(d.AvailableCashAmount),
    credit: money(d.CreditAmount),
    mybankCredit: moneyOrNull(d.MybankCreditAmount ?? d.MyBankCreditAmount ?? d.MybankCredit),
    quotaLimit: moneyOrNull(d.QuotaLimit ?? d.AvailableQuotaLimit),
    currency: d.Currency || 'CNY',
  }
}

function couponList(res) {
  if (!res || typeof res !== 'object') return []
  const d = res.Data || res.data
  const candidates = [
    d,
    d && d.CashCoupon,
    res.CashCoupon,
    d && d.CashCoupon && d.CashCoupon.CashCoupon,
    d && d.CashCouponList,
    d && d.CashCoupons,
  ]
  for (const c of candidates) if (Array.isArray(c)) return c
  return []
}

/** QueryCashCoupons → coupons：可用券在前，之后按失效时间升序；availableBalance 只累加 Available 券 */
export function normalizeCoupons(res) {
  const items = couponList(res).map((c) => {
    const src = c || {}
    return {
      id: src.CashCouponId === undefined || src.CashCouponId === null ? '' : String(src.CashCouponId),
      no: src.CashCouponNo || '',
      nominalValue: money(src.NominalValue),
      balance: money(src.Balance),
      status: src.Status || '',
      effectiveTime: src.EffectiveTime || null,
      expiryTime: src.ExpiryTime || null,
      grantedTime: src.GrantedTime || null,
      applicableProducts: src.ApplicableProducts || '通用',
      applicableScenarios: src.ApplicableScenarios || '',
      description: src.Description || '',
    }
  })

  items.sort((a, b) => {
    const r = (isAvailableStatus(a.status) ? 0 : 1) - (isAvailableStatus(b.status) ? 0 : 1)
    if (r !== 0) return r
    const e = expiryTs(a) - expiryTs(b)
    if (e !== 0) return e
    return String(a.no).localeCompare(String(b.no))
  })

  return {
    availableBalance: moneySum(items.filter((it) => isAvailableStatus(it.status)).map((it) => it.balance)),
    items,
  }
}

/** 一个账号的可用合计（分）：代金券可用余额 + 账户可用余额；任一侧没有数据返回 null。 */
export function spendableCents(o) {
  if (!o || !o.coupons || !o.balance) return null
  return cents(o.coupons.availableBalance) + cents(o.balance.available)
}

/** 组装 overview 契约；errors: [{scope,code,message}] */
export function buildOverview(p = {}) {
  const src = p && typeof p === 'object' ? p : {}
  const {
    balance = null, coupons = null, errors = [], dataAsOf = {},
    stale = false, currency, ok,
  } = src
  const nowIn = src.nowMs === undefined || src.nowMs === null ? src.generatedAt : src.nowMs
  const errs = asArray(errors).map((e) => ({
    scope: (e && e.scope) || 'unknown',
    code: (e && e.code) || '',
    message: (e && e.message) || '',
  }))
  const generatedAt = Number.isFinite(Number(nowIn)) ? Number(nowIn) : Date.now()
  const asOf = dataAsOf && typeof dataAsOf === 'object' ? dataAsOf : {}
  const pick = (v) => (v === undefined ? null : v)
  return {
    ok: ok === undefined ? errs.length === 0 : !!ok,
    stale: !!stale,
    currency: currency || (balance && balance.currency) || 'CNY',
    generatedAt,
    dataAsOf: { balance: pick(asOf.balance), coupons: pick(asOf.coupons) },
    balance,
    coupons,
    errors: errs,
  }
}
