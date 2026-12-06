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
const Q = require('../lib/queue.cjs')
const F = require('../lib/failures.cjs')
const D = require('../lib/daily.cjs')
const A = require('../lib/actions.cjs')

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

  check('queue: 6020/6021/6022 recognised in every envelope shape', () => {
    assert.strictEqual(Q.parseQueueReport({ code: 6020, data: { queue_position: 8777, queue_size: 9000 } }).position, 8777)
    assert.strictEqual(Q.parseQueueReport({ data: { code: 6021, queue_size: 5 } }).code, 6021)
    assert.strictEqual(Q.parseQueueReport({ _meta: { 'codebuddy.ai/errorMessage': '{"code":6022}' } }).code, 6022)
    assert.strictEqual(Q.parseQueueReport({ code: 0 }), undefined)
    assert.strictEqual(Q.parseQueueReport('not json'), undefined)
  })

  check('failures: only the four switchable classes trigger account failover', () => {
    assert.strictEqual(F.errorKind(402, 14018, '').type, 'hard_credit')
    assert.strictEqual(F.errorKind(429, 6004, 'rate limit').type, 'quota_exceeded')
    assert.strictEqual(F.errorKind(401, 0, 'token expired').type, 'session_dead')
    assert.strictEqual(F.errorKind(403, 11140, 'account restricted').type, 'account_restricted')
    for (const kind of ['hard_credit', 'quota_exceeded', 'session_dead', 'account_restricted']) {
      assert.strictEqual(F.isSwitchable(kind), true, kind + ' should switch')
    }
    // 四类不换号：请求不合法、模型繁忙、平台排队、渠道校验（外加内容策略）。
    const noSwitch = [
      F.errorKind(400, 0, 'invalid request parameter').type,
      F.errorKind(429, 14003, 'model busy').type,
      F.errorKind(429, 6020, 'waiting', { code: 6020, data: { queue_position: 3 } }).type,
      F.errorKind(400, 11128, 'unapproved channel').type,
      F.errorKind(403, 0, 'content policy reject').type,
    ]
    for (const kind of noSwitch) assert.strictEqual(F.isSwitchable(kind), false, kind + ' must not switch')
  })

  check('acp: session link normalisation is idempotent', () => {
    assert.strictEqual(U.resolveAcpEndpoint('https://x.test/acp'), 'https://x.test/acp')
    assert.strictEqual(U.resolveAcpEndpoint('https://x.test/api/v1/acp/'), 'https://x.test/api/v1/acp')
    assert.strictEqual(U.resolveAcpEndpoint('http://x.test/abc'), 'https://x.test/abc/api/v1/acp')
    assert.strictEqual(U.resolveAcpEndpoint(''), '')
  })

  await asyncCheck('checkin: status parser reads the real snake_case shape', async () => {
    const realFetch = global.fetch
    global.fetch = async () => ({
      ok: true, status: 200,
      async text() {
        return JSON.stringify({
          code: 0,
          data: {
            active: true, today_checked_in: true, streak_days: 5, daily_credit: 10,
            today_credit: 0, is_streak_day: false, next_streak_day: 6,
            streak_bonus_days: 7, streak_bonus_credit: 20, claim_button_text: '已签到',
          },
        })
      },
    })
    try {
      const st = await U.fetchCheckinStatus({ accessToken: 't', domain: 'www.workbuddy.cn' }, 'cn')
      assert.strictEqual(st.active, true)
      assert.strictEqual(st.todayCheckedIn, true)
      assert.strictEqual(st.streakDays, 5)
      assert.strictEqual(st.streakBonusCredit, 20)
      assert.strictEqual(st.claimButtonText, '已签到')
    } finally { global.fetch = realFetch }
  })

  await asyncCheck('growth: streak falls back from /v2 to the bare path and only available tiers qualify', async () => {
    const streakFetch = async (url) => {
      const u = String(url)
      if (u.includes('/v2/activity/growth/streak')) return { ok: false, status: 404, async text() { return '{}' } }
      return {
        ok: true, status: 200,
        async text() {
          return JSON.stringify({
            code: 0,
            data: {
              streak: { days: 7, month_total_days: 30, month_consumed_days: 7, next_tier: '14d', next_tier_remaining: 7 },
              makeup_cards: { balance: 2 },
              redemption_status: { tier_7d_status: 'available', tier_14d_status: 'locked', tier_28d_status: 'available' },
            },
          })
        },
      }
    }
    const s = await U.fetchGrowthStreak({ accessToken: 't', domain: 'www.workbuddy.cn' }, 'cn', { fetchImpl: streakFetch })
    assert.deepStrictEqual(s.availableTiers, ['7d', '28d'])
    assert.strictEqual(s.days, 7)
    assert.strictEqual(s.makeupCardBalance, 2)
  })

  await asyncCheck('growth: redeem carries an idempotency token and reads credit_granted', async () => {
    const realFetch = global.fetch
    let sent = null
    global.fetch = async (url, opts) => {
      sent = { url: String(url), body: JSON.parse(opts.body) }
      return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, data: { credit_granted: 12.5 } }) } }
    }
    try {
      const result = await U.redeemGrowthTier({ accessToken: 't', domain: 'www.workbuddy.cn' }, 'cn', '7d')
      assert.strictEqual(result.credit, 12.5)
      assert.strictEqual(sent.body.tier, '7d')
      assert.match(sent.body.client_token, /^[0-9a-f-]{36}$/)
      assert.ok(sent.url.endsWith('/activity/growth/redeem'))
      assert.ok(!sent.url.includes('/v2/activity/growth/redeem'))
    } finally { global.fetch = realFetch }
  })

  await asyncCheck('growth: activate refuses to send a session when the heatmap says active today', async () => {
    let created = 0
    const activeFetch = async (url) => {
      if (String(url).includes('/activity/growth/heatmap')) {
        return {
          ok: true, status: 200,
          async text() { return JSON.stringify({ code: 0, data: { today: { date: '2026-12-06', is_active: true, score: 9 } } }) },
        }
      }
      created += 1
      throw new Error('no session should be sent')
    }
    const result = await U.activateGrowth({ accessToken: 't', domain: 'www.workbuddy.cn' }, 'cn', { model: 'm', fetchImpl: activeFetch })
    assert.strictEqual(result.status, 'already-active')
    assert.strictEqual(created, 0)
  })

  await asyncCheck('growth: activation runs the console ACP flow and verifies the heatmap', async () => {
    let active = false
    let created = 0
    const acpFetch = async (url, opts = {}) => {
      const u = String(url)
      const method = opts.method || 'GET'
      if (u.includes('/activity/growth/heatmap')) {
        return {
          ok: true, status: 200,
          async text() { return JSON.stringify({ code: 0, data: { today: { date: '2026-12-06', is_active: active, score: active ? 5 : 0 } } }) },
        }
      }
      if (u.endsWith('/console/as/conversations/')) {
        created += 1
        const body = JSON.parse(opts.body)
        assert.strictEqual(body.prompt, '你好')
        return {
          ok: true, status: 200,
          async json() {
            return { code: 0, data: { id: 'conv-1', session: { link: 'https://x.test/api/v1/acp', token: 'st', sessionId: 'sid' } } }
          },
        }
      }
      if (u.endsWith('/api/v1/acp') && method === 'GET') {
        return { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'acp-connection-id' ? 'conn-1' : '') }, body: { async cancel() {} } }
      }
      if (u.endsWith('/api/v1/acp') && method === 'POST') {
        const body = JSON.parse(opts.body)
        if (body.method === 'session/prompt') active = true
        return { ok: true, status: 200, async text() { return `data: {"jsonrpc":"2.0","id":${body.id},"result":{}}\n\n` } }
      }
      if (u.endsWith('/api/v1/acp') && method === 'DELETE') return { ok: true, status: 200 }
      throw new Error('unexpected ACP url: ' + u)
    }
    const result = await U.activateGrowth({ accessToken: 't', domain: 'www.workbuddy.cn' }, 'cn', {
      model: 'm', fetchImpl: acpFetch, sleep: async () => {}, verifyAttempts: 2, verifyIntervalMs: 1,
    })
    assert.strictEqual(result.status, 'activated')
    assert.strictEqual(created, 1)
    assert.strictEqual(result.conversationId, 'conv-1')
  })

  check('daily: foldAttempt accumulates done ids, keeps failures pending, resets on progress', () => {
    const day = '2026-12-06'
    const st = { day, doneAccountIds: ['a'], scopeSize: 3, failures: 0 }
    const afterFail = D.foldAttempt(st, [
      { accountId: 'a', status: 'already' },
      { accountId: 'b', status: 'failed', message: 'boom' },
    ], 3, 0)
    assert.deepStrictEqual(afterFail.doneAccountIds, ['a'])
    assert.strictEqual(afterFail.failures, 1)
    assert.strictEqual(afterFail.lastError, 'boom')
    const afterOk = D.foldAttempt(afterFail, [{ accountId: 'b', status: 'claimed', credit: 5 }], 3, 5)
    assert.deepStrictEqual(afterOk.doneAccountIds.sort(), ['a', 'b'])
    assert.strictEqual(afterOk.failures, 0)
    assert.strictEqual(afterOk.lastError, '')
    assert.strictEqual(afterOk.credit, 5)
  })

  check('daily: backoff widens and only retries while accounts are pending', () => {
    const now = 1_000_000_000
    const fresh = { day: '2026-12-06', doneAccountIds: [], scopeSize: 1, failures: 0, lastAttemptAtMs: now - 10_000 }
    assert.strictEqual(D.isDue(fresh, 0, now), false)
    assert.strictEqual(D.isDue(fresh, 1, now), false)
    assert.strictEqual(D.isDue(fresh, 1, now + 21_000), true)
    const fifth = { ...fresh, failures: 5, lastAttemptAtMs: now - 31 * 60_000 }
    assert.strictEqual(D.isDue(fifth, 1, now), true)
    assert.strictEqual(D.isDue({ ...fifth, lastAttemptAtMs: now - 60_000 }, 1, now), false)
  })

  check('daily: localDayKey is local, not UTC', () => {
    const local = new Date(2026, 11, 6, 0, 30, 0)
    assert.strictEqual(D.localDayKey(local.getTime()), '2026-12-06')
  })

  check('daily: toggles persist and migrate the legacy pool.autoCheckin flag', () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-daily-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      S.writeState({ pool: { enabled: false, autoCheckin: false, memberAccountIds: [] } })
      assert.strictEqual(D.settingsOf().checkin, false)
      const settings = D.toggle('checkin', true)
      assert.strictEqual(settings.checkin, true)
      assert.strictEqual(S.readState().autoCheckin, true)
      assert.strictEqual(S.readState().pool.autoCheckin, true)
      D.toggle('pool', true)
      assert.strictEqual(D.settingsOf().pool, true)
      D.toggle('redeem', true)
      D.toggle('activate', true)
      assert.deepStrictEqual(D.settingsOf(), { pool: true, checkin: true, redeem: true, activate: true })
      // 旧数据只有 pool.autoCheckin 时仍然认。
      S.writeState({ autoCheckin: false, pool: { enabled: true, autoCheckin: true } })
      assert.strictEqual(D.settingsOf().checkin, true)
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  check('daily: status snapshot counts pool accounts and reports idle until a run', () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-daily-snap-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      S.saveAccounts('cn', [
        { accountId: 'a1', accessToken: 't1', nickname: 'one', enabled: true },
        { accountId: 'a2', accessToken: 't2', nickname: 'two', enabled: true },
      ])
      const snap = D.statusSnapshot()
      assert.strictEqual(snap.accounts.cn, 2)
      assert.strictEqual(snap.accounts.global, 0)
      assert.strictEqual(snap.regions.cn.checkin.idle, true)
      assert.strictEqual(snap.regions.global.checkin.supported, false)
      assert.strictEqual(snap.settings.pool, false)
      assert.strictEqual(snap.settings.checkin, false)
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  await asyncCheck('daily: a checkin pass is idempotent (already checked in sends no write)', async () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-daily-run-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    const realFetch = global.fetch
    let claims = 0
    global.fetch = async (url) => {
      const u = String(url)
      if (u.includes('/checkin-activity-status')) {
        return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, data: { active: true, today_checked_in: true, streak_days: 3 } }) } }
      }
      if (u.includes('/daily-checkin')) { claims += 1; return { ok: true, status: 200, async text() { return JSON.stringify({ code: 0, data: { credit: 10 } }) } } }
      throw new Error('unexpected url ' + u)
    }
    try {
      S.saveAccounts('cn', [{ accountId: 'a1', accessToken: 't1', nickname: 'one', enabled: true }])
      const result = await D.runPass('checkin', 'cn')
      assert.strictEqual(result.rows[0].status, 'already')
      assert.strictEqual(claims, 0)
      assert.strictEqual(result.summary.done, 1)
      assert.strictEqual(result.summary.total, 1)
      const again = await D.runPass('checkin', 'cn')
      assert.strictEqual(again.reason, 'nothing-pending')
      assert.strictEqual(claims, 0)
    } finally {
      global.fetch = realFetch
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  await asyncCheck('credits: pool snapshot reports per-account totals and isolates failures', async () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-credit-snap-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    const realFetch = global.fetch
    global.fetch = async (url, opts = {}) => {
      const auth = String((opts.headers && opts.headers.Authorization) || '')
      if (auth.includes('good-token')) {
        return { ok: true, status: 200, async text() { return JSON.stringify(creditsBody) } }
      }
      throw new Error('network down')
    }
    try {
      S.saveAccounts('cn', [
        { accountId: 'a1', accessToken: 'good-token', domain: 'www.workbuddy.cn', nickname: 'one', enabled: true },
        { accountId: 'a2', accessToken: 'bad-token', domain: 'www.workbuddy.cn', nickname: 'two', enabled: true },
      ])
      const out = await A.dispatch('credit_snapshot', {})
      assert.strictEqual(out.accounts.cn.a1.total, 681.8)
      assert.strictEqual(out.accounts.cn.a2.total, undefined)
      assert.match(out.accounts.cn.a2.error, /network down/)
      assert.deepStrictEqual(out.accounts.global, {})
    } finally {
      global.fetch = realFetch
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  console.log(failed ? `\nselftest: ${failed} failed` : '\nselftest: all passed')
  process.exitCode = failed ? 1 : 0
})()