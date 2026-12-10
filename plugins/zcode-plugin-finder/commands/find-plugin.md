---
description: 在 GitHub 上搜索 ZCode 插件，列出结果并一键安装（也可以直接给 owner/repo 或仓库链接）
argument-hint: "<关键词 | owner/repo | GitHub 链接>"
---

# /find-plugin

用户在找或想安装 ZCode 插件。使用本插件自带的 CLI，不要自己拼 GitHub API：

- 搜索：`node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" search "$ARGUMENTS" --json`
- 安装：`node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" install <owner/repo> [--path <插件目录>] --json`
- 卸载（仅限由本插件安装的）：`node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" uninstall <插件名>`

固定流程：

1. 参数为空时先问用户想找什么；`$ARGUMENTS` 是 `owner/repo` 或 GitHub 链接时直接用 `install`（安装前把仓库名和插件名复述给用户确认）。
2. 搜索后按 star 数和描述列出最多 10 个候选，标注「已安装」的项；让用户挑一个再安装，不要擅自批量安装。
3. 仓库包含多个插件时，CLI 会返回需要 `--path` 的插件列表：把名字、版本、描述列给用户选，再带 `--path` 安装。
4. 安装成功后告知：已写入 ZCode 插件缓存与 `enabledPlugins`，新开对话或重启 ZCode 后生效。
5. 只从 GitHub 公开仓库安装；不要把私有仓库、令牌或本机路径写进回答。

聊天栏胶囊（输入框上方的「插件检索」）提供同样的搜索与一键安装；用户提到胶囊时说明需要 ZCode 以 `--remote-debugging-port=9222` 启动。