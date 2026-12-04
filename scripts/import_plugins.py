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

Network access is required for search/verify/add. Only the Python standard
library is used, so this runs the same locally and in CI.

Usage:
  python3 scripts/import_plugins.py search [--limit N]
  python3 scripts/import_plugins.py verify [--repo OWNER/REPO ...]
  python3 scripts/import_plugins.py add OWNER/REPO [--category developer-tools]
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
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
        url = f"{API}/search/repositories?q={urllib.parse.quote(query)}&per_page=50&sort=stars"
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

    args = parser.parse_args()
    if args.command == "search":
        return cmd_search(args)
    if args.command == "verify":
        return cmd_verify(args)
    return cmd_add(args)


if __name__ == "__main__":
    sys.exit(main())
