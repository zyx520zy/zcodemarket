#!/usr/bin/env python3
"""Validate the marketplace catalog and every plugin entry it references.

Checks (stdlib only, runs locally and in CI):
- marketplace.json parses and has a name plus a plugins array
- plugin names match the ZCode plugin-name pattern and are unique
- local directory sources exist, stay inside the repo, and contain a manifest
- marketplace entry version/description agree with the plugin manifest
- declared component paths exist and stay inside the plugin root
- every SKILL.md has frontmatter name (matching its folder) and description
- remote (github/git/git-subdir/url) entries declare version and description

Usage: python3 scripts/validate.py
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
OWNER_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
SUPPORTED_KINDS = {"directory", "github", "git", "git-subdir", "url"}

errors: list[str] = []
warnings: list[str] = []


def err(msg: str) -> None:
    errors.append(msg)


def warn(msg: str) -> None:
    warnings.append(msg)


def rel(p: Path) -> str:
    try:
        return p.relative_to(ROOT).as_posix()
    except ValueError:
        return str(p)


def inside(root: Path, child: Path) -> bool:
    try:
        child.relative_to(root)
        return True
    except ValueError:
        return False


def load_json(path: Path):
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        err(f"missing file: {rel(path)}")
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        err(f"invalid JSON in {rel(path)}: {exc}")
    return None


def check_frontmatter(md_path: Path) -> tuple[str | None, bool]:
    """Return (frontmatter name, has description) for a SKILL.md file."""
    text = md_path.read_text(encoding="utf-8")
    if not text.startswith("---"):
        return None, False
    end = text.find("\n---", 3)
    if end == -1:
        return None, False
    block = text[3:end]
    name = re.search(r"^name:\s*(.+?)\s*$", block, re.M)
    desc = re.search(r"^description:\s*(.+?)\s*$", block, re.M)
    fm_name = name.group(1).strip("'\" ") if name else None
    return fm_name, bool(desc)


def validate_local_plugin(entry_name: str, src_dir: Path):
    manifest_path = src_dir / ".zcode-plugin" / "plugin.json"
    if not manifest_path.exists():
        manifest_path = src_dir / ".claude-plugin" / "plugin.json"
        if not manifest_path.exists():
            err(f"{entry_name}: no plugin manifest at {rel(src_dir / '.zcode-plugin' / 'plugin.json')}")
            return None

    manifest = load_json(manifest_path)
    if not isinstance(manifest, dict):
        return None
    mlabel = rel(manifest_path)

    mname = manifest.get("name")
    if not isinstance(mname, str) or not NAME_RE.match(mname):
        err(f"{mlabel}: invalid or missing name {mname!r} (must match {NAME_RE.pattern})")
    elif mname != entry_name:
        err(f"{mlabel}: manifest name {mname!r} != marketplace entry name {entry_name!r}")

    if not isinstance(manifest.get("version"), str) or not manifest.get("version"):
        err(f"{mlabel}: missing version")
    if not isinstance(manifest.get("description"), str) or not manifest.get("description"):
        warn(f"{mlabel}: missing description")

    src_root = src_dir.resolve()
    for key in ("skills", "commands"):
        comp = manifest.get(key)
        if comp is None:
            continue
        if not isinstance(comp, str):
            err(f"{mlabel}: {key} must be a relative directory path")
            continue
        comp_dir = (src_dir / comp).resolve()
        if comp_dir == src_root or not inside(src_root, comp_dir):
            err(f"{mlabel}: {key} path {comp!r} escapes the plugin root")
            continue
        if not comp_dir.is_dir():
            err(f"{mlabel}: {key} directory not found: {comp!r}")
            continue
        if key == "skills":
            found = False
            for sub in sorted(comp_dir.iterdir()):
                if not sub.is_dir():
                    continue
                sk = sub / "SKILL.md"
                if sk.exists():
                    found = True
                    fm_name, has_desc = check_frontmatter(sk)
                    if fm_name is not None and fm_name != sub.name:
                        err(f"{rel(sk)}: frontmatter name {fm_name!r} != directory name {sub.name!r}")
                    if not has_desc:
                        err(f"{rel(sk)}: frontmatter is missing a description")
            if not found:
                err(f"{mlabel}: skills directory {comp!r} contains no <name>/SKILL.md")
        else:
            if not any(p.suffix == ".md" for p in comp_dir.iterdir()):
                err(f"{mlabel}: commands directory {comp!r} contains no .md file")

    hooks = manifest.get("hooks")
    if isinstance(hooks, str):
        hooks_path = (src_dir / hooks).resolve()
        if hooks_path == src_root or not inside(src_root, hooks_path) or not hooks_path.is_file():
            err(f"{mlabel}: hooks path {hooks!r} not found inside the plugin root")

    return manifest


def main() -> int:
    catalog = load_json(ROOT / "marketplace.json")
    if not isinstance(catalog, dict):
        print_report(0)
        return 1

    name = catalog.get("name")
    if not isinstance(name, str) or not name.strip():
        err("marketplace.json: missing market name")

    plugins = catalog.get("plugins")
    if not isinstance(plugins, list):
        err("marketplace.json: plugins must be an array")
        plugins = []
    if not plugins:
        warn("marketplace.json: plugins list is empty")

    seen: set[str] = set()
    for i, entry in enumerate(plugins):
        label = f"plugins[{i}]"
        if not isinstance(entry, dict):
            err(f"{label}: entry must be an object")
            continue

        pname = entry.get("name")
        if not isinstance(pname, str) or not NAME_RE.match(pname):
            err(f"{label}: invalid or missing name {pname!r}")
            continue
        label = pname
        if pname in seen:
            err(f"{pname}: duplicate entry")
            continue
        seen.add(pname)

        desc = entry.get("description")
        if not isinstance(desc, str) or not desc:
            warn(f"{pname}: entry has no description")

        src = entry.get("source")
        if isinstance(src, str):
            src_dir = (ROOT / src).resolve()
            if not inside(ROOT, src_dir):
                err(f"{pname}: source {src!r} escapes the marketplace root")
                continue
            if not src_dir.is_dir():
                err(f"{pname}: source directory not found: {src!r}")
                continue
            manifest = validate_local_plugin(pname, src_dir)
            version = entry.get("version")
            if manifest is not None:
                mversion = manifest.get("version")
                if not isinstance(version, str) or not version:
                    err(f"{pname}: entry is missing version (manifest has {mversion!r})")
                elif version != mversion:
                    err(f"{pname}: entry version {version!r} != manifest version {mversion!r}")
                mdesc = manifest.get("description")
                if isinstance(mdesc, str) and isinstance(desc, str) and desc != mdesc:
                    warn(f"{pname}: entry description differs from manifest description")
            elif not isinstance(version, str) or not version:
                err(f"{pname}: entry is missing version")
        elif isinstance(src, dict):
            kind = src.get("source") or src.get("kind")
            if kind not in SUPPORTED_KINDS:
                err(f"{pname}: unsupported source kind {kind!r} (expected one of {sorted(SUPPORTED_KINDS)})")
            elif kind == "github":
                repo = src.get("repo")
                if not isinstance(repo, str) or not OWNER_REPO_RE.match(repo):
                    err(f'{pname}: github source needs a repo field like "owner/repo"')
                if not isinstance(entry.get("version"), str) or not entry.get("version"):
                    err(f"{pname}: remote plugin entry must declare a version")
                if not isinstance(desc, str) or not desc:
                    err(f"{pname}: remote plugin entry must declare a description")
            elif kind == "git" and not isinstance(src.get("url"), str):
                err(f"{pname}: git source needs a url field")
            elif kind == "git-subdir" and not (
                isinstance(src.get("repo"), str) and isinstance(src.get("dir"), str)
            ):
                err(f"{pname}: git-subdir source needs repo and dir fields")
            elif kind == "url" and not isinstance(src.get("url"), str):
                err(f"{pname}: url source needs a url field")
        else:
            err(f"{pname}: missing source")

    print_report(len(seen))
    return 1 if errors else 0


def print_report(plugin_count: int) -> None:
    for w in warnings:
        print(f"warning: {w}")
    for e in errors:
        print(f"error: {e}")
    if errors:
        print(f"\nFAILED: {len(errors)} error(s), {len(warnings)} warning(s)")
    else:
        print(f"\nOK: marketplace valid ({plugin_count} plugin(s), {len(warnings)} warning(s))")


if __name__ == "__main__":
    sys.exit(main())
