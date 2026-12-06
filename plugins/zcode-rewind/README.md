# zcode-rewind

对话撤回 + 工作区还原插件，仿 [dsh-rewind](https://github.com/SiriLee/dsh-rewind) 设计，专为 ZCode 适配。

## 功能

- **对话撤回**：回退到任意一条历史用户消息。使用 ZCode 原生 `session.revert` 掩码实现，**消息与附件一行都不删除**，随时可撤销。
- **工作区还原**（可选）：把被写类工具触碰过的文件还原到那一刻的状态。仅追踪被改过的文件，不整树快照、不依赖 git。
- **默认预览**：所有写操作先 dry-run，确认后才真正提交；每次写入前自动备份数据库并导出会话快照。

斜杠命令：`/zrewind`（避开 ZCode 内置 `/rewind`）。

## 用法

```
/zrewind list                            # 列出可撤回的用户消息（编号从 0 = 最新）
/zrewind status                          # 查看当前会话的 revert 状态与快照统计
/zrewind preview <编号|消息ID>            # 预览对话撤回（只读）
/zrewind preview <编号|消息ID> --workspace # 预览对话 + 文件还原（只读）
/zrewind commit <编号|消息ID> --apply     # 提交对话撤回
/zrewind commit <编号|消息ID> --workspace --apply  # 提交撤回并还原文件
/zrewind undo --apply                    # 撤销撤回，恢复完整历史
/zrewind export                          # 导出完整会话快照
```

也可直接调用脚本：`node scripts/rewind.mjs <命令> [参数]`。零依赖，使用 `node:sqlite`（Node ≥ 22）。

## 工作原理

- **对话层**：写入 `session.revert` JSON（`keptMessageIDs` / `branchCutAfterMessageID` / `branchGeneration` 等），语义与 ZCode 内置 `/rewind` 完全一致。ZCode 读取会话时按掩码过滤，历史仍可审计、可 `undo`。
- **文件层**：`PreToolUse` 在写入前捕获文件原始字节（内容寻址共享 blob），`Stop` 生成稠密检查点。还原时原子写入（临时文件 + 校验 + 重命名），跳过符号链接、硬链接、目录与超大文件（默认 > 8 MiB）。
- **保护**：数据库写入用 `BEGIN IMMEDIATE`，写前时间戳备份；绝不删除 `message` / `part` 行。

## 限制

- 外部写入 `session.revert` 只影响**重新加载后的会话**，当前运行中的会话内存上下文不会立即改变；提交后需重新打开/恢复会话。
- 只有被写类工具（Write/Edit/ApplyPatch/MultiEdit/NotebookEdit）追踪过的文件能还原；shell 命令、其他进程、子代理的改动不会被追踪。
- 插件数据目录：`~/.zcode/cli/plugins/data/zcode-rewind@zcodemarket/`（可用 `ZCODE_REWIND_DATA` 覆盖）；数据库路径可用 `ZCODE_REWIND_DB` 覆盖。

MIT © zcodemarket
