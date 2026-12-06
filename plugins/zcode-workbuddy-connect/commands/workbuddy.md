---
description: 查看 WorkBuddy 状态与积分、签到、模型、自动任务，管理账号池与免费模型注入，或用自己额度对话
argument-hint: "[status|credits|models|checkin|daily [status|run|on <pool|checkin|redeem|activate>|off <key>]|chat <问题>|pool|free|panel|login <token>|doctor]"
---

# /workbuddy

根据用户参数 `$ARGUMENTS` 操作 WorkBuddy 连接（默认 `status`）：

- `status`：调用 `workbuddy_status`，列出国内版/国际版登录状态与剩余积分。
- `credits`：调用 `workbuddy_credits`（region 默认 cn），展示积分与加量包。
- `models`：调用 `workbuddy_models`，展示模型 id、名称、倍率与能力标签。
- `checkin`：先 `workbuddy_checkin_status`，再确认后 `workbuddy_checkin`。
- `daily`：调用 `workbuddy_daily_status`，展示四个开关与今日进度（账号池自动挑号 / 签到 / 成长奖励 / 今日活跃）。
- `daily run`：确认后调用 `workbuddy_daily_run` 立即为池内未完成的账号执行一轮（可带 `checkin|redeem|activate`）。
- `daily on <pool|checkin|redeem|activate>` / `daily off <key>`：调用 `workbuddy_daily_toggle`；开启签到/兑换/点亮前说明会写入用户账号、可能消耗少量积分。
- `chat <问题>`：**先向用户确认会消耗自己的积分**，再调用 `workbuddy_chat`。
- `pool`：调用 `workbuddy_pool_overview` 展示账号池及各账号的限流/耗尽状态。
- `pool add <token>`：调用 `workbuddy_pool_import`（或 `workbuddy_pool_add`）把账号加入池，代理会自动轮用。
- `pool desktop`：调用 `workbuddy_pool_from_desktop` 导入桌面端凭证里的所有账号。
- `pool test`：调用 `workbuddy_pool_test` 逐个测试账号可用性及剩余积分。
- `free`：调用 `workbuddy_proxy_status` 查看本地代理与免费模型；`free refresh` 调用 `workbuddy_free_models_refresh` 扫描所有账号的免费模型并更新 ZCode 下拉框——添加新账号后务必执行。
- `panel`：打开「WorkBuddy 控制中心」UI 表面（`workbuddy-control-center`）。
- `login <token>`：调用 `workbuddy_login` 保存令牌（不要在回答中回显令牌）。
- `doctor`：调用 `workbuddy_doctor` 输出脱敏诊断。

所有操作前先调用 `workbuddy_status`；任何消耗积分或保存令牌的操作都要说明后果。
