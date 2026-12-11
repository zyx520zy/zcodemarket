# WorkBuddy Connector for ZCode

> 模仿 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（v5.38.2）的功能设计，为 ZCode 实现的零依赖插件。使用你自己的 CodeBuddy / WorkBuddy 账号与额度。

## 功能对照

| 原插件功能（DSH） | 本插件实现（ZCode） | 入口 |
| --- | --- | --- |
| 国内/国际双区登录与凭证发现 | ✅ 环境变量 → 插件私有存储 → 桌面端凭证只读发现 | `workbuddy_status` / `workbuddy_doctor` / `workbuddy_login` |
| 模型目录、倍率、活动、新模型 | ✅ 拉取 `/v3/config` 并缓存；面板展示倍率/图片/视频能力 | `workbuddy_models` / 面板「模型」 |
| 剩余积分与加量包 | ✅ 个人/企业两种账单接口；按 `CycleCapacityRemain`/`*Precise` 解析月度与赠送包，已过期或耗尽的赠送包自动剔除 | `workbuddy_credits` / 面板 |
| 按会话的积分消耗 | ✅ 对话开始/结束各取一次积分快照，按 `session_id` 算本轮与会话累计消耗，多账号/换号都能覆盖 | `workbuddy_session_credits` / `workbuddy_session_credits_recent` |
| 每日签到、签到状态 | ✅ CN 签到接口；支持后台自动签到（默认关） | `workbuddy_checkin` / `workbuddy_checkin_status` / `workbuddy_daily_*` |
| 账号池自动挑号 | ✅ 只对可换号的失败换下一个；模型繁忙/平台排队/渠道校验/请求不合法四类不换 | 面板「自动任务」/ 聊天栏徽标 |
| 自动兑换成长奖励、自动点亮「今日活跃」 | ✅ 连签档位只兑 `available`、今日已活跃不重发；国内版与国际版均可用 | `workbuddy_daily_run` / 面板 / 聊天栏徽标 |
| 模型繁忙程度 | ✅ `/v2/chat/busy` | `workbuddy_busy` |
| 账号池、批量签到 | ✅ 本地 vault + 顺序 + 批量签到 + **一键切换当前账号** | `workbuddy_pool_*` / 面板「账号池」 |
| 扫码登录 / 网页登录（DSH `OAuthSignIn`） | ✅ MCP 原生 `login_start` / `login_poll`；国内版扫码、国际版网页登录，成功后自动入池并设为当前账号；**聊天栏徽标内也可直接扫码添加账号** | `workbuddy_login_start` / `workbuddy_login_poll` / `workbuddy_login_cancel` / 面板「扫码登录」/ 聊天栏徽标「＋ 添加账号」 |
| 用自己额度对话（codebuddy_ask） | ✅ 非流式 `/v2/chat/completions` | `workbuddy_chat` / `/workbuddy chat <问题>` |
| CLI `status` / `doctor` / `logout` | ✅ `scripts/workbuddy.cjs`，输出格式兼容原插件 | 命令行 |
| 设置页/侧边栏卡片 | ✅ MCP App「WorkBuddy 控制中心」面板（账号、积分、模型、池、诊断、配置） | 会话 UI 表面 `workbuddy-control-center` |
| 会话开始提示 | ✅ SessionStart hook 输出脱敏登录状态 | 自动 |
| 技能与斜杠命令 | ✅ `zcode-workbuddy-connect` 技能、`/workbuddy` | 技能/命令 |
| 原生模型提供者注册、模型下拉框标签、输入栏状态胶囊、详情页注入（DSH slots） | ⚠️ ZCode 没有 DSH 的 `ctx.slots` / `configForms` 扩展点，无法通过插件 API 注入积分胶囊/菜单标签；但已通过**官方自定义 provider 入口 + 本地桥接代理**把 WorkBuddy 免费模型注入模型下拉框（见下） | `scripts/inject-provider.cjs` |
| **把 WorkBuddy 免费模型注入 ZCode 模型下拉框直接选用** | ✅ 本地 OpenAI 兼容代理 + 自动配置注入；按本机实际登录的区域动态注入（没有国际凭证时不显示 `wbglobal:*`） | `scripts/proxy.cjs` / `scripts/inject-provider.cjs` |

> 诚实说明：ZCode 没有 DSH 的 `ctx.slots` / `configForms` 扩展点，无法把积分胶囊嵌入输入框或在模型菜单里加自定义标签，也不修改 `app.asar`。但借助 ZCode **官方支持的自定义 OpenAI 兼容 provider**，我们用一个本地代理把 WorkBuddy 免费模型接进了模型下拉框，效果等同于原生新增一个「WorkBuddy 免费模型」提供者。

## 把免费模型注入 ZCode 模型下拉框（已验证可用）

MCP/插件 API 本身不能注册 provider，但 ZCode 支持自定义 OpenAI 兼容 provider。本插件内置本地桥接代理 + 注入脚本，把 WorkBuddy 免费模型（`creditMultiplier === 0`）暴露为下拉框里可直接选择的模型：

```bash
# 1. 注入 provider 配置（改配置前自动备份到 <配置根>/backups/）
node scripts/inject-provider.cjs --port 8787 --region cn

# 2. 启动桥接代理并保持运行（可后台常驻）
node scripts/proxy.cjs --port 8787

# 3. 约 1 秒热加载后，模型下拉框出现 "WorkBuddy 免费模型"：
#    国内登录：hy4flash-free / quick-answer / wb-lite
#    有国际登录时另加：wbglobal:deepseek-v4.1-flash / wbglobal:hy4flash-free / wbglobal:quick-answer

# 撤销注入
node scripts/inject-provider.cjs --remove
```

- 带 `wbglobal:` 前缀走国际区，其余走国内区。**注入时会检查本机是否真有国际凭证**：只有国内登录时不注入 `wbglobal:*`（CN token 被国际网关拒绝，列出来只会点了报错）；登录国际版后重跑注入即可加回。凭据来自桌面端登录文件，令牌在内存里用 WorkBuddy 应用的 at-rest key 解密，不落盘明文。
- 代理强制 `stream:true`（上游拒绝非流式），补齐官方客户端 headers（会话三件套、X-Product/X-IDE-Name 等），SSE 帧原样透传。
- 生效配置根由 `~/.zcode/v2/setting.json` 的 `dataBaseDir` 决定（本机为 `D:\Zcode-market\.zcode\v2`），脚本会同时镜像到 `~/.zcode/v2/`，并打印生成的 API Key。
- **自动启动（v0.3.2 起默认开启）**：注入 provider 后，`SessionStart` 钩子会自动拉起本地代理——打开 ZCode 即可在下拉框选用免费模型，无需再进配置页手动启动或点「启动代理」。代理随 ZCode 会话运行、退出时结束，下次打开自动重建。可在「控制中心 → 设置 → 开机自动启动免费模型代理」关闭（关闭后恢复手动 `node scripts/proxy.cjs --port 8787`）。若注入的 key 与端口上旧代理不一致，会自动替换，避免 `invalid API key`。
- 上游限流（429）时代理会轮换账号，属正常行为；轮换遵循「自动挑号」规则：只有额度耗尽、限流、登录失效、账号受限会换下一个，模型繁忙 / 平台排队 / 渠道校验 / 请求不合法四类不换号。关闭「启用账号池」后只用你选中的账号，失败如实报错。

### 最简单：扫码登录 / 网页登录（推荐）

打开「WorkBuddy 控制中心」面板，在「账号」区选择区域后点「扫码登录」：

- 国内版（CN）：打开官方授权页/WorkBuddy 客户端，按页面提示扫码确认。
- 国际版（global）：打开官方网页，在页面完成登录确认。
- 插件每 2 秒轮询一次授权结果，登录成功后**自动保存凭证、加入账号池、启用池并设为当前账号**。
- 二维码有效期 10 分钟；可复制链接、重新打开页面或取消。二维码本身由官方登录页展示，本插件不生成也不保存二维码图片。
- 令牌只保存在插件本地 vault，工具结果只返回账号名/ID，不回显令牌。

对应工具：`workbuddy_login_start`、`workbuddy_login_poll`、`workbuddy_login_cancel`。扫码登录流程移植自 DSH `dsh-connect-workbuddy` v5.38.1（`src/oauth.ts`，MIT，Copyright (c) 2026 LaoDing）。

### 在面板里自由添加账号 → 自动导入免费模型

打开「WorkBuddy 控制中心」面板（UI 表面 `workbuddy-control-center`）：

1. 「账号池」标签：扫码登录会自动入池；也可单个添加、批量粘贴令牌（`uid:token`，支持 WorkBuddy 账号 JSON），或「导入桌面端账号」把本机 `workbuddy-desktop.info` 里的所有账号一次导入（令牌在内存解密）。
2. 每个账号一行都有「使用」按钮，点一下即把该账号设为当前账号；免费模型代理下一次请求就使用它。当前账号在列表里高亮显示。
3. 「测试全部」逐个验证账号并查看剩余积分；被限流/耗尽的账号自动冷却或标记，代理会**自动轮用下一个可用账号**，成功后清除冷却。可「重置限流记录」恢复。
4. 「免费模型」标签 →「🔄 扫描并导入免费模型」：遍历所有账号的 `/v3/config`，把 `creditMultiplier === 0` 的免费模型去重（国际区加 `wbglobal:` 前缀）写入 `free-models.json` 并重新注入，**约 1 秒热重载后新账号的免费模型就出现在 ZCode 下拉框**。
5. 之后在 ZCode 模型下拉框选「WorkBuddy 免费模型」下的模型即可，请求经本地代理自动选用可用账号、限流自动切换，无需再手动管理。

### 聊天栏快捷切换 + 扫码添加账号 + 今日任务 + 积分（v0.4.4）

插件会在聊天输入框上方注入一个轻量徽标：显示当前 WorkBuddy 账号昵称、剩余积分与今日自动任务进度（`✓` 表示全部完成，`2/3` 表示还剩账号）。点击胶囊展开后：

- **添加账号（扫码登录）**：弹层底部常驻「＋ 添加账号」入口，点它选国内版/国际版后打开官方授权页（国内版用 WorkBuddy 客户端扫码，国际版网页登录）。二维码由官方页面展示，本插件不生成图片；登录成功后自动入池并设为当前账号，徽标立即刷新。链接、复制、重新打开、取消都在徽标内完成，令牌不进渲染层；与管理中心/面板共用同一套 OAuth 会话和入池逻辑。
- **账号区**：点一行即切换当前账号，下一次免费模型请求生效；每行右侧显示该账号的剩余积分。
- **积分**：胶囊上的数字是当前账号剩余积分，弹层标题显示池内全部账号的合计；后台每 5 分钟刷新一次，切号或执行每日任务后立即刷新。某个账号读取失败时沿用上次成功值（淡色显示）。
- **日常任务区**：四个开关——启用账号池（自动挑号）、每天自动签到、自动兑换成长奖励、自动点亮「今日活跃」；每个开关下方直接显示今日完成度（如「今日：3 个全部已签」）。
- **「立即运行今日任务」**：不管自动开关是否开启，立刻为池内尚未完成的账号执行一轮。

- 需要 ZCode 以 `--remote-debugging-port=9222` 启动；否则徽标不会出现，但会话、每日任务与免费模型不受影响。
- 默认开启。可在控制中心「行为」区关闭「聊天栏显示账号快捷切换」，或调用 `workbuddy_config_set` 设置 `showSwitch: false`。
- 徽标使用独立 Shadow DOM 与控制端口 `57322`，与阿里云余额徽标并存不冲突；渲染数据只包含账号 ID、昵称、状态、积分与任务进度，不含令牌。
- 积分显示复用控制中心的「展示积分」开关（`showCredits`）：关闭后胶囊与弹层都不再显示积分，也不再后台请求账单接口。
- 也可手动运行 `node scripts/switch-badge.cjs start|ensure|stop|status|daily|inject` 管理该控件与每日任务，通常由 SessionStart 钩子自动拉起。

### 按会话的积分消耗（v0.5.0）

每次对话在 `UserPromptSubmit`（调模型前）取一次账号池积分基线、`Stop`（回合结束）再取一次，按 `session_id` 分桶算出**本轮**与**本次会话累计**消耗；不同对话互不串账，账号自动切换/多账号同时消耗也能覆盖。只读余额差，忽略签到/兑换/充值带来的积分增加；回合因模型失败死亡（不触发 Stop）漏记的消耗，在下一回合开始时补记。所有异常静默退出，绝不影响 ZCode。

- MCP：`workbuddy_session_credits`（传 `sessionId` 或默认当前会话）、`workbuddy_session_credits_recent`。
- CLI：`node scripts/workbuddy.cjs session_credits [sessionId]` / `session_credits_recent [limit]`。
- 数据文件：`<dataDir>/session-credits.json`（token-free）；挂件与面板通过徽标守护进程的 `GET /session-credits?sessionId=…` 或 `zcode-fox-widget` 的只读快照读取。

### 限流冷却自动换号 + 详情页显示结果（v0.4.5）

账号池开启（自动挑号）时，某个账号被上游限流进入冷却后，代理会**立即把当前账号切到池内下一个健康账号**，而不是每个请求都先撞一次冷却账号：

- 冷却 / 已耗尽的账号在候选队列里自动排到最后，下一次请求直接走健康账号。
- 发生换号时，代理把当前账号（`activeAccounts`）真正切到新账号，并写一条 `<dataDir>/switch-events.json` 记录（只有账号 ID、昵称、原因、时间，**不含令牌**）。
- 聊天栏徽标守护进程每 2 秒检查一次该文件，有变化就立刻刷新；点开详情页顶部会显示「自动换号 · 限流冷却」卡片：`账号A → 账号B`、`已生效` / `切换中…` / `未成功`、发生时间（如「2 分钟前」）。新换号时胶囊会短暂高亮提示。
- 手动点账号切换也会记一条（标注「手动切换」），所以详情页始终显示最近一次换号结果。
- 仍遵守可换号边界：只有额度耗尽、限流、登录失效、账号受限四类会换号；模型繁忙、平台排队、请求不合法、渠道校验不换号，也不会误记换号。
- 也可用 `workbuddy_switch_events`（MCP）或 `node scripts/workbuddy.cjs switch_events` / `node scripts/switch-badge.cjs status` 查看最近的换号记录。

### 四项自动任务（v0.4.0，默认全部关闭）

| 开关 | 开启后做什么 | 范围 |
| --- | --- | --- |
| 启用账号池（自动挑号） | 由账号池为每次请求挑号；只对**可换号**的失败换下一个——请求本身不合法、模型繁忙、平台排队、渠道校验四类不换（换号只会为同一个拒绝白烧一次配额）。关闭：你选的账号服务每一次请求，失败如实报错。 | 国内/国际 |
| 每天自动签到 | 后台为池内账号领取每日签到，一天一次；先读状态，已签到不重复领取，重启也不会多领。漏一天会断连签。 | 仅国内版 |
| 自动兑换成长奖励 | 每天为池内每个账号兑换上游标记为可领的连签档位（7d/14d/28d），已锁档位跳过，重复运行不重复写。 | 国内/国际 |
| 自动点亮「今日活跃」 | 每天通过控制台 ACP 会话为池内每个账号发一条简短对话点亮热力图；今日已活跃的账号不发。会消耗少量积分。 | 国内/国际 |

- 进度落在 `<dataDir>/daily-status.json`（只有账号 ID/昵称/结果，无令牌），控制中心「账号池 → 自动任务」与聊天栏徽标读取同一份状态。
- 失败按账号记录并在当天按退避重试（30s → 1m → 2m → 5m → 15m → 每 30m），成功/已处理/无档位会结清该账号。
- 任务随 ZCode 会话在后台运行：SessionStart 会拉起守护进程；即使关闭了聊天栏徽标（`showSwitch: false`），只要任一自动任务开着，进程仍会保留并执行任务，只是不注入 UI。
- 立即执行：`workbuddy_daily_run`，或 `/workbuddy daily run`，或 `node scripts/switch-badge.cjs daily`。
- 工具：`workbuddy_daily_status`、`workbuddy_daily_toggle`、`workbuddy_daily_run`。

对应工具：`workbuddy_login_start` / `login_poll` / `login_cancel`、`workbuddy_pool_import`、`workbuddy_pool_from_desktop`、`workbuddy_pool_test`、`workbuddy_pool_enable`、`workbuddy_pool_activate`、`workbuddy_pool_reset_runtime`、`workbuddy_free_models_refresh`、`workbuddy_proxy_status`、`workbuddy_proxy_start`、`workbuddy_config_set`、`workbuddy_daily_status`、`workbuddy_daily_toggle`、`workbuddy_daily_run`。

## 安装

在本仓库根目录：

```bash
python3 scripts/validate.py
# 通过 marketplace 安装 zcode-workbuddy-connect，或复制 plugins/zcode-workbuddy-connect 到本地插件目录
```

在 ZCode 会话中运行 `/workbuddy status`，或打开「WorkBuddy 控制中心」面板。

## 凭证

优先级：

1. `userConfig.cn_access_token` / `global_access_token`（经环境变量 `WORKBUDDY_*_ACCESS_TOKEN` 注入 MCP 进程）。
2. `<dataDir>/auth.<region>.json`（`workbuddy_login` 保存，权限 0600；`dataDir` 见「数据目录」节）。
3. 桌面端只读发现：
   - Windows：`%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\`、`%APPDATA%\CodeBuddyExtension\Data\Public\auth\`
   - macOS：`~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/`
   - Linux：`$XDG_CONFIG_HOME`/`$XDG_DATA_HOME`/`~/.config` 下的 `CodeBuddyExtension/Data/Public/auth/`
   - 文件：`workbuddy-desktop.info`（CN）、`workbuddy-desktop-ai.info`（Global）；兼容 `~/.workbuddy-auth.json` 与 `WORKBUDDY_AUTH_FILE`。
   - **归属按凭证里的 `domain` 判定，不按文件名**：`workbuddy.cn` / `codebuddy.cn` / `copilot.tencent.com` 属于国内，`workbuddy.ai` / `codebuddy.ai` 属于国际。域名不认识的凭证只能按 CN 处理。

> 桌面端同一时刻只保存**一个区**的登录。国际版需要单独登录 WorkBuddy/CodeBuddy 国际版，或用 `workbuddy_login --region global --domain workbuddy.ai` 保存令牌。**不要把国内 token 填到 global 区**：国际账单网关会返回 HTML 401，而目录接口可能仍然 200，看起来像"已登录"。

插件**不会**修改桌面端凭证文件。账号池令牌保存在 `<dataDir>/workbuddy-vault/<region>/accounts.json`，仅在本机使用（`dataDir` 见下节）。

## 数据目录（CLI、Hook、面板与代理共用）

所有进程都解析到 ZCode 的同一个插件数据目录，避免出现两套 `proxy.json`/API key：

1. `ZCODE_PLUGIN_DATA`（ZCode 的 MCP/面板/钩子进程会注入）；
2. 否则自动查找 `~/.zcode/cli/plugins/data/zcode-workbuddy-connect@<市场>/`；
3. 都不存在时才是旧版兼容目录 `~/.zcode/zcode-workbuddy-connect/`。

如果 ZCode 报 `invalid API key`（provider=workbuddy-free），说明注入配置里的 key 与**正在运行**的代理不一致——通常是旧代理还在占着 8787 端口。新版 `workbuddy_proxy_start` 会检测 `/healthz` 里的 key 摘要并自动重启不匹配的本地代理；也可以手动停掉旧代理后重跑：

```bash
node scripts/inject-provider.cjs --port 8787 --region cn
node scripts/proxy.cjs --port 8787
```

## 风险提示

- 这是非官方接口，端点、字段与可用性随时可能变化；可能受网络区域限制。
- `workbuddy_chat`、签到、账号池操作使用你自己的账号，可能消耗真实积分或触发风控。自动签到 / 自动兑换成长奖励 / 自动点亮「今日活跃」都是**写入**操作，默认关闭，只有你显式打开才会执行。
- 不要把令牌贴进对话或日志；`workbuddy_doctor` / `workbuddy_status` 已脱敏。

## 目录结构

```
plugins/zcode-workbuddy-connect/
├── .zcode-plugin/plugin.json     # 清单：MCP server、UI surface、skills/commands/hooks/userConfig
├── mcp/server.cjs                # stdio MCP：workbuddy_* 工具 + UI 资源
├── ui/panel.html                 # MCP App 控制中心（账号池 + 免费模型自动导入）
├── lib/upstream.cjs              # WorkBuddy CN/Global HTTP 契约（零依赖；含成长中心与 ACP）
├── lib/region.cjs                # 域名 → 区域、国际网关选择
├── lib/store.cjs                 # 凭证/账号池/配置本地存储
├── lib/pool.cjs                  # 账号池轮用/冷却/耗尽状态管理
├── lib/failures.cjs              # 失败分类与「可换号」判定（四类不换）
├── lib/queue.cjs                 # 模型排队 6020/6021/6022 识别
├── lib/daily.cjs                 # 每日自动任务：签到 / 成长奖励 / 今日活跃
├── lib/actions.cjs               # 统一动作分发（MCP/CLI/hook 共用）
├── lib/oauth.cjs                 # 扫码/网页登录（移植自 DSH，MIT 归属见文件头）
├── scripts/workbuddy.cjs         # CLI status/doctor/logout/credits/models/checkin/daily*/help
├── tests/selftest.cjs            # 区域过滤、账单头、积分解析、扫码登录与账号切换回归测试
├── scripts/proxy.cjs             # 本地 OpenAI 兼容桥接代理（免费模型注入）
├── scripts/inject-provider.cjs   # 自动注入/撤销 ZCode 自定义 provider 配置（含备份）
├── scripts/switch-badge.cjs      # 聊天栏账号快捷切换控件（CDP 注入 + 本地控制端口 57322，含 /login/* 扫码登录接口）
├── scripts/switch-badge-renderer.js # 注入聊天栏的 Shadow DOM UI（含「＋ 添加账号」扫码登录，令牌不进渲染层）
├── tests/chat-badge-login.cjs    # 聊天栏扫码登录快捷入口的 DOM-shim 回归测试（无 jsdom 依赖）
├── skills/zcode-workbuddy-connect/SKILL.md
├── commands/workbuddy.md
├── hooks/hooks.json + hooks/session-start.cjs
```

## 许可

MIT。扫码/网页登录逻辑移植自 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（`src/oauth.ts`，MIT，Copyright (c) 2026 LaoDing），见 `lib/oauth.cjs` 文件头。Upstream 服务归 Tencent / CodeBuddy / WorkBuddy 所有；本插件是第三方客户端，非官方产品。
