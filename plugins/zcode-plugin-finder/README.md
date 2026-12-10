# zcode-plugin-finder · 插件检索

在聊天栏胶囊里搜索 GitHub 上的 ZCode 插件，一键装进本机 ZCode。

- **检索源**：GitHub 公开仓库，默认按 [`topic:zcode-plugin`](https://github.com/topics/zcode-plugin) 检索；也接受 `owner/repo`、`https://github.com/owner/repo` 直接定位。
- **入口**：ZCode 输入框上方的「插件检索」胶囊（与阿里云余额、WorkBuddy 胶囊并排），也可以在对话里 `/find-plugin`，或在终端用 CLI。
- **一键安装**：下载仓库 zipball，读取插件清单，写入 ZCode 插件缓存、`installed_plugins.json` 与 `config.json` 的 `enabledPlugins`。
- **零依赖**：只用 Node 内置模块；不安装 npm 包，不启动常驻扫描。

## 使用

打开 ZCode 后点输入框上方的「插件检索」：

1. 输入关键词（留空 = 按 star 浏览热门插件），回车或点「搜索」。
2. 结果按 star 排序，显示描述、语言、更新日期与分支；点「安装」。
3. 仓库包含多个插件时，会列出插件名/版本/描述让用户选一个。
4. 安装完成后再点胶囊会显示已安装数量；同一行可以「卸载」（两步确认）。

对话内等价入口：

```bash
node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" search "余额"
node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" install owner/repo
node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" install owner/repo --path plugins/foo
node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" uninstall foo
node "${ZCODE_PLUGIN_ROOT}/scripts/finder-badge.cjs" status
```

## 安装落点

```text
<ZCODE_STORAGE_DIR>/cli/plugins/cache/github/<name>/<version>/   插件文件
<ZCODE_STORAGE_DIR>/cli/plugins/installed_plugins.json           安装记录（source.repo 指向仓库）
<ZCODE_STORAGE_DIR>/cli/config.json                              plugins.enabledPlugins["<name>@github"] = true
```

`ZCODE_STORAGE_DIR` 缺省为 `~/.zcode`。安装记录里的 `name` 用插件清单自己的 `name` —— ZCode 用 `清单名@市场` 计算插件 id，记录名不一致会导致插件装上了却不启用。

安装/卸载只改上面三处；不会改 ZCode 安装目录，也不会动其他市场或其他插件。同名插件来自别的来源时拒绝覆盖；`uninstall` 只删除 `marketplace = "github"` 的记录。

新装的插件需要**新开对话或重启 ZCode** 才加载技能/命令/钩子；本插件自己的胶囊由 SessionStart 钩子拉起，装好后本次会话即可用。

### 运行时兼容修正

安装时只改落到缓存里的安装副本，修掉三类在 ZCode 4.1.2 上会让组件不加载的问题：

- `hooks` 写成目录（如 `"hooks": "hooks"`）时去掉该键 —— ZCode 把字符串当文件路径，会报 `plugin_hook_read_failed`；`hooks/hooks.json` 本来就会被自动发现，删键不丢钩子。
- 可选项 `userConfig` 没有默认值时补 `""` —— 否则 `${user_config.x}` 展开会报 `plugin_variable_missing`，依赖它的 MCP 服务器直接不启动。
- MCP 服务器用 LSP 式 `Content-Length` 帧输出时（ZCode 的 stdio 客户端按行解析 JSON，会 `CONNECT_TIMEOUT`）—— 在安装副本里新增 `.zcf-compat/mcp-bridge.cjs`，把 `.mcp.json`（或清单声明的 MCP 配置）里该服务器的入口包一层，做「ZCode 按行 JSON ↔ 子进程 Content-Length 帧」双向转换。不改服务器源码；静态识别不到或本来就用按行 JSON 的服务器不会被包装。

修正项记录在安装记录的 `runtimeFixes` 字段（如 `hooks-dir`、`default:metrics_url`、`mcp-bridge:zcode-tps-monitor`），安装成功提示会显示修正数量。清单名、版本和其他字段一律不改；仓库源码在安装时不会执行——桥只在 ZCode 启动该 MCP 服务器时运行。

## 安全边界

- 只访问 `github.com`、`api.github.com`、`codeload.github.com`。
- 安装时只解压、读清单、复制文件，不执行仓库里的脚本。
- 本机服务只监听 `127.0.0.1:57323`，无跨域凭证；不读取、不回显任何令牌。
- 可选 `GITHUB_TOKEN` / `GH_TOKEN` 只用于提高 GitHub 搜索额度；只读公开仓库即可。

## 配置

| 环境变量 | 作用 |
| --- | --- |
| `ZCODE_FINDER_CDP_PORT` | ZCode 调试端口，默认 `9222` |
| `GITHUB_TOKEN` / `GH_TOKEN` | 可选，提高 GitHub 限流额度 |
| `ZCODE_STORAGE_DIR` | ZCode 存储根目录，默认 `~/.zcode` |

胶囊依赖 ZCode 以 `--remote-debugging-port=9222` 启动（与阿里云余额、WorkBuddy 胶囊相同）。连不上时守护进程仍然可用：`finder-badge.cjs search|install` 直接走本机 HTTP 服务或本地逻辑。

## 命令

```text
finder-badge.cjs start | ensure | stop | status | search | install | uninstall | inject
  --port 57323     本机控制服务端口
  --cdp-port 9222  ZCode 调试端口
  --interval 30000 注入检查间隔
  --path <目录>    多插件仓库里要安装的插件子目录
  --json           结构化输出
```

## 开发与自检

```bash
node tests/selftest.cjs
```

自检覆盖：输入解析、搜索表达式、插件名/版本校验、zip 解压（含 JS 兜底）、清单识别、隔离存储下的安装/卸载。隔离安装示例：

```bash
ZCODE_STORAGE_DIR="$(mktemp -d)" node scripts/finder-badge.cjs install owner/repo
```

## License

MIT