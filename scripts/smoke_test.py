#!/usr/bin/env python3
"""Prove the marketplace installs in a real ZCode runtime.

Registration-level check of the ZCode plugin lifecycle. ZCode's own installer
copies each plugin into a throwaway storage directory (ZCODE_STORAGE_DIR),
enables it, and reports the components it resolved plus diagnostics, so the
output is what a user's client sees after clicking Install. The real ~/.zcode
storage is never touched and no plugin code runs, which makes the default run
safe for any plugin.

  python3 scripts/smoke_test.py                    # every plugin in marketplace.json
  python3 scripts/smoke_test.py proveit aegis      # only these
  python3 scripts/smoke_test.py --execute aegis    # also run its hooks and MCP servers

--execute runs plugin code, so pass only plugins whose hooks and servers you
have reviewed. Each hook gets a fake event on stdin; each MCP server gets an
initialize + tools/list handshake.

Needs the plugin CLI bundled with the ZCode desktop client (stdlib otherwise):
  ZCODE_EXE=/path/to/ZCode.exe                 run the binary the app runs
  ZCODE_CJS=/path/to/resources/glm/zcode.cjs   or run that bundle with node
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFESTS = (".zcode-plugin/plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json")
# What each event adds on top of the fields every hook receives (both spellings).
EVENT_FIELDS = {
    "SessionStart": {"source": "startup"},
    "UserPromptSubmit": {"prompt": "smoke test"},
    "Stop": {"stop_hook_active": False, "last_assistant_message": "done"},
}
PLUGIN_ROOT_REF = re.compile(r"\$\{(?:CLAUDE|ZCODE)_PLUGIN_ROOT\}[/\\]?([^\"'\s]+)")
HOOK_PATH_REF = re.compile(r"(?<![\w/.-])((?:[\w.-]+/)*hooks/[\w.-]+)")
SHELL_SHEBANG = re.compile(r"^#!.*\b(?:ba|da|k|z)?sh\b")


def native(path: Path) -> str:
    """Path for shutil on Windows: the extended-length prefix lifts MAX_PATH,
    which the mirrored marketplace's deeper files otherwise exceed."""
    if os.name == "nt":
        return "\\\\?\\" + str(path.resolve())
    return str(path)


class ZCode:
    """The plugin CLI that ships inside the desktop client."""

    def __init__(self, home: Path) -> None:
        exe, cjs = os.environ.get("ZCODE_EXE"), os.environ.get("ZCODE_CJS")
        if exe:
            self.argv = [exe, cjs or str(Path(exe).parent / "resources" / "glm" / "zcode.cjs")]
            self.env = {"ELECTRON_RUN_AS_NODE": "1"}
        elif cjs:
            self.argv, self.env = ["node", cjs], {}
        else:
            sys.exit("set ZCODE_EXE (path to the ZCode desktop executable) "
                     "or ZCODE_CJS (its resources/glm/zcode.cjs)")
        # ZCode keeps a global cli directory beside the storage, so a shared
        # real home makes parallel clients race on it and turns a clean
        # install into a spurious "not enabled". Keep the whole home private.
        self.home = home
        self.appdata = home / "AppData" / "Roaming"
        self.localappdata = home / "AppData" / "Local"
        for path in (self.appdata, self.localappdata):
            path.mkdir(parents=True, exist_ok=True)

    def run(self, storage: Path, *args: str, timeout: int = 300) -> tuple[int, str, str]:
        env = dict(os.environ, **self.env, ZCODE_STORAGE_DIR=str(storage),
                   HOME=str(self.home), USERPROFILE=str(self.home),
                   APPDATA=str(self.appdata), LOCALAPPDATA=str(self.localappdata))
        done = subprocess.run(self.argv + list(args), env=env, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
        return done.returncode, done.stdout, done.stderr


def component_paths(manifest: dict, root: Path, key: str) -> list[Path]:
    """Paths a manifest names for one component kind; default dirs only when undeclared."""
    value = manifest.get(key)
    if isinstance(value, str):
        return [root / value]
    if isinstance(value, list):
        return [root / item for item in value]
    return [root / key] if (root / key).exists() else []


def has_skills(paths: list[Path]) -> bool:
    return any(p.is_dir() and ((p / "SKILL.md").is_file() or any((s / "SKILL.md").is_file() for s in p.iterdir()))
               for p in paths)


def has_commands(paths: list[Path]) -> bool:
    return any((p.is_file() and p.suffix == ".md") or (p.is_dir() and any(f.suffix == ".md" for f in p.rglob("*.md")))
               for p in paths)


def has_hooks(manifest: dict, paths: list[Path]) -> bool:
    if isinstance(manifest.get("hooks"), dict):
        return True
    return any((p / "hooks.json").is_file() if p.is_dir() else p.is_file() for p in paths)


def hook_definitions(source_path: str) -> list[dict]:
    """Flatten a hooks.json into (event, hook) records in file order.

    ZCode's listing carries a hook's command but not its args, which process-style
    hooks are made of, so the definition is read back from the file it came from.
    """
    try:
        events = json.loads(Path(source_path).read_text(encoding="utf-8"))["hooks"]
    except (OSError, ValueError, KeyError):
        return []
    return [{"event": event, **hook} for event, groups in events.items() for group in groups for hook in group.get("hooks", [])]


def run_hook(root: Path, data: Path, detail: dict, definition: dict, cwd: Path, home: Path) -> list[str]:
    """Feed a hook one fake event; ZCode accepts exit 0 with empty or JSON stdout."""
    event = detail.get("event", "")
    values = (("${CLAUDE_PLUGIN_ROOT}", root), ("${ZCODE_PLUGIN_ROOT}", root),
              ("${CLAUDE_PLUGIN_DATA}", data), ("${ZCODE_PLUGIN_DATA}", data))
    command = detail.get("command") or ""
    for var, value in values:
        command = command.replace(var, str(value))
    # A private home as well as a private storage: hooks that resolve ~/.zcode
    # themselves must land in the throwaway one, never in the real one.
    env = dict(os.environ, CLAUDE_PLUGIN_ROOT=str(root), ZCODE_PLUGIN_ROOT=str(root),
               CLAUDE_PLUGIN_DATA=str(data), ZCODE_PLUGIN_DATA=str(data),
               HOME=str(home), USERPROFILE=str(home))
    payload = json.dumps({"hook_event_name": event, "hookEventName": event, "session_id": "smoke",
                          "sessionId": "smoke", "cwd": str(cwd), **EVENT_FIELDS.get(event, {})})
    data.mkdir(parents=True, exist_ok=True)
    try:
        if definition.get("args"):
            # process-style: an argument vector, never through a shell
            argv = [command, *[str(arg) for arg in definition["args"]]]
            for var, value in values:
                argv = [arg.replace(var, str(value)) for arg in argv]
            done = subprocess.run(argv, input=payload.encode(), capture_output=True, cwd=cwd, env=env, timeout=90)
        elif detail.get("shell") == "bash" or os.name != "nt":
            # Command strings are shell scripts; ZCode honours a hook's "shell": "bash".
            bash = shutil.which("bash")
            if not bash:
                return [f"{event}: hook needs bash, which is not on PATH"]
            done = subprocess.run([bash, "-c", command], input=payload.encode(), capture_output=True, cwd=cwd, env=env, timeout=90)
        else:
            done = subprocess.run(command, input=payload.encode(), capture_output=True, cwd=cwd, env=env, shell=True, timeout=90)
    except subprocess.TimeoutExpired:
        return [f"{event}: hook timed out"]
    except OSError as exc:
        return [f"{event}: hook could not start: {exc}"]
    if done.returncode != 0:
        return [f"{event}: hook exited {done.returncode}: {done.stderr.decode('utf-8', 'replace').strip()[-200:]}"]
    out = done.stdout.decode("utf-8", "replace").strip()
    if out:
        try:
            json.loads(out)
        except json.JSONDecodeError:
            return [f"{event}: hook printed non-JSON stdout, which ZCode discards: {out[:80]!r}"]
    return []


def referenced_scripts(detail: dict, definitions: list[dict], root: Path) -> list[Path]:
    """Files a hook points at inside the plugin root: through a plugin-root
    variable, a hooks/ path, or a bare script name passed as an argument."""
    text = json.dumps([detail, *definitions])
    refs = [ref.replace("\\", "/") for ref in PLUGIN_ROOT_REF.findall(text) + HOOK_PATH_REF.findall(text)]
    refs += [f"hooks/{token}" for token in re.findall(r"[\w.-]+", detail.get("command") or "")]
    scripts, seen = [], set()
    for ref in refs:
        script = root / ref
        if script.is_file() and script not in seen:
            seen.add(script)
            scripts.append(script)
    return scripts


def crlf_breaks(script: Path) -> bool:
    """Only shell scripts break on CRLF; node and python read it fine."""
    first_line = script.read_bytes().split(b"\n", 1)[0].decode("utf-8", "replace")
    return script.suffix in (".sh", ".bash") or bool(SHELL_SHEBANG.search(first_line))


def mcp_handshake(name: str, server: dict, root: Path, data: Path, cwd: Path) -> list[str]:
    """Start one stdio MCP server and ask it for its tools."""
    def fill(value: str) -> str:
        for var, replacement in (("${CLAUDE_PLUGIN_ROOT}", root), ("${ZCODE_PLUGIN_ROOT}", root),
                                 ("${CLAUDE_PLUGIN_DATA}", data), ("${ZCODE_PLUGIN_DATA}", data),
                                 ("${CLAUDE_PROJECT_DIR}", cwd), ("${ZCODE_PROJECT_DIR}", cwd)):
            value = value.replace(var, str(replacement))
        return re.sub(r"\$\{user_config\.[^}]+\}", "", value)

    command = [fill(server["command"]), *[fill(arg) for arg in server.get("args", [])]]
    if not shutil.which(command[0]) and not os.path.isabs(command[0]):
        return [f"mcp '{name}': command not found: {command[0]}"]
    env = dict(os.environ, **{key: fill(value) for key, value in (server.get("env") or {}).items()})
    try:
        proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                cwd=fill(server.get("cwd") or "") or None, env=env)
    except OSError as exc:
        return [f"mcp '{name}': failed to start: {exc}"]
    watchdog = threading.Timer(45, proc.kill)
    watchdog.start()
    problems: list[str] = []

    def ask(request: str, request_id: int) -> dict | None:
        proc.stdin.write((request + "\n").encode())
        proc.stdin.flush()
        while True:
            line = proc.stdout.readline()
            if not line:
                problems.append(f"mcp '{name}': no response to request {request_id}")
                return None
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue  # server chatter on stdout
            if message.get("id") == request_id:
                return message

    try:
        hello = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2024-11-05", "capabilities": {},
            "clientInfo": {"name": "zcodemarket-smoke", "version": "0"}}}
        if ask(json.dumps(hello), 1) is None:
            return problems
        proc.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
        listed = ask(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}), 2)
        if listed is not None:
            tools = (listed.get("result") or {}).get("tools") or []
            print(f"      mcp '{name}': {len(tools)} tool(s)")
    except OSError:
        problems.append(f"mcp '{name}': server closed the connection")
    finally:
        watchdog.cancel()
        proc.kill()
        proc.wait(timeout=10)
    return problems


def installed_ids(cli: ZCode, storage: Path) -> set[str]:
    """Plugin ids ZCode currently lists for this storage."""
    _, out, _ = cli.run(storage, "plugins", "list", "--json")
    try:
        return {row.get("id") for row in json.loads(out)}
    except ValueError:
        return set()


def check(cli: ZCode, storage: Path, market: str, entry: dict, workdir: Path, execute: bool) -> dict:
    """Install one plugin into a throwaway storage and collect what ZCode resolved."""
    name = entry["name"]
    result = {"name": name, "problems": [], "notes": []}
    code, out, err = cli.run(storage, "plugins", "install", f"{name}@{market}")
    if code != 0 or "Installed plugin" not in out:
        result["problems"].append(f"install failed: {(out + err).strip()[-300:]}")
        return result
    code, out, _ = cli.run(storage, "plugins", "list", "--json")
    rows = json.loads(out)
    row = next((r for r in rows if r.get("id") == f"{name}@{market}"), None)
    if row is None:
        result["problems"].append("installed but missing from `plugins list --json`")
        return result
    # ZCode installs and enables an entry's dependencies before the entry itself.
    for dep in entry.get("dependencies") or []:
        dep_id = dep if "@" in dep else f"{dep}@{market}"
        if not any(r.get("id") == dep_id and r.get("enabled") for r in rows):
            result["problems"].append(f"dependency {dep_id} was not installed and enabled")
    result.update(version=row["version"], skills=row["skillCount"], commands=row["commandRootCount"],
                  hooks=len(row["hookDetails"]), mcp=len(row["mcpServerNames"]))
    if not row["enabled"]:
        result["problems"].append("installed but not enabled")
    for diagnostic in row["diagnostics"]:
        text = f"{diagnostic.get('code')}: {diagnostic.get('message')}"
        (result["notes"] if diagnostic.get("severity") == "warning" else result["problems"]).append(text)

    root, data = Path(row["rootPath"]), Path(row["dataPath"])
    manifest = json.loads(Path(row["manifestPath"]).read_text(encoding="utf-8"))
    counts = {"skills": row["skillCount"], "commands": row["commandRootCount"],
              "hooks": len(row["hookDetails"]), "mcp": len(row["mcpServerNames"])}
    expected = {
        "skills": has_skills(component_paths(manifest, root, "skills")),
        "commands": has_commands(component_paths(manifest, root, "commands")),
        "hooks": has_hooks(manifest, component_paths(manifest, root, "hooks")),
        "mcp": bool(manifest.get("mcpServers")) or (root / ".mcp.json").is_file(),
    }
    for kind, declared in expected.items():
        if declared and not counts[kind]:
            result["problems"].append(f"{kind} declared in the manifest but none resolved")
    if not any(counts.values()):
        result["problems"].append("no component resolved; the plugin installs but does nothing")

    # The cache is a byte copy of this repo: CRLF in a shell hook means the
    # marketplace tree was checked out with autocrlf, which bash cannot run.
    definitions = hook_definitions(row["hookDetails"][0].get("sourcePath", "")) if row["hookDetails"] else []
    for detail in row["hookDetails"]:
        for script in referenced_scripts(detail, definitions, root):
            if b"\r\n" in script.read_bytes() and crlf_breaks(script):
                result["problems"].append(f"shell hook {script.relative_to(root).as_posix()} has CRLF line endings")

    code, out, _ = cli.run(storage, "skills", "list")
    listed = sum(1 for line in out.splitlines() if line.startswith(f"- {name}:"))
    if listed != row["skillCount"]:
        result["problems"].append(f"skills list shows {listed} of {row['skillCount']} skills")
    code, out, _ = cli.run(storage, "commands", "list")
    listed_commands = [block for block in out.split("\n- ")
                       if f"{market}{os.sep}{name}{os.sep}" in block or f"{market}/{name}/" in block]
    if row["commandRootCount"] and not listed_commands:
        result["commands"] = 0
        result["problems"].append("command root resolved but no command is listed")
    elif listed_commands:
        result["commands"] = len(listed_commands)

    if execute:
        ran = []
        for detail in row["hookDetails"]:
            # Take the first not-yet-used definition of this event and command.
            definition = next((d for d in definitions if d not in ran
                               and d["event"] == detail.get("event") and d.get("command") == detail.get("command")), {})
            ran.append(definition)
            problems = run_hook(root, data, detail, definition, workdir, cli.home)
            result["problems"] += problems
            print(f"      hook {detail.get('event')}: {'ok' if not problems else problems[0][:120]}")
        servers = manifest.get("mcpServers")
        if isinstance(servers, str):
            servers = json.loads((root / servers).read_text(encoding="utf-8")).get("mcpServers", {})
        for server_name, server in (servers or {}).items():
            result["problems"] += mcp_handshake(server_name, server, root, data, workdir)
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("plugins", nargs="*", help="plugin names from marketplace.json (default: all)")
    parser.add_argument("--execute", nargs="*", default=[], metavar="PLUGIN",
                        help="also run these plugins' hooks and MCP servers (runs plugin code)")
    args = parser.parse_args()

    market = json.loads((ROOT / "marketplace.json").read_text(encoding="utf-8"))
    catalog = {entry["name"]: entry for entry in market["plugins"]}
    unknown = sorted((set(args.plugins) | set(args.execute)) - set(catalog))
    if unknown:
        sys.exit(f"not in marketplace.json: {', '.join(unknown)}")
    selected = args.plugins or list(catalog)

    workdir = Path(tempfile.mkdtemp(prefix="zcodemarket-smoke-"))
    cli = ZCode(workdir / "home")
    results = []
    try:
        code, out, _ = cli.run(workdir, "--version")
        print(f"ZCode CLI: {out.strip() or '?'}")
        code, out, err = cli.run(workdir, "plugins", "validate", str(ROOT))
        print(out.strip() or err.strip())
        # One seeded storage, one plugin at a time: install, inspect, uninstall.
        base = workdir / "base"
        code, out, err = cli.run(base, "plugins", "marketplace", "add", str(ROOT))
        if code != 0:
            sys.exit(f"could not add this repo as a marketplace: {(out + err).strip()}")
        for position, name in enumerate(selected, 1):
            print(f"[{position}/{len(selected)}] {name}", flush=True)
            dependencies = catalog[name].get("dependencies") or []
            before = installed_ids(cli, base) if dependencies else set()
            results.append(check(cli, base, market["name"], catalog[name], workdir, name in args.execute))
            cli.run(base, "plugins", "uninstall", f"{name}@{market['name']}", "--force")
            # The dependencies ZCode pulled in stay behind; drop them too so every
            # plugin starts from the same clean storage and has to bring its own.
            for plugin_id in sorted(installed_ids(cli, base) - before) if dependencies else ():
                cli.run(base, "plugins", "uninstall", plugin_id, "--force")
    finally:
        shutil.rmtree(native(workdir), ignore_errors=True)

    print()
    for res in results:
        status = "FAIL" if res["problems"] else "ok"
        count = (f"skills {res.get('skills', '?')}  commands {res.get('commands', '?')}  "
                 f"hooks {res.get('hooks', '?')}  mcp {res.get('mcp', '?')}")
        print(f"{status:<5} {res['name']:<26} v{res.get('version', '?'):<10} {count}")
        for note in res["notes"]:
            print(f"      note: {note}")
        for problem in res["problems"]:
            print(f"      PROBLEM: {problem}")
    failed = sum(1 for res in results if res["problems"])
    print(f"\n{len(results) - failed}/{len(results)} plugin(s) install cleanly")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
