#!/usr/bin/env node
// 保持 Microsoft Edge 在运行，让 ZCode 的浏览器扩展（BrowserSkill / ZCode Browser Bridge）
// 能一直连上桌面端的本地桥接端口。
//
// 为什么需要它：扩展是 WebSocket 客户端，只在 Edge 运行时才有服务 worker 去连
// 127.0.0.1:47821-47824。Edge 没在跑时，ZCode 侧会报「Microsoft Edge 未连接」。
//
// 两条路径：
//   Stop 钩子（每轮对话结束）→ 幂等检查，不在就静默拉起
//   install            → 注册 HKCU Run 登录自启动
//   status             → 打印当前状态（调试用）
//
// 任何异常都静默退出：保活失败绝不能影响会话。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_NAME = 'ZCodeEdgeBridge'
const SCRIPT_DIR = path.join(process.env.LOCALAPPDATA || '', 'ZCodeEdgeBridge')
const PS1 = path.join(SCRIPT_DIR, 'ensure-edge.ps1')

/** 插件开关：环境变量 > ZCode 注入的 userConfig > 默认。 */
function toggle (name, fallback) {
  const env = process.env[`EDGE_KEEPALIVE_${name}`]
  if (env === '1' || env === 'true') return true
  if (env === '0' || env === 'false') return false
  const cfg = process.env[`ZCODE_PLUGIN_CONFIG_${name}`]
  if (cfg === 'true' || cfg === '1') return true
  if (cfg === 'false' || cfg === '0') return false
  return fallback
}

function edgePath () {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]
    .filter(Boolean)
  for (const root of roots) {
    const exe = path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    if (fs.existsSync(exe)) return exe
  }
  return ''
}

function edgeRunning () {
  try {
    // tasklist 在中文/英文系统上都可用，且不需要额外模块。
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq msedge.exe', '/NH'], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return /msedge\.exe/i.test(out)
  } catch { return false }
}

/** 幂等拉起：已在跑就直接返回。返回 { started, reason }。 */
function ensureEdge () {
  if (process.platform !== 'win32') return { started: false, reason: 'not-windows' }
  if (edgeRunning()) return { started: false, reason: 'already-running' }
  const exe = edgePath()
  if (!exe) return { started: false, reason: 'edge-not-found' }
  // 不能用 --no-startup-window：实测那样拉起的 Edge 连上桥接端口后会自行退出
  // （没有窗口就没人持有浏览器生命周期）。要让它常驻必须是正常启动。
  try {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore' })
    child.unref()
    return { started: true, reason: 'spawned' }
  } catch (e) {
    return { started: false, reason: String((e && e.message) || e) }
  }
}

/** 注册/更新登录自启动项。脚本缺失时先补一份，避免自启动指向不存在的文件。 */
function install () {
  if (process.platform !== 'win32') return { ok: false, reason: 'not-windows' }
  fs.mkdirSync(SCRIPT_DIR, { recursive: true })
  // PowerShell 5.1 把无 BOM 的 UTF-8 当 ANSI 读：脚本里的中文注释会让它语法报错，
  // 所以写文件时强制加 BOM + CRLF。
  fs.writeFileSync(PS1, '\ufeff' + ENSURE_PS1.replace(/\r?\n/g, '\r\n'), 'utf8')
  const cmd = `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${PS1}"`
  execFileSync('reg', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', cmd, '/f'], {
    encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  })
  return { ok: true, script: PS1, command: cmd }
}

function uninstall () {
  try {
    execFileSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return { ok: true }
  } catch { return { ok: false, reason: 'entry-not-found' } }
}

function status () {
  let autostart = ''
  try {
    autostart = execFileSync('reg', ['query', RUN_KEY, '/v', RUN_NAME], {
      encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch { autostart = '' }
  return {
    platform: process.platform,
    edge: edgePath() || '(not found)',
    running: edgeRunning(),
    autostart: autostart.trim() ? 'registered' : 'missing',
    hookEnabled: toggle('ENABLE', true),
  }
}

const ENSURE_PS1 = `# 确保 Microsoft Edge 在运行，让 ZCode 的浏览器扩展能连上桌面端桥接端口。
# 幂等：Edge 已在跑就什么都不做。
# 注意：不加 --no-startup-window。实测那样拉起的 Edge 连上桥接后会自行退出，
# 因为没有任何窗口持有浏览器生命周期。
param([switch]$Force)
$ErrorActionPreference = 'Stop'
$candidates = @(
  "\${env:ProgramFiles(x86)}\\Microsoft\\Edge\\Application\\msedge.exe",
  "$env:ProgramFiles\\Microsoft\\Edge\\Application\\msedge.exe",
  "$env:LOCALAPPDATA\\Microsoft\\Edge\\Application\\msedge.exe"
)
$exe = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $exe) { Write-Output 'SKIP: msedge.exe not found'; exit 2 }
$running = @(Get-Process -Name msedge -ErrorAction SilentlyContinue)
if ($running.Count -gt 0 -and -not $Force) { Write-Output "OK: Edge already running ($($running.Count) processes)"; exit 0 }
Start-Process -FilePath $exe
Write-Output "STARTED: $exe"
exit 0
`

function main () {
  const cmd = process.argv[2] || 'ensure'
  if (cmd === 'install') {
    const out = install()
    process.stdout.write(JSON.stringify(out) + '\n')
    return
  }
  if (cmd === 'uninstall') {
    process.stdout.write(JSON.stringify(uninstall()) + '\n')
    return
  }
  if (cmd === 'status') {
    process.stdout.write(JSON.stringify(status(), null, 2) + '\n')
    return
  }
  // Stop 钩子：不读 stdin（ZCode 会写入 payload，但我们不需要），只做保活。
  if (!toggle('ENABLE', true)) return
  const out = ensureEdge()
  // 钩子不允许往 stdout 写非 JSON 内容干扰会话，这里只在显式调试时输出。
  if (process.env.EDGE_KEEPALIVE_VERBOSE === '1') process.stdout.write(JSON.stringify(out) + '\n')
}

try { main() } catch { /* 保活失败绝不影响会话 */ }
