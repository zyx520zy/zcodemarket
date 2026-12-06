---
description: 对话撤回（可选一并还原工作区）：回退到指定的历史用户消息。默认预览，确认后提交。
argument-hint: "[list | status | preview <编号|消息ID> [--workspace] | commit <编号|消息ID> [--workspace] [--apply] | undo [--apply] | export]"
---

REWIND_DIRECT: $ARGUMENTS

使用 `zcode-rewind` 技能处理本请求。脚本入口：

`<zcode-rewind 插件安装目录>/scripts/rewind.mjs`

关键规则（必须遵守）：

1. **默认只读预览**。任何会改变会话状态的操作都必须先 `preview`，把结果展示给用户，得到明确确认后才执行 `commit ... --apply`。
2. **绝不私自删除消息**。本插件通过写入 ZCode 原生 `session.revert` 实现掩码式撤回，消息与附件始终保留在数据库中，可随时 `undo` 恢复。
3. **工作区还原是可选且独立的**。只有用户明确要求“连同文件一起还原”时才加 `--workspace`。`--workspace` 的 `preview` 会列出将要还原/删除的文件，必须让用户看到并确认。
4. **提交后提醒用户重新打开/恢复会话**，因为运行中的会话不会立即读取新的 revert 标记。
5. 每次写操作前脚本会自动导出会话快照并备份数据库；不要关闭这些保护（除非用户明确要求 `--no-backup`）。

用户参数：$ARGUMENTS
