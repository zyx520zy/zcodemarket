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
const S = require('../lib/store.cjs')
const U = require('../lib/upstream.cjs')
const R = require('../lib/region.cjs')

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

console.log(failed ? `\nselftest: ${failed} failed` : '\nselftest: all passed')
process.exitCode = failed ? 1 : 0