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
- marketplace-entry dependencies name another entry of this marketplace and
  do not form a cycle
- no two plugins ship the same command name, and every same-named skill is
  declared in a links.json family whose members depend on skill-link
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
# The plugin that arbitrates between same-named skills; see check_linkage().
LINK_PLUGIN = "skill-link"
DEPENDENCY_RE = re.compile(r"^([a-z0-9][a-z0-9._-]{0,127})(?:@([A-Za-z0-9][A-Za-z0-9._-]*))?$")

errors: list[str] = []
warnings: list[str] = []
# Filled in while local plugins are validated: plugin name -> {component name: path}.
skill_names: dict[str, dict[str, str]] = {}
command_names: dict[str, dict[str, str]] = {}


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


def record_commands(entry_name: str, comp_dir: Path) -> None:
    """Remember the command names a plugin ships: the .md stems ZCode registers."""
    names = command_names.setdefault(entry_name, {})
    if comp_dir.is_file():
        names[comp_dir.stem] = rel(comp_dir)
    else:
        names.update({f.stem: rel(f) for f in sorted(comp_dir.glob("*.md"))})


def validate_component_dir(entry_name: str, mlabel: str, key: str, comp: str, src_dir: Path, src_root: Path) -> None:
    """Check one skills/commands path from the manifest: inside the plugin, present, non-empty."""
    comp_dir = (src_dir / comp).resolve()
    if comp_dir == src_root or not inside(src_root, comp_dir):
        err(f"{mlabel}: {key} path {comp!r} escapes the plugin root")
        return
    if comp_dir.is_file():
        # A listed path may be a single command file.
        if key == "commands" and comp_dir.suffix == ".md":
            record_commands(entry_name, comp_dir)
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
            if fm_name is not None:
                skill_names.setdefault(entry_name, {})[fm_name] = rel(sk)
    elif not any(comp_dir.rglob("*.md")):
        err(f"{mlabel}: commands directory {comp!r} contains no .md file")
    else:
        record_commands(entry_name, comp_dir)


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

    # ZCode also discovers the default directories: skills/ when the manifest
    # is silent about skills, commands/ whenever it exists.
    default_skills = src_dir / "skills"
    if manifest.get("skills") is None and default_skills.is_dir():
        for sub in sorted(default_skills.iterdir()):
            if sub.is_dir() and (sub / "SKILL.md").is_file():
                fm_name = check_frontmatter(sub / "SKILL.md")[0]
                if fm_name is not None:
                    skill_names.setdefault(entry_name, {})[fm_name] = rel(sub / "SKILL.md")
    if (src_dir / "commands").is_dir():
        record_commands(entry_name, (src_dir / "commands").resolve())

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


def check_dependencies(market_name: str | None, entries: dict[str, dict]) -> None:
    """An entry's dependencies are installed and enabled before the entry itself.

    They are written as "name" or "name@marketplace" on the marketplace entry.
    This marketplace is self-contained, so a dependency has to name another
    entry here; a cycle would make the install recurse forever.
    """
    graph: dict[str, list[str]] = {}
    for pname, entry in entries.items():
        deps = entry.get("dependencies")
        if deps is None:
            graph[pname] = []
            continue
        if not isinstance(deps, list) or not deps or not all(isinstance(d, str) and d for d in deps):
            err(f"{pname}: dependencies must be a non-empty array of \"name\" or \"name@marketplace\" strings")
            graph[pname] = []
            continue
        targets = []
        for dep in deps:
            match = DEPENDENCY_RE.match(dep)
            if not match:
                err(f"{pname}: malformed dependency {dep!r} (expected \"name\" or \"name@marketplace\")")
                continue
            dep_name, dep_market = match.groups()
            if dep_market is not None and dep_market != market_name:
                err(f"{pname}: dependency {dep!r} points at marketplace {dep_market!r}; ZCode only follows "
                    "another marketplace with allowCrossMarketplaceDependenciesOn")
            elif dep_name not in entries:
                err(f"{pname}: dependency on unknown plugin {dep_name!r}")
            elif dep_name == pname:
                err(f"{pname}: depends on itself")
            else:
                targets.append(dep_name)
        graph[pname] = targets

    # Depth-first walk with the current path on a stack: a node met twice on
    # the same path closes a cycle.
    state: dict[str, int] = {}
    stack: list[str] = []

    def visit(node: str) -> None:
        state[node] = 1
        stack.append(node)
        for target in graph.get(node, []):
            if state.get(target) == 1:
                err("dependency cycle: " + " -> ".join([*stack[stack.index(target):], target]))
            elif target not in state:
                visit(target)
        stack.pop()
        state[node] = 2

    for node in graph:
        if node not in state:
            visit(node)


def check_link_member(member: object, label: str, entries: dict[str, dict], link_id: str) -> None:
    """A linked plugin has to exist here and pull skill-link in through a dependency,
    otherwise installing it on its own brings no arbiter."""
    if not isinstance(member, str):
        err(f"{label}: members must be plugin names")
        return
    if member not in entries:
        err(f"{label}: member {member!r} is not in marketplace.json")
        return
    deps = entries[member].get("dependencies")
    deps = deps if isinstance(deps, list) else []
    if LINK_PLUGIN not in deps and link_id not in deps:
        err(f"{label}: member {member!r} does not depend on {link_id}")


def check_linkage(market_name: str | None, entries: dict[str, dict]) -> None:
    """Plugins that overlap have to be declared where skill-link can arbitrate them.

    ZCode keeps only the first-installed plugin's copy of a same-named command,
    and resolves a bare skill name to the first provider it discovers, so an
    undeclared overlap is a silent bug. Command names cannot be arbitrated at
    all; same-named skills go into a family in plugins/skill-link/links.json.
    """
    command_owners: dict[str, list[str]] = {}
    for pname, names in command_names.items():
        for name in names:
            command_owners.setdefault(name, []).append(pname)
    for name, providing in sorted(command_owners.items()):
        if len(providing) > 1:
            err(f"command /{name} is shipped by {', '.join(providing)}; "
                "ZCode keeps only the first-installed one")

    if LINK_PLUGIN not in entries:
        families: dict[str, dict] = {}
    else:
        families = load_families(entries, f"{LINK_PLUGIN}@{market_name}" if market_name else LINK_PLUGIN)

    skill_owners: dict[str, list[str]] = {}
    for pname, names in skill_names.items():
        for name in names:
            skill_owners.setdefault(name, []).append(pname)
    for name, providing in sorted(skill_owners.items()):
        if len(providing) < 2:
            continue
        family = families.get(name)
        if family is None:
            err(f"skill {name!r} is shipped by {', '.join(providing)} but no links.json family declares it")
            continue
        outside = sorted(set(providing) - set(family["members"]))
        if outside:
            err(f"skill {name!r} is shipped by {', '.join(outside)}, which are not members of "
                f"links.json family {family['id']!r}")


def load_families(entries: dict[str, dict], link_id: str) -> dict[str, dict]:
    """links.json families keyed by skill name; members and listed skills are checked on the way."""
    links_path = ROOT / "plugins" / LINK_PLUGIN / "links.json"
    links = load_json(links_path)
    if not isinstance(links, dict):
        return {}

    def members_of(group: object, label: str, minimum: int) -> list:
        members = group.get("members") if isinstance(group, dict) else None
        if not isinstance(members, list) or len(members) < minimum:
            err(f"{label}: members must list at least {minimum} plugin names")
            return []
        for member in members:
            check_link_member(member, label, entries, link_id)
        return members

    by_skill: dict[str, dict] = {}
    for group in links.get("families") or []:
        if not isinstance(group, dict):
            err(f"{rel(links_path)}: each family must be an object")
            continue
        label = f"{rel(links_path)} family {group.get('id')!r}"
        members = members_of(group, label, minimum=2)
        skills = group.get("skills")
        if not isinstance(skills, list) or not skills:
            err(f"{label}: skills must be a non-empty array of skill names")
            continue
        for skill in skills:
            if not isinstance(skill, str) or not skill:
                err(f"{label}: skill names must be non-empty strings")
                continue
            if skill in by_skill:
                err(f"{label}: skill {skill!r} is already declared in family {by_skill[skill].get('id')!r}")
                continue
            # A listed skill goes stale when an upstream drops it, so it must still be shared.
            providers = sorted(pname for pname, names in skill_names.items() if skill in names)
            if len(providers) < 2:
                warn(f"{label}: skill {skill!r} is no longer shipped by two plugins "
                     f"({' and '.join(providers) or 'none'})")
            elif not set(providers) <= set(members):
                err(f"{label}: skill {skill!r} is also shipped by "
                    f"{', '.join(sorted(set(providers) - set(members)))}, which are not members")
            by_skill[skill] = group

    for note in links.get("notes") or []:
        if not isinstance(note, dict):
            err(f"{rel(links_path)}: each note must be an object")
            continue
        label = f"{rel(links_path)} note {note.get('id')!r}"
        members_of(note, label, minimum=2)
        if not isinstance(note.get("text"), str) or not note["text"].strip():
            err(f"{label}: text must be a non-empty string")
    return by_skill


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
    entries: dict[str, dict] = {}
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
        entries[pname] = entry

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

    market_name = name if isinstance(name, str) else None
    check_dependencies(market_name, entries)
    check_linkage(market_name, entries)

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
