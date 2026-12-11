'use strict'
/** Shared action dispatcher for the stdio MCP server and the CLI. */
const path = require('path')
const fs = require('fs')
const http = require('http')
const crypto = require('crypto')
const { spawn } = require('child_process')
const U = require('./upstream.cjs')
const S = require('./store.cjs')
const P = require('./pool.cjs')
const O = require('./oauth.cjs')
const D = require('./daily.cjs')
const E = require('./switch-events.cjs')
const CREDITS = require('./session-credits.cjs')

function keyHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 12)
}
function proxyHealth(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => { try { resolve(JSON.parse(body)) } catch { resolve(null) } })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Spawn the local OpenAI-compatible bridge as a detached, hidden process and
 * log to the plugin data dir. Shared by `proxy_start` and the SessionStart
 * auto-start path so both use identical key/port wiring.
 */
function launchBridge(port, cfg) {
  const script = path.join(__dirname, '..', 'scripts', 'proxy.cjs')
  const log = path.join(S.dataDir(), 'proxy.log')
  const errlog = path.join(S.dataDir(), 'proxy.err.log')
  const out = fs.openSync(log, 'a'), err = fs.openSync(errlog, 'a')
  const child = spawn(process.execPath, [script, '--port', String(port)], {
    cwd: path.join(__dirname, '..'), detached: true, stdio: ['ignore', out, err],
    env: { ...process.env, PROXY_API_KEY: cfg.apiKey || process.env.PROXY_API_KEY || '' }, windowsHide: true,
  })
  child.unref()
  return { pid: child.pid, log, errlog }
}

function regionOf(args = {}) { return args.region === 'global' ? 'global' : 'cn' }
function ok(extra = {}) { return { ok: true, ...extra } }

function credentialFor(region, args = {}) {
  if (args.accountId) {
    const accounts = S.readAccounts(region)
    const a = accounts.find(x => String(x.accountId) === String(args.accountId))
    if (!a) throw new Error(`pool account not found: ${args.accountId}`)
    if (!a.accessToken) throw new Error(`pool account ${args.accountId} has no accessToken`)
    return { credential: a, source: `pool:${args.accountId}`, owned: true }
  }
  return S.resolveCredential(region)
}

function safeCred(r) {
  if (!r.credential) return { ...r, credential: null }
  const c = r.credential
  return {
    ...r,
    credential: {
      uid: c.uid || '', accountId: c.accountId || '', enterpriseId: c.enterpriseId || '',
      domain: c.domain || '', expiresAt: c.expiresAt || 0, hasToken: Boolean(c.accessToken),
    },
  }
}

async function dispatch(action, args = {}) {
  const region = regionOf(args)
  const state = S.readState()
  const cnBase = args.cnBase || state.cnBase || ''

  switch (action) {
    case 'status': {
      const regions = {}
      for (const r of ['cn', 'global']) {
        const found = S.resolveCredential(r)
        let credits = null, creditsError = ''
        if (found.credential) {
          try { credits = await U.fetchCredits(found.credential, r, { cnBase }); credits = { total: credits.total, packages: credits.packages.length, expiringSoon: credits.expiringSoon } }
          catch (e) { creditsError = e.message || String(e) }
        }
        regions[r] = {
          signedIn: Boolean(found.credential),
          source: found.source,
          domain: found.credential?.domain || '',
          accountName: found.credential?.nickname || found.credential?.uid || '',
          remainingCredits: credits?.total,
          creditsError,
        }
      }
      const hints = []
      // Desktop sign-in is one region at a time; a CN credential must never be
      // reported as a global sign-in (its token is rejected by the global
      // billing gateway with an HTML 401).
      if (!regions.global.signedIn && regions.cn.signedIn) {
        hints.push('国际版未发现独立凭证：桌面端当前登录的是国内版；国际版需要单独登录 WorkBuddy/CodeBuddy 国际版，或用 workbuddy_login --region global 保存令牌。')
      }
      if (!regions.cn.signedIn && regions.global.signedIn) {
        hints.push('国内版未发现独立凭证：请登录 CodeBuddy 国内版，或用 workbuddy_login --region cn 保存令牌。')
      }
      return ok({ schemaVersion: 1, package: 'zcode-workbuddy-connect', version: '0.5.1', dataDir: S.dataDir(), regions, hints, status: regions.cn.signedIn || regions.global.signedIn ? 'signed-in' : 'signed-out' })
    }

    case 'doctor': {
      const discovered = {}
      for (const r of ['cn', 'global']) {
        const found = S.resolveCredential(r)
        discovered[r] = safeCred(found)
      }
      const hints = []
      if (!discovered.cn.credential && !discovered.global.credential) hints.push('未发现 WorkBuddy 登录凭证：请先在 CodeBuddy/WorkBuddy 桌面端登录，或用 workbuddy_login 保存令牌。')
      if (!discovered.global.credential && discovered.cn.credential) {
        hints.push(`国际版未发现独立凭证：桌面端当前登录的是国内版（${discovered.cn.credential.domain || '域未知'}）；国际版需单独登录或用 workbuddy_login 保存 global 令牌。`)
      }
      if (!discovered.cn.credential && discovered.global.credential) {
        hints.push(`国内版未发现独立凭证：桌面端当前登录的是国际版（${discovered.global.credential.domain || '域未知'}）。`)
      }
      return ok({
        schemaVersion: 1, package: 'zcode-workbuddy-connect', version: '0.5.1',
        node: process.version, dataDir: S.dataDir(), fingerprint: S.fingerprint(),
        discoveryDirs: S.discoveryDirs(), regions: discovered,
        billingBases: {
          cn: U.billingBase(discovered.cn.credential, 'cn', cnBase),
          global: U.billingBase(discovered.global.credential, 'global', cnBase),
        },
        hints,
      })
    }

    case 'login': {
      const token = String(args.accessToken || '').trim()
      if (!token) throw new Error('accessToken required')
      const domain = String(args.domain || (region === 'global' ? 'workbuddy.ai' : 'workbuddy.cn')).trim()
      if (S.regionOfDomain(domain) !== region) {
        throw new Error(`令牌域 ${domain} 属于 ${S.regionOfDomain(domain)} 区，不能保存为 ${region} 区凭证`)
      }
      const patch = {
        accessToken: token,
        refreshToken: String(args.refreshToken || ''),
        uid: String(args.uid || ''),
        enterpriseId: String(args.enterpriseId || ''),
        accountId: String(args.accountId || args.uid || ''),
        nickname: String(args.nickname || ''),
        domain,
      }
      S.saveCredential(region, patch)
      return ok({ region, saved: true, path: S.authPath(region) })
    }

    case 'login_start': {
      const started = await O.oauthStart(region, { base: args.base || '' })
      if (started.error) throw new Error(started.error)
      return ok(started)
    }

    case 'login_poll': {
      if (!args.loginId) throw new Error('loginId required')
      const result = await O.oauthPoll(args.loginId, region)
      if (result.done && result.account) {
        const a = result.account
        const accountId = String(a.uid || a.uin || '')
        // Automatic mode: a QR sign-in becomes both the region credential and
        // the first pool member, so switching is a one-click operation later.
        S.saveCredential(region, {
          accessToken: a.accessToken, refreshToken: a.refreshToken || '',
          uid: a.uid || '', uin: a.uin || '', enterpriseId: a.enterpriseId || '',
          accountId, nickname: a.nickname || '', domain: a.domain || '',
          expiresAt: a.expiresAt || 0,
        })
        S.upsertAccount(region, {
          accountId, accessToken: a.accessToken, refreshToken: a.refreshToken || '',
          uid: a.uid || '', uin: a.uin || '', enterpriseId: a.enterpriseId || '',
          nickname: a.nickname || '', domain: a.domain || '', enabled: true,
          expiresAt: a.expiresAt || 0,
        })
        const active = String(state.activeAccounts?.[region] || '') || accountId
        S.writeState({
          pool: { ...(state.pool || {}), enabled: true, memberAccountIds: [...new Set([...((state.pool || {}).memberAccountIds || []), accountId])] },
          activeAccounts: { ...(state.activeAccounts || {}), [region]: active },
        })
        return ok({
          done: true, region, added: true, accountId,
          accountName: a.nickname || a.uid || '',
          message: `已添加「${a.nickname || a.uid}」，并设为当前账号`,
        })
      }
      return ok(result)
    }

    case 'login_cancel': {
      if (!args.loginId) throw new Error('loginId required')
      return ok(O.oauthCancel(args.loginId))
    }

    case 'logout': {
      S.clearCredential(region)
      return ok({ region, loggedOut: true })
    }

    case 'models': {
      const found = credentialFor(region, args)
      if (!found.credential) throw new Error(`${region}: not signed in`)
      const result = await U.fetchCatalog(found.credential, region, { cnBase, identity: args.identity || 'product' })
      const stateModels = state.catalog?.[region] || {}
      const enabled = new Set(stateModels.enabledModelIds || [])
      const image = new Set(stateModels.imageModelIds || [])
      const off = new Set(stateModels.offModelIds || [])
      const models = result.models.map(m => ({ ...m, enabled: enabled.size ? enabled.has(m.id) : m.multiplier === 0, image: image.has(m.id), off: off.has(m.id) }))
      S.writeState({ catalog: { ...state.catalog, [region]: { lastCatalog: models, updatedAt: Date.now() } } })
      return ok({ region, count: models.length, promotions: result.promotions, models: models.map(({ raw, ...m }) => m) })
    }

    case 'models_refresh': return dispatch('models', { ...args, force: true })

    case 'credits': {
      const found = credentialFor(region, args)
      if (!found.credential) throw new Error(`${region}: not signed in`)
      const credits = await U.fetchCredits(found.credential, region, { cnBase })
      S.writeState({ lastRefresh: { ...state.lastRefresh, [`credits.${region}`]: Date.now() } })
      return ok(credits)
    }

    /**
     * 账号池里每个账号的剩余积分快照（聊天栏徽标用）。
     * 单个账号失败只记在该账号上，不影响其它账号；串行 + 小间隔，避免同时打账单网关。
     */
    case 'credit_snapshot': {
      const at = Date.now()
      const accounts = { cn: {}, global: {} }
      let fetched = 0
      for (const r of ['cn', 'global']) {
        for (const a of P.poolAccounts(r)) {
          if (fetched > 0) await sleep(150)
          fetched += 1
          const credential = S.normalizeCred(a, r) || a
          const id = String(a.accountId)
          try {
            const c = await U.fetchCredits(credential, r, { cnBase })
            accounts[r][id] = { total: c.total, packages: c.packages.length, at: Date.now() }
          } catch (e) {
            accounts[r][id] = { error: String((e && e.message) || e).slice(0, 160), at: Date.now() }
          }
        }
      }
      return ok({ schemaVersion: 1, at, accounts })
    }

    case 'checkin_status': {
      const found = credentialFor(region, args)
      if (!found.credential) throw new Error(`${region}: not signed in`)
      return ok({ region, status: await U.fetchCheckinStatus(found.credential, region) })
    }

    case 'checkin': {
      const found = credentialFor(region, args)
      if (!found.credential) throw new Error(`${region}: not signed in`)
      return ok({ region, result: await U.dailyCheckin(found.credential, region) })
    }

    case 'busy': {
      const found = credentialFor(region, args)
      if (!found.credential) throw new Error(`${region}: not signed in`)
      const models = Array.isArray(args.models) && args.models.length ? args.models : (args.model || 'wb-lite')
      return ok({ region, busy: await U.fetchBusy(found.credential, region, models) })
    }

    case 'chat': {
      const found = credentialFor(region, args)
      if (!found.credential) throw new Error(`${region}: not signed in`)
      const prompt = String(args.prompt || '').trim()
      if (!prompt) throw new Error('prompt required')
      const result = await U.chat(found.credential, region, {
        model: args.model || state.chatModel?.[region] || 'wb-lite',
        messages: [{ role: 'user', content: prompt }],
        maxTokens: Number(args.maxTokens) || 1024,
        effort: args.effort, baseUrl: cnBase,
      })
      return ok({ region, ...result })
    }

    case 'pool_list': return ok({ region, accounts: S.poolOrder(region), preferences: state.pool || {}, activeAccountId: state.activeAccounts?.[region] || '' })

    case 'pool_add': {
      const accountId = String(args.accountId || '').trim()
      if (!accountId) throw new Error('accountId required')
      const accessToken = String(args.accessToken || '').trim()
      if (!accessToken) throw new Error('accessToken required')
      const domain = String(args.domain || (region === 'global' ? 'workbuddy.ai' : 'workbuddy.cn')).trim()
      if (S.regionOfDomain(domain) !== region) {
        throw new Error(`令牌域 ${domain} 属于 ${S.regionOfDomain(domain)} 区，不能加入 ${region} 区账号池`)
      }
      S.upsertAccount(region, {
        accountId, accessToken, refreshToken: args.refreshToken || '',
        uid: args.uid || accountId, enterpriseId: args.enterpriseId || '',
        nickname: args.nickname || '', domain, enabled: true,
      })
      const pool = { ...(state.pool || {}), enabled: true }
      const ids = pool.memberAccountIds || []
      if (!ids.includes(accountId)) ids.push(accountId)
      pool.memberAccountIds = ids
      S.writeState({ pool })
      return ok({ region, added: accountId, count: ids.length })
    }

    case 'pool_remove': {
      S.removeAccount(region, args.accountId)
      const pool = { ...(state.pool || {}) }
      pool.memberAccountIds = (pool.memberAccountIds || []).filter(id => String(id) !== String(args.accountId))
      S.writeState({ pool })
      return ok({ region, removed: args.accountId })
    }

    case 'pool_set': {
      const pool = { ...(state.pool || {}) }
      for (const key of ['enabled', 'autoCheckin', 'probeInputTokens', 'targetModelId']) {
        if (args[key] !== undefined) pool[key] = args[key]
      }
      if (args.orderAccountIds) pool.orderAccountIds = String(args.orderAccountIds).split(',').map(s => s.trim()).filter(Boolean)
      S.writeState({ pool })
      return ok({ region, pool })
    }

    case 'pool_activate': {
      const id = String(args.accountId || '').trim()
      if (!id) throw new Error('accountId required')
      const accounts = S.readAccounts(region)
      if (!accounts.some(a => String(a.accountId) === id)) throw new Error(`pool account not found: ${id}`)
      const fromId = String(state.activeAccounts?.[region] || '')
      P.setActive(region, id)
      if (fromId !== id) E.record({
        region, fromAccountId: fromId, fromNickname: P.nicknameFor(region, fromId),
        toAccountId: id, toNickname: P.nicknameFor(region, id),
        reason: '手动切换', trigger: 'manual', status: 'ok',
      })
      return ok({ region, activeAccountId: id, switched: true, event: E.read().last })
    }

    case 'pool_checkin': {
      const accounts = S.poolOrder(region).filter(a => a.enabled !== false)
      const results = []
      for (const a of accounts) {
        try { results.push({ accountId: a.accountId, ok: true, result: await U.dailyCheckin(a, region) }) }
        catch (e) { results.push({ accountId: a.accountId, ok: false, error: e.message || String(e) }) }
      }
      return ok({ region, results })
    }

    case 'pool_import': {
      // Bulk-add accounts from pasted text. Accepts: a JSON array of account
      // objects, a desktop workbuddy-desktop.info dump, or plain tokens (one
      // per line). Tokens may be bare or prefixed with "uid:token".
      const raw = String(args.text || args.accounts || '').trim()
      if (!raw) throw new Error('text required (paste tokens or account JSON)')
      let records = []
      try {
        const parsed = JSON.parse(raw)
        const arr = Array.isArray(parsed) ? parsed
          : Array.isArray(parsed.allAccounts) ? parsed.allAccounts
          : Array.isArray(parsed.accounts) ? parsed.accounts
          : Array.isArray(parsed.Data) ? parsed.Data
          : [parsed]
        for (const item of arr) {
          if (!item || typeof item !== 'object') continue
          const token = S.decryptValue(item.accessToken ?? item.access_token ?? item.token)
          if (!token) continue
          records.push({
            accountId: String(item.accountId || item.uid || item.user_id || '').trim(),
            accessToken: token,
            refreshToken: S.decryptValue(item.refreshToken || ''),
            uid: S.decryptValue(item.uid || item.userId || ''),
            enterpriseId: item.enterpriseId || '',
            nickname: S.decryptValue(item.nickname || ''),
          })
        }
      } catch {
        // Plain text: one token per line, optionally "uid:token" or "nick,token".
        for (const line of raw.split(/\r?\n/)) {
          const t = line.trim()
          if (!t) continue
          let uid = '', nick = '', token = t
          const m = t.match(/^([^:,\s]+)[:](.+)$/)
          if (m) { uid = m[1]; token = m[2].trim() }
          if (!token) continue
          records.push({ accountId: uid || '', accessToken: token, uid, nickname: nick })
        }
      }
      const added = []
      for (const rec of records) {
        if (!rec.accessToken) continue
        const id = rec.accountId || rec.uid || S.fingerprint() + '-' + added.length + '-' + rec.accessToken.slice(-8)
        rec.accountId = id
        S.upsertAccount(region, { ...rec, enabled: true })
        added.push(id)
      }
      if (!added.length) throw new Error('未从粘贴内容中解析出任何账号（需要 accessToken）')
      const pool = { ...(state.pool || {}), enabled: true }
      const ids = pool.memberAccountIds || []
      for (const id of added) if (!ids.includes(id)) ids.push(id)
      pool.memberAccountIds = ids
      S.writeState({ pool })
      return ok({ region, added: added.length, accountIds: added, total: ids.length })
    }

    case 'pool_from_desktop': {
      // Import every account embedded in the local WorkBuddy desktop file.
      const found = S.readDesktopAuth(region)
      if (!found.source) throw new Error('未找到桌面端凭证文件')
      let raw
      try { raw = JSON.parse(fs.readFileSync(found.source, 'utf8')) } catch { throw new Error('无法读取桌面端凭证文件') }
      const all = Array.isArray(raw.allAccounts) ? raw.allAccounts
        : Array.isArray(raw.accounts) ? raw.accounts
        : [raw]
      const added = []
      for (const item of all) {
        if (!item || typeof item !== 'object') continue
        const token = S.decryptValue(item.accessToken ?? item.access_token ?? item.token)
        if (!token) continue
        const id = String(item.accountId || item.uid || item.user_id || S.fingerprint() + '-' + added.length).trim()
        S.upsertAccount(region, {
          accountId: id, accessToken: token,
          refreshToken: S.decryptValue(item.refreshToken || ''),
          uid: S.decryptValue(item.uid || item.userId || ''),
          enterpriseId: item.enterpriseId || '',
          nickname: S.decryptValue(item.nickname || ''), enabled: true,
        })
        added.push(id)
      }
      if (!added.length) throw new Error('桌面端文件中没有可导入的账号')
      const pool = { ...(state.pool || {}), enabled: true }
      const ids = pool.memberAccountIds || []
      for (const id of added) if (!ids.includes(id)) ids.push(id)
      pool.memberAccountIds = ids
      S.writeState({ pool })
      return ok({ region, source: found.source, added: added.length, accountIds: added })
    }

    case 'pool_enable': {
      const accounts = S.readAccounts(region)
      const a = accounts.find(x => String(x.accountId) === String(args.accountId))
      if (!a) throw new Error(`pool account not found: ${args.accountId}`)
      a.enabled = args.enabled !== false
      a.updatedAt = Date.now()
      S.saveAccounts(region, accounts)
      return ok({ region, accountId: a.accountId, enabled: a.enabled })
    }

    case 'pool_reset_runtime': P.resetRuntime(); return ok({ reset: true })

    case 'pool_test': {
      const accounts = P.poolAccounts(region)
      const results = []
      for (const a of accounts) {
        const id = String(a.accountId)
        try {
          const cred = S.normalizeCred(a, region) || a
          const credits = await U.fetchCredits(cred, region, { cnBase })
          results.push({ accountId: id, nickname: a.nickname || '', ok: true, remaining: credits.total, packages: credits.packages.length })
          P.clearRuntime(id)
        } catch (e) {
          results.push({ accountId: id, nickname: a.nickname || '', ok: false, error: String(e.message || e).slice(0, 200) })
        }
      }
      return ok({ region, tested: results.length, results })
    }

    case 'pool_overview': return ok({
      cn: P.poolSummary('cn'), global: P.poolSummary('global'),
      activeAccountId: state.activeAccounts?.[region] || '',
      runtime: P.readRuntime(), pool: state.pool || {},
      switchEvent: E.read().last,
    })

    /** 最近的自动挑号/手动切换结果（token-free），聊天栏详情页与控制中心共用。 */
    case 'switch_events': return ok(E.read())

    /** 四个自动任务的开关与今日进度（令牌无关），控制中心与聊天栏徽标共用。 */
    case 'daily_status': return ok(D.statusSnapshot())

    case 'daily_toggle': {
      const key = String(args.key || '').trim()
      if (!D.TOGGLE_KEYS.includes(key)) {
        throw new Error(`key 必须是 ${D.TOGGLE_KEYS.join(' / ')}（pool=账号池自动挑号，checkin=自动签到，redeem=自动兑换成长奖励，activate=自动点亮今日活跃）`)
      }
      const settings = D.toggle(key, args.value !== false)
      return ok({ key, value: args.value !== false, settings, status: D.statusSnapshot() })
    }

    /**
     * 执行每日任务。`auto: true` 只跑已开启且到了重试时间的（守护进程用）；
     * 否则立即运行指定/全部能力，不受自动开关影响（面板与徽标的「立即运行」）。
     */
    case 'daily_run': {
      const capability = String(args.capability || '').trim() || undefined
      if (capability && !D.CAPS.includes(capability)) {
        throw new Error(`capability 必须是 ${D.CAPS.join(' / ')}`)
      }
      const onlyRegion = args.region === 'cn' || args.region === 'global' ? args.region : undefined
      const results = args.auto === true ? await D.runDue() : await D.runManual({ capability, region: onlyRegion })
      return ok({ results, status: D.statusSnapshot() })
    }

    case 'free_models_refresh': {
      // Walk all pool accounts + desktop credentials, discover every model
      // whose credit multiplier is exactly 0, and write them to free-models.json.
      // Then re-run the injector so the ZCode dropdown reflects the new list.
      const seen = new Map()
      const sources = []
      for (const r of ['cn', 'global']) {
        const creds = []
        for (const a of P.poolAccounts(r)) {
          const c = S.normalizeCred(a, r) || a
          if (c && c.accessToken) creds.push({ cred: c, tag: `pool:${a.accountId}` })
        }
        const base = S.resolveCredential(r)
        if (base.credential && base.credential.accessToken) creds.push({ cred: base.credential, tag: `desktop:${r}` })
        for (const { cred, tag } of creds.slice(0, 4)) {
          try {
            const cat = await U.fetchCatalog(cred, r, { identity: 'product' })
            sources.push({ tag, region: r, count: cat.models.length })
            for (const m of cat.models) {
              if (m.multiplier !== 0 || m.image || m.video) continue
              const id = r === 'cn' ? m.id : `wbglobal:${m.id}`
              if (!seen.has(id)) seen.set(id, {
                id, label: `${m.name || m.id} (免费${r === 'global' ? '·国际' : ''})`, region: r,
                context: Number(m.contextWindow) || 200000,
              })
            }
          } catch (e) { sources.push({ tag, region: r, error: String(e.message || e).slice(0, 120) }) }
        }
      }
      if (!seen.size) throw new Error('未能从任何账号发现免费模型（请先在账号池添加已登录账号）')
      // Do not persist international entries without a genuine international
      // credential: the injector would drop them anyway, and a stale file would
      // make the panel claim models that cannot be called.
      const hasGlobal = (() => {
        try {
          const resolved = S.resolveCredential('global')
          if (resolved && resolved.credential) return true
        } catch { /* fall through to the pool */ }
        return P.poolAccounts('global').some(a => a && a.accessToken && (!a.domain || S.regionOfDomain(a.domain) === 'global'))
      })()
      const models = [...seen.values()].filter(m => hasGlobal || m.region !== 'global')
      S.writeJson(path.join(S.dataDir(), 'free-models.json'), {
        updatedAt: new Date().toISOString(), sources, models,
      })
      // Re-run the injector with the discovered list to refresh the dropdown.
      let injected = null
      try {
        const { execFileSync } = require('child_process')
        const script = path.join(__dirname, '..', 'scripts', 'inject-provider.cjs')
        const out = execFileSync(process.execPath, [script], {
          cwd: path.join(__dirname, '..'), timeout: 30000, encoding: 'utf8',
          env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
        })
        injected = { ok: true, tail: out.trim().split('\n').slice(-3).join(' | ') }
      } catch (e) { injected = { ok: false, error: String(e.message || e).slice(0, 200) } }
      return ok({ discovered: models.length, sources, models, injected, note: 'ZCode 热重载约 1 秒后，模型下拉框即出现新增的免费模型；无需重启。' })
    }

    case 'proxy_status': {
      const cfg = S.readJson(path.join(S.dataDir(), 'proxy.json'), {}) || {}
      let health = null
      try {
        const port = Number(process.env.PROXY_PORT || cfg.port || 8787)
        const controller = new AbortController()
        const t = setTimeout(() => controller.abort(), 2000)
        const r = await fetch(`http://127.0.0.1:${port}/healthz`, { headers: { Authorization: `Bearer ${cfg.apiKey || ''}` }, signal: controller.signal })
        clearTimeout(t)
        health = await r.json()
      } catch (e) { health = { ok: false, error: String(e.message || e) } }
      return ok({ baseUrl: cfg.baseURL || `http://127.0.0.1:${cfg.port || 8787}/v1`, apiKey: cfg.apiKey || '', freeModels: cfg.freeModels || [], health })
    }

    case 'proxy_start': {
      const cfg = S.readJson(path.join(S.dataDir(), 'proxy.json'), {}) || {}
      const port = Number(args.port || process.env.PROXY_PORT || cfg.port || 8787)
      const expectedHash = keyHash(cfg.apiKey || '')
      const existing = await proxyHealth(port)
      if (existing && existing.service === 'workbuddy-openai-bridge') {
        if (!expectedHash || !existing.apiKeyHash || existing.apiKeyHash === expectedHash) {
          return ok({ started: false, alreadyRunning: true, pid: existing.pid, port, keyMatches: true })
        }
        // A bridge on the port holds a different key than the injected config:
        // ZCode would get 401 invalid_api_key on the first message. It is our
        // own local bridge, so restart it instead of leaving the mismatch.
        try { process.kill(existing.pid) } catch { /* already gone */ }
        await sleep(500)
      } else if (existing) {
        throw new Error(`端口 ${port} 已被其他服务占用（service=${existing.service || 'unknown'}），请换端口或先停掉它`)
      }
      const { pid, log, errlog } = launchBridge(port, cfg)
      // Give it a moment so the caller learns whether the key matches.
      await sleep(600)
      const health = await proxyHealth(port)
      return ok({
        started: true, pid, port, log, errlog,
        keyMatches: !expectedHash || !health || !health.apiKeyHash || health.apiKeyHash === expectedHash,
      })
    }

    /**
     * SessionStart auto-start. Starts the bridge only when the free-model
     * provider has actually been injected (proxy.json exists with an apiKey)
     * and autoStartProxy is enabled. Never throws — a cold start must not
     * break the session. Returns a short, secret-free status string.
     */
    case 'ensure_proxy': {
      try {
        if (state.autoStartProxy === false) return ok({ started: false, reason: 'disabled' })
        const cfg = S.readJson(path.join(S.dataDir(), 'proxy.json'), {}) || {}
        if (!cfg.apiKey) return ok({ started: false, reason: 'not-injected' })
        const port = Number(process.env.PROXY_PORT || cfg.port || 8787)
        const expectedHash = keyHash(cfg.apiKey)
        const existing = await proxyHealth(port)
        if (existing && existing.service === 'workbuddy-openai-bridge') {
          if (existing.apiKeyHash && existing.apiKeyHash !== expectedHash) {
            // Stale bridge from a previous launch/config: replace it so ZCode
            // does not hit invalid_api_key on the first free-model request.
            try { process.kill(existing.pid) } catch {}
            await sleep(400)
          } else {
            return ok({ started: false, alreadyRunning: true, pid: existing.pid, port })
          }
        } else if (existing) {
          return ok({ started: false, reason: 'port-in-use', port })
        }
        const { pid } = launchBridge(port, cfg)
        await sleep(500)
        const health = await proxyHealth(port)
        return ok({
          started: true, pid, port,
          running: Boolean(health && health.ok),
          keyMatches: !health || !health.apiKeyHash || health.apiKeyHash === expectedHash,
        })
      } catch (e) {
        return ok({ started: false, reason: 'error', error: String(e && e.message || e).slice(0, 200) })
      }
    }

    case 'config_get': {
      const { accessToken, refreshToken, ...safe } = state
      return ok({ state: safe, region, dataDir: S.dataDir() })
    }

    case 'config_set': {
      const patch = {}
      for (const key of ['cnBase', 'showCredits', 'autoRefreshMultipliers', 'multiplierRefreshHours', 'imageToolEnabled', 'videoToolEnabled', 'autoStartProxy', 'showSwitch', 'autoCheckin', 'autoRedeemGrowth', 'autoActivateToday']) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      // 兼容旧字段：autoCheckin 必须同时写进 pool.autoCheckin，否则自动签到
      // 判定（state.autoCheckin || pool.autoCheckin）会把关闭读成开启。
      if (patch.autoCheckin !== undefined) {
        patch.pool = { ...(state.pool || {}), autoCheckin: patch.autoCheckin === true }
      }
      S.writeState(patch)
      return ok({ region, updated: Object.keys(patch) })
    }

    case 'catalog_cache': return ok({ region, catalog: state.catalog?.[region] || null })

    // 按会话的积分消耗（钩子写，面板/挂件/MCP 读）
    case 'session_credits':
    case 'session_credits_summary': {
      return ok(CREDITS.summary(String(args.sessionId || process.env.ZCODE_SESSION_ID || '')))
    }
    case 'session_credits_recent': {
      return ok({ sessions: CREDITS.recent(args.limit || 20) })
    }
    case 'session_credits_apply': {
      return await CREDITS.apply({ event: args.event, sessionId: args.sessionId, gapMs: args.gapMs || 0 })
    }

    case 'reset': {
      for (const r of ['cn', 'global']) S.clearCredential(r)
      return ok({ reset: true })
    }

    default: throw new Error(`unknown action: ${action}`)
  }
}

module.exports = { dispatch, regionOf, credentialFor, safeCred }
