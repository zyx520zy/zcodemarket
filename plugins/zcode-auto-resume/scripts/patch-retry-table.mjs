#!/usr/bin/env node
/**
 * patch-retry-table.mjs — 给 ZCode 客户端的「Start Plan 繁忙」重试逻辑打补丁
 *
 * 背景：Zcode 对免费 Start Plan（builtin:zai-start-plan / bigmodel-start-plan）的繁忙
 * （provider code 3008 / 3009 / 3010，HTTP 429）走 turn.failed 路径，不触发任何钩子，
 * auto-continue 插件无法介入，只能改客户端内置的重试：
 *   1. 退避表：内置只重试 2 次（1s、2s）就判「当前自动重试已达到最大次数」；扩写为
 *      31 档（7 档爬升 + 24 档 60s），重试窗口约 26 分钟。
 *   2. 首轮守卫（--first-turn）：客户端只在 turnNumber > 0 时才做上述重试。会话的第一轮、
 *      以及尚未成功完成过一轮的会话里的每一轮都是 turnNumber = 0，遇到繁忙会零重试直接
 *      turn.failed（ZCode 日志里该事件 context.turnNumber 为 0）。该选项放行这类回合。
 *
 * 用法：
 *   node patch-retry-table.mjs apply [--first-turn]   # 应用补丁（幂等）
 *   node patch-retry-table.mjs revert                 # 逆向还原（只撤销本脚本做过的改写）
 *   node patch-retry-table.mjs status                 # 查看当前状态
 *
 * 注意：ZCode 升级会覆盖 zcode.cjs，升级后需重新执行 apply。
 * 首次 apply 时原文件备份为 zcode.cjs.bak，仅供手工兜底。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// 可选的本地路径覆盖（不入库）：scripts/.local-paths.json -> { "zcodeCjs": "..." }
function localOverride() {
  try {
    return JSON.parse(fs.readFileSync(new URL('./.local-paths.json', import.meta.url), 'utf8')).zcodeCjs;
  } catch {
    return undefined;
  }
}

const BUNDLE_REL = path.join('resources', 'glm', 'zcode.cjs');

const CANDIDATES = [
  process.env.ZCODE_CJS_PATH,
  localOverride(),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ZCode', BUNDLE_REL),
  path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'ZCode', BUNDLE_REL),
  ...discoveredPaths(),
].filter(Boolean);

/** 注册表卸载项 + 逐盘符兜底：装在非默认位置（如 D:\Zcode）时前几项都找不到。 */
function discoveredPaths() {
  const found = [];
  if (process.platform === 'win32') {
    for (const hive of ['HKCU', 'HKLM']) {
      for (const sub of ['', 'WOW6432Node\\']) {
        const key = `${hive}\\Software\\${sub}Microsoft\\Windows\\CurrentVersion\\Uninstall`;
        found.push(...regInstallLocations(key).map((dir) => path.join(dir, BUNDLE_REL)));
      }
    }
    for (let code = 67; code <= 90; code += 1) found.push(`${String.fromCharCode(code)}:\\Zcode\\${BUNDLE_REL}`);
  } else if (process.platform === 'darwin') {
    found.push(path.join('/Applications', 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs'));
  }
  return found;
}

function regInstallLocations(key) {
  try {
    const output = execFileSync('reg', ['query', key, '/s', '/f', 'ZCode', '/d'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
    });
    return [...output.matchAll(/^\s*InstallLocation\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/gm)]
      .map((match) => match[1].trim());
  } catch {
    return []; // 注册表项不存在或没有匹配
  }
}

// 版本自适应：定位「Start Plan 繁忙」重试表（特征：紧邻 start-plan provider 集合定义的 [1e3,2e3] 数组）
// 0.16.x: M9r=[1e3,2e3]（1 处）；0.17.x: D3o/U3o=[1e3,2e3]（2 处）。不依赖变量名。
// 10 档延迟：9 次重试，总等待约 228s
// 7 档爬升 + 24 档 60s：重试窗口约 25 分钟（不含每次尝试自身的耗时）
const ORIGINAL_TABLE = '[1e3,2e3]';
const PATCHED_TABLE = '[1e3,2e3,5e3,1e4,15e3,3e4,45e3,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4,6e4]';
const PATCHED_TABLE_RE = /\[(?:1e3,2e3,5e3,1e4,15e3,3e4,45e3(?:,6e4){24}|1000,2000,5000,10000,15000,30000,45000(?:,60000){24})\]/;
const ORIGINAL_GUARD = (arg) => `!(${arg}.turnNumber<=0)&&`;

function locate() {
  for (const file of CANDIDATES) {
    if (fs.existsSync(file)) return file;
  }
  throw new Error('未找到 zcode.cjs，可用 ZCODE_CJS_PATH 环境变量或 scripts/.local-paths.json 指定路径');
}

function findTables(text) {
  // 匹配 <var>=[1e3,2e3]，且其前后 400 字符内出现 start-plan 集合定义，避免误伤无关代码
  const out = [];
  const re = /([\w$]+)=\[(?:1e3,2e3|1000,2000)[^\]]*\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const ctx = text.slice(Math.max(0, m.index - 400), m.index + m[0].length + 400);
    if (ctx.includes('start-plan')) out.push({ start: m.index, end: m.index + m[0].length, full: m[0] });
  }
  return out;
}

/**
 * 定位取重试延迟的函数：function <fn>(e){if([!(e.turnNumber<=0)&&]<startPlan>.has(e.providerId)&&<isBusy>(e.error))return <table>[e.state.streamRecoveryRetryCount]}
 * 方括号里即首轮守卫，已放行时不存在；<startPlan> 须是 bigmodel-start-plan 那个集合，防止误匹配。
 */
function findGuards(text) {
  const startPlanSet = /([\w$]+)=new Set\(\["account:bigmodel-start-plan"/.exec(text)?.[1];
  if (!startPlanSet) return [];
  const out = [];
  const re = /function [\w$]+\(([\w$]+)\)\{if\((!\(\1\.turnNumber<=0\)&&)?([\w$]+)\.has\(\1\.providerId\)&&[\w$]+\(\1\.error\)\)return [\w$]+\[\1\.state\.streamRecoveryRetryCount\]\}/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[3] !== startPlanSet) continue;
    // 守卫紧跟在 if( 之后；已放行时 start === end，即还原守卫的插入点
    const guard = m[2] || '';
    const start = m.index + m[0].indexOf('{if(') + '{if('.length;
    out.push({ start, end: start + guard.length, guard, restore: guard ? '' : ORIGINAL_GUARD(m[1]) });
  }
  return out;
}

function status(file) {
  const text = fs.readFileSync(file, 'utf8');
  const tables = findTables(text);
  const guards = findGuards(text);
  const patched = tables.filter((x) => PATCHED_TABLE_RE.test(x.full)).length;
  return {
    tables: { found: tables.length, state: tables.length === 0 ? 'not-found' : patched === tables.length ? 'patched' : 'original' },
    guards: { found: guards.length, open: guards.filter((g) => !g.guard).length },
  };
}

function describe(s) {
  const lines = [`重试表: ${s.tables.state}（找到 ${s.tables.found} 处）`];
  if (s.guards.found === 0) lines.push('首轮守卫: 未找到（该版本没有这段逻辑，或代码形态已变）');
  else if (s.guards.open === 0) lines.push('首轮守卫: 存在（turnNumber<=0 的回合遇繁忙不重试；apply --first-turn 可放行）');
  else lines.push(`首轮守卫: 已放行 ${s.guards.open}/${s.guards.found} 处`);
  return lines.join('\n');
}

/** 从后往前套用编辑，避免前面的改写让后面的偏移失效。 */
function applyEdits(text, edits) {
  for (const edit of edits.sort((a, b) => b.at - a.at)) {
    text = text.slice(0, edit.at) + edit.insert + text.slice(edit.at + edit.remove);
  }
  return text;
}

const tableEdit = (table, replacement) => ({ at: table.start + table.full.indexOf('['), remove: table.full.length - table.full.indexOf('['), insert: replacement });
const guardEdit = (guard, replacement) => ({ at: guard.start, remove: guard.end - guard.start, insert: replacement });

function applyPatch(file, { firstTurn }) {
  const text = fs.readFileSync(file, 'utf8');
  const tables = findTables(text).filter((x) => !PATCHED_TABLE_RE.test(x.full));
  const guards = firstTurn ? findGuards(text).filter((g) => g.guard) : [];
  if (tables.length === 0 && guards.length === 0) {
    const s = status(file);
    if (s.tables.found === 0 && s.guards.found === 0) {
      console.error('未在 zcode.cjs 中找到 Start Plan 重试表或首轮守卫（可能版本更新再次改变了代码），未做修改');
      process.exit(1);
    }
    console.log('已是补丁状态，无需重复应用');
    return;
  }
  const backup = file + '.bak';
  if (!fs.existsSync(backup)) {
    fs.copyFileSync(file, backup);
    console.log('已备份原文件 ->', backup);
  }
  fs.writeFileSync(file, applyEdits(text, [
    ...tables.map((x) => tableEdit(x, PATCHED_TABLE)),
    ...guards.map((g) => guardEdit(g, '')),
  ]));
  if (tables.length) console.log(`已扩写 ${tables.length} 处重试表 -> 31 档（7 档爬升 + 24 档 60s，重试窗口约 26 分钟）`);
  if (guards.length) console.log(`已放行 ${guards.length} 处首轮守卫（turnNumber<=0 的回合遇繁忙也会按上表重试）`);
  console.log('重启 ZCode 后生效');
}

// 逆向还原而不是拷回 .bak：升级后 .bak 是旧版本文件，覆盖回去会把客户端降级。
function revertPatch(file) {
  const text = fs.readFileSync(file, 'utf8');
  const tables = findTables(text).filter((x) => PATCHED_TABLE_RE.test(x.full));
  const guards = findGuards(text).filter((g) => !g.guard);
  if (tables.length === 0 && guards.length === 0) {
    console.log('已是官方原始状态，无需还原');
    return;
  }
  fs.writeFileSync(file, applyEdits(text, [
    ...tables.map((x) => tableEdit(x, ORIGINAL_TABLE)),
    ...guards.map((g) => guardEdit(g, g.restore)),
  ]));
  console.log(`已还原官方原始重试逻辑（重试表 ${tables.length} 处、首轮守卫 ${guards.length} 处），重启 ZCode 后生效`);
  if (fs.existsSync(file + '.bak')) console.log('如需整文件回退，可手工使用备份', file + '.bak');
}

const [command, ...flags] = process.argv.slice(2);
const file = locate();

if (!command || command === 'status') {
  console.log(`zcode.cjs: ${file}`);
  console.log(describe(status(file)));
} else if (command === 'apply') {
  applyPatch(file, { firstTurn: flags.includes('--first-turn') });
} else if (command === 'revert') {
  revertPatch(file);
} else {
  console.error('用法: node patch-retry-table.mjs apply [--first-turn] | revert | status');
  process.exit(1);
}
