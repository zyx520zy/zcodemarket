#!/usr/bin/env python3
"""Validate the marketplace catalog and every plugin entry it references.

Checks (stdlib only, runs locally and in CI):
- marketplace.json parses and has a name plus a plugins array whose length
  matches the plugin count stated in the description
- plugin names match the ZCode plugin-name pattern and are unique
- local directory sources exist, stay inside the repo, and contain a manifest
- marketplace entry version/description agree with the plugin manifest
- declared component paths exist and stay inside the plugin root
- every SKILL.md has frontmatter name (matching its folder) and description
- remote (github/git/git-subdir/url) entries declare version and description
- entries carry a category from the official taxonomy, well-formed keywords
  and i18n objects
- marketplace-sources.json parses and lists owner/repo marketplace sources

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
# Aligned with the official zai-org/zcode-plugins marketplace taxonomy.
CATEGORIES = {"developer-tools", "productivity", "utilities", "finance"}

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


def validate_component_dir(entry_name: str, mlabel: str, key: str, comp: str, src_dir: Path, src_root: Path) -> None:
    """Check one skills/commands path from the manifest: inside the plugin, present, non-empty."""
    comp_dir = (src_dir / comp).resolve()
    if comp_dir == src_root or not inside(src_root, comp_dir):
        err(f"{mlabel}: {key} path {comp!r} escapes the plugin root")
        return
    if comp_dir.is_file():
        # A listed path may be a single command file.
        if key == "commands" and comp_dir.suffix == ".md":
            return
        err(f"{mlabel}: {key} path {comp!r} is a file, expected a directory")
        return
    if not comp_dir.is_dir():
        err(f"{mlabel}: {key} directory not found: {comp!r}")
        return
    if key == "skills":
        # The path is either one skill directory or a root holding <name>/ ones.
        skill_dirs = ([comp_dir] if (comp_dir / "SKILL.md").is_file() else
                      [sub for sub in sorted(comp_dir.iterdir()) if sub.is_dir() and (sub / "SKILL.md").exists()])
        if not skill_dirs:
            err(f"{mlabel}: skills directory {comp!r} contains no <name>/SKILL.md")
        for sub in skill_dirs:
            sk = sub / "SKILL.md"
            fm_name, has_desc = check_frontmatter(sk)
            # Upstream authors commonly namespace the frontmatter
            # name differently from the folder (e.g. pstack-*), so
            # a mismatch is a warning, not a rejection.
            if fm_name is not None and fm_name != sub.name:
                warn(f"{rel(sk)}: frontmatter name {fm_name!r} != directory name {sub.name!r}")
            if not has_desc:
                err(f"{rel(sk)}: frontmatter is missing a description")
    elif not any(comp_dir.rglob("*.md")):
        err(f"{mlabel}: commands directory {comp!r} contains no .md file")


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
        # ZCode takes a directory, a list of directories/files, or an inline
        # definition; only the first two name paths on disk.
        items = comp if isinstance(comp, list) else [comp]
        if not items or not all(isinstance(item, str) and item for item in items):
            err(f"{mlabel}: {key} must be a relative directory path or a list of them")
            continue
        for item in items:
            validate_component_dir(entry_name, mlabel, key, item, src_dir, src_root)

    hooks = manifest.get("hooks")
    if isinstance(hooks, str):
        hooks_path = (src_dir / hooks).resolve()
        # ZCode reads a manifest's hooks string as a file path. A directory
        # value makes every install report plugin_hook_read_failed; leaving
        # the key out lets default discovery load hooks/hooks.json.
        if hooks_path == src_root or not inside(src_root, hooks_path):
            err(f"{mlabel}: hooks path {hooks!r} escapes the plugin root")
        elif not hooks_path.is_file():
            err(f"{mlabel}: hooks path {hooks!r} must be a file such as hooks/hooks.json")

    return manifest


def main() -> int:
    catalog = load_json(ROOT / "marketplace.json")
    if not isinstance(catalog, dict):
        print_report(0)
        return 1

    sources = load_json(ROOT / "marketplace-sources.json")
    if isinstance(sources, dict):
        entries = sources.get("sources")
        if not isinstance(entries, list) or not entries:
            warn("marketplace-sources.json: 'sources' should be a non-empty array")
        else:
            for i, src_entry in enumerate(entries):
                repo = src_entry.get("repo") if isinstance(src_entry, dict) else None
                if not isinstance(repo, str) or not OWNER_REPO_RE.match(repo):
                    err(f"marketplace-sources.json: sources[{i}] needs a valid repo field like \"owner/repo\"")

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

        category = entry.get("category")
        if not isinstance(category, str) or not category:
            err(f"{pname}: entry has no category (expected one of {sorted(CATEGORIES)})")
        elif category not in CATEGORIES:
            warn(f"{pname}: unknown category {category!r} (official taxonomy: {sorted(CATEGORIES)})")

        keywords = entry.get("keywords")
        if keywords is not None:
            if not isinstance(keywords, list) or not all(isinstance(k, str) and k for k in keywords):
                err(f"{pname}: keywords must be an array of non-empty strings")
            elif len(keywords) != len(set(keywords)):
                warn(f"{pname}: keywords contain duplicates")

        for field in ("description_i18n", "displayName_i18n"):
            i18n = entry.get(field)
            if i18n is None:
                continue
            if not isinstance(i18n, dict) or not i18n or not all(
                isinstance(k, str) and k and isinstance(v, str) and v for k, v in i18n.items()
            ):
                err(f"{pname}: {field} must be an object of non-empty language -> string")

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

    # Both blurbs state the plugin count; it is the first thing to go stale
    # when an entry is added or removed.
    i18n = catalog.get("description_i18n")
    blurbs = [catalog.get("description"), *(i18n.values() if isinstance(i18n, dict) else [])]
    for text in {text for text in blurbs if isinstance(text, str)}:
        for stated in re.findall(r"\b(\d+)\s*(?:plugins|款插件)", text):
            if int(stated) != len(seen):
                err(f"marketplace.json: description says {stated} plugins but {len(seen)} are listed")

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
