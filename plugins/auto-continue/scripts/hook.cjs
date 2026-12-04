"use strict";

// auto-continue 插件 hook 入口。
// 用法: node hook.cjs <stop|user-prompt-submit|session-start>
// hook 输入为 stdin 上的 JSON;输出(如需)为 stdout 上的一行严格 JSON。

const { readState, writeState, isEnabled } = require("./state.cjs");

function readStdinJson() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => {
      try {
        resolve(data.trim() ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function remainingMinutes(state, now) {
  return Math.max(0, Math.round(((state.enabledUntil - now) / 6e4) * 10) / 10);
}

const DEFAULT_REASON =
  `[auto-continue] 对话刚刚结束(可能是正常完成,也可能是出错停止),` +
  `自动继续已开启(剩余约 {remaining} 分钟)。请继续推进刚才的任务:` +
  `若上一步失败或被中断,先修复原因再重试;若仍有后续工作,继续执行。\n` +
  `如果你判断任务已经彻底完成、没有任何值得继续的工作,` +
  `请先调用 suppress_auto_continue 工具(标记本轮结束后不自动继续),` +
  `然后简要总结即可结束,不要虚构新工作。`;

const DIRECT_USAGE =
  "用法:/auto-continue [on] [时长如 30m/2h/1d] | /auto-continue off | /auto-continue status | " +
  "/auto-continue msg [自定义文本 | clear]";

// 自定义消息(state.message)优先;{remaining} 占位符替换为剩余分钟数。
function buildReason(state, leftMinutes) {
  const template = state.message && state.message.trim() ? state.message : DEFAULT_REASON;
  return template.replaceAll("{remaining}", String(leftMinutes));
}

async function main() {
  const mode = process.argv[2] || "";
  const input = await readStdinJson();
  const now = Date.now();
  const state = readState();

  if (mode === "stop") {
    // 一次性抑制标记优先:消费掉并放行本次结束。
    if (state.suppress && state.suppress.active) {
      state.suppress = null;
      writeState(state);
      return;
    }

    if (!isEnabled(state, now)) {
      // 已过期则顺手清理,避免残留;未开启时不做任何事。
      if (state.enabledUntil !== null) {
        state.enabledUntil = null;
        writeState(state);
      }
      return;
    }

    const left = remainingMinutes(state, now);
    state.stats.totalContinues += 1;
    state.stats.lastContinueAt = now;
    writeState(state);

    // Stop 事件约定:decision=block + reason 会让 agent 带着 reason 继续,
    // reason 会作为附加上下文注入。ZCode 自身限制每轮最多连续继续 3 次。
    emit({ decision: "block", reason: buildReason(state, left) });
    return;
  }

  if (mode === "user-prompt-submit") {
    // 用户重新发消息时清掉可能残留的抑制标记(例如上一轮被用户手动中断,
    // Stop hook 没机会消费它),避免错误抑制下一轮。
    if (state.suppress && state.suppress.active) {
      state.suppress = null;
      writeState(state);
    }
    return;
  }

  if (mode === "session-start") {
    if (isEnabled(state, now)) {
      const left = remainingMinutes(state, now);
      emit({
        additionalContext:
          `[auto-continue] 自动继续当前处于开启状态,约 ${left} 分钟后到期:` +
          `对话结束时会被自动要求继续。任务彻底完成后,请在结束前调用 ` +
          `suppress_auto_continue 工具让本轮结束后不触发自动继续。`,
      });
    }
    return;
  }

  if (mode === "slash-direct") {
    // 直连命令。注意:ZCode 对 UserPromptSubmit 不传 matchValue,matcher 会被
    // 忽略(所有提示词都会进到这里),因此必须自行校验前缀,不匹配则静默放行。
    // 返回 continue:false + stopReason 会让引擎立即以 stopReason 完成本回合,
    // 全程不调用模型(等价于内置 /compact 的直接执行方式)。
    //
    // 支持三种形态:
    // 1) 命令展开后的提示词(主路径)。commands/auto-continue.md 正文只有
    //    $ARGUMENTS,引擎把它展开成(实测格式,\n 连接,source 为 user/plugin):
    //    "Run custom command /auto-continue.\nCommand source: user/plugin.\n\n<args>"
    //    在 UserPromptSubmit 阶段拦截即可零模型调用直连。
    // 2) 原始/字面量 "/auto-continue <args>" 或 "/acon <args>"(某些入口按原文提交时)。
    const raw = String(input.prompt || "");
    const normalized = raw.replace(/^\s*\/+/, "/").trim();

    let argText = null;
    const expanded = /^Run custom command \/auto-continue\.\s*Command source: [^\n]*?\.\s*([\s\S]*)$/.exec(raw);
    if (expanded) {
      argText = expanded[1].trim();
    } else {
      const rawCmd = /^\/(?:acon|auto-continue)(?:\s+([\s\S]*))?$/.exec(normalized);
      if (rawCmd) argText = (rawCmd[1] ?? "").trim();
    }
    if (argText === null) return;

    emit({ continue: false, stopReason: handleDirect(argText, state) });
    return;
  }

  // 未知模式:静默退出,不让 hook 报错。
}

function handleDirect(argText, state) {
  const now = Date.now();
  const tokens = argText.split(/\s+/).filter(Boolean);
  let durationArg = null;

  if (tokens.length === 0 || /^(status|状态)$/i.test(tokens[0])) {
    return formatStatus(state, now);
  }

  if (/^(help|帮助|用法)$/i.test(tokens[0])) {
    return DIRECT_USAGE;
  }

  if (/^(msg|message|文案)$/i.test(tokens[0])) {
    const rest = argText.replace(/^(msg|message|文案)\b\s*/i, "").trim();
    if (!rest) {
      const cur = state.message && state.message.trim();
      return (cur ? `当前自定义自动继续消息:\n${cur}` : `当前使用内置默认自动继续消息:\n${DEFAULT_REASON}`) +
        `\n(设置:/auto-continue msg <文本>,支持 {remaining} 占位符;清除:/auto-continue msg clear)`;
    }
    if (/^(clear|reset|清除|恢复默认)$/i.test(rest)) {
      state.message = null;
      writeState(state);
      return "已清除自定义消息,恢复内置默认自动继续文案。";
    }
    state.message = rest;
    writeState(state);
    return `自定义自动继续消息已设置:\n${rest}\n(触发时 {remaining} 会替换为剩余分钟数;清除:/auto-continue msg clear)`;
  }

  if (/^(off|关闭)$/i.test(tokens[0])) {
    state.enabledUntil = null;
    writeState(state);
    return "自动继续已关闭。";
  }

  if (/^(on|开启)$/i.test(tokens[0])) {
    durationArg = tokens[1] ?? null;
  } else if (tokens.length === 1) {
    durationArg = tokens[0]; // 允许 "/auto-continue 2h" 省略 on
  } else {
    return `无法识别的参数:"${argText}"。${DIRECT_USAGE}`;
  }

  const { parseDurationMs } = require("./state.cjs");
  const maxMinutes = numEnv("AUTO_CONTINUE_MAX_MINUTES", 43200);
  let ms = durationArg !== null ? parseDurationMs(durationArg) : numEnv("AUTO_CONTINUE_DEFAULT_MINUTES", 30) * 6e4;
  if (ms === null) {
    return `无法解析时长:"${durationArg}"。示例:/auto-continue 30m、/auto-continue 2h、/auto-continue 1d(纯数字按分钟)。`;
  }
  ms = Math.min(Math.max(ms, 5e3), maxMinutes * 6e4);
  state.enabledUntil = now + ms;
  writeState(state);
  return `自动继续已开启,${fmtDuration(ms)} 后到期(${new Date(state.enabledUntil).toLocaleString()})。到期前每次对话结束都会自动继续;每轮连续自动继续最多 3 次(ZCode 限制)。任务彻底完成后可让 agent 调用 suppress_auto_continue 跳过本轮。`;
}

function numEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function fmtDuration(ms) {
  const min = Math.floor(ms / 6e4);
  const sec = Math.floor((ms % 6e4) / 1e3);
  return min > 0 ? `${min} 分 ${sec} 秒` : `${sec} 秒`;
}

function formatStatus(state, now) {
  const enabled = typeof state.enabledUntil === "number" && state.enabledUntil > now;
  return [
    `自动继续状态:${enabled ? `开启,剩余 ${fmtDuration(state.enabledUntil - now)}` : "关闭"}`,
    `(到期时间 ${state.enabledUntil ? new Date(state.enabledUntil).toLocaleString() : "-"})`,
    `本轮抑制标记:${state.suppress && state.suppress.active ? "有" : "无"}`,
    `自定义消息:${state.message && state.message.trim() ? "有" : "无(用内置默认)"}`,
    `历史自动继续次数:${state.stats.totalContinues}。`,
  ].join(" ");
}

main().catch((err) => {
  // hook 内部错误只记录到 stderr,退出码 0,避免干扰会话。
  process.stderr.write(`[auto-continue] hook error: ${err && err.stack ? err.stack : err}\n`);
  process.exit(0);
});
