---
description: 查询阿里云余额与代金券（可用合计 = 券余额 + 账户可用余额），支持多个账号逐个查询并汇总；可配置只读 AK/SK、测试连接、开启会话启动余额行与聊天栏悬浮窗
argument-hint: [overview|configure|test|config|badge|help] [--account <别名>]
---

加载本插件自带的 `zcode-aliyun-balance` 技能（`${ZCODE_PLUGIN_ROOT}/skills/zcode-aliyun-balance/SKILL.md`；若该变量未展开，就按插件安装目录下的同名路径读取），然后按参数 $ARGUMENTS 执行：

- **无参数 / overview**：查询余额，用中文给出一行结论「可用合计 = 代金券可用余额 + 账户可用余额」，并简述口径。配置了多个账号时每个账号一行、最后一行是合计；`--account <别名>` 只查一个账号。用户要看明细时用 `--all`，要原始结构用 `--json`，强制刷新用 `--refresh`。
- **configure**：引导用户提供只读子账号 AK/SK（绝不回显密钥），执行 `configure --ak ... --sk ...`，只报告"已保存到本机"。用户要添加账号或指定某个账号时加 `--account <别名>`（可用中文）；删除账号用 `configure --remove-account <别名>`。
- **test**：执行 `test`，逐个账号报告连接是否成功及失败码含义；`--account <别名>` 只测一个。
- **config**：显示当前配置和账号列表（AK 只显示末 4 位，不显示 SK）。
- **badge**：管理聊天栏悬浮窗（`badge.mjs`，默认在 SessionStart 自动拉起）。`badge status` 看运行状态与最近余额；`badge start` / `badge stop` 启停；`badge inject` 只注入一次用于验证。悬浮窗需要 ZCode 以 `--remote-debugging-port=9222` 启动；连不上时如实说明，并提示可用 `ZCODE_BADGE_CDP_PORT` 改端口。悬浮窗可拖动、双击复位，点击弹层里的刷新按钮会强制刷新。弹层内展开「快捷添加账号」填别名 / AK / SK（可选 endpoint）后点「验证并添加」：先只读调用 `QueryAccountBalance` 验证连通性，通过后才保存到本机；失败只显示翻译后的错误码，不写盘。密钥只经本机 `127.0.0.1:57321` 传输，渲染进程不回显、不落地、不进对话。
- **help**：显示 CLI 用法。

脚本路径：插件根下 `skills/zcode-aliyun-balance/scripts/aliyun-balance.mjs` 与 `badge.mjs`，用 `node` 运行。

要求：
- **只读**，绝不执行充值、购买、改配额或删除云资源。
- 密钥不回显、不写进对话、不上传。
- 若未配置凭据，提示用 `ALIYUN_BILLING_AK` / `ALIYUN_BILLING_SK` 环境变量或 `configure` 命令；失败时翻译错误码（`NoCredentials` / `Forbidden` / `SignatureDoesNotMatch` / `NetworkError`）。
