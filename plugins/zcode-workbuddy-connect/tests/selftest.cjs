#!/usr/bin/env node
'use strict'
/**
 * Zero-dependency regression tests for the WorkBuddy contract fixes:
 * region classification, credential filtering, billing hosts/headers, and the
 * credit-table parser that used to report 0 on a funded account.
 *
 *   node tests/selftest.cjs
 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const S = require('../lib/store.cjs')
const U = require('../lib/upstream.cjs')
const R = require('../lib/region.cjs')
const O = require('../lib/oauth.cjs')
const P = require('../lib/pool.cjs')

let failed = 0
function check(name, fn) {
  try { fn(); console.log('ok  -', name) } catch (e) { failed++; console.log('FAIL-', name, '\n     ', e.message) }
}

check('region: CN brand domains', () => {
  assert.strictEqual(R.regionOfDomain('www.workbuddy.cn'), 'cn')
  assert.strictEqual(R.regionOfDomain('codebuddy.cn'), 'cn')
  assert.strictEqual(R.regionOfDomain('copilot.tencent.com'), 'cn')
  assert.strictEqual(R.regionOfDomain(''), 'cn')
  assert.strictEqual(R.regionOfDomain('workbuddy.ai.example.com'), 'cn')
})

check('region: international brand domains', () => {
  assert.strictEqual(R.regionOfDomain('www.workbuddy.ai'), 'global')
  assert.strictEqual(R.regionOfDomain('codebuddy.ai'), 'global')
  assert.strictEqual(R.regionOfDomain('api.codebuddy.ai'), 'global')
})

check('credential: a CN desktop sign-in is not accepted as global', () => {
  const raw = { auth: { accessToken: 'cn-token', domain: 'www.workbuddy.cn' }, account: { uid: 'u1' } }
  assert.ok(S.normalizeCred(raw, 'cn'))
  assert.strictEqual(S.normalizeCred(raw, 'global'), null)
})

check('credential: a global sign-in is not accepted as CN', () => {
  const raw = { auth: { accessToken: 'global-token', domain: 'www.codebuddy.ai' }, account: { uid: 'u2' } }
  assert.ok(S.normalizeCred(raw, 'global'))
  assert.strictEqual(S.normalizeCred(raw, 'cn'), null)
})

check('credential: an unclassified token stays usable in both regions', () => {
  const raw = { accessToken: 'manual-token' }
  assert.strictEqual(S.normalizeCred(raw, 'cn').accessToken, 'manual-token')
  assert.strictEqual(S.normalizeCred(raw, 'global').accessToken, 'manual-token')
})

check('billing base follows the credential domain', () => {
  assert.strictEqual(U.billingBase({ domain: 'www.workbuddy.cn' }, 'cn'), 'https://www.codebuddy.cn')
  assert.strictEqual(U.billingBase({ domain: 'www.workbuddy.ai' }, 'global'), 'https://www.workbuddy.ai')
  assert.strictEqual(U.billingBase({ domain: 'www.codebuddy.ai' }, 'global'), 'https://www.codebuddy.ai')
})

check('billing headers carry the browser-shaped identity', () => {
  const h = U.billingHeaders({ accessToken: 't', domain: 'www.workbuddy.cn', uid: 'u', enterpriseId: 'e' }, { region: 'cn' })
  assert.strictEqual(h.Origin, 'https://www.codebuddy.cn')
  assert.strictEqual(h.Referer, 'https://www.codebuddy.cn/')
  assert.strictEqual(h['User-Agent'], 'WorkBuddy/5.8.3')
  assert.strictEqual(h['X-Domain'], 'www.workbuddy.cn')
  assert.strictEqual(h['X-Tenant-Id'], 'e')
  assert.strictEqual(h['X-Enterprise-Id'], 'e')
  assert.strictEqual(h['Accept-Language'], 'zh-CN')
})

check('auth headers omit empty identity fields', () => {
  const h = U.authHeaders({ accessToken: 't', domain: 'www.workbuddy.cn' }, { region: 'cn' })
  assert.ok(!('X-User-Id' in h))
  assert.ok(!('X-Enterprise-Id' in h))
  assert.strictEqual(h['X-Domain'], 'www.workbuddy.cn')
})

// Real 2026-12-05 shape: expired gift, 81.8 gift, two gifts, monthly 500.
const creditsBody = {
  code: 0,
  data: {
    Response: {
      Data: {
        Accounts: [
          { CapacityType: 1, CapacityRemain: 0, CapacityRemainPrecise: '0', CycleCapacityRemain: 0, CycleCapacityRemainPrecise: '0', CapacitySize: 100, CapacitySizePrecise: '100', ExpiredTime: '2026-12-02 18:30:06', CycleEndTime: '2026-12-06 18:39:11', PackageName: 'expired-gift' },
          { CapacityType: 1, CapacityRemain: 81.80000008, CapacityRemainPrecise: '81.80000008', CycleCapacityRemain: 81.80000008, CycleCapacityRemainPrecise: '81.80000008', CapacitySize: 100, CapacitySizePrecise: '100', ExpiredTime: '2026-12-09 00:00:00', CycleEndTime: '2026-12-13 20:28:42', PackageName: 'soon-gift' },
          { CapacityType: 1, CapacityRemain: 100, CapacityRemainPrecise: '100', CycleCapacityRemain: 100, CycleCapacityRemainPrecise: '100', CapacitySize: 100, CapacitySizePrecise: '100', ExpiredTime: '', CycleEndTime: '2027-01-04 16:20:12', PackageName: 'later-gift' },
          { CapacityType: 4, CapacityRemain: 500, CapacityRemainPrecise: '500', CycleCapacityRemain: 500, CycleCapacityRemainPrecise: '500', CycleCapacitySize: 500, CycleCapacitySizePrecise: '500', ExpiredTime: '', CycleEndTime: '2026-12-31 23:59:59', PackageName: 'monthly' },
        ],
      },
    },
  },
}

check('credits: cycle/precise fields add up and expired gifts are dropped', () => {
  const now = Date.parse('2026-12-05 12:00:00')
  const parsed = U.parseCreditAccounts(creditsBody, now)
  assert.strictEqual(parsed.total, 681.8)
  assert.strictEqual(parsed.packages.length, 3)
  assert.strictEqual(parsed.expiringSoon, 81.8)
  const monthly = parsed.packages.find(p => p.monthly)
  assert.ok(monthly && monthly.remain === 500 && monthly.refreshAtMs > 0)
  const soon = parsed.packages.find(p => p.packageName === 'soon-gift')
  assert.strictEqual(soon.remain, 81.8)
})

check('credits: a response wrapper without data still parses', () => {
  const now = Date.parse('2026-12-05 12:00:00')
  const parsed = U.parseCreditAccounts(creditsBody.data, now)
  assert.strictEqual(parsed.total, 681.8)
})

// OAuth / QR sign-in: fake upstream, no network and no token output.
async function asyncCheck(name, fn) {
  try { await fn(); console.log('ok  -', name) } catch (e) { failed++; console.log('FAIL-', name, '\n     ', e.message) }
}

const oauthFetch = async (url, opts) => {
  let body = {}
  if (/\/auth\/state\?/.test(url)) {
    body = { code: 0, data: { state: 'test-state', authUrl: 'https://www.codebuddy.cn/login?state=test-state' } }
  } else if (/\/auth\/token\?/.test(url)) {
    body = { code: 0, data: { accessToken: 'issued-token', expiresIn: 3600, domain: 'www.codebuddy.cn' } }
  } else if (/\/v2\/plugin\/account$/.test(url)) {
    body = { code: 0, data: { uid: 'u-123', nickname: '测试账号', domain: 'www.codebuddy.cn' } }
  } else {
    throw new Error('unexpected URL: ' + url)
  }
  return { status: 200, ok: true, async text() { return JSON.stringify(body) } }
}

;(async () => {
  await asyncCheck('oauth: start returns loginId and verificationUri without a token', async () => {
    O.resetSessions()
    const started = await O.oauthStart('cn', { fetchImpl: oauthFetch })
    assert.ok(started.loginId && started.verificationUri)
    assert.strictEqual(started.expiresIn, 600)
    assert.ok(!('accessToken' in started))
  })

  await asyncCheck('oauth: poll issues token and collects account identity', async () => {
    O.resetSessions()
    const started = await O.oauthStart('cn', { fetchImpl: oauthFetch })
    const result = await O.oauthPoll(started.loginId, 'cn', { fetchImpl: oauthFetch })
    assert.strictEqual(result.done, true)
    assert.strictEqual(result.account.uid, 'u-123')
    assert.strictEqual(result.account.accessToken, 'issued-token')
    assert.strictEqual(result.account.domain, 'www.codebuddy.cn')
  })

  await asyncCheck('oauth: cross-region poll is rejected before network I/O', async () => {
    O.resetSessions()
    const started = await O.oauthStart('cn', { fetchImpl: oauthFetch })
    const result = await O.oauthPoll(started.loginId, 'global', { fetchImpl: () => { throw new Error('should not fetch') } })
    assert.strictEqual(result.done, true)
    assert.match(result.error, /另一个区域/)
    // session still alive for the correct region
    const okResult = await O.oauthPoll(started.loginId, 'cn', { fetchImpl: oauthFetch })
    assert.strictEqual(okResult.account.uid, 'u-123')
  })

  await asyncCheck('oauth: unknown session fails without network I/O', async () => {
    const result = await O.oauthPoll('wbo_unknown', 'cn', { fetchImpl: () => { throw new Error('should not fetch') } })
    assert.strictEqual(result.done, true)
    assert.match(result.error, /会话不存在/)
  })

  await asyncCheck('pool: active account is first in rotation and marked in summary', () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pool-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      S.saveAccounts('cn', [
        { accountId: 'a1', accessToken: 't1', nickname: 'one', enabled: true },
        { accountId: 'a2', accessToken: 't2', nickname: 'two', enabled: true },
      ])
      S.writeState({ activeAccounts: { cn: 'a2', global: '' } })
      assert.strictEqual(P.poolAccounts('cn')[0].accountId, 'a2')
      const summary = P.poolSummary('cn')
      assert.strictEqual(summary.find(a => a.accountId === 'a2').active, true)
      assert.strictEqual(summary.find(a => a.accountId === 'a1').active, false)
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  check('state: autoStartProxy defaults to enabled for launch-time bridge start', () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-autostart-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      assert.strictEqual(S.readState().autoStartProxy, true)
      S.writeState({ autoStartProxy: false })
      assert.strictEqual(S.readState().autoStartProxy, false)
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  check('state: showSwitch defaults to enabled for the chat-bar account badge', () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-showswitch-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      assert.strictEqual(S.readState().showSwitch, true)
      S.writeState({ showSwitch: false })
      assert.strictEqual(S.readState().showSwitch, false)
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  console.log(failed ? `\nselftest: ${failed} failed` : '\nselftest: all passed')
  process.exitCode = failed ? 1 : 0
})()