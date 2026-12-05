'use strict'
/**
 * zcode-tokenbank — stdio MCP server (zero dependencies, Node 18+).
 * Exposes TokenBank (https://bank.skillpie.cn) as MCP tools for ZCode.
 * Wire protocol: newline-delimited JSON-RPC 2.0 (same as auto-continue plugin).
 */
const { dispatch } = require('../lib/actions.cjs')
const { identityPath, dataDir } = require('../lib/portal.cjs')

const SERVER_INFO = { name: 'zcode-tokenbank', version: '0.1.0' }

const text = (s) => ({ content: [{ type: 'text', text: s }], isError: false })
const textErr = (s) => ({ content: [{ type: 'text', text: s }], isError: true })
const jsonResult = (data) => text(JSON.stringify(data, null, 2))

const TOOLS = [
  {
    name: 'tokenbank_status',
    description: 'Check login status, account balance and TokenBank portal URL. Call this first to see whether pairing is needed.',
    inputSchema: { type: 'object', properties: {} },
    async run() { const d = await dispatch('status'); return jsonResult(d) },
  },
  {
    name: 'tokenbank_pair_start',
    description: 'Start pair-login: returns a 64-hex code and a loginUrl. Ask the user to open loginUrl in a browser, log in on TokenBank (WeChat QR / email), then call tokenbank_pair_poll with the code. The code expires in about 5 minutes.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const d = await dispatch('pair_start')
      return text(`请将下面的链接用浏览器打开并完成登录（微信扫码或邮箱登录），随后把配对码交给我调用 tokenbank_pair_poll：\n${d.loginUrl}\n配对码：${d.code}\n有效期约 ${d.expiresIn} 秒。`)
    },
  },
  {
    name: 'tokenbank_pair_poll',
    description: 'Poll the pairing result. Pass the 64-hex code from tokenbank_pair_start. status=confirmed means login succeeded and the session was saved locally.',
    inputSchema: { type: 'object', properties: { code: { type: 'string', description: '64-hex pairing code' } }, required: ['code'] },
    async run(args) { const d = await dispatch('pair_poll', args); return jsonResult(d) },
  },
  {
    name: 'tokenbank_logout',
    description: 'Log out of TokenBank and delete the locally stored session token.',
    inputSchema: { type: 'object', properties: {} },
    async run() { const d = await dispatch('login_logout'); return text('已退出 TokenBank，本地会话已清除。' + JSON.stringify(d)) },
  },
  {
    name: 'tokenbank_login_email',
    description: 'Email + password login as a fallback when pair-login is unavailable. Get captchaId/image via tokenbank_captcha first.',
    inputSchema: { type: 'object', properties: {
      email: { type: 'string' }, password: { type: 'string' },
      captchaId: { type: 'string' }, captchaCode: { type: 'string' }, savePassword: { type: 'boolean' },
    }, required: ['email', 'password'] },
    async run(args) { return jsonResult(await dispatch('login_email', args)) },
  },
  {
    name: 'tokenbank_captcha',
    description: 'Fetch a captcha (captchaId + base64 image) for email/password login.',
    inputSchema: { type: 'object', properties: {} },
    async run() { const d = await dispatch('login_captcha'); return jsonResult(d) },
  },
  {
    name: 'tokenbank_send_code',
    description: 'Send an email verification code for registration.',
    inputSchema: { type: 'object', properties: { email: { type: 'string' }, purpose: { type: 'string' } }, required: ['email'] },
    async run(args) { return jsonResult(await dispatch('register_send_code', args)) },
  },
  {
    name: 'tokenbank_register',
    description: 'Register a TokenBank account with an email verification code; a free API key and $5 credit are granted on signup.',
    inputSchema: { type: 'object', properties: {
      email: { type: 'string' }, code: { type: 'string' }, password: { type: 'string' }, displayName: { type: 'string' },
    }, required: ['email', 'code', 'password'] },
    async run(args) { return jsonResult(await dispatch('register', args)) },
  },
  {
    name: 'tokenbank_me',
    description: 'Get full account info: user, balance/account, deposit count, active key count, deposit rate.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('me')) },
  },
  {
    name: 'tokenbank_checkin',
    description: 'Daily check-in: claim free balance. Check status with tokenbank_checkin_status first.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('checkin')) },
  },
  {
    name: 'tokenbank_checkin_status',
    description: 'Check today\'s check-in status.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('checkin_status')) },
  },
  {
    name: 'tokenbank_market',
    description: 'Get the token (wordcoin) market price; historyBuckets optionally requests price history.',
    inputSchema: { type: 'object', properties: { historyBuckets: { type: 'number' } } },
    async run(args) { return jsonResult(await dispatch('market', args)) },
  },
  {
    name: 'tokenbank_word_account',
    description: 'Get token holdings, PnL and trading limits.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('word_account')) },
  },
  {
    name: 'tokenbank_ledger',
    description: 'Get token transaction ledger (paginated).',
    inputSchema: { type: 'object', properties: { page: { type: 'number' }, pageSize: { type: 'number' } } },
    async run(args) { return jsonResult(await dispatch('ledger', args)) },
  },
  {
    name: 'tokenbank_leaderboard',
    description: 'Get token trading leaderboard (week or all time).',
    inputSchema: { type: 'object', properties: { period: { type: 'string', enum: ['week', 'all'] } } },
    async run(args) { return jsonResult(await dispatch('leaderboard', args)) },
  },
  {
    name: 'tokenbank_buy',
    description: 'Buy tokens at market price. amountUsd is the USD amount to spend (minimum 0.01). This spends real balance — confirm with the user first.',
    inputSchema: { type: 'object', properties: { amountUsd: { type: 'number' } }, required: ['amountUsd'] },
    async run(args) { return jsonResult(await dispatch('buy', args)) },
  },
  {
    name: 'tokenbank_sell',
    description: 'Sell tokens at market price. amountWc is the token amount. This is a real trade — confirm with the user first.',
    inputSchema: { type: 'object', properties: { amountWc: { type: 'number' } }, required: ['amountWc'] },
    async run(args) { return jsonResult(await dispatch('sell', args)) },
  },
  {
    name: 'tokenbank_deposits_list',
    description: 'List deposited API-key credentials.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('deposits_list')) },
  },
  {
    name: 'tokenbank_deposits_add',
    description: 'Deposit API keys so idle quota converts to permanent balance. With groupId omitted the platform auto-detects the provider group.',
    inputSchema: { type: 'object', properties: {
      groupId: { type: 'number' }, keys: { type: 'array', items: { type: 'string' } },
    }, required: ['keys'] },
    async run(args) { return jsonResult(await dispatch('deposits_add', args)) },
  },
  {
    name: 'tokenbank_deposits_remove',
    description: 'Remove a deposited credential by id.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    async run(args) { return jsonResult(await dispatch('deposits_remove', args)) },
  },
  {
    name: 'tokenbank_deposits_status',
    description: 'Enable or disable a deposited credential by id.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' }, enabled: { type: 'boolean' } }, required: ['id', 'enabled'] },
    async run(args) { return jsonResult(await dispatch('deposits_status', args)) },
  },
  {
    name: 'tokenbank_models',
    description: 'List the TokenBank model catalog (provider groups and models).',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('models')) },
  },
  {
    name: 'tokenbank_gateway_models',
    description: 'Query the OpenAI-compatible /v1/models list using a TokenBank access key (defaults to the key captured at login).',
    inputSchema: { type: 'object', properties: { accessKey: { type: 'string' } } },
    async run(args) { return jsonResult(await dispatch('gateway_models', args)) },
  },
  {
    name: 'tokenbank_groups',
    description: 'List credential provider groups.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('groups')) },
  },
  {
    name: 'tokenbank_recharge_config',
    description: 'Get recharge configuration (payment methods, limits).',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('recharge_config')) },
  },
  {
    name: 'tokenbank_promo',
    description: 'Get referral/promo summary (code, referred users, rewards).',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('promo')) },
  },
  {
    name: 'tokenbank_notifications',
    description: 'List portal notifications (paginated).',
    inputSchema: { type: 'object', properties: { page: { type: 'number' }, pageSize: { type: 'number' } } },
    async run(args) { return jsonResult(await dispatch('notifications', args)) },
  },
  {
    name: 'tokenbank_unread_count',
    description: 'Get unread notification count.',
    inputSchema: { type: 'object', properties: {} },
    async run() { return jsonResult(await dispatch('unread_count')) },
  },
  {
    name: 'tokenbank_notification_read',
    description: 'Mark a notification as read.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] },
    async run(args) { return jsonResult(await dispatch('notification_read', args)) },
  },
  {
    name: 'tokenbank_feedback',
    description: 'Submit feedback to TokenBank (type: bug|feature|experience|other).',
    inputSchema: { type: 'object', properties: { type: { type: 'string' }, content: { type: 'string' } }, required: ['content'] },
    async run(args) { return jsonResult(await dispatch('feedback', args)) },
  },
]

const toolMap = new Map(TOOLS.map(t => [t.name, t]))

function dispatchRpc(id, method, params) {
  switch (method) {
    case 'initialize':
      return Promise.resolve({
        protocolVersion: params && params.protocolVersion ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      })
    case 'ping': return Promise.resolve({})
    case 'tools/list':
      return Promise.resolve({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) })
    case 'tools/call': {
      const name = params && params.name
      const tool = toolMap.get(name)
      if (!tool) return Promise.resolve(textErr(`Unknown tool: ${name}`))
      return Promise.resolve().then(() => tool.run((params && params.arguments) || {}))
        .catch(err => textErr(`Tool failed: ${err && err.message ? err.message : err}`))
    }
    case 'resources/list': return Promise.resolve({ resources: [] })
    case 'prompts/list': return Promise.resolve({ prompts: [] })
    default:
      return id === undefined ? Promise.resolve(undefined)
        : Promise.resolve({ error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

function main() {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      Promise.resolve(dispatchRpc(msg.id, msg.method, msg.params)).then((result) => {
        if (msg.id !== undefined && msg.id !== null && result !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
        }
      })
    }
  })
  process.stdin.on('end', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
}

if (require.main === module) main()
module.exports = { TOOLS, dispatchRpc, SERVER_INFO, identityPath, dataDir }
