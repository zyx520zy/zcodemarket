---
name: zcode-workbuddy-connect
description: 使用你自己的 CodeBuddy / WorkBuddy 额度与账号（国内版/国际版），查询积分、模型倍率、签到、账号池，扫码登录/网页登录添加账号、一键切换当前账号（含聊天栏快捷切换徽标），或通过 WorkBuddy 发起一次对话；也可把 WorkBuddy 免费模型注入 ZCode 模型下拉框直接选用。当用户提到 WorkBuddy、CodeBuddy、wb-lite、免费模型注入、积分、签到、模型倍率、扫码登录、切换账号、聊天栏账号徽标或 workbuddy_connect 工具时触发。
---

# WorkBuddy 连接技能

本技能把 ZCode 连接到用户自己的 CodeBuddy / WorkBuddy 账号。所有请求都使用用户自己的登录凭证与额度，可能消耗真实积分；执行任何消耗额度的操作前必须确认。

## 何时使用

- 用户询问 WorkBuddy / CodeBuddy 登录状态、剩余积分、模型倍率、签到。
- 用户要求用 WorkBuddy 额度回答问题或翻译（`/workbuddy`）。
- 用户要求配置账号池、批量签到或排查连接问题。
- 用户想扫码登录/网页登录添加账号，或一键切换当前使用的账号。
- 用户想打开「WorkBuddy 控制中心」可视化面板。

## 可用 MCP 工具（服务器 `mcp__plugin_zcode-workbuddy-connect_workbuddy`）

| 工具 | 用途 |
| --- | --- |
| `workbuddy_status` | 查登录状态与剩余积分；**任何操作前先调用**。 |
| `workbuddy_doctor` | 诊断凭证来源（不输出令牌）。 |
| `workbuddy_login_start` / `login_poll` / `login_cancel` | 扫码/网页登录：先 `login_start` 拿到授权链接让用户打开，再每 2 秒 `login_poll` 一次；成功后自动入池并设为当前账号，不回显令牌。国内版扫码、国际版网页登录。 |
| `workbuddy_login` / `workbuddy_logout` | 手动保存/清除插件私有凭证（扫码登录不可用时才用）。 |
| `workbuddy_models` | 拉取模型目录、倍率与活动。 |
| `workbuddy_credits` / `workbuddy_checkin` / `workbuddy_checkin_status` | 积分与签到。 |
| `workbuddy_busy` | 查询模型繁忙程度。 |
| `workbuddy_chat` | 用自己额度发起一次对话（会消耗积分，先确认）。 |
| `workbuddy_pool_list` / `pool_add` / `pool_remove` / `pool_set` / `pool_checkin` | 账号池管理（保存令牌到本机 vault，告知风险）。 |
| `workbuddy_pool_import` / `pool_from_desktop` | 批量导入账号（粘贴令牌或导入桌面端所有账号）。 |
| `workbuddy_pool_enable` / `pool_test` / `pool_overview` / `pool_reset_runtime` | 启停账号、逐个测试积分、总览、清空限流记录。 |
| `workbuddy_pool_activate` | 一键切换当前账号：传入 accountId，免费模型代理下一次请求即生效。 |
| `workbuddy_free_models_refresh` | 扫描所有账号的免费模型并更新 ZCode 下拉框（加新账号后必调）。 |
| `workbuddy_proxy_status` / `proxy_start` | 查看/启动本地免费模型代理。 |
| `workbuddy_config_get` / `config_set` | 查看/修改插件配置。 |

参数 `region`：`cn`（国内版 CodeBuddy）或 `global`（国际版 WorkBuddy）。

## 控制中心面板

在会话中通过 UI 表面 `workbuddy-control-center`（资源 `ui://zcode-workbuddy-connect/panel.html`）打开可视化面板。面板以 MCP App 形式运行，可直接调用上述工具，展示双区登录状态、积分、模型目录、账号池与诊断信息。工具结果同时返回模型与面板。

## 扫码登录（添加账号最简单的方式）

1. `workbuddy_login_start({ region })` → 返回 `loginId` 与 `verificationUri`（**不含令牌**）。把 `verificationUri` 作为可点击链接或用 `ui/open-link` 让用户打开；国内版在 WorkBuddy 客户端扫码，国际版在网页完成登录。二维码由官方登录页展示，本插件不生成二维码图片。
2. 每 2 秒 `workbuddy_login_poll({ region, loginId })` 一次：`done:false` 表示等待用户确认；`done:true` 且带 `account` 表示成功——插件已自动保存凭证、加入账号池、启用池并设为当前账号，工具结果只返回账号名/ID。
3. 用户取消或过期时 `workbuddy_login_cancel({ region, loginId })`；会话只在 MCP 进程内存里，10 分钟有效，重启即失效。跨区域 poll 在网络请求前就被拒绝。
4. 由于登录回调需要用户交互，扫码流程优先在面板里完成（面板已内置 2 秒轮询、复制链接、重新打开、取消）；命令行/模型调用时按上面三步手动轮询即可。

## 一键切换当前账号

`workbuddy_pool_activate({ region, accountId })` 把指定账号设为该区域的当前账号。账号池排序会把当前账号排到第一位，因此免费模型代理的下一次请求就使用它；面板账号池每行「使用」按钮即调用此工具，当前账号高亮。切换后如下拉框没有新账号的免费模型，再调一次 `workbuddy_free_models_refresh`。

### 聊天栏快捷切换账号（v0.3.3）

插件会在聊天输入框上方注入一个轻量账号徽标，显示当前 WorkBuddy 账号昵称；点击后列出账号池账号，点其中一行即切换（下一次免费模型请求生效）。

- 需要 ZCode 以 `--remote-debugging-port=9222` 启动；缺少 CDP 端口时徽标不会出现，但会话与免费模型不受影响。
- 默认开启（配置项 `showSwitch`）。可在控制中心「行为」区关闭，或调用 `workbuddy_config_set({ showSwitch: false })`；重新开启设为 `true`。
- 徽标使用独立 Shadow DOM、localStorage 位置键与控制端口 `57322`，与阿里云余额徽标并存；渲染数据只有账号 ID / 昵称 / 状态，不含令牌，切换由本地控制端调用 `pool_activate` 完成。
- 手动管理：`node scripts/switch-badge.cjs start|ensure|stop|status|inject`；通常由 SessionStart 钩子 `ensure` 自动拉起，不必手动运行。

扫码登录流程移植自 DSH `dsh-connect-workbuddy` v5.38.1（`src/oauth.ts`，MIT，Copyright (c) 2026 LaoDing）。

## 凭证来源与隐私

1. 环境变量 `WORKBUDDY_CN_ACCESS_TOKEN` / `WORKBUDDY_GLOBAL_ACCESS_TOKEN`（或用户配置）。
2. 插件私有存储 `<dataDir>/auth.<region>.json`（权限 0600；`dataDir` 优先取 `ZCODE_PLUGIN_DATA`，否则自动定位 `~/.zcode/cli/plugins/data/zcode-workbuddy-connect@<市场>/`，详见下方数据目录说明）。
3. 桌面端登录目录只读发现：Windows `%LOCALAPPDATA%/CodeBuddyExtension/Data/Public/auth/`，macOS `~/Library/Application Support/...`，Linux XDG 目录；文件 `workbuddy-desktop.info` / `workbuddy-desktop-ai.info`。

**绝不**把令牌写进日志、回答、命令行参数或对话上下文；`workbuddy_doctor` 与 `workbuddy_status` 已做脱敏。

## 常见问题

- **未登录**：先让用户在 CodeBuddy/WorkBuddy 桌面端登录，或用 `workbuddy_login` 保存令牌；随后用 `workbuddy_doctor` 验证来源。
- **国际版显示未登录**：桌面端同一时刻只保存一个区的登录，归属按凭证 `domain` 判定（`workbuddy.cn`/`codebuddy.cn`/`copilot.tencent.com` 为国内，`workbuddy.ai`/`codebuddy.ai` 为国际）。国际版需要单独登录国际客户端，或用 `workbuddy_login --region global --domain workbuddy.ai` 保存令牌；不要把国内 token 存到 global 区（账单网关会返回 HTML 401，目录接口却可能 200，看起来像已登录）。
- **积分显示 0 / 与客户端对不上**：先跑 `node <插件根>/scripts/workbuddy.cjs credits cn --json`。余额来自 `CycleCapacityRemain`（`*Precise` 保小数），已过期或耗尽的赠送包会被剔除；若 `packages` 为空再检查账号与区域。
- **额度耗尽**：上游返回积分不足时停止调用，提示用户购买加量包或切换账号池中的其他账号。
- **ZCode 报 `invalid API key`（provider=workbuddy-free）**：注入配置里的 key 和正在运行的本地代理不一致（常见于终端与面板各跑过一套、旧代理还占着 8787）。新版 `workbuddy_proxy_start` 会读 `/healthz` 的 `apiKeyHash`，发现不匹配会自动重启本地代理；也可以手动停掉旧代理后重跑 `inject-provider.cjs` 再启动 `proxy.cjs`。CLI、Hook、面板与代理现在共用 `ZCODE_PLUGIN_DATA`（或 `~/.zcode/cli/plugins/data/zcode-workbuddy-connect@<市场>/`），不会再生成两套 key。
- **403/401**：先看错误是 JSON 业务码还是 HTML 网关页。HTML 401 多半是区域或身份头不匹配（见上一条）；JSON 401/403 才是凭证过期或被限制，请用户重新登录。
## 把 WorkBuddy 免费模型注入 ZCode 模型下拉框（已实现）

MCP/插件 API 本身不能注册 provider，但 ZCode 支持「自定义 OpenAI 兼容 provider」。本插件自带一个本地桥接代理 + 注入脚本，把 WorkBuddy 免费模型暴露为下拉框里可直接选择的模型：

1. 注入（改配置前自动备份）：`node scripts/inject-provider.cjs --port 8787 --region cn`
   - 写入生效配置根 `D:\Zcode-market\.zcode\v2\provider_config.json` 与 `config.json`，并镜像到 `~/.zcode/v2/`。
   - 凭据来自桌面端登录文件，访问令牌在内存里用 WorkBuddy 应用的 at-rest key 解密，不落盘明文。
   - 生成 `<dataDir>/proxy.json`（含 API Key）并打印 Key；`dataDir` 与面板/代理共用，避免生成两套 key。
2. 启动桥接代理：`node scripts/proxy.cjs --port 8787`（保持运行；可后台常驻）。
3. 等约 1 秒热加载或在 ZCode 里刷新，模型下拉框出现 `WorkBuddy 免费模型` 下的国内模型：`hy4flash-free`、`quick-answer`、`wb-lite`。只有本机存在**真实的国际凭证**时才会额外注入 `wbglobal:deepseek-v4.1-flash`、`wbglobal:hy4flash-free`、`wbglobal:quick-answer`；只有国内登录时不列国际模型（CN token 会被国际网关拒绝）。
4. **自动启动（v0.3.2 默认开启）**：`SessionStart` 检测到已注入 provider 时自动拉起代理（`ensure_proxy`），打开 ZCode 即可选用免费模型，无需进配置页；代理随会话启停，下次打开自动重建。key 与端口上旧代理不符时自动替换，避免 `invalid API key`。可在控制中心「设置 → 开机自动启动免费模型代理」关闭；关闭后按第 2 步手动启动。对应内部动作 `ensure_proxy` 一般无需手动调用。
5. 撤销：`node scripts/inject-provider.cjs --remove`。

免费判据：上游 `/v3/config` 的 `creditMultiplier === 0` 严格相等；代理强制 `stream:true`（上游拒绝非流式，业务码 11101），补齐官方客户端 headers（会话三件套、X-Product/X-IDE-Name 等），SSE 帧原样透传。

注意：这是通过官方自定义 provider 入口实现，未修改 ZCode 二进制；v0.3.2 起 SessionStart 会在重启后自动重建代理（除非关闭了 `autoStartProxy`）。桌面凭据可能限流/轮换账号，429 属正常上游行为。

## 在面板里自由添加账号并自动导入免费模型（推荐）

「WorkBuddy 控制中心」面板已提供完整入口，无需命令行：

1. 打开面板（UI 表面 `workbuddy-control-center`），切到「账号池」。
2. 添加账号，任选其一：
   - 单个：填 `accountId / accessToken / uid / 备注` →「加入账号池」；
   - 批量：在文本框每行一个令牌（支持 `uid:token`）或粘贴 WorkBuddy 账号 JSON →「批量导入」；
   - 「导入桌面端账号」：把本机 `workbuddy-desktop.info` 里的所有账号一次导入（令牌在内存解密）。
3. 点「测试全部」确认每个账号可用、查看剩余积分；被限流/耗尽的账号会自动冷却或标记，代理会轮用下一个可用账号（成功后自动清除冷却）。可「重置限流记录」恢复全部。
4. 切到「免费模型」→「🔄 扫描并导入免费模型」：插件遍历所有账号的 `/v3/config`，把 `creditMultiplier === 0` 的免费模型（去重，国际区加 `wbglobal:` 前缀）写入 `free-models.json` 并重新注入，**约 1 秒热重载后新账号的免费模型就出现在 ZCode 下拉框**。注入时会再次检查国际凭证：没有真实国际登录时自动跳过 `wbglobal:*`。
5. 从此在 ZCode 模型下拉框选「WorkBuddy 免费模型」下的任意模型即可，请求经本地代理自动选用可用账号，限流自动切换。

对应工具：`workbuddy_pool_import`、`workbuddy_pool_from_desktop`、`workbuddy_pool_test`、`workbuddy_pool_enable`、`workbuddy_pool_reset_runtime`、`workbuddy_free_models_refresh`、`workbuddy_proxy_status`、`workbuddy_proxy_start`。令牌只存本机 vault，绝不回显到对话或日志。
