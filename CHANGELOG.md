# 更新日志（Changelog）

本文件记录 zcodemarket 市场的插件上架与版本变更，按日期倒序排列。市场上架插件当前共 **30** 款，源码收编于仓库 `plugins/` 目录，安装与更新均来自本仓库，不依赖上游 GitHub。

## 2026-12-19

### 新增插件

- **Skill Link（插件联动）** `0.1.0` — 跨插件联动层。ZCode 会保留每个插件各自的那份同名 skill，但裸名只认「第一个被发现的提供者」（即安装顺序），superpowers-zh / aegis / speccode 的 13 个同名 skill（brainstorming、writing-plans、test-driven-development 等）因此在流程中途互相串线。skill-link 用两个钩子解决：`PreToolUse`（仅匹配 `Skill` 工具）做确定性仲裁——限定名原样放行，裸名有多个启用中的提供者时改写为「当前流程所在的插件」的那一份，否则按声明顺序（superpowers-zh → aegis → speccode）；`SessionStart` 在两个及以上联动插件生效时注入协作说明。是否启用读的是 ZCode 自己的记录（`installed_plugins.json` 与 `enabledPlugins` 的显式条目），任何读不到的情况都静默放行。联动关系声明在 `plugins/skill-link/links.json`。

### 插件变更

- **跨插件联动** — `speccode`、`superpowers-zh`、`aegis`、`auto-continue`、`zcode-auto-resume` 的市场条目声明 `dependencies: ["skill-link@zcodemarket"]`，安装任意一个都会由 ZCode 自动装上并启用联动层（已用真实安装器验证：`Installed plugin skill-link … [enabled]` 先于插件本身）。此前已安装的用户不受影响也不会报错，更新其中任一插件或直接安装 Skill Link 即可带上。
- **Auto Resume** — 本地补丁（版本号未变）：移除 `commands/auto-continue.md`。它与 auto-continue 的 `/auto-continue` 重名，而 ZCode 只保留先安装的那个插件的命令，两个插件同时安装时双方的直连钩子会抢答同一条命令（一方报「无法识别的参数」）。现在 `/auto-continue` 始终属于 auto-continue，zcode-auto-resume 保留 `/auto-resume`。补丁记录在 `scripts/sources.json`。
- **冗余代码清理**（`1ff6a57`、`b767fa0`、`edbfc86`，无版本变更）— 删除第一方与收编插件里的死代码和无用导出（34 个文件，−957 行），并修掉顺带发现的问题：WorkBuddy 登录轮询在账号信息尚未收集完时落到「已结束」分支的竞态、rewind 的 HOME 回退、阿里云 BSS 请求不响应取消信号、TokenBank CLI 帮助文本里两个过期的动作名；fox-widget 与 edge-bridge-keepalive 清单里多余的 `hooks` 键（ZCode 报 `plugin_hook_invalid: Duplicate plugin hooks file ignored`）一并移除。

### 市场与脚本

- `scripts/validate.py` 新增检查：依赖必须指向本市场内的条目且不成环；任意两个插件不得命令重名；同名 skill 必须在 `links.json` 的家族里声明，家族成员必须依赖 skill-link。
- `scripts/smoke_test.py` 适配依赖：安装后核对依赖确实被装上并启用，卸载被测插件时一并清掉随之装入的依赖；`--execute` 跑钩子改用私有 home，钩子自己解析的 `~/.zcode` 不会再落到真实目录。
- 浏览站点：联动插件的卡片带「skill-link 联动」标识；README / CHANGELOG 与 `marketplace.json` 对齐（30 款）。

## 2026-12-11

### 新增插件

- **Fox Widget** `1.18.1` — 聊天区上方的桌面宠物挂件（狐狸 / 鲸鱼）：DeepSeek 余额（峰谷价）、GLM Plan 与 CommandCode 三窗口额度、按厂商的当日用量与逐轮消耗气泡、按压气泡消息队列、6 个内置角色（按模型自动切换、可自定义配色）、三套主题、桌宠模式、面板内自动更新；可选只读阿里云 BSS 真实账单对账（自动识别账号，`WHALE_BILL_ACCOUNT` 可指定）。多账号且当天没有单账号账单时按合计口径求和；凭据与 zcode-aliyun-balance 插件实时同步；无 DeepSeek key 时回退展示阿里云账户余额。
- **Edge Bridge Keepalive** `0.1.0` — 保持 Microsoft Edge 常驻，让 ZCode 浏览器桥扩展始终连得上：注册登录自启动项，并在每轮对话结束后复查 Edge 进程（不使用 `--no-startup-window`，否则扩展连不上）。

### 插件更新

- **Meow Memory Carry** `0.2.0 → 0.2.5` — 从「手动交接」升级为自动记忆层：SessionStart 注入摘要、会话空闲自动归档、聊天栏记忆胶囊（浏览 / 编辑 / 归档快照）；`0.2.1` 修复胶囊注入与工作区定位，`0.2.2` 在钩子没记录到会话时也能归档当前对话，`0.2.3` 折叠改用 visibility 而非 opacity，`0.2.4` 重做胶囊的阅读体验，`0.2.5` 修复守护进程静默死亡（WMI 出作业后 stderr 无人接收，崩溃时无日志；现在崩溃/退出/存活都有日志，UserPromptSubmit 每次探活自愈，ensure 先停旧版本再拉起）。
- **WorkBuddy Connect** `0.4.9 → 0.5.1` — 聊天栏胶囊折叠后的详情弹层不再拦截点击（与 Aliyun、Finder 同步修复）；新增按 `session_id` 统计每轮 / 本会话积分消耗（UserPromptSubmit/Stop 取快照算差值，`turn.failed` 回填），MCP 工具无 sessionId 时回退到当前会话；Fox Widget 挂件据此显示 WorkBuddy 剩余积分与本轮/会话消耗。
- **Aliyun Balance** `0.3.5` — 聊天栏胶囊折叠后的详情弹层退出命中测试，不再误挡点击。
- **ZCode Plugin Finder** `0.1.3` — 同样的胶囊命中测试修复。

### 市场与脚本

- 登记 Fox Widget 与 Edge Bridge Keepalive 并重建浏览站点（29 款）；README / CHANGELOG 与 `marketplace.json` 对齐。

## 2026-12-10

### 新增插件

- **ZCode Plugin Finder** `0.1.2` — 新增 MCP stdio 传输兼容桥：安装时静态识别用 LSP 式 `Content-Length` 帧输出的 MCP 服务器（例如 `zcode-tps-monitor`），在安装副本里给 `.mcp.json` 的对应入口包一层 `.zcf-compat/mcp-bridge.cjs`，实现 ZCode 的按行 JSON 与子进程帧格式双向转换；不改服务器源码，只包装被识别的服务器，按行 JSON 的服务器原样保留。修正项记为 `mcp-bridge:<server>`，自检新增「帧服务器被包装并完成 initialize/tools/list 握手」「按行服务器不被改动」两项。
- **ZCode Plugin Finder** `0.1.1` — 安装时自动做两项清单兼容修正（只改缓存里的清单）：`hooks` 指向目录时删掉错误键（ZCode 把字符串当文件路径，报 `plugin_hook_read_failed`，而 `hooks/hooks.json` 本来就会被自动发现），可选项 `userConfig` 缺默认值时补 `""`（否则 `${user_config.x}` 报 `plugin_variable_missing`，依赖它的 MCP 服务器不启动）；修正项写入安装记录的 `runtimeFixes`。已用 `zcode-tps-monitor` 与 `zcode-auto-compact` 实测：修正后两者的诊断清零，tps 的 MCP 服务器成功注册并通过 stdio 握手，auto-compact 的 `/ac` 钩子返回状态。
- **ZCode Plugin Finder** `0.1.0` — 原来的「AI 开源仓库检索」（Awesome ChatGPT Search，离线索引）改为 ZCode 原生的**插件检索 + 一键安装**：聊天输入框上方注入「插件检索」胶囊（与阿里云余额、WorkBuddy 胶囊并排），按 GitHub `topic:zcode-plugin` 搜索，支持粘贴 `owner/repo` 或仓库链接直达，自动识别单插件/多插件仓库并让用户选择；安装时下载 zipball、读取插件清单、写入 ZCode 插件缓存、`installed_plugins.json` 与 `enabledPlugins`（记录名用清单自身的 `name`，否则 ZCode 不会启用），支持两步确认卸载。附带 `/find-plugin` 命令与 CLI（search/install/uninstall/status），隔离存储自检覆盖输入解析、zip 解压与安装/卸载。胶囊守护进程经 WMI 在 ZCode 会话作业之外常驻，开窗数秒内自动注入；GitHub 请求在系统证书链不可信时自动回退 `node --use-system-ca`，并绕过不可达的 `raw.githubusercontent.com`（清单从 zipball 读取）。

### 插件变更

- **Awesome ChatGPT Search（AI 开源仓库检索）** 已从市场移除，由 ZCode Plugin Finder 取代；离线索引数据与上游 skill 不再随市场分发。

## 2026-12-09

### 插件更新

- **TokenBank** `0.1.1` — 聊天栏挂件连接失败（未登录 / 会话过期 / 网络错误）时，面板新增「打开连接网页 ↗」按钮直接拉起 TokenBank 网页端；点击挂件按钮且数据仍为失败态时自动弹出连接网页（60 秒节流防连点），preload 桥缺失时退回 `window.open` 兜底。
- **WorkBuddy Connect** `0.4.8` — 修正「打开 ZCode 立即注入」仍不生效的问题：恢复期的聊天页在第一条消息发出前没有输入框（composer），守护进程此前只在找到 composer 时才注入，徽标因此要等「发起对话」才出现。现在找不到 composer 时改注入排序最靠前的聊天页（恢复页 > index.html），渲染脚本自带 1.2 秒定位轮询、输入框出现后自动对齐；并监听 `Runtime.executionContextsCleared`，页面导航清掉注入的 DOM 时立即重新注入。
- **WorkBuddy Connect** `0.4.7` — 聊天栏徽标改为「打开 ZCode 立即注入」：守护进程经 WMI 在 ZCode 会话作业之外拉起并常驻（不再随 ZCode 退出被杀），CDP 断开时以 3 秒快节奏重连，重新打开 ZCode 窗口后数秒内自动重新注入，无需等待会话/生成事件；每日任务因此不受 ZCode 开关影响。环境变量经 `--env-file` 快照传递（WMI 新进程拿不到钩子注入的变量）。顺带修复 selftest 里固定在 2026-12-09 到期的积分夹具（日期整体平移到当前时间，断言不再过期）。
- **Aliyun Balance** `0.3.4` — 与 WorkBuddy 0.4.8 相同的恢复期注入修正：无 composer 时注入排序最靠前的聊天页，`executionContextsCleared` 后立即重新注入；自测新增页面选择纯函数用例。
- **Aliyun Balance** `0.3.3` — 余额悬浮窗同样改为「打开 ZCode 立即注入」：守护进程出作业常驻 + 3 秒快节奏重连；健康检查新增版本号，旧版守护进程由 ensure 自动替换。

## 2026-12-06

### 新增插件

- **ZCode Rewind** `0.1.0` — 借助原生 `session.revert` 掩码把对话回退到任意一条历史用户消息（消息永不删除），并可将被跟踪的工作区文件还原到那一刻；仿 dsh-rewind 设计。

### 插件更新

- **WorkBuddy Connect** `0.4.6` — 修复 Windows 上聊天栏「添加账号」打开的登录链接被截断（`cmd /c start` 把 URL 里的 `&state=...` 当成命令分隔符，官方页报「登录链接不完整」）；改用 `rundll32 url.dll,FileProtocolHandler`，URL 作为独立参数原样传递。
- **WorkBuddy Connect** `0.4.5` — 自动挑号增强：账号限流进入冷却后立即把当前账号切到池内健康账号（冷却/耗尽账号排到候选队列末尾，不再每个请求先撞一次 429），并记录换号事件；聊天栏徽标详情页同步显示「自动换号 · 原因 · 已生效/未成功」（约 2 秒内刷新），手动切换也记录。
- **WorkBuddy Connect** `0.4.4` — 聊天栏徽标新增「＋ 添加账号」扫码登录快捷入口（选区 / 复制链接 / 重新打开 / 取消，成功自动入池并刷新，令牌不进渲染层）；`0.4.3` 恢复徽标「点击打开控制中心」交互。
- **Aliyun Balance** `0.3.2` — 聊天栏徽标支持快捷添加账号，保存前先用只读 `QueryAccountBalance` 验证连通性。
- **ZCode Beautify** `0.3.4` — 视频壁纸改为 ffmpeg 流复制快速导入（4K 长视频 ~1.3 s，不再重编码），浏览器不支持的源自动转码，「无缝循环」改为可选；`0.3.3` 内置 WebWallGL 渲染 Wallpaper Engine 场景（无需安装 WE），场景脚本仅在沙箱 iframe 执行，GIF 成为一等壁纸类型；`0.3.2` 修复设置面板卡顿与动态壁纸导入卡死（壁纸张量 URL 化、Monet 取色移入 worker、哈希流式化）。

## 2026-12-05

### 新增插件

- **Aliyun Balance** `0.3.2` — 阿里云余额与代金券看板：一条命令查看多账号「还能花的钱」合计，聊天栏余额悬浮窗，只读访问 BSS OpenAPI V3。
- **TokenBank** `0.1.0` — 零依赖 stdio MCP 服务器：配对登录、余额与签到、词元交易、凭证托管、免费模型。
- **WorkBuddy Connect** `0.4.1` — 连接自有 CodeBuddy / WorkBuddy 额度，含账号池、模型目录与倍率。

### 插件更新

- **WorkBuddy Connect** `0.3.0 → 0.4.1`
  - `0.3.0` 扫码 / 网页登录添加账号、一键切换当前账号。
  - `0.3.1` 精简控制中心面板文案。
  - `0.3.2` 会话启动时自动拉起免费模型桥接。
  - `0.3.3` 注入聊天栏账号切换快捷入口。
  - `0.4.1` 新增每日自动任务（账号池自动挑号、自动签到、兑换成长奖励、点亮「今日活跃」）与聊天栏积分徽标。
- **Aliyun Balance** `0.3.1` — 别名重命名后，不再于徽标中显示未保存的默认账号。
- **ZCode Auto Resume** `0.1.1` — 新增 `/auto-resume` 别名与钩子心跳。
- **ZCode TokenSpeed** `0.6.24` — TokenBank 401 视为已登出；新增 `--no-restart`；退出时看门狗改为在 ZCode 作业之外启动，避免随客户端退出被回收；注入 TokenBank 余额挂件。
- **ZCode TokenSpeed** `0.6.25` — 插件清单补声明 `tokenbank_widget` 开关（默认开）：修复客户端升级后其余 4 项补丁被看护自动重打、唯独 TokenBank 挂件悄悄消失的问题。
- **Auto Continue** — 移除目录形式的 hooks 键。
- 全局 — 清理插件清单中冗余的 hooks 清单键。

### 市场与脚本

- 登记新插件并重建浏览站点；冒烟测试隔离 HOME 目录，并要求 hooks 声明具体文件路径。

## 2026-12-04

### 市场初始化

- `a516e8b` 首个市场版本：收录 commit-writer、plugin-scaffold。
- `51e8a6a` 市场升级：12 款插件 + 导入管线 + 浏览站点 + Pages 部署。
- `de99772` 新增 demo-plugin。
- `467212f` 收编首批社区插件（将带 "Z Code" 标签的仓库按固定提交号逐字节收编到 `plugins/`）。

> 说明：`30bfe07` 又新增 ten vetted community plugins，并引入 `scripts/smoke_test.py` 真实安装冒烟测试（用 ZCode 自带安装器把每个插件装进一次性存储，未启用或声明组件缺失即失败）。

## 约定

- 版本号与插件清单（`.zcode-plugin/plugin.json`）保持一致，由 `python3 scripts/import_plugins.py verify` 定期核对。
- 插件先经 `scripts/smoke_test.py` 干净安装、钩子与脚本逐个读过，才会上架。
- 市场清单入口为根目录 `marketplace.json`；浏览站点源码见 `site/`，由 `scripts/build_site.py` 生成。
