---
name: zcode-plugin-finder
description: 搜索并一键安装 GitHub 上的 ZCode 插件。当用户说「找插件 / 装插件 / 有没有 xxx 插件 / 搜索 zcode 插件 / 从 GitHub 安装插件 / 插件检索胶囊」时使用。检索源是 GitHub 仓库（topic:zcode-plugin），安装写入 ZCode 插件缓存与 enabledPlugins，不执行仓库代码。
---

# ZCode 插件检索（zcode-plugin-finder）

把 GitHub 当成 ZCode 插件市场：按 `topic:zcode-plugin` 搜索，选一个仓库，一键安装到本机 ZCode。

## 两个入口

1. **聊天栏胶囊（默认）**：ZCode 打开后，输入框上方出现「插件检索」胶囊。点开输入关键词（或直接粘贴 `owner/repo`、GitHub 链接），点「安装」。仓库含多个插件时会让用户选。
2. **CLI（对话/终端）**：

```bash
node <插件根>/scripts/finder-badge.cjs search "关键词" --json
node <插件根>/scripts/finder-badge.cjs install <owner/repo> [--path <仓库内插件目录>] --json
node <插件根>/scripts/finder-badge.cjs uninstall <插件名>
node <插件根>/scripts/finder-badge.cjs status
```

`<插件根>` 在对话里可用 `${ZCODE_PLUGIN_ROOT}`。

## 安装做了什么

- 下载 `codeload.github.com` 的仓库 zipball（只读公开仓库，不跑仓库代码）。
- 在解压目录里找 `.zcode-plugin/plugin.json`、`.claude-plugin/plugin.json` 或 `.codex-plugin/plugin.json`。
- 把插件目录复制到 `<ZCODE_STORAGE_DIR>/cli/plugins/cache/github/<name>/<version>/`。
- 在 `installed_plugins.json` 追加记录，并在 `config.json` 的 `plugins.enabledPlugins` 写入 `<name>@github: true`。
- 同名插件来自其他来源时拒绝覆盖；卸载只移除由本插件安装的 `@github` 插件。

## 注意事项

- 安装/卸载立即写本机 ZCode 存储；新插件要**新开对话或重启 ZCode** 才会加载技能/命令/钩子。
- 胶囊依赖 ZCode 以 `--remote-debugging-port=9222` 启动（与阿里云余额、WorkBuddy 胶囊相同）；连不上时用 CLI。
- 未登录 GitHub 时搜索限流约 10 次/分钟；设置 `GITHUB_TOKEN`（只读公开仓库即可）可提高额度。令牌只在守护进程内存/环境中使用，不写日志、不回显。
- 第三方插件由用户自行判断可信度；本插件只负责检索与安装，不审计插件行为。