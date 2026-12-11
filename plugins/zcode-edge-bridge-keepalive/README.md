# zcode-edge-bridge-keepalive

让 Microsoft Edge 常驻，好让 ZCode 的浏览器扩展（BrowserSkill / ZCode Browser Bridge）能一直连上桌面端。

## 为什么需要它

ZCode 的浏览器扩展是个 WebSocket **客户端**：只有 Edge 在运行时，扩展的 service worker 才会去连
`127.0.0.1:47821`（起）的本地桥接端口。Edge 没在跑，ZCode 侧就会报：

```
The user set their own Microsoft Edge as the default browser for AI tasks,
but Microsoft Edge is not connected.
```

手动打开 Edge 后确实能连上——但关掉又断。这个插件就是补上「Edge 应该一直在跑」这件事。

## 它做什么

| 时机 | 动作 |
|---|---|
| Windows 登录 | 跑 `ensure-edge.ps1`：Edge 不在运行就拉起 |
| 每轮对话结束（`Stop` 钩子） | 同上，幂等 —— Edge 已在跑就什么都不做（约 50ms） |

两处都走同一个幂等检查，所以不会重复开窗口。

## 一个实测坑：不能用 `--no-startup-window`

最初想用 `--no-startup-window` 后台拉起、不闪窗，结果 Edge 连上桥接端口约 20 秒后**自行退出**——
没有窗口就没有任何东西持有浏览器生命周期。所以现在一律正常启动（会有一个 Edge 窗口）。

## 安装

```bash
node scripts/keepalive.mjs install     # 写脚本 + 注册 HKCU Run 自启动
node scripts/keepalive.mjs status      # 查看状态
node scripts/keepalive.mjs uninstall   # 移除自启动
```

`install` 会把 `ensure-edge.ps1` 写到 `%LOCALAPPDATA%\ZCodeEdgeBridge\`，并以 UTF-8 BOM + CRLF 保存
（PowerShell 5.1 把无 BOM 的 UTF-8 当 ANSI 读，脚本里的中文注释会让它语法报错）。

## 开关

插件设置里的 `enable`：关掉后 `Stop` 钩子立即不再动作（自启动项仍在，可用 `uninstall` 移除）。

## 边界

- 只负责「Edge 进程在不在」，不管扩展装没装、ZCode 桥接服务起没起。
- 只处理 Windows；其它平台直接返回 `not-windows`。
- 任何异常都静默：保活失败绝不影响会话。
