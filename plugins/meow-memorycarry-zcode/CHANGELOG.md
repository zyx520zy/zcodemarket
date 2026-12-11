# Changelog

## v0.2.5

修一个「胶囊会无声消失」的问题：守护进程由 WMI 在 ZCode 作业外拉起，stderr 没有任何人接收；一旦有漏网异常（async HTTP handler 里向已断开的 socket 写入、运行期 server error 等），进程就静默退出——日志里既没有 `daemon-crash` 也没有 `daemon-exit`，只能看到胶囊突然不见了，而且要等下次开窗（SessionStart 的 ensure）才会回来。

### Fixed

- **HTTP 响应防二次写入**：`reply()` 先查 `writableEnded` / `destroyed`，写失败也不再抛（客户端中止是常态）；`res.on('error')` 兜住 EPIPE/ECONNRESET。
- **运行期 server error 不再崩进程**：启动流程消费掉 `once('error')` 后补一个常驻 `server.on('error')`，只记日志。
- **全局兜底**：`uncaughtException` / `unhandledRejection` 都写 `daemon-crash`（含栈）再决定退出；单次漏网拒绝不退出，继续服务。
- **退出必有记录**：`/shutdown`、SIGTERM/SIGINT 都写 `daemon-exit`（带 reason 与 uptime），下次能区分「正常替换」与「异常死亡」。
- **心跳**：每 10 分钟写一行 `daemon-alive`（uptime + CDP 状态），日志里能精确看出死亡时间窗。
- **会话中途自愈**：UserPromptSubmit 钩子顺手探一次 `/health`（正常 ~2ms，不阻塞）；不通就 detached 拉起 `badge ensure`，守护进程崩溃后不必等下次开窗就能恢复胶囊。自检环境（`MEOW_MEMORY_BADGE_PORT`）下不触发，避免误启真实守护进程。

### Notes

- `DAEMON_VERSION` 升到 `0.2.5`，`ensure` 会自动替换旧守护进程；渲染层未改动，`RENDERER_VERSION` 保持 7。

## v0.2.4

胶囊的详情页与本体重做了一遍：以前点开一份快照看到的是一大坨 Markdown 原文（塞在只读 textarea 里），列表又把概括、文件名、时间、标签全挤在一行，想知道「这次做了什么」得自己逐行读原始标记。

### Changed

- **详情页改成结构化阅读**：frontmatter 提到头部（概括、状态、来源、时间），正文按 `##` 切成节卡片，每节一条左侧强调线；行内代码、粗体、链接、列表、引用都渲染出来。六节模板因此一眼能扫完，不再需要读原文。
- **空节与重复标题不再占版面**：与概括同名的 H1 直接省掉（头部已经显示）；自动快照里大片的「无」不再各占一张卡，末尾并成一行 `无内容: Done · Decisions · Pitfalls · Refs`；正文开头的提示引用降级成灰色说明行。
- **列表按卡片重排**：标题独占一行、`自动` / 状态标签靠右、时间与文件名放到第二行弱化显示（同年份省略年份）。新增筛选框（概括 / 文件名 / 状态），输入时只重画列表，不丢焦点。
- **标签页改成分段控件**，每段带条目计数，当前段用强调色描边。
- **「本对话」页重排**：进行中任务与下一步拆成两块带序号的卡片，归档按钮收进虚线框的操作区。
- **编辑器**：操作行移到底部，实时显示行数与「frontmatter 不可删」提示；Esc 先退出编辑态（不丢未保存内容），再按一次才收起面板。
- **胶囊本体**：状态点与图标合成一个标记组，面板打开时计数徽标与描边转成强调色。

### Notes

- `badge-renderer.js` 的 `VERSION` 从 3 升到 7，守护进程 `DAEMON_VERSION` 升到 `0.2.4`；`ensure` 自动替换旧守护进程，已注入的页面会重新注入。
- 渲染层冒烟测试从 19 项扩到 31 项，覆盖结构化分节、H1 去重、空节折叠、引言降级、筛选与序号渲染。
- 自检的 hook 子进程改用 `MEOW_MEMORY_BADGE_PORT` 指向空端口：以前跑 `self-test.mjs` 会把**真实**守护进程的工作区改到临时目录，胶囊随后读到不存在的记忆库。

## v0.2.3

### Fixed

- **收起的详情面板仍会吞掉点击**：面板用 `opacity:0` + `.pop{pointer-events:none}` 收起，但面板内的行按钮/输入框各自带 `pointer-events:auto`，子元素会重新打开命中测试——于是看不见的整块面板继续拦截输入框附近的点击与滚轮，可能误触到下方内容。改为收起时 `visibility:hidden` 并延迟到过渡结束再恢复（打开时立即 `visibility:visible`），拖拽时同样强制 `visibility:hidden`。实测收起面板不再出现在 `elementFromPoint` 结果里。
- `badge-renderer.js` 的 `VERSION` 从 2 升到 3、守护进程 `DAEMON_VERSION` 升到 `0.2.3`，已注入的旧页面会重新注入，`ensure` 自动替换旧守护进程。

### Notes

- 与 workbuddy 0.4.9 / aliyun 0.3.5 / finder 0.1.3 同批修复：三个聊天栏胶囊统一改用 `visibility` 隐藏收起的弹出层。

## v0.2.2

### Fixed

- **点「归档当前对话」永远失败**：失败原因写在 `result.reason` 里，渲染层只读 `out.error`，于是界面上只剩 `HTTP 200`——真实原因（「已归档过本会话」/「只有 0 轮对话」）被吞掉。现在原样带出原因，并区分「跳过」与「失败」。
- **会话在插件激活前就已开始时不落快照**：`UserPromptSubmit` / `Stop` 钩子对那个会话从未触发，journal 是空的，`turns=0` 直接判太短。`finalizeSession` 现在会在 journal 无用户消息时**回退读 ZCode 自己的会话库**（`<ZCODE_HOME>/.zcode/cli/db/db.sqlite` 的 `message` / `part` 表），只取界面上真实可见的对话（`uiVisibility=visible`、排除 synthetic 与各类 reminder），并在结果里标注 `source: zcode-db`。
- **会话库过滤把正常回复全丢了**：真实消息的 `semantics.origin` 同样是 `agent_runtime`，不能用来判合成。改为按 `synthetic` 与 `uiVisibility` 判断，并只取 `part.type === text` 的文本块。
- **快照概括混入 markdown 链接**：`[@插件](plugin://id)` 这类引用会把 URL 抄进文件名，先抽出可读名称再截断。
- `finalizeSession` / `sweepIdleSessions` 改为 async（会话库读取是异步的），所有调用点补 `await`；hook 入口改为顶层 await。

### Notes

- 当前这一轮对话是在插件 0.1.5 下开始的，钩子没记录过它——这正是回退存在的理由。新会话开始后 journal 会正常写入，两条路径都可用。

## v0.2.1

胶囊真正能自动注入了，并修掉三个「装上去却不工作」的问题。

### Fixed

- **胶囊与阿里云 / WorkBuddy 气泡重叠**：三个胶囊原本都贴输入框右缘，同屏时完全盖住。现在记忆胶囊按「阿里云 → WorkBuddy → 记忆」链式排布，逐个读已挂载宿主的 `getBoundingClientRect()` 往左让位。
- **守护进程不知道自己在哪个工作区**：`projectDir` 从前回退到 `process.cwd()`，出作业启动后落在插件的 `scripts/` 目录，胶囊会去读那里并不存在的记忆库。改为由 `SessionStart` 钩子通过新增的 `POST /workspace` 上报，守护进程跟随工作区切换；未上报时 `/state` 返回空状态而不是读错目录。
- **`ZCODE_PROJECT_DIR` / `ZCODE_SESSION_ID` 未进环境快照**：WMI 出作业的新进程拿不到钩子注入的变量，补进 `ENV_SNAPSHOT_KEYS`。
- 守护进程协议版本随插件版本升到 `0.2.1`，`ensure` 会自动替换旧守护进程。

### Notes

- 插件缓存里仍是 0.1.5 的用户不会看到胶囊：那一版没有 `hooks/` 与守护进程。本版起安装包自带两者。

## v0.2.0

自动层：记忆不再依赖用户记得调用 `/handoff`。钩子自动注入与记录，常驻守护进程负责空闲归档，聊天栏胶囊负责浏览与修改。

### Added

- **开窗自动注入**：`SessionStart` 钩子把记忆库摘要（进行中任务、下一步、最近快照）作为 `additionalContext` 注入，≤12 行；`inject_on_start` 可关。
- **对话自动记录**：`UserPromptSubmit` / `Stop` 钩子把用户消息与助手回复追加到插件私有会话日志（`<ZCODE_PLUGIN_DATA>/journal/`），过滤 `system-reminder` 等合成输入。
- **空闲自动归档**：`scripts/memory-lib.mjs` 的 `sweepIdleSessions` 把空闲超 20 分钟的会话确定性抽取成 `source: auto` 的草稿快照（不调模型）。同一会话只归档一次；轮次 < 2 跳过；会话期间已有 `source: handoff` 的精炼快照则跳过。INDEX 的「最近快照」自动同步。
- **聊天栏「记忆」胶囊**（`scripts/badge.mjs` + `scripts/badge-renderer.js`，端口 57324）：守护进程经 WMI 在 ZCode 会话作业之外常驻，CDP 断开时 3s 快节奏重连；胶囊可浏览快照与分层文件、就地编辑保存、归档快照、一键归档当前对话。路径参数经白名单校验，只允许 `handoffs/*.memo.md` 与五个分层文件。
- **`/meow-memory` 命令与 `meow-memory` 技能**：`status` / `archive` / `refine` / `commit`。`refine` 把 auto 草稿按 `meow-handoff` 规范吸收进分层文件并标 `absorbed`。
- **格式规范新增 `source` 字段**（仅快照，可选）：`handoff`（默认）/ `auto`。`/recall` 标注「自动」，胶囊显示「自动」徽标。
- **自测**：`scripts/self-test.mjs`（60 项，隔离临时目录，含端到端 hook 调用与临时 git 仓库提交）与 `scripts/renderer-test.mjs`（19 项，最小 DOM 桩跑胶囊 UI）。

### Changed

- `skills/meow-handoff/SKILL.md` 与 `skills/meow-recall/SKILL.md` 增加与自动层的互指说明：自动快照是兜底，精炼交接仍是 `/handoff`。
- `README`：新增「0.2 新增：自动层」一节与三条边界，命令表补 `/meow-memory`，项目结构补齐钩子与脚本。
- 插件清单新增 `userConfig`：`inject_on_start`、`auto_handoff`（默认开）、`auto_commit`（默认关）、`show_badge`（默认开）。

### Notes

- 自动快照**不判断重要性**，只按句式抽取；需要高密度交接时仍用 `/handoff`。
- `Stop` 钩子每轮触发，无法表达"会话已结束"，因此空闲判定放在常驻守护进程里；ZCode 关闭时守护进程也停止，最后一段对话会在下次开窗后补归档。

## v0.1.5

把"什么时候该用内置 `/compact` 而不是本插件"放到首屏说清楚,并附上依据报告。

### Added

- **对比报告 `docs/handoff-vs-compact.md`(中文)与 `docs/handoff-vs-compact.en.md`(英文)**。基于真实会话实测:107 次 `/compact` 调用、7 次 `/handoff` 调用、10 次 `/recall` 调用。含成本对照(非缓存输入 中位 1,347 vs 252,819 tokens;模型耗时 中位 25s vs 190s)、压缩比分层实测(压缩前 < 20k 时压缩后为 105%,> 100k 时降到 29%)、场景判定表、双方优势与劣势各一节,以及方法与局限(含 6 条未核实项)。
- **README 首屏提示(中英)**。在简介之后、正文之前明确写出:**日常长文本、只需当前窗口继续、且不需要跨窗口记忆 / 版本控制 / 本地记忆库 / 多机共享时,应当直接用内置 `/compact`**;并列出只有 `/handoff` 能做的四件事。
- **Roadmap 预告**:下一个大版本做一次"长处特化 + 短处学习 + 融合"——加深交接的强项,正面吸收 compact 的优点,补齐单位成本、时机判断、无自动触发这几条短板。方向已定,细节未定。

### Changed

- `INSTALL-FOR-AI.md`:新增「适用边界」段,并把"先讲边界再讲用法"作为安装后的**第零步**,避免用户装了才发现它解决的不是自己的问题。
- `docs/user-guide.md`:新增「什么时候不该用它:先考虑内置的 `/compact`」一节,放在「什么时候该交接」之前。
- 打包清单与核验清单纳入新报告的中英两份(25 → 27 项)。

## v0.1.4

新增面向使用者的交接笔记(中英双语,时机为主线、注意事项为重点),README 增加对应章节,AI 一键安装完成后会主动引导用户阅读;**交接内置自动提交**——`/handoff` 顺带完成代码提交与推送,不再需要单独跑 `/checkpoint`。

### Added

- **交接内置自动提交**(`skills/meow-handoff/SKILL.md` 第 3、9 步)。执行 `/handoff` 时检测到未提交改动会**自动提交并推送**,一条命令完成原先 `/checkpoint` + `/handoff` 两步:按领域分组(最多 3 个)、英文 Conventional Commits。唯一的刹车是安全检查——出现 `.env`、`*.key`、`*.pem`、`credentials*`、单文件 >10MB,或 `node_modules/` 等误入产物被跟踪时,跳过提交并在报告里列出文件与原因,交用户手动处理;推送失败不阻塞流程,提交仍安全留在本地。记忆库改动在同一次交接结束时按同样规则提交(`chore(memory): <快照概括>`)。
- **交接笔记 `docs/handoff-notes.md`(中文)与 `docs/handoff-notes.en.md`(英文)**。讲清"人为交接"这件事:为什么交接要由人主动触发(自动压缩也在替你"总结",但它不认识你的任务)、四类时机与两类不必交接的场合、以及交接前 / 中 / 后各自的注意事项(提交已内置、留上下文余量、中途交接的 `Next` 要可执行、交接后读报告确认落点)。
- **README 新增「交接的时机与注意事项」一节**(中英双语),概括时机并列出四条注意事项。
- **安装引导**:AI 按 `INSTALL-FOR-AI.md` 完成安装后,须主动向用户说明交接三要点并指向交接笔记;README「方式 1」的安装提示词同步补上这一句。
- **视频教程链接**(README 中英顶部):Bilibili 上的安装、使用与长上下文实测演示。

### Fixed

- `INSTALL-FOR-AI.md` 离线示例里的版本号更新(此前停留在 v0.1.0)。

### Changed

- 打包清单与核验清单纳入 `docs/handoff-notes.md` 与 `docs/handoff-notes.en.md`(23 → 25 项)。
- `docs/user-guide.md` 的「什么时候该交接」一节改为指向交接笔记,两处不再各讲一套。
- 全部写着"先 `/checkpoint` 再 `/handoff`"的文档同步改为"提交已内置":README 中英、`docs/user-guide.md`(它会做什么 / 典型工作流 / FAQ)、`docs/handoff-notes.md` 与英文版、`INSTALL-FOR-AI.md`、`skills/meow-handoff/docs/tier-system.md`(速度轴表与流程归属表)。

## v0.1.3

会话标题改写的两个修正:标题不再被客户端冲回旧值,且改完**当场生效**(不必重启客户端)。

### Added

- **侧边栏免刷新**:改完数据库后,脚本再经 CDP 调用客户端自己的 `zcodeTaskService.renameTask`——它会广播 `task_title_changed`,侧边栏当场更新,不用再重启客户端或切换工作区。该服务只存在于渲染层的 React context(`window.zcode` 未暴露、也没有对应 IPC 频道),脚本从侧边栏任务条目的 React fiber 向上取到它;任一环不可得(客户端未带 `--remote-debugging-port`、版本内部结构变化)就自动跳过,数据库改写仍是保底路径,行为退回"下次重启可见"。`--no-live` 可显式跳过这一步。

### Fixed

- **标题被客户端落盘冲回旧值**:脚本原先只改 `tasks.title` 列,而客户端在对话轮次结束时以该行 `meta_json` 为源重建任务行,会把标题改回 `/recall`(实测写入 11 秒后被改回),表现为"写库成功、重启后仍是旧标题"。现在 `meta_json.title` 与列一起改写,早退条件也放宽为"两个库都正确",被冲回的标题重跑一次命令即可修复(`skills/meow-recall/scripts/set-session-title.mjs`)。

## v0.1.2

`/recall` 载入记忆后自动改写会话标题,左栏不再显示 `/recall`;README 补齐英文版。

### Added

- **`/recall` 载入后自动改写会话标题**(`skills/meow-recall/scripts/set-session-title.mjs`)。`/recall` 只有 7 个字符,触发不了 ZCode 的标题生成(最小 10 字符守卫),左栏会永久停在 `/recall`;现在载入完成后用所选快照的概括改写标题——做法与 ZCode 官方 `restore-legacy-sessions` 插件一致(写 `title_source='custom'` 与 `title_overridden=1`,不会被客户端回滚)。侧边栏在下次打开客户端或切换工作区后显示新标题。
- **英文 README**(`README.en.md`),与中文版 1:1 对照;中文 `README.md` 顶部加语言切换行。

### Changed

- 发布回归校验新增"README 中英两份齐全且互链";打包清单与核验清单纳入 `README.en.md` 与会话标题脚本。

## v0.1.1

规则修正版本。对 v0.1.0 发布后实际使用中暴露的问题做了一次全面修复(20 项),并补上 Markdown 版实测报告。

### Added

- **Token 节省与档位成本实测报告**(`docs/token-report.md`)。10 个隔离实验的完整数据、方法与口径;README 新增"效果实测"段落。

### Fixed

- **规则冲突**:取消"文件名空格转连字符"(与"`summary` 与文件名同源"的自检互斥,实际 4/5 份快照无法满足),明确同源 = 文件名由 `summary` 清洗导出。
- **档位确认**:补非交互条款——无人在场 / headless 时按推荐档位继续,不再卡在等待确认。
- **`d1` 的出路**:`tidy` 会列出长期未吸收的 `active` 快照、征询后归档,避免只用 `d1` 时快照无界增长。
- **INDEX 收口**:写入前必须重读;已完成任务必须移除;详情指针失效必须重指;只列真实存在的快照。
- **并发防护**:新增"并发与冲突"一节(写前重读、只做增量、以事实为准、跨机器先 pull)。
- **`/recall` 交互**:补选项式提问的等价写法与非交互处置;多选与摘要行数上限的冲突改为压缩而非回退。
- **触发词前置**:交接技能的 description 精简,避免口语触发词被客户端截断。
- **计时锚点**:归档条件统一按 `created` 计(原骨架写"`absorbed` 超 14 天",而快照没有吸收时间字段)。
- **细则补全**:Windows 保留名与文件名长度上限、档位边界写法(`d3 s1`、`s1 3`)、别名表补 `d2`、单一来源清单补安装副本与发布 zip、分层文件可新增小节、分支操作提醒。

## v0.1.0

首发。把会话记忆变成可带走的资产:收尾用 `/handoff` 把本窗口有价值的信息总结后写入分层 Markdown 记忆库(`.zcode/memory/`),新窗口用 `/recall` 按时间浏览历史交接快照并选择载入,继续上一个任务。纯 Markdown 技能,零运行时依赖。

### Added

- **两条指令**(`/handoff`、`/recall`)。口语触发同样生效("交接一下""接着上次")。
- **双轴档位**。速度轴 `s1` 速度 / `s2` 平衡 / `s3` 质量(用户指定,默认 `s2`)决定压缩过程多快;深度轴 `d1` 节约 / `d2` 平衡 / `d3` 深度(默认 AI 按上下文量推荐)决定记多深。支持 `/handoff s1`、`/handoff s1d3`、`/handoff d2` 等写法。
- **档位骨架文档**(`docs/tier-system.md`)。双轴定义、9 组合行为矩阵、调用语法与扩展规则,作为实现的唯一依据。
- **记忆库分层结构**。`INDEX.md` 索引、`project.md` / `facts.md` / `decisions.md` / `lessons.md` 分层文件、`handoffs/` 快照(`<概括>.memo.md`)、`archive/` 归档;frontmatter 四字段(summary/created/updated/status)。
- **防乱机制**。行数硬上限(索引 80 / 快照 150 / 分层文件 120)、`active → absorbed → archived` 生命周期、14 天自动归档、归档一律 `git mv` 永不删除、`/handoff tidy` 手动整理。
- **技能自包含**。`skills/meow-handoff/` 内含格式规范与初始化模板,安装即复制,无组装步骤。
- **安装脚本**(`scripts/install.ps1`)。支持目标仓库安装与用户级全局安装,幂等可重复执行。

## License

MIT
