#!/usr/bin/env node
'use strict'
/** TokenBank CLI for ZCode — same engine as the MCP server, usable from Bash/skills. */
const { dispatch } = require('../lib/actions.cjs')
const P = require('../lib/portal.cjs')

function help() {
  return `TokenBank CLI for ZCode — connects to https://bank.skillpie.cn

Usage: node tokenbank.cjs <action> [--key value ...] [--base-url URL]

Login:
  status                  Login status + balance (call this first)
  pair_start              Start browser pair-login → returns loginUrl + code
  pair_poll --code HEX    Complete pair-login with the 64-hex code
  login_logout            Clear local session
  captcha                 Captcha for email login (alias: login_captcha)
  login_email --email E --password P [--captchaId ID --captchaCode C] [--save-password]
  login_email_send_code --email E   Send a login-purpose email code (if supported)
  register_send_code --email E      Email verification code for registration
  register --email E --code C --password P [--displayName N]

Account:
  me                      Full account info
  checkin_status          Today's check-in status
  checkin                 Daily check-in (claim free balance)
  notifications           [--page N --pageSize N]
  unread_count
  notification_read --id N
  recharge_config
  promo
  feedback --content TEXT [--type bug|feature|experience|other]
  groups
  models                  TokenBank model catalog
  gateway_models          [--accessKey KEY] OpenAI-compatible model list

Token trading:
  market [--historyBuckets N]
  word_account
  ledger [--page N --pageSize N]
  leaderboard [--period week|all]
  buy --amountUsd N       (minimum 0.01; spends real balance)
  sell --amountWc N       (real trade)

Credentials:
  deposits_list
  deposits_add --keys K1 K2 [--groupId N]
  deposits_remove --id N
  deposits_status --id N --enabled true|false

Options:
  --base-url URL          Override portal URL (default TOKENBANK_BASE_URL or https://bank.skillpie.cn)
  --json                  Print raw JSON
  --help                  This help

Session is stored at ${P.identityPath()}; no key material is echoed back.`
}

function parseArgv(argv) {
  const args = {}
  let action = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') { args._json = true; continue }
    if (a === '--help' || a === '-h') { args._help = true; continue }
    if (a === '--save-password') { args.savePassword = true; continue }
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (key === 'keys') {
        const values = []
        while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) values.push(argv[++i])
        args.keys = values
      } else if (next !== undefined && !next.startsWith('--')) {
        args[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = next
        i++
      } else {
        args[key] = true
      }
    } else if (!action) action = a
  }
  return { action, args }
}

async function main() {
  const { action, args } = parseArgv(process.argv.slice(2))
  if (args._help || !action) { console.log(help()); process.exit(0) }
  if (args.baseUrl) args.baseUrl = args.baseUrl
  try {
    const data = await dispatch(action, args)
    if (args._json) console.log(JSON.stringify(data, null, 2))
    else if (action === 'pair_start' && data.loginUrl) {
      console.log(`在浏览器打开：${data.loginUrl}\n配对码：${data.code}（约 ${data.expiresIn} 秒内有效）\n登录后执行：node tokenbank.cjs pair_poll --code ${data.code}`)
    } else if (typeof data === 'object') {
      console.log(JSON.stringify(data, null, 2))
    } else console.log(String(data))
  } catch (err) {
    console.error(`[tokenbank] ${err.message || err}`)
    process.exitCode = 1
  }
}

main()
