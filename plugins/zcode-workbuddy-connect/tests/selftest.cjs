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
const http = require('http')
const { spawn } = require('child_process')
const S = require('../lib/store.cjs')
const U = require('../lib/upstream.cjs')
const R = require('../lib/region.cjs')
const O = require('../lib/oauth.cjs')
const P = require('../lib/pool.cjs')
const Q = require('../lib/queue.cjs')
const F = require('../lib/failures.cjs')
const D = require('../lib/daily.cjs')
const A = require('../lib/actions.cjs')
const E = require('../lib/switch-events.cjs')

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
// 固定日期 + 固定 now：上面两个解析校验永不漂移。走真实时钟的测试（credit_snapshot）
// 用 shiftedCreditsBody()，把每个日期整体平移到现在，避免 soon-gift 到期后断言过期。
const CREDITS_ANCHOR_MS = Date.parse('2026-12-05 12:00:00')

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

/** creditsBody 的每个日期整体平移到「现在」（相对锚点 2026-12-05 12:00），形状不变。 */
function shiftedCreditsBody () {
  const delta = Date.now() - CREDITS_ANCHOR_MS
  const fmt = (ms) => {
    const d = new Date(ms)
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  }
  const shift = (s) => (s ? fmt(Date.parse(s) + delta) : '')
  const accounts = creditsBody.data.Response.Data.Accounts.map((a) => ({
    ...a, ExpiredTime: shift(a.ExpiredTime), CycleEndTime: shift(a.CycleEndTime),
  }))
  return { code: 0, data: { Response: { Data: { Accounts: accounts } } } }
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

  await asyncCheck('oauth: a poll that lands while the account is still being collected waits for it', async () => {
    O.resetSessions()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const slowFetch = async (url, opts) => {
      if (/\/v2\/plugin\/account$/.test(url)) await gate
      return oauthFetch(url, opts)
    }
    const started = await O.oauthStart('cn', { fetchImpl: oauthFetch })
    const first = O.oauthPoll(started.loginId, 'cn', { fetchImpl: slowFetch })
    // Let the first poll find the token and block inside collectAccount.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = O.oauthPoll(started.loginId, 'cn', { fetchImpl: oauthFetch })
    release()
    const [a, b] = await Promise.all([first, second])
    assert.strictEqual(a.account && a.account.uid, 'u-123')
    assert.strictEqual(b.account && b.account.uid, 'u-123')
    assert.ok(!b.error, 'second poll must not report a failure: ' + b.error)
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
        return { ok: true, status: 200, async text() { return JSON.stringify(shiftedCreditsBody()) } }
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

  await asyncCheck('switch-events: availability ordering, setActive and token-free event records', async () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-switch-events-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      S.saveAccounts('cn', [
        { accountId: 'a1', accessToken: 'secret-1', nickname: '甲', domain: 'www.workbuddy.cn', enabled: true },
        { accountId: 'a2', accessToken: 'secret-2', nickname: '乙', domain: 'www.workbuddy.cn', enabled: true },
      ])
      // 冷却/耗尽账号排到候选队列末尾，健康账号先被尝试。
      P.markCooldown('a1', 60)
      assert.deepStrictEqual(P.availableFirst([{ accountId: 'a1' }, { accountId: 'a2' }]).map(c => c.accountId), ['a2', 'a1'])
      assert.deepStrictEqual(P.availableFirst([{ accountId: 'a2' }, { accountId: 'a1' }]).map(c => c.accountId), ['a2', 'a1'])
      // setActive 写当前账号并清掉目标账号的冷却记录。
      P.markCooldown('a2', 60)
      P.setActive('cn', 'a2')
      assert.strictEqual(String(S.readState().activeAccounts.cn), 'a2')
      assert.strictEqual(P.isCooling('a2'), false)
      assert.strictEqual(P.isCooling('a1'), true)
      // 事件按 id 回填状态；文件里绝不能出现令牌。
      const ev = E.record({
        region: 'cn', fromAccountId: 'a1', fromNickname: '甲',
        toAccountId: 'a2', toNickname: '乙',
        reason: '限流冷却', reasonCode: 'quota_exceeded', trigger: 'auto', status: 'pending',
      })
      assert.strictEqual(E.read().last.id, ev.id)
      E.resolve(ev.id, 'ok', { servedBy: 'a2', servedByNickname: '乙' })
      const last = E.read().last
      assert.strictEqual(last.status, 'ok')
      assert.strictEqual(last.servedBy, 'a2')
      assert.strictEqual(E.read().recent[0].status, 'ok')
      const raw = fs.readFileSync(E.eventsPath(), 'utf8')
      assert.ok(!/secret-1|secret-2|accessToken/.test(raw), 'switch-events must stay token-free')
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  check('badge: the Windows login link is opened without cmd so &state survives', () => {
    const B = require('../scripts/switch-badge.cjs')
    const url = 'https://www.codebuddy.cn/login?platform=workbuddy&state=abc123'
    const win = B.openCommand('win32', url)
    assert.strictEqual(win.cmd, 'rundll32.exe')
    assert.deepStrictEqual(win.args, ['url.dll,FileProtocolHandler', url])
    assert.strictEqual(win.args[1], url, 'the URL must stay one argv element (no cmd & split)')
    assert.deepStrictEqual(B.openCommand('darwin', url), { cmd: 'open', args: [url] })
    assert.deepStrictEqual(B.openCommand('linux', url), { cmd: 'xdg-open', args: [url] })
  })

  // 恢复期聊天页没有 composer 也要被选中（打开 ZCode 立即注入），排序恢复页 > index > 设置页。
  check('badge: restore-phase chat pages are picked even without a composer', () => {
    const B = require('../scripts/switch-badge.cjs')
    const picked = B.pickChatTargets([
      { type: 'page', webSocketDebuggerUrl: 'ws://d/3', url: 'file:///settings.html' },
      { type: 'worker', url: 'file:///index.html' },
      { type: 'page', webSocketDebuggerUrl: 'ws://d/2', url: 'file:///index.html' },
      { type: 'page', webSocketDebuggerUrl: 'ws://d/1', url: 'file:///index.html?restoreSession=true' },
    ])
    assert.strictEqual(picked.length, 3)
    assert.match(picked[0].url, /restoreSession=true/)
    assert.strictEqual(picked[1].url, 'file:///index.html')
    assert.strictEqual(picked[2].url, 'file:///settings.html')
  })

  await asyncCheck('pool_activate: manual switch clears cooldown, records an event and shows in overview', async () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-manual-switch-'))
    process.env.ZCODE_PLUGIN_DATA = tmp
    try {
      S.saveAccounts('cn', [
        { accountId: 'a1', accessToken: 't1', nickname: '甲', domain: 'www.workbuddy.cn', enabled: true },
        { accountId: 'a2', accessToken: 't2', nickname: '乙', domain: 'www.workbuddy.cn', enabled: true },
      ])
      S.writeState({ activeAccounts: { cn: 'a1', global: '' }, pool: { enabled: true, memberAccountIds: ['a1', 'a2'] } })
      P.markCooldown('a2', 120)
      const out = await A.dispatch('pool_activate', { region: 'cn', accountId: 'a2' })
      assert.strictEqual(out.activeAccountId, 'a2')
      assert.strictEqual(out.event.trigger, 'manual')
      assert.strictEqual(out.event.status, 'ok')
      assert.strictEqual(out.event.from.accountId, 'a1')
      assert.strictEqual(out.event.to.accountId, 'a2')
      assert.strictEqual(P.isCooling('a2'), false)
      const ov = await A.dispatch('pool_overview', {})
      assert.strictEqual(ov.switchEvent.to.accountId, 'a2')
      const se = await A.dispatch('switch_events', {})
      assert.strictEqual(se.last.to.accountId, 'a2')
      assert.strictEqual(se.last.trigger, 'manual')
    } finally {
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  // 端到端：真实拉起代理 + 本地假上游，验证限流冷却后的自动换号、事件回填与后续请求跳过冷却账号。
  function httpRequest (port, method, pathName, payload, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const body = payload === undefined ? '' : JSON.stringify(payload)
      const req = http.request({
        host: '127.0.0.1', port, path: pathName, method, timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: 'Bearer test-key',
        },
      }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (c) => { text += c })
        res.on('end', () => {
          let jsonValue = null
          try { jsonValue = JSON.parse(text) } catch {}
          resolve({ status: res.statusCode, json: jsonValue, text })
        })
      })
      req.on('timeout', () => req.destroy(new Error('request timeout')))
      req.on('error', reject)
      req.end(body)
    })
  }
  function freePort () {
    return new Promise((resolve, reject) => {
      const srv = http.createServer()
      srv.once('error', reject)
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port
        srv.close(() => resolve(port))
      })
    })
  }

  await asyncCheck('proxy: cooldown failover switches the active account, records the result and skips the cooled account', async () => {
    const prevDir = process.env.ZCODE_PLUGIN_DATA
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-failover-'))
    const isolated = path.join(tmp, 'appdata')
    fs.mkdirSync(isolated, { recursive: true })
    process.env.ZCODE_PLUGIN_DATA = tmp
    let child = null
    let upstream = null
    try {
      // 假上游：A 限流 / B 正常；按 phase 切换行为。
      let mode = 'ratelimit'
      const hits = { A: 0, B: 0, other: 0 }
      const SSE = 'data: {"id":"c1","model":"wb-lite","choices":[{"index":0,"delta":{"content":"pong"}}]}\n\n'
        + 'data: {"id":"c1","model":"wb-lite","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n'
        + 'data: [DONE]\n\n'
      upstream = http.createServer((req, res) => {
        let raw = ''
        req.on('data', (c) => { raw += c })
        req.on('end', () => {
          const auth = String(req.headers.authorization || '')
          const send = (status, obj) => {
            res.writeHead(status, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(obj))
          }
          if (auth.includes('token-A')) {
            hits.A++
            if (mode === 'ratelimit') return send(429, { code: 6004, msg: 'rate limit, try later' })
            if (mode === 'dead') return send(401, { code: 0, msg: 'token expired' })
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            return res.end(SSE)
          }
          if (auth.includes('token-B')) {
            hits.B++
            if (mode === 'busy') return send(429, { code: 14003, msg: 'model busy' })
            if (mode === 'dead') return send(401, { code: 0, msg: 'token expired' })
            res.writeHead(200, { 'Content-Type': 'text/event-stream' })
            return res.end(SSE)
          }
          hits.other++
          send(401, { code: 0, msg: 'unauthorized' })
        })
      })
      await new Promise((resolve, reject) => {
        upstream.once('error', reject)
        upstream.listen(0, '127.0.0.1', resolve)
      })
      const upstreamPort = upstream.address().port

      S.saveAccounts('cn', [
        { accountId: 'a1', accessToken: 'token-A', uid: 'u1', nickname: '甲', domain: 'www.workbuddy.cn', enabled: true },
        { accountId: 'a2', accessToken: 'token-B', uid: 'u2', nickname: '乙', domain: 'www.workbuddy.cn', enabled: true },
      ])
      S.writeState({
        cnBase: `http://127.0.0.1:${upstreamPort}`,
        pool: { enabled: true, memberAccountIds: ['a1', 'a2'], orderAccountIds: ['a1', 'a2'] },
        activeAccounts: { cn: 'a1', global: '' },
      })

      const port = await freePort()
      const env = {
        ...process.env,
        ZCODE_PLUGIN_DATA: tmp,
        PROXY_PORT: String(port),
        PROXY_API_KEY: 'test-key',
        LOCALAPPDATA: isolated,
        APPDATA: isolated,
        WORKBUDDY_AUTH_FILE: path.join(isolated, 'none.json'),
      }
      for (const k of ['WORKBUDDY_CN_ACCESS_TOKEN', 'WORKBUDDY_GLOBAL_ACCESS_TOKEN', 'PROXY_REGION']) delete env[k]
      child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'proxy.cjs')], {
        env, stdio: 'ignore', windowsHide: true,
      })

      let up = false
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 150))
        try {
          const h = await httpRequest(port, 'GET', '/healthz', undefined, 800)
          if (h.status === 200 && h.json && h.json.ok) { up = true; break }
        } catch {}
      }
      assert.ok(up, 'proxy did not start listening')

      const ask = () => httpRequest(port, 'POST', '/v1/chat/completions', {
        model: 'wb-lite', stream: false, messages: [{ role: 'user', content: 'hi' }],
      }, 15000)

      // 1) 当前账号 a1 限流 → 自动切到 a2，本次请求成功
      const r1 = await ask()
      assert.strictEqual(r1.status, 200)
      assert.match(String(r1.json.choices[0].message.content), /pong/)
      assert.strictEqual(hits.A, 1)
      assert.strictEqual(hits.B, 1)
      let ev = E.read().last
      assert.strictEqual(ev.trigger, 'auto')
      assert.strictEqual(ev.status, 'ok')
      assert.strictEqual(ev.from.accountId, 'a1')
      assert.strictEqual(ev.to.accountId, 'a2')
      assert.strictEqual(ev.reason, '限流冷却')
      assert.strictEqual(String(S.readState().activeAccounts.cn), 'a2')
      assert.strictEqual(P.isCooling('a1'), true)

      // 2) 下一次请求直接走 a2，不再先撞一次冷却账号
      const r2 = await ask()
      assert.strictEqual(r2.status, 200)
      assert.strictEqual(hits.A, 1, 'cooling account must not be retried')
      assert.strictEqual(hits.B, 2)

      // 3) 不可换号的失败（模型繁忙）不换号、不记事件
      mode = 'busy'
      const evId = E.read().last.id
      const r3 = await ask()
      assert.strictEqual(r3.status, 429)
      assert.strictEqual(r3.json.error.type, 'model_busy')
      assert.strictEqual(E.read().last.id, evId, 'model_busy must not record a failover')
      assert.strictEqual(String(S.readState().activeAccounts.cn), 'a2')

      // 4) 换号目标也失败 → 事件标记为未成功
      mode = 'dead'
      P.resetRuntime()
      S.writeState({ activeAccounts: { cn: 'a1', global: '' } })
      const r4 = await ask()
      assert.strictEqual(r4.status, 401)
      ev = E.read().last
      assert.strictEqual(ev.status, 'failed')
      assert.strictEqual(ev.from.accountId, 'a1')
      assert.strictEqual(ev.to.accountId, 'a2')
      assert.strictEqual(ev.reason, '登录失效')
      assert.strictEqual(P.isCooling('a1'), true)
      assert.strictEqual(P.isCooling('a2'), true)

      // 5) 当前账号已冷却（旧状态）→ 请求前先提升健康账号
      mode = 'ok'
      P.resetRuntime()
      P.markCooldown('a2', 300)
      S.writeState({ activeAccounts: { cn: 'a2', global: '' } })
      const r5 = await ask()
      assert.strictEqual(r5.status, 200)
      ev = E.read().last
      assert.strictEqual(ev.status, 'ok')
      assert.strictEqual(ev.from.accountId, 'a2')
      assert.strictEqual(ev.to.accountId, 'a1')
      assert.strictEqual(String(S.readState().activeAccounts.cn), 'a1')
    } finally {
      try { child && child.kill() } catch {}
      if (upstream) await new Promise((r) => upstream.close(r))
      if (prevDir === undefined) delete process.env.ZCODE_PLUGIN_DATA
      else process.env.ZCODE_PLUGIN_DATA = prevDir
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  /**
   * 聊天栏胶囊的详情面板收起时必须真正脱离命中测试。
   *
   * 事故：面板用 opacity:0 + .pop{pointer-events:none} 收起，但面板内部的
   * .row/.drow/.runbtn 等写了 pointer-events:auto —— 子元素会把父级的
   * pointer-events:none 重新打开，于是看不见的详情页整块矩形仍在吞点击/滚轮，
   * 表现为「没打开详情页却误触里面的内容」（实测隐藏面板 321×590 仍在命中）。
   * 修法：收起态用 visibility:hidden，展开态恢复 visible。
   */
  check('renderer: collapsed popup is not hit-testable', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'switch-badge-renderer.js'), 'utf8')
    const norm = src.replace(/\s+/g, '')
    const base = /\.pop\{([^}]*)\}/.exec(norm)
    assert.ok(base, 'no base .pop rule')
    assert.ok(/visibility:hidden/.test(base[1]), 'base .pop must set visibility:hidden so the collapsed panel cannot swallow clicks')
    const open = [...norm.matchAll(/\.wrap[^{]*\.pop\{([^}]*)\}/g)].map((m) => m[1])
    assert.ok(open.some((r) => /visibility:visible/.test(r)), 'open-state .pop must restore visibility:visible')
    const drag = /\.wrap\.dragging\.pop\{([^}]*)\}/.exec(norm)
    if (drag) assert.ok(/visibility:hidden/.test(drag[1]), 'dragging state must hide the panel with visibility:hidden')

    // 渲染器内部的 const VERSION 必须和守护进程的 RENDERER_VERSION 一致，否则
    // ensureUi 每轮都判定版本不符、反复注入，页面上永远是旧渲染器。
    const rendererVersion = Number((/const\s*VERSION\s*=\s*(\d+)/.exec(norm) || [])[1])
    const daemonSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'switch-badge.cjs'), 'utf8').replace(/\s+/g, '')
    const daemonVersion = Number((/const\s*RENDERER_VERSION\s*=\s*(\d+)/.exec(daemonSrc) || [])[1])
    assert.ok(Number.isFinite(rendererVersion) && rendererVersion === daemonVersion,
      `renderer VERSION (${rendererVersion}) must equal daemon RENDERER_VERSION (${daemonVersion})`)
  })

  check('session-credits: per-session accounting, turns and credit gains', () => {
    const C = require('../lib/session-credits.cjs')
    const snap = (a, b) => ({ accounts: { cn: { a: { total: a }, b: { total: b } }, global: {} } })
    const near = (got, want) => Math.abs(got - want) < 1e-6
    let s = C.empty()
    s = C.fold(s, { sessionId: 'A', event: 'start', at: 1000, snapshot: snap(100, 50) })
    assert.ok(near(s.sessions.A.consumed, 0))
    s = C.fold(s, { sessionId: 'A', event: 'end', at: 2000, snapshot: snap(97, 48) })
    assert.ok(near(s.sessions.A.consumed, 5) && near(s.sessions.A.lastTurnConsumed, 5))
    s = C.fold(s, { sessionId: 'A', event: 'start', at: 3000, snapshot: null })
    s = C.fold(s, { sessionId: 'A', event: 'end', at: 4000, snapshot: snap(95, 47.5) })
    assert.ok(near(s.sessions.A.consumed, 7.5) && near(s.sessions.A.lastTurnConsumed, 2.5))
    // 会话 B 独立基线；turn.failed（start 无 end）的消耗在下一回合 start 补记
    s = C.fold(s, { sessionId: 'B', event: 'start', at: 1100, snapshot: snap(200, 100) })
    assert.ok(near(s.sessions.B.consumed, 0))
    s = C.fold(s, { sessionId: 'B', event: 'start', at: 1500, snapshot: snap(199, 100) })
    assert.ok(near(s.sessions.B.consumed, 1), 'failed-turn gap must be backfilled')
    s = C.fold(s, { sessionId: 'B', event: 'end', at: 2500, snapshot: snap(196, 100) })
    assert.ok(near(s.sessions.B.consumed, 4))
    // 积分增加（签到/兑换/充值）不算消耗
    s = C.fold(s, { sessionId: 'B', event: 'start', at: 3000, snapshot: null })
    s = C.fold(s, { sessionId: 'B', event: 'end', at: 3500, snapshot: snap(300, 100) })
    assert.ok(near(s.sessions.B.consumed, 4), 'credit gains must not count as consumption')
    // 无 sessionId 时回退：优先最近更新的未闭合会话，否则最近更新的会话
    assert.equal(C.currentSessionId(s), 'A', 'all closed -> most recently updated session (A@4000)')
    const withOpen = C.fold(s, { sessionId: 'B', event: 'start', at: 5000, snapshot: null })
    assert.equal(C.currentSessionId(withOpen), 'B', 'an open session wins even if another was updated earlier')
    assert.equal(C.currentSessionId(C.empty()), '', 'no sessions means no current session')
  })

  console.log(failed ? `\nselftest: ${failed} failed` : '\nselftest: all passed')
  process.exitCode = failed ? 1 : 0
})()
