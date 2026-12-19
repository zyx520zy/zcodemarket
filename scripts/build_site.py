#!/usr/bin/env python3
"""Generate the browsable marketplace site (site/index.*.html) from data.

Modeled on dsh-market's browse page: one page per language, every plugin
card reachable by a crawler, category jump chips, and a client-side substring
filter — no framework, no external assets, works offline from file://.

Inputs (committed, single source of truth):
  marketplace.json           plugins published by this marketplace
  marketplace-sources.json   curated third-party marketplace sources

Usage: python3 scripts/build_site.py
"""
from __future__ import annotations

import html
import json
from collections import OrderedDict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site"
SITE_URL = "https://zyx520zy.github.io/zcodemarket"
REPO_URL = "https://github.com/zyx520zy/zcodemarket"

# Official-taxonomy categories in display order; unknown categories fall
# back to "utilities"-style grouping at the end instead of disappearing.
CATEGORY_LABELS = {
    "developer-tools": {"zh-CN": "开发工具", "en": "Developer tools"},
    "productivity": {"zh-CN": "效率", "en": "Productivity"},
    "utilities": {"zh-CN": "实用工具", "en": "Utilities"},
    "finance": {"zh-CN": "金融", "en": "Finance"},
}

CSS = """
:root{
  --accent:#4657e6;--accent-soft:#e9ecfd;--ink:#12141c;--ink2:#5b6472;--ink3:#9aa3b2;
  --line:#e5e8ef;--bg:#fafbfd;--card:#fff;--chip:#f1f3f8;--badge:#e9ecfd
}
@media (prefers-color-scheme:dark){
  :root{--accent:#8b9aff;--accent-soft:#1d2340;--ink:#e8eaf2;--ink2:#a8b0c0;--ink3:#6b7384;
  --line:#262b3a;--bg:#0f1117;--card:#171b26;--chip:#1e2230;--badge:#1d2340}
}
*{margin:0;box-sizing:border-box}
body{font-family:-apple-system,"SF Pro Text","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  background:var(--bg);color:var(--ink);line-height:1.65}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:64rem;margin:0 auto;padding:0 1.5rem}
header{display:flex;align-items:center;gap:.8rem;padding:1.1rem 0;border-bottom:1px solid var(--line)}
header .logo{display:flex;align-items:center;gap:.55rem;font-weight:800;font-size:1.05rem;color:var(--ink)}
header .logo:hover{text-decoration:none}
header .logo svg{width:26px;height:26px}
header .grow{flex:1}
header a{color:var(--ink2);font-size:.9rem;margin-left:1.1rem}
header a:hover{color:var(--accent);text-decoration:none}
.head{padding:2.2rem 0 1.2rem}
.head h1{font-size:clamp(1.7rem,4vw,2.4rem);font-weight:800;letter-spacing:-.02em}
.head p{color:var(--ink2);margin-top:.7rem;max-width:44rem}
.stats{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:1.1rem}
.stats span{background:var(--chip);border-radius:999px;padding:.22rem .75rem;font-size:.82rem;color:var(--ink2)}
.addbox{margin-top:1.2rem;background:var(--card);border:1px solid var(--line);border-radius:10px;
  padding:.9rem 1rem;font-size:.88rem;color:var(--ink2)}
.addbox code{font-family:ui-monospace,Menlo,Consolas,monospace;background:var(--badge);color:var(--ink);
  border-radius:5px;padding:.1em .4em;font-size:.92em}
.jump{display:flex;flex-wrap:wrap;gap:.4rem;margin:1.4rem 0 0}
.jump button{font:inherit;font-size:.82rem;border:1px solid var(--line);background:var(--card);
  border-radius:999px;padding:.24rem .75rem;color:var(--ink2);cursor:pointer}
.jump button:hover{border-color:var(--accent);color:var(--accent)}
.jump button small{color:var(--ink3);margin-left:.3rem}
.filterrow{display:flex;align-items:center;gap:.8rem;margin-top:1.2rem}
.filter{width:100%;max-width:24rem;font:inherit;font-size:.9rem;padding:.5rem .8rem;
  border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink)}
.filter:focus{outline:2px solid var(--accent-soft);border-color:var(--accent)}
.count{font-size:.85rem;color:var(--ink3)}
.grid{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(19rem,1fr));
  gap:.9rem;margin-top:.9rem}
.grid>li{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem 1.1rem;
  display:flex;flex-direction:column;gap:.45rem}
.grid>li[hidden]{display:none}
.card-top{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap}
.card-top a.name{font-weight:700;font-size:.98rem;color:var(--ink)}
.card-top a.name:hover{color:var(--accent)}
.badge{font-size:.72rem;font-weight:600;background:var(--badge);color:var(--accent);
  border-radius:999px;padding:.1rem .55rem}
.chip{font-size:.72rem;background:var(--chip);color:var(--ink2);border-radius:999px;padding:.1rem .55rem}
.card p{font-size:.84rem;color:var(--ink2)}
.kw{font-size:.75rem;color:var(--ink3)}
.kw code{font-family:ui-monospace,Menlo,Consolas,monospace;background:var(--chip);border-radius:4px;
  padding:.05em .35em;margin-right:.3rem}
.meta{margin-top:auto;display:flex;justify-content:space-between;align-items:center;font-size:.78rem;color:var(--ink3)}
.meta a{color:var(--ink2)}
section.cat{padding:1.8rem 0 .4rem;border-top:1px solid var(--line);margin-top:1.4rem}
section.cat h2{font-size:1.15rem;font-weight:700;scroll-margin-top:1rem}
section.cat h2 small{color:var(--ink3);font-weight:500;font-size:.8rem;margin-left:.45rem}
.empty{color:var(--ink3);font-size:.85rem;padding:1.2rem 0}
footer{border-top:1px solid var(--line);margin-top:2.5rem;padding:2rem 0 3rem;font-size:.85rem;
  color:var(--ink3);display:flex;flex-wrap:wrap;gap:1rem;justify-content:space-between}
footer a{color:var(--ink2)}
"""

LOGO_SVG = (
    '<svg viewBox="0 0 32 32" fill="none" aria-hidden="true">'
    '<rect x="2" y="2" width="28" height="28" rx="8" fill="currentColor" opacity=".12"/>'
    '<path d="M10 12l6 8 6-8" stroke="currentColor" stroke-width="2.6" '
    'stroke-linecap="round" stroke-linejoin="round"/></svg>'
)


def load_json(path: Path):
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def localized(entry: dict, field: str, lang: str) -> str:
    i18n = entry.get(f"{field}_i18n")
    if isinstance(i18n, dict):
        for key in (lang, "zh-CN" if lang == "zh-CN" else "en"):
            value = i18n.get(key)
            if isinstance(value, str) and value:
                return value
    value = entry.get(field)
    return value if isinstance(value, str) else ""


def plugin_repo(entry: dict) -> str:
    src = entry.get("source")
    if isinstance(src, dict) and src.get("source") == "github":
        return src.get("repo", "")
    if isinstance(src, str) and src.startswith("./plugins/"):
        return f"zyx520zy/zcodemarket/tree/main/{src[2:]}"
    return ""


def linked_members(links_path: Path) -> dict[str, list[str]]:
    """Plugin name -> the other plugins it is linked with, from plugins/skill-link/links.json.

    Those plugins ship same-named skills (or otherwise overlap) and are
    arbitrated by skill-link; their cards carry a chip saying so.
    """
    try:
        groups = json.loads(links_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    linked: dict[str, list[str]] = {}
    for group in [*(groups.get("families") or []), *(groups.get("notes") or [])]:
        members = [m for m in (group.get("members") or []) if isinstance(m, str)]
        for name in members:
            for other in members:
                if other != name and other not in linked.setdefault(name, []):
                    linked[name].append(other)
    return linked


def group_by_category(plugins: list[dict]) -> "OrderedDict[str, list[dict]]":
    groups: OrderedDict[str, list[dict]] = OrderedDict()
    known = list(CATEGORY_LABELS)
    for plugin in sorted(plugins, key=lambda p: (p.get("name", "")).lower()):
        cat = plugin.get("category") or "utilities"
        if cat not in groups:
            groups[cat] = []
        groups[cat].append(plugin)
    return OrderedDict(sorted(groups.items(), key=lambda kv: (known.index(kv[0]) if kv[0] in known else len(known), kv[0])))


def render_card(plugin: dict, lang: str, texts: dict, linked: dict[str, list[str]]) -> str:
    name = html.escape(plugin.get("name", ""))
    display = html.escape(localized(plugin, "displayName", lang) or plugin.get("name", ""))
    version = html.escape(str(plugin.get("version", "")))
    desc = html.escape(localized(plugin, "description", lang))
    author = html.escape((plugin.get("author") or {}).get("name", ""))
    cat_key = plugin.get("category") or ""
    cat_label = CATEGORY_LABELS.get(cat_key, {"zh-CN": cat_key, "en": cat_key})
    category = html.escape(cat_label.get(lang) or cat_key)
    keywords = " ".join(f"<code>{html.escape(str(k))}</code>" for k in plugin.get("keywords") or [])
    # Every published plugin is vendored in this repo; label by author so
    # community imports stay distinguishable from the market's own plugins.
    source_label = texts["local"] if (plugin.get("author") or {}).get("name") == "zcodemarket" else texts["external"]
    repo_href = f"https://github.com/{plugin_repo(plugin)}" or REPO_URL
    peers = linked.get(plugin.get("name", ""))
    link_chip = (
        f'<span class="chip" title="{html.escape(texts["linked_tip"].format(peers=", ".join(peers)))}">{texts["linked"]}</span>'
        if peers else ""
    )
    return f"""        <li>
          <div class="card-top">
            <a class="name" href="{repo_href}" rel="noopener">{display}</a>
            <span class="badge">v{version}</span>
            <span class="chip">{category}</span>
            <span class="chip">{source_label}</span>
            {link_chip}
          </div>
          <p>{desc}</p>
          <div class="kw">{keywords}</div>
          <div class="meta">
            <span>{name} · {author}</span>
            <a href="{repo_href}" rel="noopener">{texts['repo']}</a>
          </div>
        </li>"""


def render_page(lang: str, market: dict, sources: dict, linked: dict[str, list[str]]) -> str:
    texts = {
        "zh-CN": {
            "title": "zcodemarket · ZCode 插件市场",
            "desc": "精选的 ZCode 社区插件市场：浏览、搜索、一键安装。",
            "lead": "基于 GitHub 的 ZCode 插件市场，把本仓库添加为插件市场即可直接安装以下插件；"
                    "本页提供浏览与实时筛选，数据全部来自仓库内的 marketplace.json。",
            "add_label": "添加市场：插件市场 → 添加 → 添加插件市场，粘贴",
            "filter_ph": "筛选插件（名称 / 描述 / 关键词）…",
            "results": "{n} 个插件",
            "sources_h2": "第三方市场源",
            "sources_lead": "这些仓库本身就是 ZCode 插件市场，可作为额外的市场源添加：",
            "plugins_label": "插件",
            "local": "内置",
            "external": "社区",
            "linked": "skill-link 联动",
            "linked_tip": "与 {peers} 存在重叠（同名 skill 或同类功能），由 skill-link 联动处理，详见 skill-link 插件",
            "repo": "仓库",
            "nav_github": "GitHub",
            "nav_readme": "文档",
            "footer_left": "MIT · zyx520zy/zcodemarket",
            "footer_back": "返回首页",
        },
        "en": {
            "title": "zcodemarket · ZCode plugin marketplace",
            "desc": "A curated community marketplace for ZCode plugins: browse, search, and install with one click.",
            "lead": "A GitHub-based plugin marketplace for ZCode. Add this repo as a marketplace source to install "
                    "the plugins below; this page offers browsing and live filtering, generated from marketplace.json.",
            "add_label": "Add marketplace: Plugin Marketplace → Add → Add Plugin Marketplace, paste",
            "filter_ph": "Filter plugins (name / description / keyword)…",
            "results": "{n} plugins",
            "sources_h2": "Third-party marketplace sources",
            "sources_lead": "These repos are themselves ZCode plugin marketplaces and can be added as extra sources:",
            "plugins_label": "plugins",
            "local": "built-in",
            "external": "community",
            "linked": "linked by skill-link",
            "linked_tip": "overlaps with {peers} (same-named skills or a similar role); handled by skill-link, see the skill-link plugin",
            "repo": "repo",
            "nav_github": "GitHub",
            "nav_readme": "Docs",
            "footer_left": "MIT · zyx520zy/zcodemarket",
            "footer_back": "Back to home",
        },
    }[lang]

    plugins = market.get("plugins", [])
    groups = group_by_category(plugins)
    other_sources = sources.get("sources", [])

    jump = " ".join(
        f'<button data-target="#cat-{html.escape(cat)}">{html.escape(label[lang])}'
        f'<small>{len(items)}</small></button>'
        for cat, items, label in (
            (cat, items, CATEGORY_LABELS.get(cat, {"zh-CN": cat, "en": cat}))
            for cat, items in groups.items()
        )
    )
    cards = []
    for cat, items in groups.items():
        label = CATEGORY_LABELS.get(cat, {"zh-CN": cat, "en": cat})
        cards.append(
            f'  <section class="cat" id="cat-{html.escape(cat)}">\n'
            f'    <h2>{html.escape(label[lang])}<small>{len(items)} {texts["plugins_label"]}</small></h2>\n'
            f'    <ul class="grid">\n' + "\n".join(render_card(p, lang, texts, linked) for p in items) + "\n    </ul>\n  </section>"
        )
    sections = "\n".join(cards)

    source_cards = []
    for src in other_sources:
        repo = html.escape(src.get("repo", ""))
        name = html.escape(src.get("name", repo))
        desc = html.escape(src.get("description" if lang == "zh-CN" else "description_en") or src.get("description", ""))
        plugin_names = " · ".join(html.escape(str(p)) for p in src.get("plugins", []))
        source_cards.append(
            f"""        <li>
          <div class="card-top">
            <a class="name" href="https://github.com/{repo}" rel="noopener">{name}</a>
            <span class="chip">{repo}</span>
          </div>
          <p>{desc}</p>
          <div class="kw">{plugin_names}</div>
        </li>"""
        )
    sources_section = (
        f'  <section class="cat" id="sources">\n'
        f'    <h2>{texts["sources_h2"]}<small>{len(other_sources)}</small></h2>\n'
        f'    <p style="font-size:.87rem;color:var(--ink2);margin-top:.4rem">{texts["sources_lead"]}</p>\n'
        f'    <ul class="grid">\n' + "\n".join(source_cards) + "\n    </ul>\n  </section>"
        if source_cards else ""
    )

    other = "en" if lang == "zh-CN" else "zh-CN"
    page_slug = "zh" if lang == "zh-CN" else "en"
    stats = (
        f'<span>{len(plugins)} {texts["plugins_label"]}</span>'
        f'<span>{len(groups)} {"分类" if lang == "zh-CN" else "categories"}</span>'
        f'<span>{len(other_sources)} {"第三方市场源" if lang == "zh-CN" else "third-party sources"}</span>'
    )

    return f"""<!doctype html>
<html lang="{lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{texts['title']}</title>
<meta name="description" content="{texts['desc']}">
<link rel="canonical" href="{SITE_URL}/index.{page_slug}.html">
<link rel="alternate" hreflang="{lang}" href="{SITE_URL}/index.{page_slug}.html">
<link rel="alternate" hreflang="{other}" href="{SITE_URL}/index.{('en' if lang == 'zh-CN' else 'zh')}.html">
<style>{CSS}</style>
</head>
<body>
<div class="wrap">
<header>
  <a class="logo" href="index.html">{LOGO_SVG}<span>zcodemarket</span></a>
  <span class="grow"></span>
  <a href="{REPO_URL}" rel="noopener">{texts['nav_github']}</a>
  <a href="https://github.com/zyx520zy/zcodemarket{'/blob/main/README.zh.md' if lang == 'zh-CN' else '/blob/main/README.md'}" rel="noopener">{texts['nav_readme']}</a>
  <a href="index.{('en' if lang == 'zh-CN' else 'zh')}.html" hreflang="{other}" rel="alternate">{other}</a>
</header>

<div class="head">
  <h1>{texts['title'].split(' · ')[1]}</h1>
  <p>{texts['lead']}</p>
  <div class="stats">{stats}</div>
  <div class="addbox">{texts['add_label']} <code>zyx520zy/zcodemarket</code></div>
  <nav class="jump">{jump}</nav>
  <div class="filterrow">
    <input id="filter" class="filter" type="search" placeholder="{texts['filter_ph']}" aria-label="{texts['filter_ph']}" autocomplete="off">
    <span class="count" id="count" aria-live="polite">{texts['results'].format(n=len(plugins))}</span>
  </div>
</div>

<main>
{sections}
{sources_section}
</main>
</div>

<footer class="wrap">
  <span>{texts['footer_left']} · <a href="{REPO_URL}" rel="noopener">{texts['nav_github']}</a></span>
  <span><a href="index.html">{texts['footer_back']}</a></span>
</footer>
<script>
// One page, live filter: rows are already in the DOM, so narrow them with a
// substring filter — no fetch, no re-render, works with scripting off too.
(() => {{
  const input = document.getElementById('filter')
  const counter = document.getElementById('count')
  const cards = [...document.querySelectorAll('.grid > li')].filter((li) => li.closest('#sources') === null)
  const sections = [...document.querySelectorAll('section.cat')]
  const template = {json.dumps(texts['results'], ensure_ascii=False)}
  input.addEventListener('input', () => {{
    const q = input.value.trim().toLowerCase()
    let shown = 0
    for (const li of cards) {{
      const hit = !q || li.textContent.toLowerCase().includes(q)
      li.hidden = !hit
      if (hit) shown++
    }}
    for (const s of sections) {{
      if (s.id === 'sources') continue
      const visible = [...s.querySelectorAll('.grid > li')].some((li) => !li.hidden)
      s.hidden = q !== '' && !visible
    }}
    counter.textContent = template.replace('{{n}}', shown)
  }})
  for (const button of document.querySelectorAll('.jump button')) {{
    button.addEventListener('click', () => {{
      input.value = ''
      input.dispatchEvent(new Event('input'))
      const target = document.querySelector(button.dataset.target)
      if (target) target.scrollIntoView({{ behavior: 'smooth', block: 'start' }})
    }})
  }}
}})()
</script>
</body>
</html>
"""


def render_redirect() -> str:
    return """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>zcodemarket</title>
<script>
// Pick the landing language from the browser, with a graceful fallback.
document.documentElement.lang = /^zh/i.test(navigator.language) ? 'zh-CN' : 'en';
location.replace(/^zh/i.test(navigator.language) ? 'index.zh.html' : 'index.en.html');
</script>
<meta http-equiv="refresh" content="0;url=index.zh.html">
</head>
<body>
<p><a href="index.zh.html">中文</a> · <a href="index.en.html">English</a></p>
</body>
</html>
"""


LOGO_FILE = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="128" height="128">'
    '<rect x="2" y="2" width="28" height="28" rx="8" fill="#4657e6"/>'
    '<path d="M10 12l6 8 6-8" stroke="#fff" stroke-width="2.6" '
    'stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>'
)


def main() -> int:
    market = load_json(ROOT / "marketplace.json")
    sources = load_json(ROOT / "marketplace-sources.json")
    linked = linked_members(ROOT / "plugins" / "skill-link" / "links.json")
    OUT.mkdir(exist_ok=True)

    pages = {
        "index.zh.html": render_page("zh-CN", market, sources, linked),
        "index.en.html": render_page("en", market, sources, linked),
        "index.html": render_redirect(),
        "logo.svg": LOGO_FILE,
    }
    for filename, content in pages.items():
        (OUT / filename).write_text(content, encoding="utf-8")
        print(f"wrote site/{filename} ({len(content)} bytes)")

    print(f"plugins: {len(market.get('plugins', []))}, sources: {len(sources.get('sources', []))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
