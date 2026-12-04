"use strict";

// auto-continue 插件的 stdio MCP server(零依赖,手工实现 ndjson JSON-RPC)。
// 提供四个工具:auto_continue_on / auto_continue_off / auto_continue_status /
// suppress_auto_continue(本轮结束后不触发自动继续)。

const { readState, writeState, isEnabled, parseDurationMs } = require("../scripts/state.cjs");

const SERVER_INFO = { name: "auto-continue", version: "1.0.0" };

function numEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const DEFAULT_MINUTES = numEnv("AUTO_CONTINUE_DEFAULT_MINUTES", 30);
const MAX_MINUTES = numEnv("AUTO_CONTINUE_MAX_MINUTES", 43200); // 30 天
const MIN_MS = 5e3; // 最短 5 秒,便于测试

function fmtRemaining(until, now) {
  const ms = Math.max(0, until - now);
  const min = Math.floor(ms / 6e4);
  const sec = Math.floor((ms % 6e4) / 1e3);
  return min > 0 ? `${min} 分 ${sec} 秒` : `${sec} 秒`;
}

function statusPayload(state, now = Date.now()) {
  const enabled = isEnabled(state, now);
  const customMessage = state.message && state.message.trim() ? state.message : null;
  return {
    enabled,
    enabledUntil: state.enabledUntil,
    enabledUntilIso: state.enabledUntil ? new Date(state.enabledUntil).toISOString() : null,
    remaining: enabled ? fmtRemaining(state.enabledUntil, now) : null,
    customMessage,
    suppressActive: !!(state.suppress && state.suppress.active),
    totalContinues: state.stats.totalContinues,
    lastContinueAt: state.stats.lastContinueAt ? new Date(state.stats.lastContinueAt).toISOString() : null,
  };
}

function text(content) {
  return { content: [{ type: "text", text: content }], isError: false };
}

function textErr(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

const TOOLS = [
  {
    name: "auto_continue_on",
    description:
      "开启自动继续:之后每次对话结束(包括正常结束与出错停止)都会被自动要求继续,直到设置的生效时长到期。" +
      "duration 形如 \"45s\"/\"30m\"/\"2h\"/\"1d\",纯数字按分钟计;不传则使用默认时长。",
    inputSchema: {
      type: "object",
      properties: {
        duration: {
          type: "string",
          description: `生效时长,如 "30m"、"2h"、"1d";纯数字按分钟。默认 ${DEFAULT_MINUTES} 分钟,上限 ${MAX_MINUTES} 分钟。`,
        },
      },
    },
    run(args) {
      const state = readState();
      const now = Date.now();
      let ms = args && args.duration !== undefined ? parseDurationMs(args.duration) : DEFAULT_MINUTES * 6e4;
      if (ms === null) {
        return textErr(`无法解析时长:${JSON.stringify(args && args.duration)}。请用 "30m"、"2h"、"1d" 或纯数字(分钟)。`);
      }
      ms = Math.min(Math.max(ms, MIN_MS), MAX_MINUTES * 6e4);
      state.enabledUntil = now + ms;
      writeState(state);
      return text(`自动继续已开启,${fmtRemaining(state.enabledUntil, now)} 后到期(${new Date(state.enabledUntil).toLocaleString()})。到期前每次对话结束都会自动继续;每轮连续自动继续最多 3 次(ZCode 限制)。任务彻底完成后请调用 suppress_auto_continue 结束本轮。`);
    },
  },
  {
    name: "auto_continue_off",
    description: "关闭自动继续,立即停止在对话结束时自动要求继续。",
    inputSchema: { type: "object", properties: {} },
    run() {
      const state = readState();
      const was = isEnabled(state);
      state.enabledUntil = null;
      writeState(state);
      return text(was ? "自动继续已关闭。" : "自动继续本来就是关闭状态。");
    },
  },
  {
    name: "auto_continue_status",
    description: "查看自动继续当前状态:是否开启、剩余时长、自定义消息、是否有本轮抑制标记、历史自动继续次数。",
    inputSchema: { type: "object", properties: {} },
    run() {
      const s = statusPayload(readState());
      return text(
        `自动继续状态:${s.enabled ? `开启,剩余 ${s.remaining}` : "关闭"}` +
          `(到期时间 ${s.enabledUntilIso || "-"});自定义消息:${s.customMessage ? "有" : "无(用内置默认)"};` +
          `本轮抑制标记:${s.suppressActive ? "有" : "无"};` +
          `历史自动继续次数:${s.totalContinues}。`
      );
    },
  },
  {
    name: "auto_continue_message",
    description:
      "查看/设置/清除自定义自动继续消息。设置后,每次自动继续时发给 agent 的提示文本将使用该自定义文本" +
      "(替代内置默认文案),支持 {remaining} 占位符(触发时替换为剩余分钟数)。" +
      "建议文本中保留类似\"任务已彻底完成则调用 suppress_auto_continue 再结束\"的指引,避免 agent 空转。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["get", "set", "clear"],
          description: "get=查看当前(缺省动作);set=设置为 text;clear=清除恢复内置默认。",
        },
        text: { type: "string", description: "action=set 时的自定义文本,支持 {remaining} 占位符。" },
      },
    },
    run(args) {
      const action = (args && args.action) || "get";
      const state = readState();
      const current = state.message && state.message.trim() ? state.message : null;
      if (action === "get") {
        return text(current ? `当前自定义自动继续消息:\n${current}` : "当前使用内置默认自动继续文案(未设置自定义消息)。");
      }
      if (action === "clear") {
        state.message = null;
        writeState(state);
        return text("已清除自定义消息,恢复内置默认自动继续文案。");
      }
      if (action === "set") {
        const t = args && typeof args.text === "string" ? args.text.trim() : "";
        if (!t) return textErr("action=set 需要提供非空 text;清除请用 action=clear。");
        state.message = t;
        writeState(state);
        return text(`自定义自动继续消息已设置:\n${t}\n(触发时 {remaining} 会替换为剩余分钟数)`);
      }
      return textErr(`未知 action:${action},可选 get/set/clear。`);
    },
  },
  {
    name: "suppress_auto_continue",
    description:
      "标记本轮对话结束后【不要】触发自动继续(一次性,只对紧随其后的本轮结束生效)。" +
      "当你已完成用户任务、没有值得继续的工作时,在结束本轮前调用本工具,避免被自动继续空转。",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "可选:说明为什么本轮不需要继续。" },
      },
    },
    run(args) {
      const state = readState();
      state.suppress = {
        active: true,
        sessionId: process.env.CLAUDE_SESSION_ID || process.env.ZCODE_SESSION_ID || null,
        setAt: Date.now(),
        reason: (args && args.reason) || null,
      };
      writeState(state);
      return text("已标记:本轮对话结束后不会触发自动继续。");
    },
  },
];

function dispatch(id, method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params && params.protocolVersion ? params.protocolVersion : "2024-11-05",
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case "tools/call": {
      const name = params && params.name;
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return { content: [{ type: "text", text: `未知工具:${name}` }], isError: true };
      try {
        return tool.run((params && params.arguments) || {});
      } catch (err) {
        return textErr(`工具执行失败:${err && err.message ? err.message : err}`);
      }
    }
    case "resources/list":
      return { resources: [] };
    case "prompts/list":
      return { prompts: [] };
    default:
      return id === undefined ? undefined : { error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function main() {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // 非法行直接忽略,保持连接可用
      }
      const result = dispatch(msg.id, msg.method, msg.params);
      // 通知(无 id)不回复;请求必须回复,除非主动断开
      if (msg.id !== undefined && msg.id !== null && result !== undefined) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}

main();
