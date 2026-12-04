# zcodemarket

基于 GitHub 的 ZCode 插件市场。仓库根目录的 `marketplace.json` 就是市场清单，任何 ZCode 客户端都可以直接把这个仓库添加为插件市场，无需搭建任何服务。

## 已收录插件

| 插件 | 说明 | 类别 |
| --- | --- | --- |
| Commit Writer（提交信息助手） | 根据暂存区改动生成 Conventional Commits 风格的提交信息 | developer-tools |
| Plugin Scaffold（插件脚手架） | 生成符合本市场收录规范的新插件骨架，并自动登记清单 | template |

## 添加到 ZCode

1. 打开 **插件市场 / Plugin Marketplace**。
2. 点击 **添加 / Add → 添加插件市场 / Add Plugin Marketplace**。
3. 粘贴本仓库地址：`https://github.com/<owner>/zcodemarket`（或直接 `<owner>/zcodemarket`），点击 **添加 / Add**。
4. 在 **个人 / Personal** 中找到 zcodemarket 下的插件，点击 **安装 / Install**。
5. 安装后可在 **设置 → 插件 / Settings → Plugins** 管理插件的启用状态。

> 网络提示：添加市场失败且报 `RPC failed` / `timed out` / `early EOF` 时，设置环境变量 `ZCODE_HTTP_PROXY=http://host:port` 后重试（ZCode 只读取这个变量）。

也可以本地使用：`git clone` 本仓库后，把克隆出的目录粘贴为市场根目录。

## 更新插件

1. 插件市场页的齿轮按钮 → **市场源 / Marketplace Sources** → 找到 zcodemarket → **刷新该市场 / Refresh this marketplace**。
2. 回到 **个人 / Personal**，打开插件详情，出现 **更新 / Update** 时点击更新。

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
2. 在根目录 `marketplace.json` 的 `plugins` 数组中追加条目：`source` 用相对路径 `./plugins/<your-plugin>`，`version` 与 `description` 必须与插件清单一致。
3. 提交 PR。CI 会自动运行 `scripts/validate.py` 校验清单结构，通过后合并。

不想手写清单条目？安装本市场的 **Plugin Scaffold** 插件后，在 ZCode 中运行 `/new-plugin <名称> <描述>`，即可自动生成骨架并登记清单。

### 方式 B：插件放在你自己的 GitHub 仓库

市场条目的 `source` 支持指向外部仓库：

```json
{
  "name": "your-plugin",
  "source": { "source": "github", "repo": "owner/your-plugin-repo" },
  "version": "0.1.0",
  "description": "插件说明"
}
```

要求：

- 目标仓库根目录包含 `.zcode-plugin/plugin.json`（兼容 `.claude-plugin/plugin.json`）。
- 市场条目必须写明 `version` 和 `description`（远端清单无法自动同步到列表展示）。
- 同样通过 PR 提交条目，CI 校验通过后合并。

## 本地校验

```bash
python3 scripts/validate.py
```

校验内容：市场清单 JSON 结构、插件名规范（`^[a-z0-9][a-z0-9._-]{0,127}$`）、本地插件源目录与清单文件存在性、清单与市场条目的版本/描述一致性、组件路径不越界、SKILL.md frontmatter（`name` 与目录一致、含 `description`）。

## 目录结构

```text
zcodemarket/
  marketplace.json                 # 市场清单，ZCode 添加市场的入口文件
  plugins/                         # 内置插件
  scripts/validate.py              # 清单校验脚本（本地与 CI 共用）
  .github/workflows/validate.yml   # PR/push 自动校验
```

## License

MIT
