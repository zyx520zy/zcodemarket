---
name: zcode-aliyun-balance
description: 查询阿里云账户余额、可用代金券与「还能花的钱」合计（代金券余额 + 账户可用余额），支持多个账号逐个查询并汇总；可在聊天输入框上方注入余额悬浮窗，悬浮窗内可快捷添加账号并先只读验证连通性。用户问"阿里云还有多少钱/余额/代金券/费用"、要配置或测试阿里云 AK/SK、要添加多个账号、要开启会话启动余额行/悬浮窗，或提到 aliyun-balance 时，使用本技能。只读查询，绝不修改云资源。
---

# 阿里云余额查询（zcode-aliyun-balance）

模仿 `dsh-aliyun-balance` 的体验，为 ZCode 提供相同的「余额一行看」能力。核心是一个**零依赖** Node CLI（Node 18+ 内置 `crypto` / `fetch`），走阿里云 BSS OpenAPI V3（`ACS3-HMAC-SHA256` 签名），只读。可以配置一个或多个账号。另有一个可选的聊天栏悬浮窗：通过 CDP 注入 ZCode 渲染进程，悬浮在输入框上方，随时能看到可用合计。

## 路径

脚本位于插件安装目录：

```
<插件根>/skills/zcode-aliyun-balance/scripts/
```

本文件就在其中，所以相对本文件：`./scripts/aliyun-balance.mjs`。ZCode 会话里通常可用 `${ZCODE_PLUGIN_ROOT}` 指向插件根；若未展开，用安装目录下的同名相对路径。Windows 上把 `node` 换成实际可用的 Node 可执行文件。

## 首次配置（只做一次）

凭据必须是**只读**子账号 AK/SK（RAM 策略：`bss:DescribeAcccount` + `bss:DescribeCoupons`，或系统策略 `AliyunBSSReadOnlyAccess`）。密钥只保存在本机 `~/.zcode/aliyun-balance.config.json`（权限 600），不会回显、不上传。

```bash
node <脚本目录>/aliyun-balance.mjs configure --ak <AccessKeyId> --sk <AccessKeySecret>
```

也支持环境变量（优先级高于配置文件，适合 CI / 不想落盘的场景；只作用于默认账号）：

```bash
set ALIYUN_BILLING_AK=<AccessKeyId>
set ALIYUN_BILLING_SK=<AccessKeySecret>
```

可选项：`--endpoint business.aliyuncs.com`（仅允许 `*.aliyuncs.com`，防凭据外泄）、`--refresh-ms 300000`（5 分钟，下限 30000）。

### 多个账号

上面配的是默认账号。再用 `--account <别名>` 可以添加任意多个账号，别名可用中文：

```bash
node <脚本目录>/aliyun-balance.mjs configure --account <别名> --ak <AccessKeyId> --sk <AccessKeySecret>
```

不带 `--account` 的 `overview` / `test` 会查**全部**账号；`--account <别名>` 只查其中一个。删除用 `configure --remove-account <别名>`。

## 常用命令

| 用户意图 | 命令 |
|---|---|
| 还有多少钱 / 余额（全部账号 + 合计） | `node <脚本目录>/aliyun-balance.mjs overview` |
| 只看某一个账号 | `... overview --account <别名>` |
| 完整明细（每个账号的账户 + 每张券） | `... overview --all` |
| 强制刷新（绕过 5 分钟缓存） | `... overview --refresh` |
| 原始 JSON（给用户看结构） | `... overview --json` |
| 添加一个账号 | `... configure --account <别名> --ak <AK> --sk <SK>` |
| 删除一个账号 | `... configure --remove-account <别名>` |
| 测试密钥是否有效（逐个账号） | `... test` |
| 查看当前配置与账号列表（不显示密钥） | `... config` |
| 打开 / 关闭会话启动余额行 | `... config` 后用 `configure` 重新写；或设环境变量 `ZCODE_ALIYUN_BALANCE_HOOK=1` 临时打开 |
| 聊天栏悬浮窗：查看状态 / 启动 / 停止 | `node <脚本目录>/badge.mjs status` / `start` / `stop` |
| 只注入一次（验证窗口位置） | `node <脚本目录>/badge.mjs inject` |
| 自检签名、归一化与多账号流程 | `... self-test` |

## 聊天栏悬浮窗（badge）

`badge.mjs` 把 `badge-renderer.js` 通过 CDP 注入 ZCode 渲染进程，在聊天输入框上方右对齐显示一个余额胶囊；悬停/点击展开每个账号的「代金券 + 账户可用」明细、合计和更新时间。数据源仍是上面的 CLI（默认 5 分钟缓存），守护进程每 60 秒检查一次、缓存过期才真正调 API。

- **前提**：ZCode 以 `--remote-debugging-port=9222` 启动（可用 `ZCODE_BADGE_CDP_PORT` 改端口）。没开调试端口时悬浮窗不会出现，`badge status` 会显示 `CDP 未连接` 和原因，不谎报成功。
- **自动启动**：`hooks/hooks.json` 的 SessionStart 钩子会执行 `badge.mjs ensure`，后台拉起单实例守护进程（控制服务只监听 `127.0.0.1:57321`）。ZCode 重启后由下一次会话自动恢复。
- **交互**：拖动可移动，双击复位到输入框上方；点弹层右上角 ↻ 强制刷新（渲染进程 `console.debug('[zcb-aliyun-badge:refresh]')` → 守护进程监听 CDP 控制台事件并立即刷新）。点空白或 Esc 收起。
- **快捷添加账号（v0.3.2）**：弹层里「快捷添加账号」展开后填别名 / AK / SK（可选 endpoint），点「验证并添加」。守护进程先只读调用 `QueryAccountBalance` 验证连通性，通过后才保存到本机；失败只显示翻译后的错误码，不写盘。渲染进程只在提交瞬间持有密钥、不回显、不存 localStorage；只通过本机 `127.0.0.1:57321` 的 `POST /add-account` 传输，返回只有别名、endpoint 和余额，不含任何密钥。密钥绝不写进日志或对话。
- **关闭**：`badge stop`，或设 `ZCODE_ALIYUN_BALANCE_BADGE=0` / 插件配置 `show_badge=false` 阻止自动启动。
- **实现**：悬浮窗放在独立 Shadow DOM 里，不碰 ZCode 的 React 树；位置在 `document.body` 上用 `position:fixed` 计算，不修改 ZCode 安装文件。`badge.mjs` 的 HTTP 控制端口只用于健康检查/状态/手动刷新，不返回 AK/SK。
- **调试**：`~/.zcode/aliyun-balance.badge.log` 有注入、CDP 连接与循环错误记录；`badge status --json` 给结构化状态。

## 余额口径（务必向用户解释清楚）

- **可用合计 = 代金券可用余额 + 账户可用余额**（`QueryCashCoupons` 的 Available 券 `Balance` 之和 + `QueryAccountBalance` 的 `AvailableAmount`）。
- **多账号合计 = 各账号可用合计之和**，并行查询、互不影响。某个账号查询失败时不计入合计，并注明「不含 N 个未查询成功的账号」；币种不一致时不汇总。
- 显示 `¥` 仅当币种为 CNY，其他币种显示币种代码前缀。
- 账户可用 ≠ 现金余额：现金 `AvailableCashAmount` 与信用额度 `CreditAmount` 在 `--all` 里查看。
- 默认读 5 分钟缓存（每个账号各一份）；缓存超过刷新间隔标「缓存」，刷新失败时保留旧数据并列出错误，不谎报成功。

## 行为准则

1. **只读**：绝不执行充值、购买、改配额、删除任何云资源的操作。
2. **不回显密钥**：不要用 `config --json` 或日志输出 AK/SK；`configure` 后只说"已保存"。`config` 的输出里 AK 只露末 4 位、SK 完全不显示，可以直接转述。
3. **失败要说明**：把 CLI 的错误码与消息翻译给用户（常见：`NoCredentials` 未配置、`Forbidden` 权限不足、`SignatureDoesNotMatch` 密钥错或端点错、`NetworkError` 网络不通）。多账号时逐个账号说明。
4. **会话启动余额行**默认开启（见 `plugin.json` 的 `userConfig.show_on_session_start`）。不想要时让用户关闭该设置、设 `ZCODE_ALIYUN_BALANCE_HOOK=0`，或运行 `configure --hide-on-session-start`；hook 通过 `additionalContext` 注入一行余额（多账号时是合计加每个账号的数字），失败时不阻塞会话。
5. **悬浮窗只读且不阻塞**：`badge.mjs` 只注入自己的 Shadow DOM，不改 ZCode 安装文件；CDP 连不上时只记录到日志并显示「CDP 未连接」，不重试弹窗、不影响会话。ZCode 升级/重启后由 SessionStart 的 `ensure` 重新拉起。快捷添加账号只发往本机 `127.0.0.1:57321`，密钥不回显、不写日志、不进对话，先验通再保存。

## 实现说明（给维护者）

- `bss-client.mjs`：ACS3-HMAC-SHA256 签名。CanonicalHeaders 每行 `name:value\n`，末行也带 `\n`，之后 `join('\n')`；**不能再额外补一个 `\n`**，否则 SignatureDoesNotMatch。两个黄金 SHA256(CR) 写在 `self-test.mjs`。
- `normalize.mjs`：金额统一两位小数字符串；求和用「分」整数累加（`spendableCents` 是单账号和多账号共用的可用合计）；券列表候选顺序 `Data → Data.CashCoupon → CashCoupon → Data.CashCouponList/Data.CashCoupons`；可用状态 `available/availabletouse`；排序可用券在前、失效时间升序。
- `accounts.mjs`：别名校验、从配置解析账号列表、按别名选取。配置文件向后兼容：顶层 `ak`/`sk` 是默认账号（别名 `default`），`accounts` 下是具名账号；环境变量只覆盖默认账号。别名不进文件名，所以允许中文。
- `report.mjs`：单账号一行 / 明细、多账号逐行加合计、会话启动那一行的排版与汇总。
- `aliyun-balance.mjs`：CLI 与缓存。`QueryCashCoupons` 首次返回空时，用 `EffectiveOrNot=true/false` 各查一次合并（覆盖省略参数的返回范围差异）。每个账号各一份缓存：默认账号是 `aliyun-balance.overview.json`，具名账号的文件名带别名摘要。配置文件读取时兼容 UTF-8 BOM 与 UTF-16。另导出 `quickAddAccount()`（悬浮窗快捷添加：只读验通后才写盘，响应只含别名/endpoint/余额）与 `translateError()`（错误码转中文）。
- `badge.mjs` / `badge-renderer.js`：悬浮窗。`badge.mjs` 是单实例守护进程（HTTP 控制口只绑 127.0.0.1），用 CDP 的 `/json` 找有 `.chat-composer-input-surface` 的聊天页，`Runtime.evaluate` 注入渲染脚本并推送数据；控制台里的 `[zcb-aliyun-badge:refresh]` 事件作为刷新按钮到 Node 的桥。`badge-renderer.js` 只操作自己的 Shadow DOM，位置每 1.2s 按输入框 rect 重算（拖动后固定到 localStorage）。改渲染脚本时要同步 `badge.mjs` 里的 `RENDERER_VERSION`，否则已在页面里的旧版不会被替换。
- `self-test.mjs`：内置回归测试，在临时目录里用假的 fetch 跑真实 CLI，不联网、不读写 `~/.zcode`。假 fetch 会用每个账号自己的密钥核验签名，账号之间串了密钥会失败。
- 参考实现：`https://github.com/wai549077/dsh-aliyun-balance`（BSS V3 签名与归一化逻辑）。
