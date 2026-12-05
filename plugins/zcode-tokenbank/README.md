# zcode-tokenbank

让 ZCode 连接 [TokenBank](https://bank.skillpie.cn) —— 模仿 [`skillpie/dsh-plugins`](https://github.com/skillpie/dsh-plugins) 里的 `dsh-tokenbank` 设计，为 ZCode 提供同款「免费模型 + 余额 + 签到 + 词元交易 + API Key 托管」体验。

> TokenBank 是一个 API Key / Token 银行：注册送免费 Key 与 $5 体验金，闲置临时额度可托管转永久余额，词元可像股票一样买卖，每日签到送余额。

## 功能

- 🔐 **浏览器配对登录**：`tokenbank_pair_start` 给出登录链接，用户在 bank.skillpie.cn 完成微信扫码/邮箱登录后，用 64 位配对码 `tokenbank_pair_poll` 取回会话（无需在对话里输入密码）。
- 💰 **余额与账户**：`tokenbank_status` / `tokenbank_me` 查看余额、托管数、活跃 Key 数、托管利率。
- 📅 **每日签到**：`tokenbank_checkin_status` → `tokenbank_checkin` 领取余额。
- 📈 **词元交易**：行情 `tokenbank_market`、持仓 `tokenbank_word_account`、流水 `tokenbank_ledger`、排行榜 `tokenbank_leaderboard`、买卖 `tokenbank_buy` / `tokenbank_sell`。
- 🏦 **凭证托管**：`tokenbank_deposits_list` / `tokenbank_deposits_add` / `tokenbank_deposits_remove` / `tokenbank_deposits_status`，把闲置 API Key 临时额度转为永久余额。
- 🤖 **免费模型**：`tokenbank_models` / `tokenbank_gateway_models` 查看平台模型目录。
- 🛡️ **本地会话**：仅存本机 `~/.zcode/zcode-tokenbank/identity.json`（或 `${ZCODE_PLUGIN_DATA}`），不回显密钥。

## 安装

从本 marketplace 安装 `zcode-tokenbank`，或从源码目录安装：

```bash
# 在 ZCode 设置 → 插件市场搜索 zcode-tokenbank 一键安装
# 重启 ZCode / 刷新会话后，mcpServers 自动注册 zcode-tokenbank
```

零依赖，仅需 Node.js 18+（客户端内置即可，无需 npm install）。

## 快速开始

```
用户：帮我连一下 TokenBank
助手：(调用 tokenbank_status → loggedIn:false)
      (调用 tokenbank_pair_start → 给出 loginUrl 和配对码)
用户：我登录好了，配对码是 xxxx
助手：(调用 tokenbank_pair_poll --code xxxx → confirmed)
用户：我还有多少钱？今天签到了吗？
助手：(tokenbank_status + tokenbank_checkin_status → 回答余额与签到状态)
```

也可以用斜杠命令 `/tokenbank status`、`/tokenbank checkin`、`/tokenbank market`，或 CLI：

```bash
node <插件根>/scripts/tokenbank.cjs status
node <插件根>/scripts/tokenbank.cjs pair_start
node <插件根>/scripts/tokenbank.cjs pair_poll --code HEX
node <插件根>/scripts/tokenbank.cjs --help
```

## 配置

| 项 | 位置 | 默认 |
|---|---|---|
| 门户地址 | 插件设置 `base_url` 或环境变量 `TOKENBANK_BASE_URL` | `https://bank.skillpie.cn` |
| 会话文件 | `${ZCODE_PLUGIN_DATA}` 或 `~/.zcode/zcode-tokenbank/identity.json` | — |

## 组件

```
zcode-tokenbank/
├── .zcode-plugin/plugin.json   # 清单 + mcpServers 注册
├── mcp/server.cjs              # 30 个 tokenbank_* MCP 工具（零依赖 stdio JSON-RPC）
├── lib/portal.cjs              # /api/portal HTTP 客户端（对齐 dsh-tokenbank/tb.js）
├── lib/actions.cjs             # MCP / CLI 共用 action 分发器
├── scripts/tokenbank.cjs       # CLI
├── skills/zcode-tokenbank/SKILL.md
├── commands/tokenbank.md       # /tokenbank 命令
└── README.md
```

## 安全说明

- 涉及真实资金的操作（`buy` / `sell` / `deposits_*`）必须先向用户确认金额与标的，技能里已写明该准则。
- 会话令牌以 0600 权限写本地文件；不写入对话、不上传。
- 参考实现：[dsh-tokenbank](https://github.com/skillpie/dsh-plugins/tree/main/dsh-tokenbank)。

## 官网

<https://bank.skillpie.cn>
