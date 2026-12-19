// 内置回归测试：签名黄金用例、归一化、多账号（纯函数 + 隔离目录下的端到端 CLI）。零依赖，不联网。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { buildSignedRequest, callBss } from './bss-client.mjs'
import { normalizeBalance, normalizeCoupons, spendableCents } from './normalize.mjs'
import { DEFAULT_ALIAS, parseAccounts, selectAccounts, validAlias } from './accounts.mjs'
import { buildReport, formatReport, formatSessionLine } from './report.mjs'
import { pickChatTargets, toBadgePayload } from './badge.mjs'
import { quickAddAccount, translateError } from './aliyun-balance.mjs'

const CR_HASH = {
  QueryCashCoupons: '05697a12923d5070b61e2145f59509bc01693d7eed967f51f3e10809bbf3d846',
  QueryAccountBalance: '1b12f48fe6dbe3a7b4ad2fafa881c34d53438812a506ce0dc0cb9327257fdca1',
}
const NONCE = {
  QueryCashCoupons: '5f43cbdada74105f329391f0de02e0d0',
  QueryAccountBalance: 'ed5b9e1d797dda0041263873b5accbc7',
}
const AT = Date.parse('2026-10-02T18:43:14Z')

/** 一条查询成功的账号结果，金额单位为元。 */
const row = (alias, coupon, cash, extra = {}) => ({
  alias, ok: true, stale: false, currency: 'CNY', generatedAt: AT, dataAsOf: { balance: AT, coupons: AT },
  balance: { available: cash.toFixed(2), cash: cash.toFixed(2), credit: '0.00', mybankCredit: null, quotaLimit: null, currency: 'CNY' },
  coupons: { availableBalance: coupon.toFixed(2), items: [] },
  errors: [], ...extra,
})
/** 一条查询失败的账号结果。 */
const failed = (alias, code = 'Forbidden', message = 'no permission') => ({
  alias, ok: false, stale: false, currency: 'CNY', generatedAt: AT, dataAsOf: {}, balance: null, coupons: null,
  errors: [{ scope: 'balance', code, message }],
})

function unitTests(check) {
  for (const action of Object.keys(CR_HASH)) {
    const r = buildSignedRequest({
      ak: 'test-ak', sk: 'test-sk', action, params: {},
      atMs: AT, nonce: NONCE[action],
    })
    const got = createHash('sha256').update(r.canonicalRequest).digest('hex')
    check(`${action} CanonicalRequest sha256`, got === CR_HASH[action])
    check(`${action} authorization header`, /^ACS3-HMAC-SHA256 Credential=test-ak,SignedHeaders=.*,Signature=[0-9a-f]{64}$/.test(r.headers.authorization))
  }

  const b = normalizeBalance({ Data: { AvailableAmount: '12.3', AvailableCashAmount: '1.2', CreditAmount: '-3', Currency: 'USD' } })
  check('balance available', b.available === '12.30')
  check('balance cash', b.cash === '1.20')
  check('balance credit negative', b.credit === '-3.00')
  check('balance currency', b.currency === 'USD')

  const c = normalizeCoupons({ Data: { CashCoupon: [
    { CashCouponId: 1, Balance: '0.1', Status: 'Available', ExpiryTime: '2026-12-31T00:00:00Z' },
    { CashCouponId: 2, Balance: '0.2', Status: 'Available', ExpiryTime: '2026-11-30T00:00:00Z' },
    { CashCouponId: 3, Balance: '9', Status: 'Expired' },
  ] } })
  check('coupon availableBalance', c.availableBalance === '0.30')
  check('coupon sort by expiry', c.items[0].id === '2' && c.items[1].id === '1')
  check('coupon exclude expired', c.items[2].status === 'Expired')

  check('alias: letters, digits, 中文 and _ . - are accepted', ['team', '公司', 'a-b.c_d', 'A'].every(validAlias))
  check('alias: empty, padded, path-like, leading punctuation, too long are rejected',
    ['', ' a', 'a/b', 'a\\b', 'a b', '.a', '-a', 'x'.repeat(33), undefined].every((a) => !validAlias(a)))

  let accounts = parseAccounts({ fileAk: 'ak0', fileSk: 'sk0' })
  check('accounts: a legacy config is the default account',
    accounts.length === 1 && accounts[0].alias === DEFAULT_ALIAS && accounts[0].saved && accounts[0].ak === 'ak0')
  accounts = parseAccounts({
    fileAk: 'ak0', fileSk: 'sk0', envAk: 'envak',
    named: { 公司: { ak: 'ak1', sk: 'sk1' }, half: { ak: 'ak2' }, default: { ak: 'shadow', sk: 'shadow' } },
  })
  check('accounts: named accounts follow the default in file order', accounts.map((a) => a.alias).join(',') === 'default,公司,half')
  check('accounts: env vars override the default account only', accounts[0].ak === 'envak' && accounts[0].sk === 'sk0' && accounts[1].ak === 'ak1')
  check('accounts: a hand-written "default" entry never shadows the top-level keys', accounts.length === 3 && accounts[0].sk === 'sk0')
  check('accounts: an incomplete named account is saved but not configured', accounts[2].saved && !(accounts[2].ak && accounts[2].sk))

  check('select: no alias selects every saved account', selectAccounts(accounts).length === 3)
  check('select: an alias picks that one account', selectAccounts(accounts, '公司').map((a) => a.alias).join() === '公司')
  check('select: an unknown alias gives null', selectAccounts(accounts, 'nope') === null)
  const namedOnly = parseAccounts({ named: { team: { ak: 'a', sk: 'b' } } })
  check('select: an unsaved default account is skipped when only named accounts exist',
    selectAccounts(namedOnly).map((a) => a.alias).join() === 'team' && selectAccounts(namedOnly, 'default') === null)

  check('spendable: coupon + cash in cents', spendableCents(row('a', 0.1, 0.2)) === 30)
  check('spendable: null when either side is missing', spendableCents(failed('a')) === null && spendableCents(null) === null)

  let report = buildReport([row('a', 0.1, 1), row('b', 2, 0.25), failed('c')])
  check('report: the total sums every successful account', report.total === '3.35' && report.currency === 'CNY')
  check('report: failed accounts are listed instead of added', report.missing.join() === 'c')
  const usd = { currency: 'USD', balance: { ...row('b', 0, 0).balance, currency: 'USD' } }
  report = buildReport([row('a', 1, 0), row('b', 1, 0, usd)])
  check('report: mixed currencies are not summed', report.total === null && report.currency === null)
  check('report: all accounts failed leaves no total', buildReport([failed('a')]).total === null && buildReport([failed('a')]).missing.length === 1)

  const text = formatReport(buildReport([row('默认', 0.9, 1.1), failed('team')]))
  check('text: one line per account, then the total',
    text.includes('- 默认：可用合计 ¥2.00（代金券 ¥0.90 + 账户可用 ¥1.10）') && text.endsWith('合计 ¥2.00（不含 1 个未查询成功的账号）'))
  check('text: a failed account shows its error code', text.includes('- team：不可用：no permission（Forbidden）'))
  check('text: the session line is the total plus one figure per account',
    formatSessionLine(buildReport([row('a', 0.1, 0.2), row('b', 0, 3)])).startsWith('合计 ¥3.30（a ¥0.30 · b ¥3.00）'))
  check('text: a single account keeps the legacy line',
    formatSessionLine(buildReport([row('a', 0.9, 1.1)])).includes('阿里云可用合计 ¥2.00（代金券 ¥0.90 + 账户可用 ¥1.10）'))

  const badge = toBadgePayload(buildReport([row('a', 0.1, 1), row('b', 2, 0.25), failed('c')]))
  check('badge: total stays the same as the report', badge.total === '3.35' && badge.currency === 'CNY')
  check('badge: per-account totals are coupon + cash', badge.accounts.map((a) => a.total).join() === '1.10,2.25,')
  check('badge: a failed account carries its readable error', badge.accounts[2].ok === false &&
    badge.accounts[2].error === 'no permission（Forbidden）' && badge.missing.join() === 'c')

  // 恢复期聊天页没有 composer 也要被选中（打开 ZCode 立即注入），排序恢复页 > index > 设置页。
  const picked = pickChatTargets([
    { type: 'page', webSocketDebuggerUrl: 'ws://d/3', url: 'settings.html' },
    { type: 'worker', url: 'index.html' },
    { type: 'page', webSocketDebuggerUrl: 'ws://d/2', url: 'index.html' },
    { type: 'page', webSocketDebuggerUrl: 'ws://d/1', url: 'index.html?restoreSession=true' },
  ])
  check('badge: restore-phase chat page is picked without a composer',
    picked.length === 3 && /restoreSession=true/.test(picked[0].url) &&
    picked[1].url === 'index.html' && picked[2].url === 'settings.html')

  check('quickAdd: translateError maps common codes',
    translateError('NoCredentials').includes('未配置') &&
    translateError('Forbidden').includes('权限不足') &&
    translateError('NotAuthorized').includes('AliyunBSSReadOnlyAccess') &&
    translateError('SignatureDoesNotMatch').includes('密钥错误') &&
    translateError('NetworkError').includes('网络'))
  check('quickAdd: translateError keeps unknown codes readable', translateError('Weird', 'boom') === 'Weird：boom')

  // 事故：详情面板用 opacity:0 + .pop{pointer-events:none} 收起，但面板里的刷新/展开
  // 按钮带 pointer-events:auto，子元素会重新打开命中测试，看不见的面板整块仍在吞点击
  // （表现为「没打开详情页却误触里面的内容」）。收起态必须用 visibility:hidden。
  const rendererSrc = fs.readFileSync(path.join(import.meta.dirname, 'badge-renderer.js'), 'utf8').replace(/\s+/g, '')
  const basePop = /\.pop\{([^}]*)\}/.exec(rendererSrc)
  check('badge renderer: collapsed popup sets visibility:hidden',
    Boolean(basePop) && /visibility:hidden/.test(basePop[1]))
  const openPops = [...rendererSrc.matchAll(/\.wrap[^{]*\.pop\{([^}]*)\}/g)].map((m) => m[1])
  check('badge renderer: open-state popup restores visibility:visible',
    openPops.some((r) => /visibility:visible/.test(r)))
  const dragPop = /\.wrap\.dragging\.pop\{([^}]*)\}/.exec(rendererSrc)
  check('badge renderer: dragging popup stays hidden', Boolean(dragPop) && /visibility:hidden/.test(dragPop[1]))

  // 渲染器内部的 const VERSION 必须和 badge.mjs 的 RENDERER_VERSION 一致，否则
  // ensureBadgeUi 每轮都判定版本不符、反复注入，页面上永远是旧渲染器。
  const rendererVersion = Number((/const\s*VERSION\s*=\s*(\d+)/.exec(rendererSrc) || [])[1])
  const daemonSrc = fs.readFileSync(path.join(import.meta.dirname, 'badge.mjs'), 'utf8')
  const daemonVersion = Number((/const\s*RENDERER_VERSION\s*=\s*(\d+)/.exec(daemonSrc) || [])[1])
  check('badge renderer: renderer VERSION matches daemon RENDERER_VERSION',
    Number.isFinite(rendererVersion) && rendererVersion === daemonVersion)
}

/** 在临时 ZCODE_HOME 里跑真实 CLI，fetch 换成假的：不读写 ~/.zcode，不联网。 */
async function cliTests(check) {
  const { run, cacheFileFor } = await import('./aliyun-balance.mjs')
  // 超时信号必须真正交给 fetch：callBss 曾把 base.signal 丢掉，请求没有任何超时。
  const signal = AbortSignal.timeout(5000)
  let seenSignal = 'unset'
  const probe = await callBss({ ak: 'test-ak', sk: 'test-sk', action: 'QueryAccountBalance', params: {}, signal },
    async (_url, init) => { seenSignal = init.signal; return { ok: true, status: 200, json: async () => ({ Success: true }) } })
  check('bss: the abort signal reaches fetch', probe.ok === true && seenSignal === signal)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aliyun-balance-selftest-'))
  const ENV = ['ZCODE_HOME', 'ALIYUN_BILLING_AK', 'ALIYUN_BILLING_SK', 'ZCODE_ALIYUN_BALANCE_HOOK',
    'ZCODE_PLUGIN_ALIYUN_BALANCE_SHOW_ON_SESSION_START', 'ZCODE_PLUGIN_CONFIG_SHOW_ON_SESSION_START']
  const saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]))
  for (const key of ENV) delete process.env[key]
  process.env.ZCODE_HOME = dir
  try {
    let calls = 0
    // 每个 AccessKeyId 对应的 Secret；请求必须用它自己那一把签名，用错就回 SignatureDoesNotMatch，
    // 和真实接口一致。这样账号之间串了密钥也能被发现。
    const SECRETS = { 'AKID-default': 'SKSECRET-default', 'AKID-team': 'SKSECRET-team', 'AKID-broken': 'SKSECRET-broken' }
    // 按 Authorization 头里的 AccessKeyId 区分账号，各回各的数据。
    const fakeFetch = async (fullUrl, init) => {
      const action = init.headers['x-acs-action']
      const ak = /Credential=([^,]+)/.exec(init.headers.authorization)[1]
      calls += 1
      const url = new URL(fullUrl)
      const signed = buildSignedRequest({
        ak, sk: SECRETS[ak], action, params: Object.fromEntries(url.searchParams),
        atMs: Date.parse(init.headers['x-acs-date']), nonce: init.headers['x-acs-signature-nonce'], endpoint: url.host,
      })
      const mismatch = signed.headers.authorization !== init.headers.authorization
      const broken = ak === 'AKID-broken'
      const body = mismatch
        ? { Success: false, Code: 'SignatureDoesNotMatch', Message: 'SignMismatch' }
        : broken
          ? { Success: false, Code: 'Forbidden', Message: 'NoPermission' }
          : action === 'QueryAccountBalance'
            ? { Data: { AvailableAmount: ak === 'AKID-team' ? '2.20' : '1.10', AvailableCashAmount: '1.00', Currency: 'CNY' } }
            : { Data: { CashCoupon: ak === 'AKID-team' ? [] : [{ CashCouponId: 1, Balance: '0.90', Status: 'Available' }] } }
      return new Response(JSON.stringify(body), { status: broken || mismatch ? 403 : 200 })
    }
    const out = []
    const errs = []
    const cli = async (...args) => {
      out.length = 0
      errs.length = 0
      return run(args, { stdout: (s) => out.push(String(s)), stderr: (s) => errs.push(String(s)), fetchImpl: fakeFetch })
    }
    const text = () => out.join('\n')
    // AK 只允许以「…末 4 位」出现，所以前缀 AKID- 一旦出现就是泄露；SK 任何部分都不该出现。
    const leaked = () => /AKID-|SKSECRET/.test(text() + errs.join('\n'))

    let code = await cli('overview')
    check('cli: nothing configured gives the NoCredentials line', code === 0 && text().includes('未配置') && text().includes('NoCredentials'))

    code = await cli('configure', '--ak', 'AKID-default', '--sk', 'SKSECRET-default')
    check('cli: configure the default account', code === 0 && text().startsWith('已保存凭据到') && !leaked())
    code = await cli('configure', '--account', 'team', '--ak', ' AKID-team ', '--sk', 'SKSECRET-team')
    check('cli: configure a named account, trimming pasted whitespace', code === 0 && text().includes('已保存账号「team」'))

    code = await cli('config')
    check('cli: config lists the accounts without their secrets',
      code === 0 && text().includes('账号 2 个') && text().includes('…ault') && text().includes('…team') && !leaked())
    code = await cli('config', '--json')
    const cfgJson = JSON.parse(text())
    check('cli: config --json keeps the legacy top-level keys',
      code === 0 && cfgJson.accounts.map((a) => a.alias).join() === 'default,team' && cfgJson.source.ak === 'file' && !leaked())

    calls = 0
    code = await cli('overview', '--json')
    const report = JSON.parse(text())
    check('cli: overview --json covers every account',
      code === 0 && report.accounts.map((a) => a.alias).join() === 'default,team' && report.total === '4.20' && report.missing.length === 0)
    check('cli: two calls per account plus the empty-coupon fallback for team', calls === 6)

    calls = 0
    code = await cli('overview')
    check('cli: overview lists each account and ends with the total',
      code === 0 && text().includes('- default：可用合计 ¥2.00（代金券 ¥0.90 + 账户可用 ¥1.10）') &&
      text().includes('- team：可用合计 ¥2.20') && text().endsWith('合计 ¥4.20'))
    check('cli: a second run inside the refresh interval reads the cache', calls === 0)

    code = await cli('overview', '--account', 'team')
    check('cli: --account keeps the single-account line',
      code === 0 && text().startsWith('阿里云可用合计 ¥2.20（代金券 ¥0.00 + 账户可用 ¥2.20）'))

    code = await cli('overview', '--account', 'nope')
    check('cli: an unknown account exits 2', code === 2 && errs.join().includes('未配置的账号：nope'))
    code = await cli('configure', '--account', 'bad/alias', '--ak', 'a', '--sk', 'b')
    check('cli: an invalid alias exits 2', code === 2)

    code = await cli('configure', '--account', 'broken', '--ak', 'AKID-broken', '--sk', 'SKSECRET-broken')
    check('cli: configure a third account', code === 0 && !leaked())
    code = await cli('overview')
    check('cli: a failing account does not sink the others',
      code === 0 && text().includes('- broken：不可用：NoPermission（Forbidden）') && text().endsWith('合计 ¥4.20（不含 1 个未查询成功的账号）'))
    check('cli: a failing account keeps its secret out of the output', !leaked())

    code = await cli('overview', '--all')
    check('cli: --all prints a detail block per account',
      code === 0 && text().includes('【team】') && text().includes('代金券：可用余额 0.90') && text().includes('错误[balance] Forbidden'))

    code = await cli('session-start')
    const hook = JSON.parse(text())
    check('cli: session-start injects one line carrying the total',
      code === 0 && hook.additionalContext.startsWith('【阿里云余额】合计 ¥4.20（不含 1 个未查询成功的账号）（default ¥2.00 · team ¥2.20 · broken 不可用）'))

    code = await cli('test')
    check('cli: test reports every account',
      code === 1 && text().includes('[team] 连接正常 · 账户可用 2.20 CNY') && errs.join().includes('[broken] 连接失败：Forbidden NoPermission'))

    check('cli: every account caches to its own file',
      fs.existsSync(cacheFileFor('default')) && fs.existsSync(cacheFileFor('team')) && !fs.existsSync(cacheFileFor('broken')))

    // 记事本存 UTF-8 with BOM、PowerShell 5.1 的 > 存 UTF-16：这两种文件过去会被当成空配置。
    const cfgFile = path.join(dir, 'aliyun-balance.config.json')
    const plain = fs.readFileSync(cfgFile, 'utf8')
    fs.writeFileSync(cfgFile, '\uFEFF' + plain)
    code = await cli('config')
    check('cli: a UTF-8 BOM in the config file is tolerated', code === 0 && text().includes('账号 3 个'))
    fs.writeFileSync(cfgFile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(plain, 'utf16le')]))
    code = await cli('config')
    check('cli: a UTF-16 config file is tolerated', code === 0 && text().includes('账号 3 个'))

    code = await cli('configure', '--remove-account', 'broken')
    check('cli: remove a named account', code === 0 && text() === '已移除账号「broken」的凭据')
    code = await cli('configure', '--remove-account', 'broken')
    check('cli: removing a missing account exits 2', code === 2)
    code = await cli('configure', '--remove-account', 'default')
    check('cli: remove the default account', code === 0)
    code = await cli('overview')
    check('cli: an unsaved default account is left out of the output', code === 0 && text().startsWith('阿里云可用合计 ¥2.20'))

    process.env.ALIYUN_BILLING_AK = 'AKID-env'
    process.env.ALIYUN_BILLING_SK = 'SKSECRET-env'
    code = await cli('config')
    check('cli: env vars configure the default account', code === 0 && text().includes('账号 2 个') && text().includes('（环境变量）') && !leaked())
    code = await cli('configure', '--remove-account', 'default')
    check('cli: env-sourced credentials are not removed from the file', code === 2)
    delete process.env.ALIYUN_BILLING_AK
    delete process.env.ALIYUN_BILLING_SK

    code = await cli('configure', '--remove-account', 'team')
    check('cli: remove the last named account', code === 0)
    code = await cli('overview')
    check('cli: NoCredentials once every account is gone', code === 0 && text().includes('NoCredentials'))

    // 悬浮窗快捷添加：只读验通后才写盘，成功响应只有别名/endpoint/余额，不含密钥。
    calls = 0
    const added = await quickAddAccount({
      alias: '快捷', ak: ' AKID-team ', sk: 'SKSECRET-team', endpoint: '',
      fetchImpl: fakeFetch,
    })
    check('quickAdd: success after a read-only balance probe', added.ok === true && added.alias === '快捷' &&
      added.endpoint === 'business.aliyuncs.com' && added.balance.available === '2.20' && calls === 1)
    check('quickAdd: success never returns secrets', !JSON.stringify(added).includes('AKID-') && !JSON.stringify(added).includes('SKSECRET'))
    code = await cli('config')
    check('quickAdd: saved account appears in config without secrets',
      code === 0 && text().includes('账号 1 个') && text().includes('快捷') && text().includes('…team') && !leaked())

    const badAlias = await quickAddAccount({ alias: 'bad/alias', ak: 'a', sk: 'b', fetchImpl: fakeFetch })
    check('quickAdd: rejects an invalid alias before any API call', badAlias.ok === false && badAlias.code === 'InvalidAlias' && calls === 1)
    const badEndpoint = await quickAddAccount({ alias: 'x', ak: 'a', sk: 'b', endpoint: 'https://evil.example', fetchImpl: fakeFetch })
    check('quickAdd: rejects a non-aliyuncs endpoint before any API call', badEndpoint.ok === false && badEndpoint.code === 'InvalidEndpoint' && calls === 1)
    const noCreds = await quickAddAccount({ alias: 'x', ak: '', sk: 'b', fetchImpl: fakeFetch })
    check('quickAdd: rejects missing credentials before any API call', noCreds.ok === false && noCreds.code === 'NoCredentials' && calls === 1)

    const mismatch = await quickAddAccount({ alias: '错密钥', ak: 'AKID-team', sk: 'WRONG-SECRET', fetchImpl: fakeFetch })
    check('quickAdd: failed verification does not save and translates the error', mismatch.ok === false &&
      mismatch.code === 'SignatureDoesNotMatch' && mismatch.message.includes('密钥错误') && calls === 2)
    code = await cli('config')
    check('quickAdd: failed account is not written to config', code === 0 && !text().includes('错密钥') && !leaked())

    const forbidden = await quickAddAccount({ alias: '无权限', ak: 'AKID-broken', sk: 'SKSECRET-broken', fetchImpl: fakeFetch })
    check('quickAdd: Forbidden is translated and not saved', forbidden.ok === false && forbidden.code === 'Forbidden' &&
      forbidden.message.includes('权限不足') && calls === 3)
    code = await cli('config')
    check('quickAdd: forbidden account is not written to config', code === 0 && !text().includes('无权限') && !leaked())
  } finally {
    for (const key of ENV) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export async function runSelfTest() {
  const failures = []
  const check = (name, cond) => { if (!cond) failures.push('FAIL: ' + name) }
  unitTests(check)
  await cliTests(check)
  return failures
}
