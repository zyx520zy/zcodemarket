// 余额结果的排版：单账号一行 / 明细，多账号逐行加合计，会话启动注入的一行（纯函数，无 IO）
import { centsToMoney, spendableCents } from './normalize.mjs'

const symbol = (currency) => {
  const cur = currency || 'CNY'
  return cur === 'CNY' ? '¥' : cur + ' '
}

const whenLabel = (ms) => (Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '')

const failure = (o) => {
  const err = (o.errors || [])[0]
  return `不可用：${err ? err.message : '无数据'}（${err ? err.code : 'NoData'}）`
}

/** 人类可读的一行：可用合计 = 券余额 + 账户可用余额。 */
export function formatLine(o) {
  const sym = symbol(o.currency)
  const coupon = o.coupons ? o.coupons.availableBalance : '—'
  const cash = o.balance ? o.balance.available : '—'
  const c = spendableCents(o)
  const suffix = [o.stale ? '缓存' : '', whenLabel(o.generatedAt)].filter(Boolean).join(' · ')
  if (c !== null) {
    return `阿里云可用合计 ${sym}${centsToMoney(c)}（代金券 ${sym}${coupon} + 账户可用 ${sym}${cash}）` +
      (suffix ? ' · ' + suffix : '')
  }
  const err = (o.errors || [])[0]
  return `阿里云余额不可用：${err ? err.message : '无数据'}（${err ? err.code : 'NoData'}）` +
    (suffix ? ' · ' + suffix : '')
}

export function formatDetail(o) {
  const lines = [formatLine(o)]
  if (o.balance) {
    lines.push(`账户：可用 ${o.balance.available} · 现金 ${o.balance.cash} · 信用额度 ${o.balance.credit}` +
      (o.balance.mybankCredit !== null ? ` · 网商银行 ${o.balance.mybankCredit}` : '') +
      (o.balance.quotaLimit !== null ? ` · 总额度 ${o.balance.quotaLimit}` : ''))
  }
  if (o.coupons) {
    lines.push(`代金券：可用余额 ${o.coupons.availableBalance} · 共 ${o.coupons.items.length} 张`)
    for (const it of o.coupons.items.slice(0, 20)) {
      lines.push(`  - ${it.id || it.no || '(无编号)'} · 面额 ${it.nominalValue} · 余额 ${it.balance} · ${it.status || '状态未知'}` +
        (it.expiryTime ? ` · 到期 ${it.expiryTime}` : '') +
        (it.description ? ` · ${it.description}` : ''))
    }
    if (o.coupons.items.length > 20) lines.push(`  … 其余 ${o.coupons.items.length - 20} 张省略`)
  }
  for (const e of o.errors || []) lines.push(`错误[${e.scope}] ${e.code}: ${e.message}`)
  return lines.join('\n')
}

/** 一个账号的可用合计金额字符串；任一侧没有数据返回 null。 */
const accountTotal = (r) => {
  const c = spendableCents(r)
  return c === null ? null : centsToMoney(c)
}

/** 多账号里单个账号那一行：可用合计，或失败原因。 */
function accountSummary(r) {
  const total = accountTotal(r)
  if (total === null) return failure(r)
  const sym = symbol(r.currency)
  return `可用合计 ${sym}${total}（代金券 ${sym}${r.coupons.availableBalance} + 账户可用 ${sym}${r.balance.available}）`
}

function totalLine(report) {
  if (report.total !== null) {
    return `合计 ${symbol(report.currency)}${report.total}` +
      (report.missing.length ? `（不含 ${report.missing.length} 个未查询成功的账号）` : '')
  }
  if (report.accounts.some((r) => accountTotal(r) !== null)) return '合计：各账号币种不一致，不汇总'
  return '合计：没有查询成功的账号'
}

/**
 * 跨账号汇总：各账号可用合计相加。
 * 币种不一致不汇总（currency 为 null 且 total 为 null）；查询失败的账号不计入，别名列在 missing 里。
 */
export function buildReport(rows) {
  const list = Array.isArray(rows) ? rows : []
  const done = list.filter((r) => spendableCents(r) !== null)
  const currencies = [...new Set(done.map((r) => r.currency || 'CNY'))]
  const currency = currencies.length === 1 ? currencies[0] : null
  let total = null
  if (currency) total = centsToMoney(done.reduce((sum, r) => sum + spendableCents(r), 0))
  return {
    accounts: list,
    currency,
    total,
    missing: list.filter((r) => spendableCents(r) === null).map((r) => r.alias),
    stale: list.some((r) => r.stale),
    generatedAt: list.reduce((latest, r) => Math.max(latest, Number(r.generatedAt) || 0), 0),
  }
}

/** 多账号文本：每个账号一行（detail 时每个账号一段明细），最后是合计。 */
export function formatReport(report, { detail = false } = {}) {
  const lines = [`阿里云余额 · ${report.accounts.length} 个账号`]
  for (const r of report.accounts) {
    if (detail) lines.push(`【${r.alias}】`, formatDetail(r))
    else lines.push(`- ${r.alias}：${accountSummary(r)}${r.stale ? ' · 缓存' : ''}`)
  }
  lines.push(totalLine(report))
  return lines.join('\n')
}

/** 会话启动注入的一行（不带【阿里云余额】前缀）：单账号沿用 formatLine，多账号是合计加每个账号的可用合计。 */
export function formatSessionLine(report) {
  if (report.accounts.length === 1) return formatLine(report.accounts[0])
  const parts = report.accounts.map((r) => {
    const total = accountTotal(r)
    return `${r.alias} ${total === null ? '不可用' : symbol(r.currency) + total}`
  })
  const suffix = [report.stale ? '缓存' : '', whenLabel(report.generatedAt)].filter(Boolean).join(' · ')
  return `${totalLine(report)}（${parts.join(' · ')}）` + (suffix ? ' · ' + suffix : '')
}
