'use strict'
/**
 * zcode-workbuddy-connect — stdio MCP server (zero dependencies, Node 18+).
 * Newline-delimited JSON-RPC 2.0, matching ZCode's MCP transport.
 * Exposes WorkBuddy account/model/credit tools plus an MCP-App settings panel.
 */
const fs = require('fs')
const path = require('path')
const { dispatch } = require('../lib/actions.cjs')

const SERVER_INFO = { name: 'zcode-workbuddy-connect', version: '0.5.1' }
const PANEL_URI = 'ui://zcode-workbuddy-connect/panel.html'
const PANEL_MIME = 'text/html;profile=mcp-app'
const PANEL_FILE = path.join(__dirname, '..', 'ui', 'panel.html')

const REGION = {
  type: 'string', enum: ['cn', 'global'],
  description: 'cn = 国内版 CodeBuddy/WorkBuddy；global = WorkBuddy 国际版',
}
function regionProps() { return { region: REGION } }

// Tool metadata: target the MCP-App panel and expose results to both model and app.
function meta(ui = true) {
  return ui ? {
    ui: { resourceUri: PANEL_URI, visibility: ['model', 'app'] },
    'ui/resourceUri': PANEL_URI,
  } : undefined
}

function tool(name, description, properties, required = [], ui = true) {
  return { name, description, inputSchema: { type: 'object', properties, required }, _meta: meta(ui) }
}

const TOOLS = [
  tool('workbuddy_status', '查看 WorkBuddy 国内版/国际版的登录状态与剩余积分；开始前先调用它。', regionProps()),
  tool('workbuddy_doctor', '诊断 WorkBuddy 凭证来源与配置（不输出令牌），排查为何未登录。', {}),
  tool('workbuddy_login_start', '开始扫码登录：返回一个授权链接；国内版在 WorkBuddy 客户端扫码，国际版在网页完成登录。请用 ui/open-link 或可点击链接让用户打开它。', {
    ...regionProps(), base: { type: 'string', description: '可选：国际版指定 workbuddy.ai / codebuddy.ai 品牌域；国内版忽略' },
  }, ['region']),
  tool('workbuddy_login_poll', '轮询一次扫码登录结果；登录后自动把账号加入账号池并设为当前账号。', {
    ...regionProps(), loginId: { type: 'string' },
  }, ['region', 'loginId']),
  tool('workbuddy_login_cancel', '取消一次扫码登录会话。', {
    ...regionProps(), loginId: { type: 'string' },
  }, ['region', 'loginId']),
  tool('workbuddy_login', '保存 WorkBuddy accessToken 到插件私有存储；令牌只落盘到插件私有数据目录（ZCODE_PLUGIN_DATA）的 auth.<region>.json。', {
    ...regionProps(),
    accessToken: { type: 'string', description: 'WorkBuddy/CodeBuddy 访问令牌' },
    uid: { type: 'string' }, enterpriseId: { type: 'string' }, nickname: { type: 'string' },
    domain: { type: 'string', description: '令牌所属域（如 workbuddy.cn / workbuddy.ai / codebuddy.ai）；省略时按 region 取默认域' },
  }, ['region', 'accessToken']),
  tool('workbuddy_logout', '清除本插件保存的 WorkBuddy 凭证（不影响桌面端登录）。', regionProps(), ['region']),
  tool('workbuddy_models', '从 WorkBuddy 拉取最新模型目录、倍率与活动；结果缓存到本地。', {
    ...regionProps(), identity: { type: 'string', enum: ['product', 'cli', 'app'] },
  }),
  tool('workbuddy_credits', '查询 WorkBuddy 账号剩余积分、加量包与即将过期包。', regionProps()),
  tool('workbuddy_checkin_status', '查询今日签到状态。', regionProps()),
  tool('workbuddy_checkin', '执行 WorkBuddy 每日签到领取积分。', regionProps()),
  tool('workbuddy_busy', '查询模型繁忙程度（国内区；上游一次最多 50 个）。', {
    ...regionProps(), model: { type: 'string' },
    models: { type: 'array', items: { type: 'string' }, description: '批量查询的模型 id；省略时用 model 或 wb-lite' },
  }),
  tool('workbuddy_chat', '使用你自己的 WorkBuddy 额度发起一次对话（非流式），返回回答文本与用量。', {
    ...regionProps(), prompt: { type: 'string' }, model: { type: 'string' },
    maxTokens: { type: 'number' }, effort: { type: 'string' },
  }, ['region', 'prompt']),
  tool('workbuddy_pool_list', '查看账号池成员与顺序。', regionProps()),
  tool('workbuddy_pool_add', '把账号加入池（保存其凭证到本地 vault）。此操作会存储明文令牌，请告知用户风险。', {
    ...regionProps(), accountId: { type: 'string' }, accessToken: { type: 'string' },
    uid: { type: 'string' }, enterpriseId: { type: 'string' }, nickname: { type: 'string' },
    domain: { type: 'string', description: '令牌所属域；省略时按 region 取默认域（国内 workbuddy.cn / 国际 workbuddy.ai）' },
  }, ['region', 'accountId', 'accessToken']),
  tool('workbuddy_pool_remove', '从账号池移除账号。', { ...regionProps(), accountId: { type: 'string' } }, ['region', 'accountId']),
  tool('workbuddy_pool_set', '设置账号池开关与顺序。', {
    ...regionProps(), enabled: { type: 'boolean' }, autoCheckin: { type: 'boolean' },
    orderAccountIds: { type: 'string', description: '逗号分隔的 accountId 顺序' },
  }),
  tool('workbuddy_pool_checkin', '对账号池中所有账号批量签到。', regionProps()),
  tool('workbuddy_pool_import', '批量导入账号：粘贴令牌（每行一个，支持 uid:token）或 WorkBuddy 账号 JSON。导入后代理会自动轮用这些账号调用免费模型。', {
    ...regionProps(), text: { type: 'string', description: '令牌列表或账号 JSON' },
  }, ['region', 'text']),
  tool('workbuddy_pool_from_desktop', '从本机 WorkBuddy 桌面端凭证文件导入其中所有账号到账号池。', regionProps()),
  tool('workbuddy_pool_enable', '启用或停用账号池中的某个账号。', {
    ...regionProps(), accountId: { type: 'string' }, enabled: { type: 'boolean' },
  }, ['region', 'accountId']),
  tool('workbuddy_pool_test', '逐个调用积分接口测试账号池中每个账号是否可用，返回剩余积分并清除其冷却状态。', regionProps()),
  tool('workbuddy_pool_overview', '查看账号池总览（含冷却/耗尽状态与最近的自动挑号结果），不输出令牌。', {}),
  tool('workbuddy_switch_events', '查看最近的自动挑号/手动切换结果（从哪个账号换到哪个、原因、是否成功），不输出令牌。', {}),
  tool('workbuddy_pool_reset_runtime', '清除账号池的限流/耗尽记录，让所有账号重新可用。', {}),
  tool('workbuddy_pool_activate', '一键切换当前使用的账号（免费模型代理下一次请求即生效）。', {
    ...regionProps(), accountId: { type: 'string', description: '账号池中要启用为当前账号的 accountId' },
  }, ['region', 'accountId']),
  tool('workbuddy_daily_status', '查看四项自动任务的开关与今日进度：账号池自动挑号、每天自动签到、自动兑换成长奖励、自动点亮「今日活跃」。不输出令牌。', {}),
  tool('workbuddy_daily_toggle', '开启或关闭一项自动任务。pool=账号池自动挑号；checkin=每天自动签到（仅国内版）；redeem=自动兑换成长奖励；activate=自动点亮「今日活跃」。签到/兑换/点亮会写入你的账号，默认全部关闭。', {
    key: { type: 'string', enum: ['pool', 'checkin', 'redeem', 'activate'] },
    value: { type: 'boolean' },
  }, ['key', 'value']),
  tool('workbuddy_daily_run', '立即执行每日任务，不受自动开关影响；只处理今天尚未完成的账号，重复运行不会重复写。', {
    capability: { type: 'string', enum: ['checkin', 'redeem', 'activate'] },
    ...regionProps(),
  }),
  tool('workbuddy_free_models_refresh', '扫描所有账号的免费模型（倍率=0），更新 ZCode 模型下拉框中的免费模型列表。添加新账号后调用它即可自动导入新账号的免费模型。', {}),
  tool('workbuddy_proxy_status', '查看本地免费模型代理的运行状态、API Key 和可用模型。', {}),
  tool('workbuddy_proxy_start', '启动本地免费模型代理（若未运行）。', { port: { type: 'number' } }),
  tool('workbuddy_config_get', '查看本插件配置（令牌已脱敏）。', {}),
  tool('workbuddy_config_set', '修改本插件配置。', {
    cnBase: { type: 'string' }, showCredits: { type: 'boolean' },
    autoRefreshMultipliers: { type: 'boolean' }, multiplierRefreshHours: { type: 'number' },
    imageToolEnabled: { type: 'boolean' }, videoToolEnabled: { type: 'boolean' },
    autoCheckin: { type: 'boolean' }, autoRedeemGrowth: { type: 'boolean' }, autoActivateToday: { type: 'boolean' },
    autoStartProxy: { type: 'boolean' }, showSwitch: { type: 'boolean' },
  }),
  tool('workbuddy_session_credits', '查看本会话（sessionId）的 WorkBuddy 积分消耗：会话累计与本轮消耗。不传 sessionId 时用当前会话。', {
    sessionId: { type: 'string' },
  }),
  tool('workbuddy_session_credits_recent', '查看最近若干会话的积分消耗摘要（按会话区分，token-free）。', {
    limit: { type: 'number' },
  }),
]

const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]))

function content(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  return { content: [{ type: 'text', text }], structuredContent: data && typeof data === 'object' ? data : { result: text }, isError: false }
}
function errResponse(message) {
  return { content: [{ type: 'text', text: `工具调用失败：${message}` }], structuredContent: { ok: false, error: message }, isError: true }
}

function listToolsResult() {
  return {
    tools: TOOLS.map(({ name, description, inputSchema, _meta }) => {
      const t = { name, description, inputSchema }
      if (_meta) t._meta = _meta
      return t
    }),
  }
}

function readPanel() {
  try { return fs.readFileSync(PANEL_FILE, 'utf8') }
  catch (e) { return `<!doctype html><html><body><h1>WorkBuddy 面板不可用</h1><p>${String(e.message || e)}</p></body></html>` }
}

function dispatchRpc(id, method, params = {}) {
  switch (method) {
    case 'initialize':
      return Promise.resolve({
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          experimental: { 'zcode/widgetState': {}, 'zcode/surface': {} },
        },
        serverInfo: SERVER_INFO,
      })
    case 'ping': return Promise.resolve({})
    case 'tools/list': return Promise.resolve(listToolsResult())
    case 'tools/call': {
      const tool = TOOL_MAP.get(params.name)
      if (!tool) return Promise.resolve(errResponse(`未知工具 ${params.name}`))
      return Promise.resolve()
        .then(() => dispatch(params.name.replace(/^workbuddy_/, ''), params.arguments || {}))
        .then(data => content(data))
        .catch(e => errResponse(e && e.message ? e.message : String(e)))
    }
    case 'resources/list':
      return Promise.resolve({
        resources: [{
          uri: PANEL_URI, name: 'WorkBuddy 控制中心', description: 'WorkBuddy 账号、模型与积分管理面板',
          mimeType: PANEL_MIME,
        }],
      })
    case 'resources/read':
      if (params.uri !== PANEL_URI) return Promise.resolve({ __rpcError: { code: -32002, message: `Unknown resource: ${params.uri}` } })
      return Promise.resolve({ contents: [{ uri: PANEL_URI, mimeType: PANEL_MIME, text: readPanel() }] })
    case 'prompts/list': return Promise.resolve({ prompts: [] })
    default:
      return id === undefined ? Promise.resolve(undefined)
        : Promise.resolve({ __rpcError: { code: -32601, message: `Method not found: ${method}` } })
  }
}

function main() {
  let buf = ''
  let pending = 0
  let ended = false
  const maybeExit = () => { if (ended && pending === 0) process.exit(0) }
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      pending++
      Promise.resolve(dispatchRpc(msg.id, msg.method, msg.params || {})).then(result => {
        if (msg.id !== undefined && msg.id !== null && result !== undefined) {
          if (result && result.__rpcError) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: result.__rpcError }) + '\n')
          } else {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
          }
        }
      }).catch(e => {
        if (msg.id !== undefined && msg.id !== null) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            error: { code: -32603, message: e && e.message ? e.message : String(e) },
          }) + '\n')
        }
      }).finally(() => { pending--; maybeExit() })
    }
  })
  // Wait for in-flight tools (proxy_status / free_models_refresh do network I/O)
  // before exiting, otherwise a client that pipes-and-closes loses their result.
  process.stdin.on('end', () => { ended = true; maybeExit() })
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
}

if (require.main === module) main()
module.exports = { TOOLS, dispatchRpc, SERVER_INFO, PANEL_URI, PANEL_MIME }
