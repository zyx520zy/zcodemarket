#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows 作业对象（Job Object）的判定与「作业外启动」。

**为什么需要这个文件**（ZCode 4.1.2 桌面版 · Windows · 2026-12-05 实测）

ZCode 给每个会话运行时建了一个带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的作业。会话里派生出的
所有进程 —— 钩子、工具、钩子再拉起的「后台」进程 —— 都在这个作业里，而且作业**不允许断开**
（没有 BREAKAWAY_OK / SILENT_BREAKAWAY_OK）。于是：

    会话运行时结束 / ZCode 退出 → 作业句柄关闭 → Windows 把作业里的进程全部结束

`DETACHED_PROCESS | CREATE_NO_WINDOW` 只是「不继承控制台」，**离不开作业**。所以
「等 ZCode 退出后再写入」的看护（apply_after_exit.py）只要是会话里起出来的，就必然在
ZCode 退出的那一刻被一起结束 —— 日志里表现为「看护启动 N 次，等到退出 0 次」，
而且连一行异常都不会留下。

出路只有一条：**让看护在作业之外出生**。本机验证过的两条路：

  * WMI `Win32_Process.Create` —— 由 WmiPrvSE.exe 创建，不在 ZCode 的进程树里，也就不在
    它的作业里；约 0.4s 返回 PID，环境是正常的用户环境（注册表里的 PATH / APPDATA 等，
    不带钩子注入的 ZCODE_* 变量），`ShowWindow=0` 不弹控制台窗口。**采用这条。**
  * `explorer.exe <脚本>` 转交 —— 同样出得去，但会弹一个可见的控制台窗口。

**查询的是「当前进程最内层的作业」**（`QueryInformationJobObject(NULL, …)`）。嵌套作业里
外层另有 KILL_ON_JOB_CLOSE 时这里看不到 —— 所以 `dies_with_parent_job()` 的语义是
「已知会死」；返回 False 只表示「按已知信息不必绕路」。
"""

from __future__ import annotations

import base64
import os
import re
import subprocess
import sys
import time
from pathlib import Path

try:                                   # 控制台编码/窗口安全网（见 _console.py 的说明）
    from _console import no_window_kwargs
except ImportError:                    # 被别处 import 时脚本目录可能不在 sys.path
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from _console import no_window_kwargs

# winnt.h: JOBOBJECT_LIMIT_*
KILL_ON_JOB_CLOSE = 0x2000
BREAKAWAY_OK = 0x0800
SILENT_BREAKAWAY_OK = 0x1000
# winbase.h: CREATE_BREAKAWAY_FROM_JOB
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
# winbase.h: JOBOBJECTINFOCLASS
_JOBOBJECT_BASIC_PROCESS_ID_LIST = 3
_JOBOBJECT_EXTENDED_LIMIT_INFORMATION = 9

#: 起 PowerShell（WMI 创建 / 查启动开关）的超时。本机实测约 0.4s，给冷启动留足余量。
POWERSHELL_TIMEOUT = 60
#: 作业里最多列多少个进程 PID（只用于「某个 PID 是不是也在我这个作业里」的判断）
_JOB_PID_CAPACITY = 8192

# 重启 ZCode 时不往下传的变量：
#   * ELECTRON_RUN_AS_NODE —— Electron 看到它就以 Node 模式启动，拉起来的就不是桌面端了；
#   * NODE_OPTIONS —— 会话运行时可能为子进程设过；
#   * 会话/项目目录 —— 钩子环境里注入的是「刚才那个会话」的，新开的客户端不该继承。
_NOT_PASSED_TO_ZCODE = (
    "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS",
    "ZCODE_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDE_CODE_SESSION_ID",
    "ZCODE_PROJECT_DIR", "CLAUDE_PROJECT_DIR",
)

# 重放启动开关时跳过的：Chromium 自己续命时才会带的瞬时参数，值每次都不一样。
_NOT_REPLAYED = ("--process-start-time",)


# ------------------------------------------------------------------ 作业对象查询

def _kernel32():
    """按需加载 kernel32 并声明好三个用到的签名（非 Windows 上不会被调用）。"""
    import ctypes
    import ctypes.wintypes as wt

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.GetCurrentProcess.restype = wt.HANDLE
    k32.IsProcessInJob.argtypes = [wt.HANDLE, wt.HANDLE, ctypes.POINTER(wt.BOOL)]
    k32.IsProcessInJob.restype = wt.BOOL
    k32.QueryInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, ctypes.c_void_p,
                                              wt.DWORD, ctypes.POINTER(wt.DWORD)]
    k32.QueryInformationJobObject.restype = wt.BOOL
    return ctypes, wt, k32


def job_limit_flags() -> "int | None":
    """当前进程最内层作业的 LimitFlags；不在任何作业里（或查不到）→ None。"""
    if sys.platform != "win32":
        return None
    try:
        ctypes, wt, k32 = _kernel32()

        class _Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64),
                        ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wt.DWORD),
                        ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t),
                        ("ActiveProcessLimit", wt.DWORD),
                        ("Affinity", ctypes.c_size_t),
                        ("PriorityClass", wt.DWORD),
                        ("SchedulingClass", wt.DWORD)]

        class _IoCounters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in
                        ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                         "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

        class _ExtendedLimits(ctypes.Structure):
            _fields_ = [("Basic", _Basic), ("IoInfo", _IoCounters),
                        ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t),
                        ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        in_job = wt.BOOL()
        if not k32.IsProcessInJob(k32.GetCurrentProcess(), None, ctypes.byref(in_job)):
            return None
        if not in_job.value:
            return None

        info = _ExtendedLimits()
        got = wt.DWORD()
        if not k32.QueryInformationJobObject(
                None, _JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                ctypes.byref(info), ctypes.sizeof(info), ctypes.byref(got)):
            return None
        return int(info.Basic.LimitFlags)
    except Exception:
        return None


def dies_with_parent_job() -> bool:
    """本进程（及其子进程）会不会在作业句柄关闭时被一起结束，而且不允许断开。

    为 True 时：任何「需要活得比当前 ZCode 更久」的子进程，都必须在作业**之外**创建 ——
    ZCode 4.1.2 桌面版里跑出来的钩子正是这种情况。
    """
    flags = job_limit_flags()
    return (flags is not None
            and bool(flags & KILL_ON_JOB_CLOSE)
            and not flags & (BREAKAWAY_OK | SILENT_BREAKAWAY_OK))


def breakaway_allowed() -> bool:
    """作业会随句柄关闭杀进程，但允许子进程用 CREATE_BREAKAWAY_FROM_JOB 断开。"""
    flags = job_limit_flags()
    return (flags is not None
            and bool(flags & KILL_ON_JOB_CLOSE)
            and bool(flags & (BREAKAWAY_OK | SILENT_BREAKAWAY_OK)))


def pids_in_my_job() -> "list[int] | None":
    """与当前进程同处最内层作业的进程 PID；不在作业里 / 查不到 → None。"""
    if sys.platform != "win32":
        return None
    try:
        ctypes, wt, k32 = _kernel32()
        buf = (ctypes.c_ubyte * (8 + 8 * _JOB_PID_CAPACITY))()
        got = wt.DWORD()
        if not k32.QueryInformationJobObject(
                None, _JOBOBJECT_BASIC_PROCESS_ID_LIST, buf, len(buf), ctypes.byref(got)):
            return None
        head = ctypes.cast(buf, ctypes.POINTER(wt.DWORD))
        listed = head[1]
        if listed > _JOB_PID_CAPACITY:
            return None
        return list((ctypes.c_size_t * listed).from_address(ctypes.addressof(buf) + 8))
    except Exception:
        return None


def terminate(pid: int, timeout_ms: int = 5000) -> bool:
    """结束一个进程并等它真正退出。只用来替换本插件自己的旧看护，别拿去杀别的。"""
    if pid <= 0:
        return False
    if sys.platform != "win32":
        import signal
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return False
        for _ in range(timeout_ms // 100):
            time.sleep(0.1)
            try:
                os.kill(pid, 0)
            except OSError:
                return True
        return False
    try:
        import ctypes
        import ctypes.wintypes as wt

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
        k32.OpenProcess.restype = wt.HANDLE
        k32.TerminateProcess.argtypes = [wt.HANDLE, wt.UINT]
        k32.TerminateProcess.restype = wt.BOOL
        k32.WaitForSingleObject.argtypes = [wt.HANDLE, wt.DWORD]
        k32.WaitForSingleObject.restype = wt.DWORD
        k32.CloseHandle.argtypes = [wt.HANDLE]

        PROCESS_TERMINATE = 0x0001
        SYNCHRONIZE = 0x00100000
        WAIT_OBJECT_0 = 0
        h = k32.OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, False, pid)
        if not h:
            return False
        try:
            if not k32.TerminateProcess(h, 1):
                return False
            return k32.WaitForSingleObject(h, timeout_ms) == WAIT_OBJECT_0
        finally:
            k32.CloseHandle(h)
    except Exception:
        return False


# ------------------------------------------------------------------ PowerShell / WMI

def powershell_path() -> "Path | None":
    """系统自带的 Windows PowerShell 5.1；拿不到 → None（调用方据此直接走老路）。"""
    if sys.platform != "win32":
        return None
    root = os.environ.get("SystemRoot") or r"C:\Windows"
    ps = Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    return ps if ps.is_file() else None


def run_powershell(script: str, timeout: int = POWERSHELL_TIMEOUT) -> bytes:
    """执行一段 PowerShell，返回 stdout 的原始字节。

    用 `-EncodedCommand`（UTF-16LE 的 base64）传脚本：命令行里的引号、空格、中文路径
    一概不用操心转义。失败会抛异常，由调用方决定怎么退。
    """
    ps = powershell_path()
    if ps is None:
        return b""
    encoded = base64.b64encode(script.encode("utf-16-le")).decode("ascii")
    r = subprocess.run([str(ps), "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
                       capture_output=True, timeout=timeout, **no_window_kwargs())
    return r.stdout or b""


def create_script(command_line: str, cwd: str) -> str:
    """`Win32_Process.Create` 的调用脚本：隐藏窗口，成功打印 `PID=<n> RV=0`。"""
    # PowerShell 单引号字符串里唯一的转义就是「'」写成「''」
    return (
        "$ErrorActionPreference = 'Stop'\n"
        "$ProgressPreference = 'SilentlyContinue'\n"
        "$su = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly "
        "-Property @{ ShowWindow = [uint16]0 }\n"
        "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ "
        "CommandLine = '" + command_line.replace("'", "''") + "'; "
        "CurrentDirectory = '" + str(cwd).replace("'", "''") + "'; "
        "ProcessStartupInformation = $su }\n"
        "'PID=' + $r.ProcessId + ' RV=' + $r.ReturnValue\n"
    )


def parse_create_output(out: "bytes | str") -> "int | None":
    """从脚本输出里取新进程 PID；ReturnValue 不是 0、或格式不对 → None。"""
    text = out.decode("ascii", "replace") if isinstance(out, bytes) else out
    m = re.search(r"PID=(\d*)\s+RV=(\d+)", text)
    if not m or m.group(2) != "0" or not m.group(1):
        return None
    return int(m.group(1))


def create_outside_job(cmd: "list[str]", cwd: str) -> "int | None":
    """经 WMI 在当前进程的作业之外创建进程（不弹窗口），返回 PID；失败 → None。

    新进程由 WmiPrvSE.exe 创建，环境是注册表里的用户环境，与「从开始菜单启动」一致。
    """
    if powershell_path() is None:
        return None
    command_line = subprocess.list2cmdline([str(c) for c in cmd])
    try:
        out = run_powershell(create_script(command_line, cwd))
    except Exception:
        return None
    return parse_create_output(out)


# ------------------------------------------------------------------ 重启 ZCode 时带上原来的启动开关

def split_command_line(line: str) -> "list[str]":
    """按 Windows 的规则拆命令行（CommandLineToArgvW）；非 Windows 退回 shlex。"""
    if not line or not line.strip():
        return []
    if sys.platform != "win32":
        import shlex
        return shlex.split(line)
    try:
        import ctypes
        import ctypes.wintypes as wt

        shell32 = ctypes.WinDLL("shell32", use_last_error=True)
        shell32.CommandLineToArgvW.argtypes = [wt.LPCWSTR, ctypes.POINTER(ctypes.c_int)]
        shell32.CommandLineToArgvW.restype = ctypes.POINTER(wt.LPWSTR)
        n = ctypes.c_int(0)
        argv = shell32.CommandLineToArgvW(line, ctypes.byref(n))
        if not argv:
            return []
        try:
            return [argv[i] for i in range(n.value)]
        finally:
            ctypes.windll.kernel32.LocalFree(ctypes.cast(argv, ctypes.c_void_p))
    except Exception:
        return []


def launch_switches_from_argv(argv: "list[str]") -> "list[str]":
    """从一条完整命令行参数表里挑出值得原样重放的启动开关。

    只认「开关」（以 - 或 / 开头的参数）。位置参数 —— 文件路径、`zcode://…` 深链之类 ——
    一律不重放：重放一次深链等于把那个动作再做一遍。
    """
    out: list[str] = []
    for arg in argv[1:]:
        if not arg[:1] or arg[0] not in "-/":
            continue
        if any(arg.startswith(drop) for drop in _NOT_REPLAYED):
            continue
        out.append(arg)
    return out


def capture_launch_switches() -> "list[str]":
    """趁 ZCode 还在运行，记下它主进程的启动开关（例如 `--remote-debugging-port=9222`）。

    看护写完补丁会把 ZCode 重新拉起来。以前写死只启动 exe 本体，用户快捷方式里的开关
    全丢 —— 靠调试端口工作的插件就跟着失效。查不到就返回空列表，重启方式与以前完全一样。
    """
    ps = powershell_path()
    if ps is None:
        return []
    # 只留主进程：Electron 的子进程都带 --type=，Node 模式的子进程命令行里带 zcode.cjs
    script = (
        "$ProgressPreference = 'SilentlyContinue'\n"
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8\n"
        "$c = Get-CimInstance Win32_Process -Filter \"Name='ZCode.exe'\" | "
        "Where-Object { $_.CommandLine -and $_.CommandLine -notmatch '--type=|zcode[.]cjs' } | "
        "Sort-Object CreationDate | Select-Object -First 1 -ExpandProperty CommandLine\n"
        "if ($c) { [Console]::Out.Write($c) }\n"
    )
    try:
        out = run_powershell(script)
    except Exception:
        return []
    lines = out.decode("utf-8", "replace").strip().splitlines()
    if not lines:
        return []
    argv = split_command_line(lines[0].strip())
    if not argv or not argv[0].lower().endswith(".exe"):
        return []
    return launch_switches_from_argv(argv)


def relaunch_env() -> dict:
    """重启 ZCode 时用的环境：去掉会让它以 Node 模式启动、或指向旧会话的变量。"""
    drop = set(_NOT_PASSED_TO_ZCODE)
    return {k: v for k, v in os.environ.items() if k.upper() not in drop}
