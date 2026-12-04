"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

// 状态目录:优先用 ZCode 注入的插件数据目录,否则落到用户目录下的固定位置,
// 保证 hook 进程与 MCP server 进程读写同一份状态。
function stateDir() {
  const injected =
    process.env.ZCODE_PLUGIN_DATA ||
    process.env.CLAUDE_PLUGIN_DATA;
  if (injected && injected.trim()) return injected;
  return path.join(os.homedir(), ".zcode", "auto-continue");
}

function stateFile() {
  return path.join(stateDir(), "state.json");
}

const EMPTY_STATE = {
  enabledUntil: null, // ms 时间戳;null 表示未开启
  message: null,      // 自定义自动继续消息;null 表示用内置默认文案,支持 {remaining} 占位符
  suppress: null,     // { sessionId, setAt, reason } 一次性"本轮结束后不触发"标记
  stats: { totalContinues: 0, lastContinueAt: null },
  updatedAt: null,
};

function readState() {
  try {
    const raw = fs.readFileSync(stateFile(), "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...EMPTY_STATE,
      ...parsed,
      stats: { ...EMPTY_STATE.stats, ...(parsed.stats || {}) },
    };
  } catch {
    return { ...EMPTY_STATE, stats: { ...EMPTY_STATE.stats } };
  }
}

// 原子写:先写临时文件再 rename,避免 hook 与 MCP server 并发读写读到半截 JSON。
function writeState(state) {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.state-${process.pid}-${Date.now()}.tmp`);
  state.updatedAt = Date.now();
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, stateFile());
  return state;
}

function isEnabled(state, now = Date.now()) {
  return typeof state.enabledUntil === "number" && state.enabledUntil > now;
}

// 支持 "90s" "30m" "2h" "1d"、纯数字(按分钟)及小数;返回毫秒,非法返回 null。
function parseDurationMs(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim().toLowerCase();
  if (!raw) return null;
  const m = /^(\d+(?:\.\d+)?)\s*([smhd]?)$/.exec(raw);
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unitMs = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] || "m"];
  return Math.round(value * unitMs);
}

module.exports = { stateDir, stateFile, readState, writeState, isEnabled, parseDurationMs };
