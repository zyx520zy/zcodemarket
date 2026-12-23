<p align="center">
  <img src="site/logo.svg" width="88" alt="zcodemarket logo">
</p>

# zcodemarket

[English](README.md) | 中文

[![validate](https://github.com/zyx520zy/zcodemarket/actions/workflows/validate.yml/badge.svg)](https://github.com/zyx520zy/zcodemarket/actions/workflows/validate.yml)
[![plugins](https://img.shields.io/badge/plugins-30-4657e6)](site/index.zh.html)
[![license](https://img.shields.io/github/license/zyx520zy/zcodemarket)](LICENSE)

一个轻巧好用的 ZCode 插件市场，围绕三件事：**浏览、搜索、一键安装**。没有服务端要部署——仓库根目录的 `marketplace.json` 就是完整的市场清单，任何 ZCode 客户端都能直接添加。

👉 **[在线浏览插件（支持实时筛选）](https://zyx520zy.github.io/zcodemarket/)** · **[更新日志](CHANGELOG.md)**

## 特性

- **免服务市场** — 只有一个 GitHub 仓库：`marketplace.json` 即清单，添加地址就能用
- **浏览与筛选** — [自动生成的浏览站点](https://zyx520zy.github.io/zcodemarket/)：分类跳转与实时搜索，中英双语
- **社区插件导入管线** — `scripts/import_plugins.py` 在 GitHub 上检索带 "Z Code" 标签的仓库，校验插件清单，再把通过审查的插件按固定的上游提交号收编入库
- **真实安装冒烟测试** — `scripts/smoke_test.py` 用 ZCode 自带的安装器把每个插件装进一次性存储，只有启用成功、声明的组件全部解析出来才算通过
- **自动校验** — CI 逐项检查清单结构、插件命名、本地组件路径、SKILL.md frontmatter 与分类字段
- **跨插件联动** — 带同名 skill 的插件（superpowers-zh、aegis、speccode）同时可用、不再互相遮蔽：内置的 **skill-link** 仲裁层让每个插件的流程留在自己的实现里，重叠的插件安装时会自动把它带上
- **第三方市场源推荐** — 精选 7 个社区市场仓库，可作为额外市场源添加

## 已收录插件（30）

### 开发工具

| 插件 | 说明 | 版本 | 来源 |
| --- | --- | --- | --- |
| Commit Writer（提交信息助手） | 根据暂存区改动生成 Conventional Commits 风格的提交信息 | 0.1.0 | 内置 |
| Plugin Scaffold（插件脚手架） | 生成符合本市场收录规范的新插件骨架，并自动登记清单 | 0.1.0 | 内置 |
| Demo Plugin（演示插件） | 一个最小化的演示插件 | 0.1.0 | 内置 |
| GLM Hammer（锻锤工程 Harness） | 三评审团强规划 + worker-validator-critic 实现循环，hooks 强制评审门禁 | 0.6.0 | [tmdgusya/glm-hammer](https://github.com/tmdgusya/glm-hammer) |
| pstack for ZCode（pstack 全量移植） | poteto pstack 工作流全量移植：54 个技能 + 可选摘要 hook | 0.15.50 | [ChHsiching/pstack-zcode](https://github.com/ChHsiching/pstack-zcode) |
| Embedded Workbench（嵌入式工具箱） | FreeRTOS、Keil MDK、ARMCLANG、HardFault 排查、LVGL 模式等嵌入式技能 | 0.9.11 | [AmethystLuna/embedded-workbench](https://github.com/AmethystLuna/embedded-workbench) |
| Speccode（规范驱动开发） | SDD 方法论：多需求并行开发、规格托管、标准化 PR 流程 | 0.9.1 | [vip-pan/speccode](https://github.com/vip-pan/speccode) |
| UI UX Pro Max（UI/UX 设计智囊） | 可检索的本地数据库：风格、配色、字体搭配、图表与技术栈，设计/评审界面时使用 | 2.15.0 | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) |
| Superpowers 中文版 | superpowers 中文增强版：规划、TDD、调试、Git 工作流等 21 个技能，会话启动钩子注入技能索引 | 1.9.1 | [jnMetaCode/superpowers-zh](https://github.com/jnMetaCode/superpowers-zh) |
| Aegis（工程技能库） | 第一性原理评审、规划、TDD、系统化调试、代码评审等工作流技能，会话启动钩子注入热路径 | 2.16.1 | [GanyuanRan/Aegis](https://github.com/GanyuanRan/Aegis) |
| Agent Tools（研发工作流技能） | Git 工作流技能：提交信息、日报、代码评审、简化重构、述职自评、禅道任务 | 0.32.0 | [kairyou/agent-tools](https://github.com/kairyou/agent-tools) |
| T Tools（DDD 全栈技能集） | 面向 Rust、React、小程序、Flutter、Chrome 扩展、Shopify 的 DDD 驱动开发技能 | 1.0.0 | [timzaak/web-dev-skills](https://github.com/timzaak/web-dev-skills) |
| Go Ultimate（Go 开发技能） | 观点鲜明的 Go 开发技能，另附 6 个通用伴生技能 | 0.15.0 | [Djarvur/go-ultimate](https://github.com/Djarvur/go-ultimate) |
| Prove It（证据驱动交付） | 「拿出证据才算完成」：从规格到测试再到交付，逐条证明测试能抓住缺陷 | 2.1.2 | [xtieume/proveit](https://github.com/xtieume/proveit) |
| TUI Design（TUI 界面设计） | Bubble Tea、Textual、Ratatui、Ink 的生产级终端界面设计模式 | 0.2.1 | [pageton/tui-design-skill](https://github.com/pageton/tui-design-skill) |
| ZCode Rewind（对话回退） | 用原生 revert 掩码把对话回退到任意历史用户消息（消息永不删除），可同时把被跟踪文件还原到那一刻 | 0.1.0 | 内置 |
| ZCode Plugin Finder（插件检索） | 在聊天栏胶囊里搜索 GitHub 上的 ZCode 插件（topic:zcode-plugin）并一键安装，支持多插件仓库、清单兼容修正、LSP 帧 MCP 桥接与 CLI | 0.1.3 | 内置 |
| Skill Link（插件联动） | 跨插件联动：多个插件带有同名 skill（brainstorming、writing-plans 等）时，限定名各归各，裸名解析到当前流程所在的插件、没有流程时按声明顺序；同类插件同时启用时注入协作说明 | 0.1.0 | 内置 |

### 效率

| 插件 | 说明 | 版本 | 来源 |
| --- | --- | --- | --- |
| Meow Memory Carry（跨会话记忆交接） | /handoff 沉淀会话知识入库，/recall 新窗口载入继续；0.2 起自动运行——会话启动注入摘要、空闲自动归档，聊天栏胶囊可浏览、编辑、归档快照 | 0.2.5 | [Logocceai/meow-memorycarry-zcode](https://github.com/Logocceai/meow-memorycarry-zcode) |
| Auto Continue（自动继续） | 对话结束时自动让 agent 继续，支持时长 / 自定义消息 / agent 豁免 | 1.1.0 | [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue) |
| Auto Resume（自动恢复） | 因系统繁忙 / 限流 / 5xx 中断时自动恢复任务，永久性错误不盲目重试；由 /auto-resume 控制 | 0.1.1 | [cv-superding/zcode-auto-resume](https://github.com/cv-superding/zcode-auto-resume) |
| Dragon Agents（研究型子代理） | 仓库地图、审计、CI 分诊、代码评审、论断核查、金融研究简报等子代理 | 1.7.5 | [VirInvictus/dragon-agents](https://github.com/VirInvictus/dragon-agents) |
| Vibe Helper（产品需求交付包） | 从一句话产品想法到可开工的交付包：产品 Brief、竞品调研、用户声音、需求分层、技术框架 | 0.5.0 | [3091485956-png/Vibe_helper](https://github.com/3091485956-png/Vibe_helper) |
| WorkBuddy Connect（额度连接） | 把 ZCode 连到你自己的 CodeBuddy / WorkBuddy 额度：登录、账号切换、账号池、每日自动任务、按会话统计积分消耗、模型目录、聊天栏挂件（含扫码添加账号、限流自动换号） | 0.5.1 | 内置 |

### 实用工具

| 插件 | 说明 | 版本 | 来源 |
| --- | --- | --- | --- |
| TokenSpeed Toolkit（桌面增强套件） | TPS 实时状态栏、提示词润色、用量图表增强，可逐项开关、可还原 | 0.6.25 | [c80361619/zcode-toolkit](https://github.com/c80361619/zcode-toolkit) |
| ZCode Beautify（壁纸美化） | 静态 / 视频 / Wallpaper Engine 场景壁纸（无需 WE 即可实时渲染），Material Design 3 动态取色 | 0.3.4 | [sorrowKnight123/zcode-beautify-for-wallpaper-engine](https://github.com/sorrowKnight123/zcode-beautify-for-wallpaper-engine) |
| Edge Bridge Keepalive（浏览器桥常驻） | 让 Edge 常驻，ZCode 浏览器桥扩展始终连得上：登录自启动项 + 每轮对话结束后复查 | 0.1.0 | 内置 |

### 财务

| 插件 | 说明 | 版本 | 来源 |
| --- | --- | --- | --- |
| Aliyun Balance（阿里云余额看板） | 多账号「还能花的钱」= 代金券 + 余额合计，聊天栏余额悬浮窗（重启 ZCode 后自动回归）含只读验证的快捷添加，只读 BSS OpenAPI | 0.3.5 | 内置 |
| TokenBank（词元平台） | 连接 TokenBank：配对登录、余额与签到、词元交易、凭证托管、免费模型（零依赖 MCP） | 0.1.1 | 内置 |
| Fox Widget（桌面宠物挂件） | 聊天区上方的狐狸 / 鲸鱼挂件：DeepSeek 余额（峰谷价）、GLM Plan 与 CommandCode 额度、按厂商的当日用量与逐轮消耗气泡、角色 / 主题与自动更新，可选只读阿里云 BSS 真实账单对账 | 1.18.1 | 内置 |

> 社区插件的源码已收编进本仓库的 `plugins/` 目录（表格里的「来源」列指向其上游仓库）。安装时全部文件都取自市场仓库本身，**无需访问上游 GitHub**——即使直连 GitHub 不稳定也能正常安装。版本号与上游清单保持同步，并可由 `python3 scripts/import_plugins.py verify` 随时复核。

## 第三方市场源

这些仓库本身就是 ZCode 插件市场，可作为额外的市场源添加（完整信息见 [marketplace-sources.json](marketplace-sources.json)）：

| 市场 | 仓库 | 内容 |
| --- | --- | --- |
| suian-zcode-plugins | [ONEGAYI/ZCode-Plugins](https://github.com/ONEGAYI/ZCode-Plugins) | AI 会话自动命名、会话操控 MCP |
| agent-board-market | [zheyu-Julie-Liu/zcode-agent-board](https://github.com/zheyu-Julie-Liu/zcode-agent-board) | 跨对话多 Agent 任务看板 |
| expert-panel-market | [Zhang24y/expert-panel](https://github.com/Zhang24y/expert-panel) | 专家团共识评审 |
| trellis-zcode-marketplace | [CNHLAIA/ZCode-Trellis-Plugin](https://github.com/CNHLAIA/ZCode-Trellis-Plugin) | Trellis 项目级 hooks 桥接 |
| ops120-zcode-plugins | [ops120/ops120-zcode-plugins](https://github.com/ops120/ops120-zcode-plugins) | Agent 模型路由 / 多模型协作 |
| tps-local-marketplace | [shy3130/zcode-tps-monitor](https://github.com/shy3130/zcode-tps-monitor) | 会话 tok/s 吞吐监控 |
| duanluan-zcode-plugins | [duanluan/zcode-plugins](https://github.com/duanluan/zcode-plugins) | open-code-review、zcode-vision 等 |

## 添加到 ZCode

1. 打开 **插件市场 / Plugin Marketplace**。
2. 点击 **添加 / Add → 添加插件市场 / Add Plugin Marketplace**。
3. 粘贴 `zyx520zy/zcodemarket`（或完整 URL `https://github.com/zyx520zy/zcodemarket`），点击 **添加 / Add**。
4. 在 **个人 / Personal** 中找到 zcodemarket 下的插件，点击 **安装 / Install**。
5. 之后可在 **设置 → 插件 / Settings → Plugins** 中随时启停。

> 网络提示：添加市场失败、报 `RPC failed` / `timed out` / `early EOF` 时，设置环境变量 `ZCODE_HTTP_PROXY=http://host:port` 后重试——ZCode 只读取这一个代理变量。

想在本地使用？`git clone` 本仓库，把克隆出的目录粘贴为市场根目录即可。Windows 上请先运行 `python3 scripts/import_plugins.py normalize`：git 可能把文本文件检出成 CRLF 换行，而部分插件自带的 bash 钩子遇到 CRLF 会直接失败。

## 更新插件

1. 点击插件市场页的齿轮按钮，打开 **市场源 / Marketplace Sources**，找到 zcodemarket，选择 **刷新该市场 / Refresh this marketplace**。
2. 回到 **个人 / Personal**，打开插件详情页，出现 **更新 / Update** 时点击即可。

ZCode 只在安装或更新某个插件时，才会一并处理它声明的依赖。如果 **superpowers-zh**、**aegis**、**speccode**、**auto-continue** 或 **zcode-auto-resume** 是在下文的联动上线之前装的，而已安装列表里没有 **Skill Link（插件联动）**，更新其中任意一个（或直接安装 Skill Link）即可带上。

## 插件联动

ZCode 会保留每个插件各自的那份同名 skill——`aegis:brainstorming`、`superpowers-zh:brainstorming`、`speccode:brainstorming` 同时可用，但不带插件前缀的裸名 `brainstorming` 只认「第一个被发现的提供者」，也就是**安装顺序**。于是在 A 插件的流程里，它引用的裸名可能被解析成 B 插件的实现，流程到一半就串线。这三份是各插件自己适配过的实现，所以既不合并成一份，也不改写它们的正文，而是由内置的 **skill-link** 插件在工具调用处仲裁：

- **限定名永远优先。** `aegis:writing-plans` 一定加载 aegis 的那一份，不管还装了什么。
- **裸名跟随当前流程。** 会话里加载过某个联动插件的 skill 之后，裸的兄弟 skill 名就解析到同一个插件；没有这种线索时按声明顺序：superpowers-zh → aegis → speccode。
- **同时启用时会自我说明。** 两个及以上联动插件生效时，skill-link 在会话开始注入一段简短说明，让 agent 讲清楚自己接下来用的是哪一份。对 `auto-continue` 与 `zcode-auto-resume`，这段说明会点明 `/auto-continue` 是前者的常驻续跑开关、`/auto-resume` 是后者的出错恢复开关，于是「关闭自动继续」会把两个都处理掉。

联动关系写在 [`plugins/skill-link/links.json`](plugins/skill-link/links.json)，`members` 的顺序就是默认解析顺序。每个联动条目都声明了 `"dependencies": ["skill-link@zcodemarket"]`，安装其中任意一个都会带上仲裁层。仲裁层一律「失败即放行」：读不到启用状态、或家族里的插件没启用时，它不输出任何内容，ZCode 的行为与没装它时完全一致。

维护者须知：`scripts/validate.py` 会拒绝任意两个插件命令重名、未在 `links.json` 家族里声明的同名 skill、没有声明 skill-link 依赖的家族成员，以及格式错误或成环的依赖。

## 插件导入与筛选（维护者）

市场里的社区插件，来自一条针对 GitHub 上带 "Z Code" 标签仓库的可复现管线：

```bash
# 1. 搜索候选仓库（默认查询见 scripts/sources.json，均可带 "Z Code" 字样）
python3 scripts/import_plugins.py search

# 2. 复核入选仓库与市场内全部外部条目的清单仍然有效
python3 scripts/import_plugins.py verify

# 3. 为新仓库生成待审的 marketplace.json 条目（只打印，不写入）
python3 scripts/import_plugins.py add <owner>/<repo> --category developer-tools

# 4. 把审查通过的仓库收编进 plugins/<name>（某个提交的逐字节副本；只暂存，不提交）
python3 scripts/import_plugins.py vendor <owner>/<repo> --ref <commit> --category developer-tools
```

通过筛选的插件会被收编进本仓库 `plugins/` 目录，安装与更新都走市场仓库，不再依赖上游网络。`vendor` 按固定的提交号逐字节复制已跟踪文件，保留上游的可执行位与符号链接，并把 `upstreamCommit` 记入 [scripts/sources.json](scripts/sources.json)——日后对更新的提交执行 `vendor --force`，改动一目了然。筛选规则：仓库根目录必须存在 `.zcode-plugin/plugin.json`（或兼容的 `.claude-plugin/plugin.json`）；根目录带 `marketplace.json` 的仓库不作为插件导入，而是收录为第三方市场源。落选仓库及原因都留在 [scripts/sources.json](scripts/sources.json) 里，随时可以复查、翻案。

收录标准很直接：插件先经 `smoke_test.py` 干净安装、钩子与脚本逐个读过，才会上架。依赖 PATH 里有 `python3` 的、修改桌面客户端 `app.asar` 的、或在每次工具调用上都挂常驻钩子的，除非价值明显大于干扰，否则不收。

## 收录插件

### 方式 A：插件放进本仓库

目录结构：

```text
plugins/<your-plugin>/
  .zcode-plugin/plugin.json        # 插件清单，name 必须与市场条目一致
  skills/<your-plugin>/SKILL.md    # 技能插件
  # 或
  commands/<your-plugin>.md        # 命令插件
```

提交步骤：

1. Fork 本仓库，在 `plugins/` 下新增插件目录。
2. 在根目录 `marketplace.json` 的 `plugins` 数组里追加条目：`source` 指向相对路径 `./plugins/<your-plugin>`，`version`/`description` 与插件清单保持一致，并带上 `category`（官方分类：`developer-tools` / `productivity` / `utilities` / `finance`）。
3. 提交 PR。CI 会自动运行 `scripts/validate.py`，通过后即可合并。

不想手写清单条目？安装本市场的 **Plugin Scaffold** 插件，在 ZCode 里运行 `/new-plugin <名称> <描述>`，骨架和清单条目都会替你生成。

### 方式 B：插件放在你自己的 GitHub 仓库

市场条目的 `source` 也支持指向外部仓库：

```json
{
  "name": "your-plugin",
  "source": { "source": "github", "repo": "owner/your-plugin-repo" },
  "version": "0.1.0",
  "description": "插件说明",
  "category": "developer-tools"
}
```

要求：

- 目标仓库根目录包含 `.zcode-plugin/plugin.json`（兼容 `.claude-plugin/plugin.json`）。
- 市场条目必须写明 `version` 和 `description`——远端清单没法自动同步到列表展示。
- 同样通过 PR 提交条目，CI 校验通过后合并。

## 本地校验与构建

```bash
python3 scripts/validate.py     # 清单与插件校验（本地与 CI 共用）
python3 scripts/build_site.py   # 重新生成 site/ 浏览页面（改完 marketplace.json 后运行）

# 用 ZCode 自带的安装器把每个插件装进一次性存储
ZCODE_EXE=/path/to/ZCode.exe python3 scripts/smoke_test.py
ZCODE_EXE=/path/to/ZCode.exe python3 scripts/smoke_test.py --execute aegis   # 同时运行审查过的钩子 / MCP 服务
```

`smoke_test.py` 调用的是 ZCode 桌面客户端自带的 CLI：把 `ZCODE_EXE` 指向可执行文件，或把 `ZCODE_CJS` 指向它的 `resources/glm/zcode.cjs` 交给 `node` 运行。它不会碰 `~/.zcode`；不加 `--execute` 也不会执行任何插件代码。

## 目录结构

```text
zcodemarket/
  marketplace.json                 # 市场清单，ZCode 添加市场的入口文件
  CHANGELOG.md                     # 插件上架与版本更新日志
  marketplace-sources.json         # 推荐的第三方市场源
  plugins/                         # 收录插件（内置 + 收编的社区插件，安装不再依赖上游网络）
  scripts/
    validate.py                    # 清单校验脚本（本地与 CI 共用）
    import_plugins.py              # 社区插件搜索 / 验证 / 收编管线
    smoke_test.py                  # 经 ZCode CLI 的真实安装冒烟测试
    sources.json                   # 管线数据：查询、入选（固定的提交号）、落选与原因
    build_site.py                  # 浏览站点生成器
  site/                            # 生成的浏览站点（GitHub Pages）
  .github/workflows/
    validate.yml                   # PR/push 自动校验
    pages.yml                      # 浏览站点部署
```

## License

MIT

## 联系方式

有问题、想反馈 bug 或交流插件想法？扫码加入 QQ 群（群号：**117352367**）：

<p align="center">
  <img src="site/qq-group.png" width="260" alt="QQ 群二维码（群号 117352367）">
</p>
