---
name: meow-memory
description: 管理跨会话记忆的自动层:查看记忆库状态与自动快照、把当前对话立即归档成草稿快照、整理 auto 快照并入精炼交接。当用户说"记忆库 / 看看记忆 / 归档当前对话 / 自动快照 / 整理记忆"或调用 /meow-memory 时使用。与 meow-handoff(精炼交接)、meow-recall(载入)分工:本技能管自动产生的草稿。
---

# 记忆自动层(meow-memory)

跨会话记忆的**自动驾驶**部分。三个技能的分工:

| 技能 | 职责 |
|---|---|
| `meow-memory`(本技能) | 自动注入、自动归档的草稿快照、胶囊浏览/编辑的语义说明、整理 auto 快照 |
| `meow-handoff` | 精炼交接：总结决策、教训并吸收进分层文件 |
| `meow-recall` | 新窗口按时间浏览并载入历史快照 |

记忆库位置与格式**完全沿用** `meow-handoff` 的规范(`<仓库根>/.zcode/memory/`，见 `meow-handoff/docs/format-spec.md`)。本技能不另立格式。

## 自动发生了什么(不是 hook 调用,是常驻守护进程)

- **开窗注入**：`SessionStart` 钩子把记忆库摘要(进行中、下一步、最近快照)注入上下文，≤10 行。由插件配置 `inject_on_start` 控制。
- **对话记录**：`UserPromptSubmit` / `Stop` 钩子把用户消息与助手回复追加到插件私有会话日志(`<ZCODE_PLUGIN_DATA>/journal/<会话>.jsonl`)，不写进记忆库。
- **空闲归档**：记忆胶囊的守护进程每 60s 扫描一次，会话空闲超过 20 分钟(`auto_handoff`) 时，把日志**确定性抽取**(不调模型)成一份 `source: auto` 的草稿快照写入 `handoffs/`，并同步 INDEX。
- **去重**：同一会话只归档一次；本次会话期间若已有精炼交接(`source: handoff`)，跳过自动快照。
- **胶囊**：聊天栏「记忆」胶囊可浏览快照与分层文件、就地编辑保存、归档快照、一键归档当前对话。它只是记忆库的读写前端，不做任何提炼。

## 执行流程

参数 `$ARGUMENTS` 可为空、`status` / `archive` / `refine` / `commit`。

1. **定位**：记忆库 = 当前仓库 `.zcode/memory/`。不存在时说明"尚未初始化"，并提示首次 `/handoff`、胶囊「归档当前对话」或 `archive` 参数都会创建它。

2. **`status`(缺省)**：读出并汇报
   - 快照总数 / active / auto / 已归档数
   - INDEX 的「活跃任务」与「下一步」
   - 最近 5 份快照(时间 + 概括 + 是否 auto)
   - 若 auto 快照 ≥3 份且从未被吸收，提示"可用 `/meow-memory refine` 把 auto 快照整理进分层文件"。

3. **`archive`**：把当前对话立即落成草稿快照。
   - 调用 `node <插件根>/scripts/badge.mjs finalize`(或直接在胶囊「本对话」页点「归档当前对话」)。
   - 成功返回快照文件名；被跳过时如实转述原因(轮次太少 / 已有精炼交接 / 已归档过)。

4. **`refine`**：整理 auto 快照(需要模型判断，本技能的核心价值)。
   - 列出所有 `source: auto` 且 `status: active` 的快照。
   - 逐个精读，按 `meow-handoff` 的规范把其中确有价值的条目**吸收进** `project.md` / `decisions.md` / `lessons.md` / `facts.md`(一条一事、带日期、自包含、中文)。
   - 吸收完成后把这些 auto 快照标 `status: absorbed`、`updated` 改为当天；超过 14 天的 `git mv` 进 `archive/` 并改 `status: archived`。
   - 刷新 INDEX 的「最近快照」。
   - 报告：吸收了哪些条目、标 absorbed 哪几份、归档哪几份。**不删除任何文件**。

5. **`commit`**：只提交记忆库。按仓库惯例 `git add .zcode/memory/` 后提交，信息 `chore(memory): <概括>`；推送失败不阻塞，如实说明。

## 边界

- 只写 `.zcode/memory/`；`commit` 只提交该目录，不碰工作区其余改动。
- 自动快照是**兜底**，不是精炼交接：它按句式抽取、不判断重要性。用户要"带走这次对话的重点"时，仍应引导去 `/handoff`。
- `refine` 的合并必须遵守 `meow-handoff` 的并发原则：写前重读、只做增量、以事实为准。
- 不删除记忆文件；归档一律移动(`git mv` 或胶囊的归档动作)，历史可回滚。
- 不编造：快照缺某类信息时如实说明，禁止补写臆测。
- 胶囊连不上(未开调试端口)不影响本技能：`archive` / `refine` 都直接读写文件，不依赖胶囊。
