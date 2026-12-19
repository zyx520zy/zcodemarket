# skill-link

跨插件联动层。当多个插件提供**同名 skill**（例如 superpowers-zh、aegis、speccode 都带 `brainstorming`、`writing-plans`）时，让它们同时可用、互不串线；同类插件同时启用时，在会话开始注入一段协作说明。

## 为什么需要它

ZCode 会保留每个插件各自的那份 skill（`aegis:brainstorming`、`superpowers-zh:brainstorming`、`speccode:brainstorming` 并存），但不带插件前缀的**裸名**只认「第一个被发现的提供者」，也就是**安装顺序**。于是在 A 插件的流程里，它正文引用的裸名 `writing-plans` 可能被解析成 B 插件的实现——两份内容并不相同，流程到一半就串线。

这三份同名 skill 是各插件自己适配过的实现，不能合并成一份，也不适合用正则去批量改写第三方插件的正文。所以联动放在工具入口处做：

## 工作方式

| 钩子 | 作用 |
| --- | --- |
| `PreToolUse`（只匹配 `Skill` 工具） | **确定性仲裁**。限定名 `插件:skill` 原样放行，并记为当前会话的「流程所在插件」；裸名只有一个启用中的提供者时也原样放行；有多个提供者时，改写为「当前流程所在的插件」的那一份，没有流程记录时按 `links.json` 里的声明顺序。改写通过钩子的 `updatedInput` 完成，对模型是透明的。 |
| `SessionStart` | 同一家族里有 **两个及以上**插件启用时，注入一段说明：流程内用限定名引用兄弟 skill；用户单独点名某个工作流时按声明顺序取第一个已启用的，并说明用的是哪一个。 |

判定「谁在生效」的依据是 ZCode 自己的记录：`installed_plugins.json` 里的安装路径 + `~/.zcode/cli/config.json` 里的 `plugins.enabledPlugins`（已安装但没有显式 `true` 的插件不算启用）。读不到启用状态、声明缺失或出现任何异常时，钩子**不输出任何内容**，ZCode 的行为与没装本插件时完全一致。

## 声明联动关系

联动关系全部写在 [links.json](links.json)，`scripts/validate.py` 会对照市场清单校验：

```json
{
  "families": [
    { "id": "superpowers-workflow", "members": ["superpowers-zh", "aegis", "speccode"], "skills": ["brainstorming", "…"] }
  ],
  "notes": [
    { "id": "auto-continue", "members": ["auto-continue", "zcode-auto-resume"], "text": "两者同时启用时的处理方式…" }
  ]
}
```

- `families[].members` 的顺序就是裸名的默认解析顺序（当前是 superpowers-zh → aegis → speccode），想调整直接改数组顺序。
- 市场里任何两个插件出现同名 skill，都必须在某个 `families` 里声明，且成员都要在 `marketplace.json` 中声明 `"dependencies": ["skill-link@zcodemarket"]`——这样安装其中任意一个插件，ZCode 都会自动把联动层一并装上。

## 除同名 skill 之外的联动

`auto-continue`（常驻续跑）与 `zcode-auto-resume`（出错恢复）同时启用时，两者都会在本轮结束时判断「要不要继续」。`zcode-auto-resume` 里重复的 `/auto-continue` 命令已作为本地补丁移除（它保留 `/auto-resume`），因此 `/auto-continue` 始终属于 `auto-continue`；两者同时启用时，`SessionStart` 会注入上面那段说明。

## 自检

```bash
node tests/selftest.cjs
```

在临时目录里搭一套假的插件存储与私有 home，对真实的钩子脚本跑一遍上述全部分支，不触碰 `~/.zcode`。
