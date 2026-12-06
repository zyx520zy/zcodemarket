---
name: zcode-rewind
description: 对话撤回并还原工作区。当用户说「撤回/回退/rewind/撤销刚才的对话/回到这条消息/连文件一起还原」时使用。基于 dsh-rewind 设计，使用 ZCode 原生 session.revert 掩码与本地文件快照。
---

# zcode-rewind — 对话撤回 + 工作区还原

## 核心原则

- **对话层：只掩码，不删除。** 撤回通过写入 `session.revert` 的 JSON 标记实现；`message` / `part` 表一行都不删。ZCode 读取会话时按该标记过滤，因此历史仍可审计、可 `undo` 恢复。
- **文件层：部分追踪 + 检查点。** 只对被写类工具（Write / Edit / ApplyPatch / MultiEdit / NotebookEdit）触碰过的文件建立快照，不整树快照、不依赖 git。每个用户消息对应一份稠密清单，字节内容用内容寻址的共享 blob 存储。
- **默认预览，显式提交。** 所有写操作先 dry-run，用户确认后才 `--apply`。

## 脚本入口

`<插件目录>/scripts/rewind.mjs`，零依赖 Node（使用 `node:sqlite`，需要 Node ≥ 22）。

```bash
# 只读
node rewind.mjs list [--session <id>] [--json]
node rewind.mjs status [--session <id>]
node rewind.mjs preview <编号|消息ID> [--session <id>] [--workspace] [--json]
node rewind.mjs export [--session <id>]

# 写入（务必先 preview 并获用户确认）
node rewind.mjs commit <编号|消息ID> [--session <id>] [--workspace] --apply
node rewind.mjs undo [--session <id>] --apply
```

会话解析优先级：`--session` → `ZCODE_SESSION_ID` / `CLAUDE_SESSION_ID` → 当前 `cwd` 最近更新的会话。数据库路径可用 `ZCODE_REWIND_DB` 覆盖，数据目录用 `ZCODE_REWIND_DATA` 覆盖。

## 标准流程

### 1. 列出候选

```bash
node rewind.mjs list
```

输出是最近 100 条真实用户消息（去掉合成/系统提示消息），编号从 0（最新）开始。展示编号、时间、消息 ID 和内容预览给用户。

### 2. 预览

```bash
node rewind.mjs preview <编号或消息ID>              # 仅对话
node rewind.mjs preview <编号或消息ID> --workspace   # 对话 + 文件
```

把预览结果完整展示给用户：将保留多少消息、revert 标记内容、若 `--workspace` 则列出将还原/删除的文件及跳过项。**此时没有写入任何东西。**

### 3. 提交（需明确确认）

```bash
node rewind.mjs commit <编号或消息ID> --apply
node rewind.mjs commit <编号或消息ID> --workspace --apply
```

脚本会：导出会话快照 → 备份数据库 → 原子写入 `session.revert` →（可选）还原文件。成功后告诉用户**重新打开/恢复该会话**才能看到撤回后的历史。

### 4. 撤销撤回

```bash
node rewind.mjs undo --apply
```

清除 revert 标记，恢复完整历史（同样需重启会话生效）。

## 钩子（自动运行）

- `UserPromptSubmit`：记录当前消息边界。
- `PreToolUse`（写类工具）：在改动前捕获文件状态，持久化到 `first-touch/<messageId>.json`。
- `Stop`：为当前用户消息滚动稠密检查点，记录该轮开始时的工作区状态。

插件数据目录：`~/.zcode/cli/plugins/data/zcode-rewind@zcodemarket/`（可用 `ZCODE_PLUGIN_DATA` 覆盖），内含 `snapshots/`、`backups/`、`exports/`、`rewind.log`。

## 限制（如实告知用户）

- 外部直接写 `session.revert` 只影响**重新加载后的会话**；当前正在运行的会话内存上下文不会立即改变。
- 只有被写类工具追踪过的文件能还原；shell 命令、其他进程、子代理的改动不会被追踪。历史早于首次触碰的文件使用最早的后续快照。
- 符号链接、硬链接、目录、超大文件（默认 >8MiB）会被跳过。
- 本插件无法调用 ZCode 内置的 `/rewind` 运行时；它复现的是其持久化状态（`session.revert`），语义与内置一致。
- 数据库写入使用 `BEGIN IMMEDIATE` 与时间戳备份；绝不删除消息或附件行。
