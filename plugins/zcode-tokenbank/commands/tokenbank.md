---
description: "连接 TokenBank（bank.skillpie.cn）：查余额、签到、词元交易、API Key 托管。参数示例：status / pair_start / checkin / market / buy --amountUsd 1"
argument-hint: "<action> [--key value ...]（留空显示 status）"
---

# TokenBank

本命令使用 `zcode-tokenbank` 技能操作 [TokenBank](https://bank.skillpie.cn)。优先调用 `tokenbank_*` MCP 工具；若 MCP 不可用，运行：

```bash
node "${ZCODE_PLUGIN_ROOT}/scripts/tokenbank.cjs" $ARGUMENTS
```

若未登录（`tokenbank_status` 返回 `loggedIn:false`）：

1. 调用 `tokenbank_pair_start`，把返回的 `loginUrl` 给用户，让其在浏览器完成登录；
2. 用户给出 64 位配对码后调用 `tokenbank_pair_poll --code <配对码>`。

常用 action：`status`、`me`、`checkin_status`、`checkin`、`market`、`word_account`、`ledger`、`leaderboard`、`deposits_list`、`models`、`promo`。涉及资金的操作（`buy`/`sell`/`deposits_*`）必须先向用户确认金额与标的。完整列表见 `node <插件根>/scripts/tokenbank.cjs --help`。
