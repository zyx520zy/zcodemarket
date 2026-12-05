---
name: zcode-tokenbank
description: Connect ZCode to https://bank.skillpie.cn (TokenBank). Use when the user asks about TokenBank balance / free API key / $5 signup credit / daily check-in / token (wordcoin) trading / API-key credential deposits / TokenBank free models / "连接 TokenBank / 查余额 / 签到 / 词元交易 / 托管 API Key". Prefer the tokenbank_* MCP tools; fall back to the CLI when MCP is unavailable. Read-only by default — always confirm with the user before buy/sell/deposit/recharge.
---

# TokenBank for ZCode（zcode-tokenbank）

模仿 `skillpie/dsh-plugins` 中的 `dsh-tokenbank` 设计，把 [TokenBank](https://bank.skillpie.cn) 接入 ZCode：登录后可在对话里查余额、每日签到、词元交易、API Key 托管、查看免费模型。核心是一个**零依赖** Node 18+ stdio MCP 服务器（也可当 CLI 用），会话令牌保存在本机 `~/.zcode/zcode-tokenbank/identity.json`（或 `${ZCODE_PLUGIN_DATA}`），不会回显密钥。

## 两种调用方式（任选其一）

1. **MCP 工具（推荐）**：插件已注册 `zcode-tokenbank` MCP 服务器，直接调用 `tokenbank_status`、`tokenbank_pair_start` 等工具。
2. **CLI**：`node <插件根>/scripts/tokenbank.cjs <action> [--key value ...]`。Windows 用实际可用的 `node`。

## 首次登录（只需要一次）

**方式 A：浏览器配对登录（推荐，最安全）**

```
tokenbank_status                         → loggedIn:false 时继续
tokenbank_pair_start                     → 得到 loginUrl + 64 位配对码
把 loginUrl 给用户，让其在浏览器完成微信扫码 / 邮箱登录
tokenbank_pair_poll --code <配对码>       → status:confirmed 即登录成功
```

CLI 等价写法：

```bash
node <插件根>/scripts/tokenbank.cjs pair_start
node <插件根>/scripts/tokenbank.cjs pair_poll --code HEX
```

**方式 B：邮箱密码登录**（配对不可用时）：`tokenbank_captcha` 拿 `captchaId/image`（base64 图片，需让用户识别验证码），再 `tokenbank_login_email --email E --password P --captchaId ID --captchaCode C`。

**注册新账号**：`tokenbank_send_code --email E` → `tokenbank_register --email E --code C --password P`，注册送免费 API Key 与 $5 体验金。

## 常用操作

| 用户意图 | MCP 工具 / CLI action |
|---|---|
| 还有多少钱 / 账户余额 | `tokenbank_status` / `status`，详细 `tokenbank_me` / `me` |
| 每日签到领余额 | `tokenbank_checkin_status` → `tokenbank_checkin` |
| 词元现价 / 行情 | `tokenbank_market [--historyBuckets N]` |
| 持仓 / 盈亏 | `tokenbank_word_account` |
| 交易流水 | `tokenbank_ledger [--page N --pageSize N]` |
| 排行榜 | `tokenbank_leaderboard [--period week\|all]` |
| 买入 / 卖出词元 | `tokenbank_buy --amountUsd N` / `tokenbank_sell --amountWc N` |
| 托管 / 查看 API Key 凭证 | `tokenbank_deposits_list` / `tokenbank_deposits_add --keys K1 K2 [--groupId N]` |
| 免费模型目录 | `tokenbank_models`、`tokenbank_gateway_models` |
| 推广赚 $ | `tokenbank_promo` |
| 充值配置 / 站内信 | `tokenbank_recharge_config`、`tokenbank_notifications` |
| 退出登录 | `tokenbank_logout` |

## 行为准则

1. **先确认再动钱**：`buy`、`sell`、`deposits_add/remove/status`、充值——执行前必须向用户复述金额/标的并获得明确同意；展示价格与数量时用平台返回的原始字段，不要臆造金额。
2. **不回显密钥**：API Key、会话令牌、密码不写入对话；注册/登录后只说"已登录/已保存"。
3. **失败要说明**：`not logged in` → 走配对登录；`401/403` → 会话过期需重新登录；网络错误 → 检查能否访问 `https://bank.skillpie.cn`。
4. **本地会话**：令牌在 `~/.zcode/zcode-tokenbank/identity.json`；`logout` 清除。设置 `TOKENBANK_BASE_URL` 或插件设置 `base_url` 可换门户地址。
5. **口径**：TokenBank 的"余额"是平台账户余额（USD）；"词元"是可交易的 WCToken，价格随平台用量波动；"托管"是把闲置 API Key 临时额度转为永久余额。

## 实现说明（给维护者）

- `lib/portal.cjs`：门户 HTTP 客户端。所有路由 = `${baseUrl}/api/portal/<path>`；响应包装 `{code,message,data}`，code 0 成功；会话 cookie 名 `tb_portal_session`，从 `Set-Cookie` 读取后以字符串写入本地 `identity.json`。路由表与 skillpie 原版 `dsh-tokenbank/lib/tb.js` 1:1 对齐。
- `lib/actions.cjs`：action 分发器；MCP 与 CLI 共用，避免两套逻辑。
- `mcp/server.cjs`：ndjson JSON-RPC 2.0 stdio 服务器（与 auto-continue 插件同协议），30 个 `tokenbank_*` 工具。
- `scripts/tokenbank.cjs`：CLI 封装；`--json` 输出原始结果。
- 官网：<https://bank.skillpie.cn>；参考实现：`https://github.com/skillpie/dsh-plugins/tree/main/dsh-tokenbank`。
