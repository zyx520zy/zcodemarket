#!/usr/bin/env node
'use strict'
/**
 * Regression tests for the chat-bar "添加账号 / 扫码登录" shortcut, executed
 * against the REAL injected renderer via a tiny DOM shim (no jsdom dependency).
 *
 * Verifies the shortcut renders, region selection starts a login, polling a
 * successful login refreshes the badge, and — crucially — that no token ever
 * reaches the rendered HTML or the network payloads from the renderer.
 *
 *   node tests/chat-badge-login.cjs
 */
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const vm = require('vm')

const RENDERER = path.join(__dirname, '..', 'scripts', 'switch-badge-renderer.js')
let failed = 0
function check (name, fn) {
  try { fn(); console.log('ok  -', name) } catch (e) { failed++; console.log('FAIL-', name, '\n     ', (e && e.stack) || e) }
}

// ---------- 极简 DOM shim（只覆盖渲染器用到的接口） ----------

function makeEl (tag = 'div') {
  const el = {
    tagName: tag, id: '', isConnected: false, innerHTML: '', textContent: '',
    style: { cssText: '' }, dataset: {}, title: '',
    classList: {
      _s: new Set(),
      add (...c) { c.forEach((x) => this._s.add(x)) },
      remove (...c) { c.forEach((x) => this._s.delete(x)) },
      toggle (c, on) { if (on === undefined) on = !this._s.has(c); on ? this._s.add(c) : this._s.delete(c) },
      contains (c) { return this._s.has(c) },
    },
    _listeners: {},
    addEventListener (type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn) },
    removeEventListener () {},
    setPointerCapture () {}, releasePointerCapture () {},
    getBoundingClientRect () { return { left: 0, top: 0, right: 500, bottom: 40, width: 500, height: 40 } },
    appendChild (c) { this.firstChild = c; return c },
    insertBefore (c) { this.firstChild = c; return c },
    querySelector () { return null }, querySelectorAll () { return [] },
    contains () { return true },
    fire (type, ev) { for (const fn of this._listeners[type] || []) fn(ev) },
  }
  return el
}

function makeShadow () {
  const shadow = {
    adoptedStyleSheets: [], innerHTML: '', firstChild: null,
    _els: new Map(),
    appendChild (c) { this.firstChild = c; return c },
    insertBefore (c) { this.firstChild = c; return c },
    querySelector (sel) {
      if (!this._els.has(sel)) this._els.set(sel, makeEl())
      return this._els.get(sel)
    },
    querySelectorAll () { return [] },
  }
  return shadow
}

function createWorld ({ fetchImpl }) {
  const shadows = []
  const document = {
    body: makeEl('body'),
    createElement (tag) {
      const el = makeEl(tag)
      el.attachShadow = () => {
        const s = makeShadow()
        shadows.push(s)
        return s
      }
      return el
    },
    getElementById: () => null, // 首次注入没有旧 host
    querySelector: (sel) => (sel.includes('chat-composer') ? makeEl('form') : null),
    addEventListener () {},
  }
  const storage = new Map()
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }
  const calls = []
  const fetch = async (url, opts) => {
    calls.push({ url, method: opts && opts.method, body: opts && opts.body ? JSON.parse(opts.body) : null })
    return { ok: true, status: 200, json: async () => fetchImpl(url, opts) }
  }
  const timers = []
  const sandbox = {
    document, localStorage, fetch, console,
    window: {}, navigator: { clipboard: { writeText: async () => {} } },
    innerWidth: 1200, innerHeight: 800,
    CSSStyleSheet: class { replaceSync () {} },
    setInterval: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t },
    clearInterval: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1) },
    setTimeout: (fn, ms) => ({ fn, ms }), clearTimeout () {},
    addEventListener () {},
    ResizeObserver: undefined,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(RENDERER, 'utf8').replace('__SWITCH_PORT__', '57322'), sandbox)
  const shadow = shadows[0]
  if (!shadow) throw new Error('renderer did not attach a shadow root')
  return { sandbox, shadow, calls, timers }
}

function click (shadow, dataset) {
  const target = { dataset }
  const path = [target]
  const ev = { stopPropagation () {}, composedPath: () => path, target }
  shadow._els.get('.pop').fire('click', ev)
}

const popHtml = (w) => w.shadow._els.get('.pop').innerHTML

// ---------- 测试 ----------

check('renderer: 添加账号 shortcut is present in the account list', () => {
  const w = createWorld({ fetchImpl: () => ({}) })
  w.sandbox.__zcbWorkbuddySwitch.update({ regions: { cn: [{ accountId: 'a1', nickname: '甲', active: true }], global: [] }, credits: { accounts: {} } })
  const html = popHtml(w)
  assert.ok(html.includes('data-add="1"'), 'missing add-account shortcut')
  assert.ok(html.includes('添加账号'))
})

check('renderer: no token/secret is ever rendered', () => {
  const secret = 'sk-SUPERSECRET-TOKEN'
  const w = createWorld({ fetchImpl: () => ({}) })
  w.sandbox.__zcbWorkbuddySwitch.update({ regions: { cn: [{ accountId: 'a1', accessToken: secret, nickname: '甲', active: true }], global: [] }, credits: { accounts: {} } })
  const html = popHtml(w)
  assert.ok(!html.includes(secret), 'token leaked into rendered HTML')
})

;(async () => {
  await new Promise((resolve) => setImmediate(resolve))

  let pendingPoll = true
  const flow = await new Promise((resolve) => {
    const w = createWorld({
      fetchImpl: (url) => {
        if (url.includes('/login/start')) return { ok: true, loginId: 'L1', verificationUri: 'https://example.com/login?state=abc', expiresIn: 600, opened: true, region: 'cn' }
        if (url.includes('/login/poll')) return pendingPoll ? { ok: true, done: false } : { ok: true, done: true, added: true, message: '已添加「乙」' }
        if (url.includes('/login/reopen')) return { ok: true, opened: true }
        if (url.includes('/refresh')) return { ok: true }
        return { ok: true }
      },
    })
    w.sandbox.__zcbWorkbuddySwitch.update({ regions: { cn: [], global: [] }, credits: { accounts: {} } })
    click(w.shadow, { add: '1' })
    const chooseHtml = popHtml(w)
    if (!chooseHtml.includes('data-choose="cn"')) return resolve({ ok: false, why: 'no region chooser' })
    click(w.shadow, { choose: 'cn' })
    setTimeout(() => {
      const startCall = w.calls.find((c) => c.url.includes('/login/start'))
      if (!startCall || startCall.body.region !== 'cn') return resolve({ ok: false, why: 'wrong start payload' })
      const waiting = popHtml(w)
      if (!waiting.includes('https://example.com/login?state=abc')) return resolve({ ok: false, why: 'no verification link' })
      pendingPoll = false
      const pollTimer = w.timers.find((t) => t.ms === 2000)
      if (!pollTimer) return resolve({ ok: false, why: 'no poll timer' })
      Promise.resolve(pollTimer.fn()).then(() => {
        setTimeout(() => {
          const pollCall = w.calls.find((c) => c.url.includes('/login/poll'))
          const refreshCall = w.calls.find((c) => c.url.includes('/refresh'))
          resolve({
            ok: !!(pollCall && pollCall.body.loginId === 'L1' && refreshCall),
            why: `poll=${JSON.stringify(pollCall)} refresh=${!!refreshCall}`,
            html: popHtml(w),
            calls: w.calls,
          })
        }, 10)
      })
    }, 10)
  })
  check('flow: region select → login start → poll success → refresh', () => {
    assert.ok(flow.ok, flow.why)
    assert.ok(flow.html.includes('已添加「乙」'), 'success message not shown')
    assert.ok(!flow.html.includes('SUPERSECRET'), 'token leaked')
    assert.ok(!flow.calls.some((c) => JSON.stringify(c.body || '').includes('accessToken')), 'renderer sent a token over the wire')
  })

  check('source: renderer calls all four login endpoints and no token fields', () => {
    const src = fs.readFileSync(RENDERER, 'utf8')
    for (const ep of ['/login/start', '/login/poll', '/login/reopen', '/login/cancel']) {
      assert.ok(src.includes(ep), `renderer missing ${ep}`)
    }
    assert.ok(!/accessToken|refreshToken/.test(src), 'renderer source references token fields')
  })

  check('source: daemon registers login routes and uses sanitized region', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'switch-badge.cjs'), 'utf8')
    for (const ep of ['/login/start', '/login/poll', '/login/reopen', '/login/cancel']) {
      assert.ok(src.includes(`url.pathname === '${ep}'`), `daemon missing route ${ep}`)
    }
    assert.ok(src.includes("payload.region === 'global' ? 'global' : 'cn'"), 'login region not sanitized')
  })

  console.log(failed ? `\nchat-badge-login: ${failed} failed` : '\nchat-badge-login: all passed')
  if (failed) process.exitCode = 1
})().catch((e) => { console.error(e); process.exitCode = 1 })
