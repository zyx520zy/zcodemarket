#!/usr/bin/env python3
"""Import and filter community ZCode plugins found on GitHub.

The pipeline behind this marketplace's curation, kept reproducible:

- ``search``  run the GitHub repository search queries from sources.json,
              print every hit with stars/description and whether the repo
              carries an importable plugin manifest
- ``verify``  re-check that every selected repo (and every external entry
              already in marketplace.json) still has a valid manifest
- ``add``     fetch one repo's manifest + metadata and print a ready-to-paste
              marketplace.json entry for review — nothing is written
              automatically; a human pastes it into marketplace.json
- ``vendor``  copy one reviewed repo into plugins/<name> so installs never
              touch upstream: tracked files only, git modes and symlinks
              preserved in the index, line endings re-materialised through the
              repo's .gitattributes, upstream commit recorded in sources.json.
              Stages the copy; the marketplace.json entry is still written by
              hand (it needs bilingual copy).

Network access is required for search/verify/add/vendor. Only the Python
standard library is used, so this runs the same locally and in CI.

Usage:
  python3 scripts/import_plugins.py search [--limit N]
  python3 scripts/import_plugins.py verify [--repo OWNER/REPO ...]
  python3 scripts/import_plugins.py add OWNER/REPO [--category developer-tools]
  python3 scripts/import_plugins.py vendor OWNER/REPO [--ref BRANCH|TAG|SHA] [--force]
  python3 scripts/import_plugins.py normalize
"""
from __future__ import annotations

import argparse
import datetime
import json
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / "scripts" / "sources.json"
MARKET = ROOT / "marketplace.json"
API = "https://api.github.com"
RAW = "https://raw.githubusercontent.com"
UA = "zcodemarket-import/1.0"
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")


def load(path: Path):
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def http_json(url: str) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(request, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_text(url: str) -> str | None:
    request = urllib.request.Request(url, headers={"User-Agent": UA})
    try:
        with urllib.request.urlopen(request, timeout=20) as resp:
            return resp.read().decode("utf-8")
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError):
        return None


def fetch_manifest(repo: str, manifest_paths: list[str]) -> tuple[str, str] | None:
    """Return (path, content) of the first manifest found on main/master."""
    for path in manifest_paths:
        for branch in ("main", "master"):
            text = http_text(f"{RAW}/{repo}/{branch}/{path}")
            if text is not None:
                try:
                    json.loads(text)
                except json.JSONDecodeError:
                    continue
                return path, text
    return None


def classify(manifest_path: str) -> str:
    if manifest_path == "marketplace.json":
        return "marketplace-repo"
    if manifest_path == ".claude-plugin/plugin.json":
        return "plugin (claude-compatible)"
    return "plugin"


def repo_meta(repo: str) -> dict:
    try:
        return http_json(f"{API}/repos/{repo}")
    except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError):
        return {}


def cmd_search(args: argparse.Namespace) -> int:
    cfg = load(SOURCES)
    seen: dict[str, dict] = {}
    for query in cfg["searchQueries"]:
        url = f"{API}/search/repositories?q={urllib.parse.quote(query)}&per_page={args.limit}&sort=stars"
        try:
            data = http_json(url)
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError) as exc:
            print(f"warning: search failed for {query!r}: {exc}", file=sys.stderr)
            continue
        for item in data.get("items", []):
            seen.setdefault(item["full_name"], item)
    print(f"search: {len(seen)} unique repositories\n")
    hits = []
    for repo, item in sorted(seen.items(), key=lambda kv: -kv[1].get("stargazers_count", 0)):
        manifest = fetch_manifest(repo, cfg["manifestPaths"])
        kind = classify(manifest[0]) if manifest else "no manifest"
        if manifest:
            hits.append((repo, kind, item))
        stars = item.get("stargazers_count", 0)
        desc = (item.get("description") or "").replace("\n", " ")[:100]
        mark = "*" if manifest else " "
        print(f"{mark} {repo:<55} {stars:>5}  {kind:<24} {desc}")
    print("\n* = importable manifest found (candidates for `add`; everything else is noise)")
    print("update scripts/sources.json (selected/rejected) after reviewing.")
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    cfg = load(SOURCES)
    repos = list(args.repo) if args.repo else list(cfg["selected"])
    if not args.repo:
        market = load(MARKET)
        for entry in market.get("plugins", []):
            src = entry.get("source")
            if isinstance(src, dict) and src.get("source") == "github":
                repos.append(src["repo"])
        repos = list(dict.fromkeys(repos))
    failures = 0
    print(f"verifying {len(repos)} external repositories...\n")
    for repo in repos:
        manifest = fetch_manifest(repo, cfg["manifestPaths"])
        if manifest is None:
            print(f"FAIL {repo}: no importable manifest found")
            failures += 1
            continue
        data = json.loads(manifest[1])
        name = data.get("name", "?")
        version = data.get("version", "?")
        print(f"OK   {repo}: {name} v{version} ({manifest[0]})")
    print(f"\n{'all good' if failures == 0 else f'{failures} FAILED'}")
    return 1 if failures else 0


def cmd_add(args: argparse.Namespace) -> int:
    cfg = load(SOURCES)
    manifest = fetch_manifest(args.repo, cfg["manifestPaths"])
    if manifest is None:
        print(f"error: {args.repo} has no importable manifest", file=sys.stderr)
        return 1
    data = json.loads(manifest[1])
    meta = repo_meta(args.repo)
    category = args.category or cfg["selected"].get(args.repo, {}).get("category") or "developer-tools"

    name = data.get("name")
    if not name or not NAME_RE.match(name):
        print(f"error: manifest name {name!r} is missing or invalid", file=sys.stderr)
        return 1
    version = data.get("version")
    if not version:
        print("error: manifest has no version", file=sys.stderr)
        return 1

    entry = {
        "name": name,
        "source": {"source": "github", "repo": args.repo},
        "version": version,
        "description": data.get("description") or (meta.get("description") or ""),
        "author": {"name": meta.get("owner", {}).get("login", args.repo.split("/")[0])},
        "category": category,
    }
    owner_url = meta.get("owner", {}).get("html_url")
    if owner_url:
        entry["author"]["url"] = owner_url
    homepage = meta.get("homepage") or meta.get("html_url")
    print(json.dumps(entry, ensure_ascii=False, indent=2))
    print(f"\n# review, then paste into marketplace.json 'plugins' "
          f"(homepage: {homepage}, manifest: {manifest[0]})")
    return 0


def git(cwd: Path, *args: str, stdin: bytes | None = None, text: bool = True) -> bytes | str:
    request = subprocess.run(["git", *args], cwd=cwd, capture_output=True, input=stdin)
    if request.returncode != 0:
        raise RuntimeError(f"git {' '.join(args[:2])} failed: {request.stderr.decode('utf-8', 'replace').strip()}")
    return request.stdout.decode("utf-8", "replace") if text else request.stdout


def index_entries(repo: Path) -> dict[str, tuple[str, str]]:
    """Map path -> (mode, blob sha) for every staged file, unquoted and NUL-safe."""
    entries = {}
    for record in git(repo, "ls-files", "-s", "-z").split("\0"):
        if not record:
            continue
        meta, path = record.split("\t", 1)
        mode, sha, _stage = meta.split()
        entries[path] = (mode, sha)
    return entries


def read_blobs(repo: Path, shas: list[str]) -> Iterator[tuple[str, bytes]]:
    """Yield (sha, bytes) per blob, in order, through a single cat-file process."""
    raw = git(repo, "cat-file", "--batch", text=False,
              stdin="".join(f"{sha}\n" for sha in shas).encode())
    pos = 0
    for sha in shas:
        end = raw.index(b"\n", pos)
        size = int(raw[pos:end].split()[-1])
        start = end + 1
        yield sha, raw[start:start + size]
        pos = start + size + 1


def write_blobs(repo: Path, entries: dict[str, tuple[str, str]]) -> None:
    """Overwrite tracked paths with their staged blobs, byte for byte.

    The repo stores LF, but a Windows checkout with core.autocrlf=true rewrites
    text files to CRLF, and `git checkout-index -f` skips any file that merely
    normalises back to its blob. Reading the blob directly is the only reliable
    way to hand bash hooks and shell scripts LF line endings, which matters
    because this working tree doubles as a directory marketplace.
    """
    for rel, (_mode, data) in zip(entries, read_blobs(repo, [sha for _m, sha in entries.values()])):
        target = repo / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)


def stage_exact(rel_dest: str, upstream: dict[str, tuple[str, str]], links: dict[str, bytes]) -> None:
    """Stage plugins/<name> so the index mirrors the upstream tree."""
    # -f: upstream may track files its own .gitignore matches; only tracked
    # files were written, so nothing untracked can slip in.
    git(ROOT, "add", "-f", "--", rel_dest)
    exec_paths = [f"{rel_dest}/{rel}" for rel, (mode, _) in upstream.items() if mode == "100755"]
    # core.filemode is off on Windows, so add records 644; restore upstream's bits.
    for start in range(0, len(exec_paths), 100):
        git(ROOT, "update-index", "--chmod=+x", "--", *exec_paths[start:start + 100])
    for rel, target in links.items():
        blob = git(ROOT, "hash-object", "-w", "--stdin", stdin=target).strip()
        git(ROOT, "update-index", "--add", "--cacheinfo", f"120000,{blob},{rel_dest}/{rel}")


def cmd_vendor(args: argparse.Namespace) -> int:
    cfg = load(SOURCES)
    workdir = Path(tempfile.mkdtemp(prefix="zcodemarket-vendor-"))
    clone = workdir / "repo"
    try:
        url = f"https://github.com/{args.repo}.git"
        # init+fetch (instead of clone) so --ref can pin the exact commit that
        # was reviewed; GitHub serves reachable commit shas to shallow fetches.
        git(workdir, "init", "--quiet", str(clone))
        git(clone, "fetch", "--quiet", "--depth", "1", url, args.ref or "HEAD")
        git(clone, "checkout", "--quiet", "--detach", "FETCH_HEAD")
        commit = git(clone, "rev-parse", "HEAD").strip()

        manifest = None
        for path in cfg["manifestPaths"]:
            if path.endswith("marketplace.json"):
                continue  # a marketplace repo is listed, never vendored as one plugin
            if (clone / path).is_file():
                manifest = (path, load(clone / path))
                break
        if manifest is None:
            print(f"error: {args.repo} has no importable plugin manifest", file=sys.stderr)
            return 1
        manifest_path, data = manifest
        name = data.get("name")
        if not name or not NAME_RE.match(name):
            print(f"error: manifest name {name!r} is missing or invalid", file=sys.stderr)
            return 1

        upstream = index_entries(clone)
        submodules = sorted(p for p, (mode, _) in upstream.items() if mode == "160000")
        if submodules:
            print(f"error: {args.repo} contains git submodules, which cannot be vendored: {submodules}", file=sys.stderr)
            return 1

        dest = ROOT / "plugins" / name
        rel_dest = f"plugins/{name}"
        if dest.exists():
            if not args.force:
                print(f"error: {rel_dest} already exists (pass --force to re-vendor)", file=sys.stderr)
                return 1
            shutil.rmtree(dest)

        # Blob bytes, never the clone's checkout: a Windows checkout hands back
        # CRLF copies of files the repo stores as LF, bash hooks included.
        # A symlink becomes the plain file such a checkout holds: its target.
        rels, links, total = list(upstream), {}, 0
        for rel, (_sha, content) in zip(rels, read_blobs(clone, [upstream[r][1] for r in rels])):
            target = dest / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
            if upstream[rel][0] == "120000":
                links[rel] = content
            total += len(content)

        stage_exact(rel_dest, upstream, links)
        staged = {p: e for p, e in index_entries(ROOT).items() if p.startswith(f"{rel_dest}/")}
        write_blobs(ROOT, staged)
        # LF rewrites change file sizes, which git reports as modified until the
        # entry is re-added; a second pass refreshes the cached stat.
        stage_exact(rel_dest, upstream, links)

        prefix = f"{rel_dest}/"
        vendored = {p[len(prefix):]: v for p, v in index_entries(ROOT).items() if p.startswith(prefix)}
        # A different blob is line-ending normalisation (this repo stores LF);
        # a missing path or mode means the copy is incomplete and must not ship.
        missing = sorted(p for p in upstream if p not in vendored or vendored[p][0] != upstream[p][0])
        extra = sorted(p for p in vendored if p not in upstream)
        renormalised = sorted(p for p in upstream if p in vendored and vendored[p][1] != upstream[p][1])
        broken = missing + extra

        print(f"vendored {args.repo}@{commit[:12]} -> {rel_dest}")
        print(f"  name={name} version={data.get('version')} manifest={manifest_path}")
        modes = [mode for mode, _sha in upstream.values()]
        print(f"  files={len(upstream)} size={total / 1e6:.1f}MB exec={modes.count('100755')} "
              f"symlinks={modes.count('120000')}")
        if total > 10e6:
            print(f"  warning: {total / 1e6:.1f}MB is heavy for a vendored plugin; consider asking upstream to slim down")
        if renormalised:
            print(f"  note: {len(renormalised)} file(s) re-normalised to LF, e.g. {renormalised[:3]}")
        if broken:
            print(f"error: staged copy is incomplete; missing={missing[:5]} extra={extra[:5]}", file=sys.stderr)
            return 1
        print("  staged copy matches the upstream tree")

        selected = cfg.setdefault("selected", {}).setdefault(args.repo, {})
        selected.setdefault("category", args.category or "developer-tools")
        selected["pluginName"] = name
        selected["manifestPath"] = manifest_path
        selected["upstreamCommit"] = commit
        selected["vendoredAt"] = datetime.date.today().isoformat()
        SOURCES.write_text(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("  recorded upstreamCommit in scripts/sources.json")
        print("  staged, not committed; next: write the marketplace.json entry,")
        print("  then run scripts/validate.py and scripts/build_site.py")
        return 0
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def cmd_normalize(args: argparse.Namespace) -> int:
    """Rewrite tracked, unmodified plugin files from the index (LF bytes)."""
    # Second column of XY is the work-tree state: anything but a clean work
    # tree, or an untracked path, belongs to the user and is left alone.
    dirty = {record[3:] for record in git(ROOT, "status", "--porcelain", "-z", "--", "plugins").split("\0")
             if record and (record[:2] == "??" or record[1] != " ")}
    clean = {path: entry for path, entry in index_entries(ROOT).items()
             if path.startswith("plugins/") and path not in dirty}
    write_blobs(ROOT, clean)
    # Rewritten files have new sizes, which git reports as modified until the
    # entries are re-added; a plain refresh trusts the stale size and skips them.
    git(ROOT, "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul",
        stdin="".join(f"{path}\0" for path in clean).encode())
    executable = [path for path, (mode, _sha) in clean.items() if mode == "100755"]
    for start in range(0, len(executable), 100):
        git(ROOT, "update-index", "--chmod=+x", "--", *executable[start:start + 100])
    for path, (mode, sha) in clean.items():
        if mode == "120000":
            git(ROOT, "update-index", "--add", "--cacheinfo", f"120000,{sha},{path}")
    print(f"rewrote {len(clean)} tracked file(s) from the index; "
          f"{len(dirty)} locally modified or untracked path(s) left alone")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_search = sub.add_parser("search", help="search GitHub for candidate plugin repos")
    p_search.add_argument("--limit", type=int, default=50, help="max results per query")

    p_verify = sub.add_parser("verify", help="verify manifests of selected/external repos")
    p_verify.add_argument("--repo", nargs="*", help="specific repos; default: sources.json selected + marketplace externals")

    p_add = sub.add_parser("add", help="print a ready-to-paste marketplace entry for one repo")
    p_add.add_argument("repo", help="owner/repo")
    p_add.add_argument("--category", default=None, help="marketplace category (default: sources.json override or developer-tools)")

    p_vendor = sub.add_parser("vendor", help="copy a reviewed repo into plugins/<name> (staged, not committed)")
    p_vendor.add_argument("repo", help="owner/repo")
    p_vendor.add_argument("--ref", default=None, help="branch, tag or commit to vendor (default: upstream HEAD)")
    p_vendor.add_argument("--category", default=None, help="recorded in sources.json when the repo is new there")
    p_vendor.add_argument("--force", action="store_true", help="replace an existing plugins/<name> copy")

    sub.add_parser("normalize", help="rewrite tracked plugin files from the index so a Windows "
                                     "checkout used as a directory marketplace keeps LF line endings")

    args = parser.parse_args()
    if args.command == "search":
        return cmd_search(args)
    if args.command == "verify":
        return cmd_verify(args)
    if args.command == "vendor":
        return cmd_vendor(args)
    if args.command == "normalize":
        return cmd_normalize(args)
    return cmd_add(args)


if __name__ == "__main__":
    sys.exit(main())
