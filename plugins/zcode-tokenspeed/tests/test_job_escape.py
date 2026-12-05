#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地修复（zcodemarket 0.6.24）的回归测试：看护必须能活过 ZCode 退出。

覆盖四件事，任何一件坏了，用户看到的都是同一副样子 ——「装了插件、重启了 ZCode、
界面却什么都没有」，而且日志里一声不吭：

  1. 作业判定与作业外启动（_job.py + sync._spawn_watchdog / start_watchdog）
  2. 看护重启 ZCode 时带上原来的启动开关、不带上旧会话的环境变量（_job.py）
  3. 临时文件清理不再清掉**在途**的 `<包名>.<pid>.tmp`（zcode_patcher._tmp_is_in_flight）
  4. --check / --dry-run 真的只读，不再顺手清理安装目录

`TestLiveWmiEscape` 默认跳过：它真的经 WMI 起一个进程。设 TOKENSPEED_LIVE_WMI=1 才跑。
"""

import ast
import contextlib
import io
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

_HERE = Path(__file__).resolve().parent
for _cand in (_HERE.parent / "scripts",
              _HERE.parent / "skills" / "zcode-tokenspeed" / "scripts"):
    sys.path.insert(0, str(_cand))

import _job                      # noqa: E402
import zcode_patcher as zp       # noqa: E402

SCRIPTS = Path(_job.__file__).resolve().parent


def quiet(fn, *args, **kwargs):
    """静音跑一个会 print 的函数（清理类函数会打印回收了什么）。"""
    with contextlib.redirect_stdout(io.StringIO()):
        return fn(*args, **kwargs)


# ------------------------------------------------------------------ 作业判定

class TestJobFlags(unittest.TestCase):
    """`dies_with_parent_job()` 是整个修复的开关：判错方向就是两种截然相反的故障。

    判成 True 而其实没事 → 白走一趟 WMI（只是慢 0.4s，可接受）。
    判成 False 而其实会死 → 看护又回到「随 ZCode 一起被结束、永远等不到退出」。
    """

    def _verdict(self, flags):
        with mock.patch.object(_job, "job_limit_flags", return_value=flags):
            return _job.dies_with_parent_job(), _job.breakaway_allowed()

    def test_not_in_a_job_needs_no_escape(self):
        self.assertEqual(self._verdict(None), (False, False))

    def test_kill_on_close_without_breakaway_is_deadly(self):
        """ZCode 4.1.2 桌面版给会话运行时建的作业就是这个形状。"""
        self.assertEqual(self._verdict(0x2000), (True, False))

    def test_kill_on_close_with_breakaway_can_escape(self):
        self.assertEqual(self._verdict(0x2800), (False, True))

    def test_benign_job_is_not_deadly(self):
        """WMI 起出来的进程就落在这样一个作业里：只开了 BREAKAWAY，不随句柄关闭杀进程。"""
        self.assertEqual(self._verdict(0x1800), (False, False))

    def test_real_query_never_raises(self):
        flags = _job.job_limit_flags()
        self.assertTrue(flags is None or isinstance(flags, int))
        self.assertTrue(_job.pids_in_my_job() is None or isinstance(_job.pids_in_my_job(), list))


# ------------------------------------------------------------------ 经 WMI 在作业外创建

class TestWmiCreate(unittest.TestCase):
    def test_script_hides_the_window_and_escapes_quotes(self):
        quote = chr(39)
        script = _job.create_script('python "it' + quote + 's.py"', "C:/o" + quote + "k")
        self.assertIn("ShowWindow = [uint16]0", script, "不隐藏窗口的话，看护会带着一个黑色控制台等一整天")
        self.assertIn("Win32_Process", script)
        self.assertIn("Invoke-CimMethod", script)
        # PowerShell 单引号字符串里「'」必须写成「''」，否则路径一带到撇号脚本就断了
        self.assertIn("CommandLine = 'python \"it" + quote * 2 + "s.py\"'; "
                      "CurrentDirectory = 'C:/o" + quote * 2 + "k';", script)

    def test_parse_output(self):
        self.assertEqual(_job.parse_create_output("PID=4242 RV=0"), 4242)
        self.assertEqual(_job.parse_create_output("PID=4242 RV=0\r\n"), 4242)
        self.assertEqual(_job.parse_create_output(b"PID=7 RV=0\n"), 7)
        self.assertIsNone(_job.parse_create_output("PID= RV=21\n"), "ReturnValue 21 = 参数无效，没创建成功")
        self.assertIsNone(_job.parse_create_output("PID=9 RV=2\n"))
        self.assertIsNone(_job.parse_create_output(b""), "PowerShell 没输出 = 失败")
        self.assertIsNone(_job.parse_create_output("garbage"))

    def test_create_returns_the_new_pid(self):
        with mock.patch.object(_job, "powershell_path", return_value=Path("powershell.exe")), \
                mock.patch.object(_job, "run_powershell", return_value=b"PID=4242 RV=0\r\n") as run:
            pid = _job.create_outside_job(["python", "a b.py"], "C:/w")
        self.assertEqual(pid, 4242)
        self.assertIn(subprocess.list2cmdline(["python", "a b.py"]), run.call_args.args[0],
                      "带空格的路径必须按 CreateProcess 的规则加引号")

    def test_create_returns_none_when_anything_fails(self):
        with mock.patch.object(_job, "powershell_path", return_value=Path("powershell.exe")):
            with mock.patch.object(_job, "run_powershell", side_effect=OSError("boom")):
                self.assertIsNone(_job.create_outside_job(["python"], "C:/w"))
            for out in (b"", b"PID= RV=21\n", b"PID=3 RV=8\n"):
                with mock.patch.object(_job, "run_powershell", return_value=out):
                    self.assertIsNone(_job.create_outside_job(["python"], "C:/w"), out)

    def test_without_powershell_nothing_is_launched(self):
        with mock.patch.object(_job, "powershell_path", return_value=None), \
                mock.patch.object(_job, "run_powershell") as run:
            self.assertIsNone(_job.create_outside_job(["python"], "C:/w"))
        run.assert_not_called()

    def test_powershell_script_is_encoded_not_inline(self):
        """脚本走 -EncodedCommand：命令行里的引号、空格、中文路径都不过手转义。"""
        with mock.patch.object(_job, "powershell_path", return_value=Path("powershell.exe")), \
                mock.patch.object(subprocess, "run", return_value=mock.Mock(stdout=b"")) as run:
            _job.run_powershell("Write-Output ok")
        argv = run.call_args.args[0]
        self.assertEqual(argv[-2:-1], ["-EncodedCommand"])
        self.assertIn("-NoProfile", argv)
        self.assertGreater(run.call_args.kwargs["timeout"], 0, "钩子的后台 worker 不能无限等 PowerShell")


# ------------------------------------------------------------------ sync 怎么选启动方式

class TestStartWatchdogRouting(unittest.TestCase):
    """start_watchdog 必须按「自己会不会随作业被杀」来选启动方式，并且认得出旧看护是哪种。"""

    WANT = {"tps_footer": True, "enhance_prompt": True}

    def setUp(self):
        import sync
        self.sync = sync
        self._tmp = tempfile.TemporaryDirectory(prefix="zpatch-watchdog-", ignore_cleanup_errors=True)
        d = Path(self._tmp.name)
        self._orig = (sync.HERE, sync.MODE_FILE, sync.LOG, sync.WATCHDOG)
        sync.HERE = d                     # want / pid / mode / 日志全写进临时目录，别碰真实安装目录
        sync.MODE_FILE = d / "_watchdog.mode"
        sync.LOG = d / "_sync.log"
        sync.WATCHDOG = d / "apply_after_exit.py"
        # 兜底闸：用例没显式打桩就碰到这两处 = 写漏了，必须当场报错，而不是真的经
        # WMI / Popen 拉起一个看护。0.6.24 的教训：上游 test_auto_fix_enables_plugin
        # 漏了桩，于是在 ZCode 会话里跑一遍测试，就真的布下了一个会改客户端的看护。
        for target, name in ((subprocess, "Popen"), (_job, "create_outside_job")):
            guard = mock.patch.object(target, name, side_effect=AssertionError(
                f"用例没有显式打桩 {name} —— 测试里不得拉起真看护"))
            guard.start()
            self.addCleanup(guard.stop)

    def tearDown(self):
        (self.sync.HERE, self.sync.MODE_FILE, self.sync.LOG, self.sync.WATCHDOG) = self._orig
        self._tmp.cleanup()

    def _live_watchdog(self, mode):
        """把 PID 文件指向测试进程自己（它肯定活着），并按需写上启动方式。"""
        pid = os.getpid()
        (self.sync.HERE / "_watchdog.pid").write_text(str(pid), encoding="utf-8")
        if mode is not None:
            self.sync.MODE_FILE.write_text(f"{pid} {mode}", encoding="utf-8")
        return pid

    def _log(self) -> str:
        return self.sync.LOG.read_text(encoding="utf-8") if self.sync.LOG.exists() else ""

    def test_unmocked_launch_is_blocked_by_the_tripwire(self):
        """兜底闸本身也要有测试：谁忘了打桩，结果必须是这条用例报错，而不是机器上多一个看护。"""
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True):
            with self.assertRaises(AssertionError):
                self.sync.start_watchdog(dict(self.WANT))
        with mock.patch.object(_job, "dies_with_parent_job", return_value=False), \
                mock.patch.object(_job, "breakaway_allowed", return_value=False):
            with self.assertRaises(AssertionError):
                self.sync.start_watchdog(dict(self.WANT))

    def test_deadly_job_spawns_outside_and_never_popen(self):
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job", return_value=4242) as outside, \
                mock.patch.object(subprocess, "Popen") as popen:
            self.sync.start_watchdog(dict(self.WANT))
        self.assertEqual(outside.call_count, 1)
        self.assertEqual(popen.call_count, 0, "会随作业被杀的上下文里起普通后台进程 = 起了个注定被杀的看护")
        self.assertIn("--want=tps_footer=on", outside.call_args.args[0])
        self.assertIn("作业之外启动（PID 4242）", self._log())
        self.assertIn("--want=enhance_prompt=on", self._log())

    def test_falls_back_to_popen_and_says_so_when_wmi_fails(self):
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job", return_value=None), \
                mock.patch.object(subprocess, "Popen") as popen:
            self.sync.start_watchdog(dict(self.WANT))
        self.assertEqual(popen.call_count, 1, "WMI 不可用时仍要起一个 —— 比什么都不做强")
        text = self._log()
        self.assertIn("经 WMI 在作业外启动看护失败", text, "退回老路必须在日志里说清楚它会活不过 ZCode 退出")
        self.assertIn("--all", text, "并给出手动写入的出路")

    def test_normal_context_uses_plain_popen(self):
        with mock.patch.object(_job, "dies_with_parent_job", return_value=False), \
                mock.patch.object(_job, "breakaway_allowed", return_value=False), \
                mock.patch.object(_job, "create_outside_job") as outside, \
                mock.patch.object(subprocess, "Popen") as popen:
            self.sync.start_watchdog(dict(self.WANT))
        outside.assert_not_called()
        self.assertEqual(popen.call_count, 1)
        kw = popen.call_args.kwargs
        if os.name == "nt":
            self.assertEqual(kw["creationflags"], 0x00000008 | 0x08000000)   # DETACHED_PROCESS | CREATE_NO_WINDOW
        else:
            self.assertTrue(kw["start_new_session"])

    def test_breakaway_job_gets_the_breakaway_flag(self):
        with mock.patch.object(_job, "dies_with_parent_job", return_value=False), \
                mock.patch.object(_job, "breakaway_allowed", return_value=True), \
                mock.patch.object(subprocess, "Popen") as popen:
            self.sync.start_watchdog(dict(self.WANT))
        self.assertEqual(popen.call_args.kwargs["creationflags"],
                         0x00000008 | 0x08000000 | _job.CREATE_BREAKAWAY_FROM_JOB)

    def test_healthy_outside_watchdog_is_left_alone(self):
        self._live_watchdog("outside-job")
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job") as outside, \
                mock.patch.object(_job, "terminate") as kill, \
                mock.patch.object(subprocess, "Popen") as popen:
            self.sync.start_watchdog(dict(self.WANT))
        outside.assert_not_called()
        kill.assert_not_called()
        popen.assert_not_called()
        self.assertIn("已在运行中 (PID %d)" % os.getpid(), self._log())
        # 需求清单照样要更新
        self.assertIn("tps_footer", (self.sync.HERE / "_watchdog.want").read_text(encoding="utf-8"))

    def test_in_job_watchdog_is_replaced(self):
        pid = self._live_watchdog("in-job")
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job", return_value=4242), \
                mock.patch.object(_job, "terminate", return_value=True) as kill, \
                mock.patch.object(subprocess, "Popen"):
            self.sync.start_watchdog(dict(self.WANT))
        kill.assert_called_once_with(pid)
        self.assertIn("已结束，改为重新启动", self._log())

    def test_legacy_watchdog_without_mode_file_is_replaced(self):
        """0.6.23 及更早的看护不写 _watchdog.mode —— 它们正是会随 ZCode 一起被结束的那一批。"""
        pid = self._live_watchdog(None)
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job", return_value=4242), \
                mock.patch.object(_job, "terminate", return_value=True) as kill, \
                mock.patch.object(subprocess, "Popen"):
            self.sync.start_watchdog(dict(self.WANT))
        kill.assert_called_once_with(pid)

    def test_stale_mode_file_for_another_pid_does_not_count(self):
        pid = self._live_watchdog("outside-job")
        self.sync.MODE_FILE.write_text(f"{pid + 1} outside-job", encoding="utf-8")
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job", return_value=4242), \
                mock.patch.object(_job, "terminate", return_value=True) as kill, \
                mock.patch.object(subprocess, "Popen"):
            self.sync.start_watchdog(dict(self.WANT))
        kill.assert_called_once_with(pid)

    def test_in_job_watchdog_that_cannot_be_stopped_is_kept(self):
        """结束不了就别硬起第二个：两个看护同时写同一个 app.asar 只会互相拆台。"""
        self._live_watchdog("in-job")
        with mock.patch.object(_job, "dies_with_parent_job", return_value=True), \
                mock.patch.object(_job, "create_outside_job") as outside, \
                mock.patch.object(_job, "terminate", return_value=False), \
                mock.patch.object(subprocess, "Popen") as popen:
            self.sync.start_watchdog(dict(self.WANT))
        outside.assert_not_called()
        popen.assert_not_called()
        self.assertIn("注意：它活不过 ZCode 退出", self._log())


# ------------------------------------------------------------------ 在途临时文件

class TestTmpInFlight(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="zpatch-tmp-", ignore_cleanup_errors=True)
        self.tmp = Path(self._tmp.name)
        self.asar = self.tmp / "app.asar"

    def tearDown(self):
        self._tmp.cleanup()

    def _make(self, *names):
        for name in names:
            (self.tmp / name).write_bytes(b"x" * 10)

    def test_own_pid_tmp_counts_as_in_flight(self):
        """测试进程自己就是个活着的 python：以它 PID 命名的临时文件必须被当成在途。"""
        p = self.tmp / f"app.asar.{os.getpid()}.tmp"
        self._make(p.name)
        self.assertTrue(zp._tmp_is_in_flight(p), "创建者还活着，文件却不算在途 → 清理会把正在写的文件删掉")

    def test_everything_else_does_not(self):
        names = ("app.asar.99999999.tmp",      # PID 早就没了
                 "app.asar.tps-tmp",           # 早期版本的固定名，没有 PID
                 "app.asar.tmp",               # 名字里没有 PID
                 "app.asar.puller.bak.stale-20260101-000000")
        self._make(*names)
        for name in names:
            self.assertFalse(zp._tmp_is_in_flight(self.tmp / name), name)

    def test_in_flight_tmp_survives_every_cleanup(self):
        live = f"app.asar.{os.getpid()}.tmp"
        self._make(live, "app.asar.99999999.tmp", "app.asar.puller.bak.stale-20260101-000000")
        quiet(zp._auto_prune_stale, self.asar)            # 写盘前的那次自动清理
        self._make("app.asar.99999998.tmp", "app.asar.tps-tmp")
        quiet(zp._cleanup_stale_tmp, self.tmp)            # 重打包成功后的收尾清理
        self._make("app.asar.99999997.tmp")
        quiet(zp.prune_artifacts, [self.asar], False)     # 用户显式 --prune
        self.assertEqual({p.name for p in self.tmp.iterdir()}, {live},
                         "三处清理都只能清掉创建者已经不在了的临时文件")

    def test_dead_owner_tmp_is_still_cleaned(self):
        self._make("app.asar.99999999.tmp")
        quiet(zp._auto_prune_stale, self.asar)
        self.assertFalse((self.tmp / "app.asar.99999999.tmp").exists(), "崩掉的实例留下的 300MB 不能永远留着")


# ------------------------------------------------------------------ --check 必须只读

class TestCheckModeStaysReadOnly(unittest.TestCase):
    def test_auto_prune_only_runs_when_writing(self):
        """`_auto_prune_stale` 删的是安装目录里的文件；--check / --dry-run 承诺只读。

        会话启动钩子会反复调 --check。哪怕临时文件已经有了在途保护，只读模式也不该
        顺手删任何东西 —— 用 AST 查「那次调用被什么条件包着」，比行为测试稳。
        """
        tree = ast.parse(Path(zp.__file__).read_text(encoding="utf-8"))
        main = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "main")
        guards = []
        for node in ast.walk(main):
            if not isinstance(node, ast.If):
                continue
            calls = [c for c in ast.walk(node)
                     if isinstance(c, ast.Call) and isinstance(c.func, ast.Name)
                     and c.func.id == "_auto_prune_stale"]
            if calls:
                guards.append(ast.unparse(node.test))
        self.assertEqual(len(guards), 1, f"main() 里的 _auto_prune_stale 调用应当恰好有一处、且有守卫：{guards}")
        self.assertIn("args.check", guards[0])
        self.assertIn("args.dry_run", guards[0])


# ------------------------------------------------------------------ 重启 ZCode：带上开关，不带旧会话

class TestLaunchSwitches(unittest.TestCase):
    def test_only_switches_are_replayed(self):
        bs = chr(92)
        argv = ["D:" + bs + "Zcode" + bs + "ZCode.exe", "--remote-debugging-port=9222",
                "C:" + bs + "notes" + bs + "a.zcode", "zcode://import/abc"]
        self.assertEqual(_job.launch_switches_from_argv(argv), ["--remote-debugging-port=9222"],
                         "位置参数（文件、深链）重放一次 = 再执行一遍那个动作")

    def test_volatile_switches_are_dropped(self):
        argv = ["ZCode.exe", "--process-start-time=1733300000", "/background"]
        self.assertEqual(_job.launch_switches_from_argv(argv), ["/background"])

    def test_split_command_line_follows_windows_rules(self):
        bs = chr(92)
        exe = "D:" + bs + "Zcode" + bs + "ZCode.exe"
        spaced = "C:" + bs + "a b" + bs + "c.zcode"
        argv = _job.split_command_line(f'"{exe}"   --remote-debugging-port=9222 "{spaced}"')
        self.assertEqual(argv, [exe, "--remote-debugging-port=9222", spaced])
        self.assertEqual(_job.split_command_line("   "), [])

    def test_capture_reads_the_main_process_command_line(self):
        with mock.patch.object(_job, "powershell_path", return_value=Path("powershell.exe")), \
                mock.patch.object(_job, "run_powershell",
                                  return_value=b'"D:/Zcode/ZCode.exe" --remote-debugging-port=9222\r\n'):
            self.assertEqual(_job.capture_launch_switches(), ["--remote-debugging-port=9222"])

    def test_capture_gives_up_quietly_when_unusable(self):
        """查不到就退回「只启动 exe 本体」—— 与修复前完全一样，绝不因为这一步把重启搞挂。"""
        with mock.patch.object(_job, "powershell_path", return_value=Path("powershell.exe")):
            for out in (b"", b"not a command line\n", b"some-host --type=renderer\r\n"):
                with mock.patch.object(_job, "run_powershell", return_value=out):
                    self.assertEqual(_job.capture_launch_switches(), [], out)
            with mock.patch.object(_job, "run_powershell", side_effect=OSError("boom")):
                self.assertEqual(_job.capture_launch_switches(), [])

    def test_relaunch_env_drops_runtime_markers(self):
        kept = {"ZCODE_BASE_URL": "https://example.invalid", "PATH": "C:/Windows/System32"}
        dropped = {"ELECTRON_RUN_AS_NODE": "1", "NODE_OPTIONS": "--max-old-space-size=4096",
                   "ZCODE_SESSION_ID": "sess_old", "CLAUDE_PROJECT_DIR": "C:/old",
                   "CLAUDE_SESSION_ID": "old"}
        with mock.patch.dict(os.environ, {**kept, **dropped}, clear=False):
            env = _job.relaunch_env()
        for key in dropped:
            self.assertNotIn(key, env, f"{key} 传给重启后的 ZCode 会让它以 Node 模式启动 / 认错会话")
        for key in kept:
            self.assertIn(key, env, f"{key} 是用户的正常配置，不能丢")


class TestWatchdogStartupContract(unittest.TestCase):
    """看护脚本要真的接上这些能力 —— 只写在 _job.py 里而没人调用等于没修。"""

    SRC = SCRIPTS / "apply_after_exit.py"

    def test_watchdog_records_how_it_was_started(self):
        text = self.SRC.read_text(encoding="utf-8")
        self.assertIn("MODE_FILE", text)
        self.assertIn("_job.dies_with_parent_job()", text)
        self.assertIn("outside-job", text)

    def test_relaunch_carries_switches_and_a_clean_env(self):
        text = self.SRC.read_text(encoding="utf-8")
        self.assertIn("_job.capture_launch_switches()", text)
        self.assertIn("_job.relaunch_env()", text)
        self.assertIn("*launch_switches", text)

    def test_exit_is_confirmed_before_writing(self):
        """tasklist 偶发漏报、或 ZCode「退出后马上重开」的瞬间，都会出现一次假的「不在了」。"""
        text = self.SRC.read_text(encoding="utf-8")
        self.assertIn("短暂消失后又出现", text)


# ------------------------------------------------------------------ 实弹（默认跳过）

@unittest.skipUnless(os.environ.get("TOKENSPEED_LIVE_WMI") == "1" and sys.platform == "win32",
                     "真的经 WMI 起一个进程；设 TOKENSPEED_LIVE_WMI=1 才跑")
class TestLiveWmiEscape(unittest.TestCase):
    def test_created_process_is_outside_my_job(self):
        from apply_after_exit import is_pid_alive

        mine = _job.pids_in_my_job()
        if mine is None:
            self.skipTest("当前进程不在任何作业里，无从对比（在普通终端里跑就是这种情况）")
        self.assertIn(os.getpid(), mine)
        pid = _job.create_outside_job([sys.executable, "-c", "import time; time.sleep(60)"],
                                      os.getcwd())
        self.assertIsNotNone(pid, "WMI 创建失败 —— PowerShell / WMI 服务不可用？")
        try:
            time.sleep(0.5)
            self.assertTrue(is_pid_alive(pid), "创建返回了 PID，进程却没活着")
            self.assertNotIn(pid, _job.pids_in_my_job(),
                             "WMI 起的进程出现在我的作业清单里 = 它也会随 ZCode 退出被一起结束")
        finally:
            _job.terminate(pid)


if __name__ == "__main__":
    unittest.main()
