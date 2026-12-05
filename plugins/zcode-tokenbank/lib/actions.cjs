'use strict'
/** Shared action dispatcher used by both the MCP server and the CLI. */
const P = require('./portal.cjs')
const { api, PortalError, normalizeBaseUrl } = P

function baseOf(args = {}) {
  return normalizeBaseUrl(args.baseUrl || process.env.TOKENBANK_BASE_URL || process.env.ZCODE_TOKENBANK_BASE_URL || P.DEFAULT_BASE_URL)
}

async function dispatch(action, args = {}) {
  const baseUrl = baseOf(args)
  const token = () => P.requireToken()
  const ok = (extra = {}) => ({ ok: true, ...extra })
  switch (action) {
    case 'status': {
      const identity = P.readIdentity()
      if (!P.identityLive(identity)) return ok({ loggedIn: false, baseUrl, portalUrl: baseUrl })
      try {
        const data = await api.me(baseUrl, identity.sessionToken)
        return ok({
          loggedIn: true, baseUrl, portalUrl: baseUrl, email: identity.email || '',
          user: data?.user ?? null, account: data?.account ?? null,
          depositCount: data?.deposit_count, activeKeyCount: data?.active_key_count,
          depositRateMicros: data?.deposit_rate_micros,
          platformCredentialCount: data?.platform_credential_count,
          expiresAtMS: identity.expiresAtMS || 0,
        })
      } catch (e) {
        if (e instanceof PortalError && (e.status === 401 || e.status === 403)) return ok({ loggedIn: false, expired: true, baseUrl })
        throw e
      }
    }
    case 'pair_start': {
      const d = await api.pairStart(baseUrl)
      if (!d?.code) throw new PortalError('pair start failed: no code returned')
      const url = baseUrl + '/?pair=' + encodeURIComponent(d.code)
      return ok({ code: d.code, expiresIn: d.expires_in ?? 300, loginUrl: url, instructions: 'Open loginUrl in your browser, complete WeChat QR / email login on TokenBank, then call tokenbank_pair_poll with the code.' })
    }
    case 'pair_poll': {
      const code = String(args.code ?? '').trim()
      if (!/^[0-9a-f]{64}$/.test(code)) throw new PortalError('invalid pair code (expected 64 lowercase hex chars)')
      const d = await api.pairPoll(baseUrl, code)
      if (d?.status !== 'confirmed' || !d.session_token) return ok({ status: d?.status || 'unknown' })
      const prev = P.readIdentity() || {}
      P.writeIdentity({
        email: prev.email || '', sessionToken: d.session_token,
        expiresAtMS: Date.now() + (Number(d.session_expires_ms) || 0), accessKey: prev.accessKey || '',
      })
      let user = null
      try { user = (await api.me(baseUrl, d.session_token))?.user ?? null } catch { /* non-fatal */ }
      return ok({ status: 'confirmed', user })
    }
    case 'captcha': return ok(await api.captcha(baseUrl))
    case 'login_logout': {
      const identity = P.readIdentity()
      if (P.identityLive(identity)) { try { await api.logout(baseUrl, identity.sessionToken) } catch { /* best effort */ } }
      P.clearIdentity()
      return ok({ loggedOut: true })
    }
    case 'login_captcha': {
      const d = await api.captcha(baseUrl)
      return ok({ captchaId: d?.captcha_id, image: d?.image })
    }
    case 'login_email_send_code': {
      const d = await api.sendCode(baseUrl, String(args.email || ''), 'login')
      return ok({ sent: true, data: d, note: 'If you already have a password, use tokenbank_login_email; email-code login is not exposed by the portal API.' })
    }
    case 'login_email': {
      const d = await api.loginWithSession(baseUrl, {
        email: args.email, password: args.password, captchaId: args.captchaId, captchaCode: args.captchaCode,
      })
      if (!d.sessionToken) throw new PortalError('login succeeded but no session cookie returned')
      const prev = P.readIdentity() || {}
      P.writeIdentity({
        email: String(args.email || ''), sessionToken: d.sessionToken,
        expiresAtMS: Date.now() + d.sessionExpiresMS, accessKey: prev.accessKey || '',
        ...(args.savePassword ? { password: String(args.password || '') } : {}),
      })
      return ok({ user: d.user })
    }
    case 'register_send_code': return ok(await api.sendCode(baseUrl, String(args.email || ''), args.purpose || 'register'))
    case 'register': {
      const d = await api.registerWithSession(baseUrl, args)
      if (!d.sessionToken) throw new PortalError('register succeeded but no session cookie returned')
      P.writeIdentity({
        email: String(args.email || ''), sessionToken: d.sessionToken,
        expiresAtMS: Date.now() + d.sessionExpiresMS, accessKey: d.accessKey || '',
      })
      return ok({ user: d.user, accessKey: d.accessKey })
    }
    case 'me': return ok({ data: await api.me(baseUrl, token()) })
    case 'groups': return ok({ groups: (await api.groups(baseUrl, token()))?.groups ?? [] })
    case 'models': {
      const d = await api.models(baseUrl, token())
      return ok({ models: Array.isArray(d) ? d : (d?.groups ?? []) })
    }
    case 'gateway_models': {
      const identity = P.readIdentity()
      const accessKey = String(args.accessKey || identity?.accessKey || '')
      if (!accessKey) throw new PortalError('no access key — supply accessKey or log in with a fresh session')
      return ok({ models: await api.gatewayModels(baseUrl, accessKey) })
    }
    case 'deposits_list': return ok({ deposits: (await api.deposits(baseUrl, token()))?.deposits ?? [] })
    case 'deposits_add': {
      const keys = Array.isArray(args.keys) ? args.keys.map(k => String(k).trim()).filter(Boolean) : []
      if (!keys.length) throw new PortalError('keys must be a non-empty array')
      if (args.groupId == null) {
        const results = []
        for (const key of keys) results.push(await api.autoDeposit(baseUrl, token(), key))
        return ok({ auto: true, results })
      }
      return ok({ result: await api.addDeposit(baseUrl, token(), Number(args.groupId), keys) })
    }
    case 'deposits_remove': return ok({ result: await api.removeDeposit(baseUrl, token(), args.id) })
    case 'deposits_status': return ok({ result: await api.setDepositStatus(baseUrl, token(), args.id, Boolean(args.enabled)) })
    case 'checkin_status': return ok({ data: await api.checkinStatus(baseUrl, token()) })
    case 'checkin': return ok({ data: await api.checkin(baseUrl, token()) })
    case 'market': return ok({ data: await api.market(baseUrl, token(), Number(args.historyBuckets) || 0) })
    case 'word_account': return ok({ data: await api.wordAccount(baseUrl, token()) })
    case 'ledger': return ok({ data: await api.ledger(baseUrl, token(), Number(args.page) || 1, Number(args.pageSize) || 20) })
    case 'leaderboard': return ok({ data: await api.leaderboard(baseUrl, token(), args.period || 'week') })
    case 'buy': {
      const amount = Number(args.amountUsd)
      if (!(amount >= 0.01)) throw new PortalError('amountUsd must be >= 0.01')
      return ok({ data: await api.buy(baseUrl, token(), Math.round(amount * 1e9)) })
    }
    case 'sell': {
      const amount = Number(args.amountWc)
      if (!(amount > 0)) throw new PortalError('amountWc must be > 0')
      return ok({ data: await api.sell(baseUrl, token(), Math.round(amount * 1e9)) })
    }
    case 'promo': return ok({ data: await api.promo(baseUrl, token()) })
    case 'recharge_config': return ok({ data: await api.rechargeConfig(baseUrl, token()) })
    case 'notifications': return ok({ data: await api.notifications(baseUrl, token(), Number(args.page) || 1, Number(args.pageSize) || 10) })
    case 'unread_count': return ok({ data: await api.unreadCount(baseUrl, token()) })
    case 'notification_read': return ok({ data: await api.markRead(baseUrl, token(), args.id) })
    case 'feedback': return ok({ data: await api.feedback(baseUrl, token(), String(args.type || 'other'), String(args.content || '').slice(0, 2000)) })
    default: throw new PortalError(`unknown action: ${action}`)
  }
}

module.exports = { dispatch, baseOf }
