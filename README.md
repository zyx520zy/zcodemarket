<p align="center">
  <img src="site/logo.svg" width="88" alt="zcodemarket logo">
</p>

# zcodemarket

English | [中文](README.zh.md)

[![validate](https://github.com/zyx520zy/zcodemarket/actions/workflows/validate.yml/badge.svg)](https://github.com/zyx520zy/zcodemarket/actions/workflows/validate.yml)
[![plugins](https://img.shields.io/badge/plugins-29-4657e6)](site/index.en.html)
[![license](https://img.shields.io/github/license/zyx520zy/zcodemarket)](LICENSE)

A handy ZCode plugin marketplace: **browse / search / one-click install**. The `marketplace.json` at the repository root is the marketplace manifest — any ZCode client can add this repo directly, no server needed.

👉 **[Browse the plugins online (with live filtering)](https://zyx520zy.github.io/zcodemarket/)** · **[Changelog](CHANGELOG.md)**

## Features

- **Serverless marketplace** — a plain GitHub repo; `marketplace.json` is the manifest, add it and go
- **Browse & filter** — a [generated browse site](https://zyx520zy.github.io/zcodemarket/) with category jumps and a live filter, bilingual (zh/en)
- **Community plugin import pipeline** — `scripts/import_plugins.py` searches GitHub for repos tagged "Z Code", verifies their plugin manifests, and vendors the reviewed ones from pinned upstream commits
- **Real-install smoke test** — `scripts/smoke_test.py` installs every plugin with ZCode's own installer into a throwaway storage and fails unless it comes out enabled with the components it declares
- **Automatic validation** — CI checks the manifest structure, plugin naming, local component paths, SKILL.md frontmatter, and category fields
- **Curated third-party sources** — 7 community marketplace repos you can add as extra marketplace sources

## Published plugins (29)

### Developer tools

| Plugin | Description | Version | Source |
| --- | --- | --- | --- |
| Commit Writer | Generate a conventional commit message from staged changes | 0.1.0 | built-in |
| Plugin Scaffold | Generate a ZCode plugin scaffold ready to submit to this marketplace | 0.1.0 | built-in |
| Demo Plugin | A demo plugin for demonstration | 0.1.0 | built-in |
| GLM Hammer | Engineering harness: 3-critic strong planning + worker-validator-critic loop with hook-enforced review gates | 0.6.0 | [tmdgusya/glm-hammer](https://github.com/tmdgusya/glm-hammer) |
| pstack for ZCode | Full port of poteto's pstack workflow: all 54 skills + an optional summary hook | 0.15.50 | [ChHsiching/pstack-zcode](https://github.com/ChHsiching/pstack-zcode) |
| Embedded Workbench | Embedded C/C++ toolbox: FreeRTOS, Keil MDK, ARMCLANG, HardFault triage, LVGL patterns | 0.9.11 | [AmethystLuna/embedded-workbench](https://github.com/AmethystLuna/embedded-workbench) |
| Speccode | SDD methodology: multi-requirement parallel development, in-repo specs, standardized PR flow | 0.9.1 | [vip-pan/speccode](https://github.com/vip-pan/speccode) |
| UI UX Pro Max | UI/UX design intelligence: searchable local database of styles, palettes, font pairings, charts and stacks | 2.15.0 | [nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill) |
| Superpowers 中文版 | Chinese edition of superpowers: 21 skills for planning, TDD, debugging and Git workflow, plus a session-start hook | 1.9.1 | [jnMetaCode/superpowers-zh](https://github.com/jnMetaCode/superpowers-zh) |
| Aegis | Workflow skill library: first-principles review, planning, TDD, systematic debugging, code review, plus a session-start hook | 2.16.1 | [GanyuanRan/Aegis](https://github.com/GanyuanRan/Aegis) |
| Agent Tools | Git workflow skills: commit messages, daily logs, code review, simplification, self-evaluation, ZenTao tasks | 0.32.0 | [kairyou/agent-tools](https://github.com/kairyou/agent-tools) |
| T Tools | DDD-driven skills for Rust, React, mini-program, Flutter, Chrome Extension and Shopify projects | 1.0.0 | [timzaak/web-dev-skills](https://github.com/timzaak/web-dev-skills) |
| Go Ultimate | Opinionated Go development skill plus six language-agnostic companions | 0.15.0 | [Djarvur/go-ultimate](https://github.com/Djarvur/go-ultimate) |
| Prove It | Verification-first skills: spec to tests to shipped code, each test proven to catch its bug | 2.1.2 | [xtieume/proveit](https://github.com/xtieume/proveit) |
| TUI Design | Polished terminal UIs with production-grade patterns for Bubble Tea, Textual, Ratatui and Ink | 0.2.1 | [pageton/tui-design-skill](https://github.com/pageton/tui-design-skill) |
| ZCode Rewind | Rewind a conversation to any earlier user message via the native revert mask (messages never deleted), optionally restoring tracked workspace files | 0.1.0 | built-in |
| ZCode Plugin Finder | Search GitHub (topic:zcode-plugin) for ZCode plugins and install them with one click from a chat-bar capsule; multi-plugin repos, manifest normalization, LSP-framed MCP bridge, CLI fallback | 0.1.3 | built-in |

### Productivity

| Plugin | Description | Version | Source |
| --- | --- | --- | --- |
| Meow Memory Carry | Carry session memory across windows: /handoff stores, /recall reloads; since 0.2 it runs itself — SessionStart digest, idle auto-archive, and a chat-bar capsule to browse, edit and archive snapshots | 0.2.5 | [Logocceai/meow-memorycarry-zcode](https://github.com/Logocceai/meow-memorycarry-zcode) |
| Auto Continue | Let the agent continue automatically when a conversation ends; duration limits, custom messages, agent exemptions | 1.1.0 | [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue) |
| Auto Resume | Auto-resume turns interrupted by transient errors (busy / rate limit / 5xx); never retries permanent errors blindly | 0.1.1 | [cv-superding/zcode-auto-resume](https://github.com/cv-superding/zcode-auto-resume) |
| Dragon Agents | Research subagents: repo maps, audits, CI triage, code review, claim verification, finance briefs | 1.7.5 | [VirInvictus/dragon-agents](https://github.com/VirInvictus/dragon-agents) |
| Vibe Helper | From a one-sentence product idea to a development-ready package: brief, competitive research, user voice, requirements, tech framework | 0.5.0 | [3091485956-png/Vibe_helper](https://github.com/3091485956-png/Vibe_helper) |
| WorkBuddy Connect | Connect ZCode to your own CodeBuddy / WorkBuddy credits: sign-in, account switching, account pool, daily automations, per-session credit accounting, model catalog, chat-bar badge (incl. QR add-account and cooldown failover) | 0.5.1 | built-in |

### Utilities

| Plugin | Description | Version | Source |
| --- | --- | --- | --- |
| TokenSpeed Toolkit | Desktop enhancement suite: live TPS status bar, prompt polish, usage charts; per-feature switches, reversible | 0.6.24 | [c80361619/zcode-toolkit](https://github.com/c80361619/zcode-toolkit) |
| ZCode Beautify | Wallpaper backgrounds (static / video / Wallpaper Engine scenes rendered live without WE) + Material Design 3 dynamic color | 0.3.4 | [sorrowKnight123/zcode-beautify-for-wallpaper-engine](https://github.com/sorrowKnight123/zcode-beautify-for-wallpaper-engine) |
| Edge Bridge Keepalive | Keep Microsoft Edge running so the ZCode Browser Bridge extension stays connected: login autostart entry plus a turn-end re-check | 0.1.0 | built-in |

### Finance

| Plugin | Description | Version | Source |
| --- | --- | --- | --- |
| Aliyun Balance | Aliyun balance & cash-coupon board: spendable total for one or many accounts, chat-bar badge with verified quick add that survives ZCode restarts, read-only BSS OpenAPI | 0.3.5 | built-in |
| TokenBank | Connect ZCode to TokenBank: pair-login, balance & check-in, token trading, credential deposits, free models (zero-dependency MCP) | 0.1.1 | built-in |
| Fox Widget | Desktop-pet widget (fox / whale) floating over the chat: DeepSeek balance with peak/off-peak pricing, GLM Plan and CommandCode quotas, per-vendor daily usage and per-turn cost bubbles, characters and themes, auto-update; optional real-bill reconciliation via read-only Aliyun BSS | 1.18.1 | built-in |

> Community plugins are vendored into this repo's `plugins/` directory (the "Source" column points at their upstream repo). Every install pulls files from this marketplace repo itself — **no access to upstream GitHub needed** — so installs work even on networks where github.com is unstable. Versions track the upstream manifest and are re-checked by `python3 scripts/import_plugins.py verify`.

## Third-party marketplace sources

These repos are themselves ZCode plugin marketplaces and can be added as extra marketplace sources (full details in [marketplace-sources.json](marketplace-sources.json)):

| Marketplace | Repo | Contents |
| --- | --- | --- |
| suian-zcode-plugins | [ONEGAYI/ZCode-Plugins](https://github.com/ONEGAYI/ZCode-Plugins) | Session auto-naming, session-control MCP |
| agent-board-market | [zheyu-Julie-Liu/zcode-agent-board](https://github.com/zheyu-Julie-Liu/zcode-agent-board) | Cross-conversation multi-agent task board |
| expert-panel-market | [Zhang24y/expert-panel](https://github.com/Zhang24y/expert-panel) | Expert-panel consensus review |
| trellis-zcode-marketplace | [CNHLAIA/ZCode-Trellis-Plugin](https://github.com/CNHLAIA/ZCode-Trellis-Plugin) | Trellis project-level hooks bridge |
| ops120-zcode-plugins | [ops120/ops120-zcode-plugins](https://github.com/ops120/ops120-zcode-plugins) | Agent model routing / multi-model collaboration |
| tps-local-marketplace | [shy3130/zcode-tps-monitor](https://github.com/shy3130/zcode-tps-monitor) | Session tok/s throughput monitor |
| duanluan-zcode-plugins | [duanluan/zcode-plugins](https://github.com/duanluan/zcode-plugins) | open-code-review, zcode-vision, and more |

## Add to ZCode

1. Open **Plugin Marketplace**.
2. Click **Add → Add Plugin Marketplace**.
3. Paste this repository: `zyx520zy/zcodemarket` (or the full URL `https://github.com/zyx520zy/zcodemarket`), click **Add**.
4. Under **Personal**, find the plugins under zcodemarket and click **Install**.
5. Manage enabled state under **Settings → Plugins**.

> Network tip: if adding the marketplace fails with `RPC failed` / `timed out` / `early EOF`, set the environment variable `ZCODE_HTTP_PROXY=http://host:port` and retry (ZCode reads only this variable).

You can also use it locally: `git clone` this repo and paste the cloned directory as the marketplace root. On Windows, run `python3 scripts/import_plugins.py normalize` first: git may check text files out with CRLF line endings, and the bash hooks some plugins ship fail on CRLF.

## Update plugins

1. Gear button on the marketplace page → **Marketplace Sources** → find zcodemarket → **Refresh this marketplace**.
2. Back under **Personal**, open the plugin detail and click **Update** when it appears.

## Plugin import & filtering (maintainers)

The community plugins in this market were imported from GitHub repos tagged "Z Code" via a reproducible pipeline:

```bash
# 1. Search for candidate repos (default queries live in scripts/sources.json, all "Z Code"-tagged)
python3 scripts/import_plugins.py search

# 2. Re-verify the manifests of every selected repo and every external entry in the market
python3 scripts/import_plugins.py verify

# 3. Draft a marketplace.json entry for a new repo (prints only, never writes)
python3 scripts/import_plugins.py add <owner>/<repo> --category developer-tools

# 4. Vendor a reviewed repo into plugins/<name> (exact copy of one commit; staged, not committed)
python3 scripts/import_plugins.py vendor <owner>/<repo> --ref <commit> --category developer-tools
```

Inclusion form: plugins that pass the filter are vendored into this repo's `plugins/` directory (installs and updates come from this marketplace repo, not the upstream network). `vendor` copies the tracked files of the pinned commit byte for byte, keeps upstream's executable bits and symlinks, and records `upstreamCommit` in [scripts/sources.json](scripts/sources.json), so a later `vendor --force` of a newer commit shows exactly what changed. Filtering rule: the repo root must contain `.zcode-plugin/plugin.json` (or the compatible `.claude-plugin/plugin.json`). Repos whose root contains a `marketplace.json` are not imported as plugins — they are listed as third-party marketplace sources instead. Rejected repos and the reasons are recorded in [scripts/sources.json](scripts/sources.json) for review.

Curation bar: a plugin ships only after `smoke_test.py` installs it cleanly and its hooks and scripts have been read. Plugins that need a `python3` on PATH, that patch the desktop client's `app.asar`, or that carry always-on hooks on every tool call are left out unless they earn the intrusion.

## Submitting a plugin

### Option A: keep the plugin in this repo

Directory layout:

```text
plugins/<your-plugin>/
  .zcode-plugin/plugin.json        # manifest; name must match the marketplace entry
  skills/<your-plugin>/SKILL.md    # skill plugin
  # or
  commands/<your-plugin>.md        # command plugin
```

Steps:

1. Fork this repo and add the plugin directory under `plugins/`.
2. Append an entry to the `plugins` array in the root `marketplace.json`: use a relative `source` (`./plugins/<your-plugin>`), keep `version`/`description` identical to the plugin manifest, and set a `category` (official taxonomy: `developer-tools` / `productivity` / `utilities` / `finance`).
3. Open a PR. CI runs `scripts/validate.py` automatically; merge once it passes.

Want the entry written for you? Install this market's **Plugin Scaffold** plugin and run `/new-plugin <name> <description>` in ZCode — it scaffolds the plugin and registers the entry.

### Option B: keep the plugin in your own GitHub repo

The entry's `source` can point at an external repository:

```json
{
  "name": "your-plugin",
  "source": { "source": "github", "repo": "owner/your-plugin-repo" },
  "version": "0.1.0",
  "description": "Plugin description",
  "category": "developer-tools"
}
```

Requirements:

- The target repo root contains `.zcode-plugin/plugin.json` (`.claude-plugin/plugin.json` also works).
- The entry must declare `version` and `description` (remote manifests cannot be synced into the listing automatically).
- Submit the entry via PR; merge once CI passes.

## Local validation & build

```bash
python3 scripts/validate.py     # validate manifest & plugins (shared by local and CI)
python3 scripts/build_site.py   # regenerate the site/ browse pages (run after editing marketplace.json)

# Install every plugin with ZCode's own installer into a throwaway storage
ZCODE_EXE=/path/to/ZCode.exe python3 scripts/smoke_test.py
ZCODE_EXE=/path/to/ZCode.exe python3 scripts/smoke_test.py --execute aegis   # also run reviewed hooks/MCP servers
```

`smoke_test.py` needs the CLI bundled with the ZCode desktop client: point `ZCODE_EXE` at the executable, or `ZCODE_CJS` at its `resources/glm/zcode.cjs` to run it with `node`. It never touches `~/.zcode` and, without `--execute`, never runs plugin code.

## Directory structure

```text
zcodemarket/
  marketplace.json                 # marketplace manifest, the entry point for ZCode
  CHANGELOG.md                     # plugin release / update log
  marketplace-sources.json         # recommended third-party marketplace sources
  plugins/                         # published plugins (built-in + vendored community plugins; installs need no upstream network)
  scripts/
    validate.py                    # manifest validation (local and CI)
    import_plugins.py              # community plugin search / verify / vendor pipeline
    smoke_test.py                  # real-install smoke test through the ZCode CLI
    sources.json                   # pipeline data: queries, selections (pinned commits), rejections with reasons
    build_site.py                  # browse-site generator
  site/                            # generated browse site (GitHub Pages)
  .github/workflows/
    validate.yml                   # PR/push validation
    pages.yml                      # browse-site deployment
```

## License

MIT
