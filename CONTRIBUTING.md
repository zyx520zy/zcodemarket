# 贡献指南

感谢向 zcodemarket 收录插件。提交前请确认以下几点，CI 会检查其中大部分规则。

## 提交流程

1. Fork 仓库并新建分支。
2. 按 README 中「收录插件」的方式新增插件（内置目录或外部 GitHub 仓库条目均可）。
3. 本地运行 `python3 scripts/validate.py`，确认无 error。
4. 提交 PR，CI 通过后等待审核合并。

## 规则

- **一个 PR 只收录一个插件**，便于审核与回滚。
- 插件名必须匹配 `^[a-z0-9][a-z0-9._-]{0,127}$`，且不得与已有条目重名。
- 市场条目必须带 `category`，取官方分类：`developer-tools` / `productivity` / `utilities` / `finance`；`keywords` 建议提供 3-5 个，用于浏览站的搜索筛选。
- 内置插件：`plugins/<name>/.zcode-plugin/plugin.json` 的 `name`、`version`、`description` 必须与 `marketplace.json` 条目一致；组件路径不得越出插件根目录。
- 外部 GitHub 仓库插件：仓库根目录必须包含插件清单；市场条目必须写明 `version` 和 `description`。
- 功能或修复每次变更都要递增插件清单与市场条目中的 `version`（语义化版本）。
- 技能插件的每个 `SKILL.md` 必须有 frontmatter：`name` 与所在目录同名，`description` 说明何时使用。
- 描述请写清插件的实际用途，避免「一个插件」「工具合集」这类空泛描述。

## 更新已收录插件

修改插件内容后，同步递增插件清单与市场条目中的版本号，并在 PR 描述中说明变更点。使用者需要在 ZCode 中刷新市场源后才能看到更新。
