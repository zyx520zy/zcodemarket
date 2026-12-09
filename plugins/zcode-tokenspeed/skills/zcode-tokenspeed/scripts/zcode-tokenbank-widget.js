/**
 * zcode-tokenbank-widget.js — 聊天输入框工具栏的 TokenBank 挂件（renderer 注入脚本）
 *
 * 由 zcode_patcher.py --tokenbank-widget 注入到 out/renderer/，index.html 挂载。
 * 契约（与 zcode-enhance-prompt.js 同一套纪律）：
 *   - 只挂自己的按钮/面板；不做 MutationObserver，500ms 轮询 + 位置自愈；
 *   - 不在 renderer 发网络请求：数据经 preload 桥 tokenbankFetch()/tokenbankCheckin()/
 *     tokenbankAction()（托管账号 + 网页端）由主进程发起（桥缺失时按钮隐藏，不报错）；
 *   - 样式走 <style id="ztb-style"> + ztb- 前缀 + CSS 变量带回退；
 *   - 异常静默，找不到输入框时自清理。
 */
(function () {
  "use strict";
  if (window.__ztbWidget) return;
  window.__ztbWidget = { version: "1.2.0" };

  var MARK = "data-ztb";
  var BTN_ID = "zcode-tokenbank-btn";
  var PANEL_ID = "ztb-panel";
  var STYLE_ID = "ztb-style";
  var POLL_MS = 500;
  var CACHE_TTL_MS = 60000;
  var DEP_TTL_MS = 30000;

  var diag = (window.__ztbDiag = {
    scriptVersion: "1.2.0",
    buttonAttached: false,
    reattaches: 0,
    panelOpens: 0,
    lastError: "",
  });

  var api = window.zcode || null;
  var btn = null;
  var panel = null;
  var panelOpen = false;
  var cache = null;          // { data, at } 主视图聚合数据
  var inflight = null;       // 共享中的主视图数据请求
  var checkinBusy = false;
  var view = "main";         // main | deposits | add
  var panelData = null;      // 主视图上次渲染的数据
  var depCache = null;       // { list, at } 托管账号列表
  var depFetch = null;       // 共享中的托管列表请求
  var depError = null;
  var busy = false;          // 托管账号操作进行中
  var flash = null;          // { kind: 'ok'|'err', text }
  var lastAutoPortAt = 0;    // 上次自动弹出连接网页的时间戳（60s 节流）
  var addKeys = "";          // 添加托管表单输入
  var addGroupId = "";

  /* ---------- 样式 ---------- */

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = [
      "#zcode-tokenbank-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;",
      "border-radius:6px;cursor:pointer;color:var(--color-icon-secondary,#9aa0a6);background:transparent;border:none;padding:0;",
      "transition:background .12s ease,color .12s ease;vertical-align:middle}",
      "#zcode-tokenbank-btn:hover{background:var(--color-background-secondary,rgba(128,128,128,.14));color:var(--color-icon-primary,#e8eaed)}",
      "#zcode-tokenbank-btn[data-ztb-open='1']{color:#f0592a}",
      "#zcode-tokenbank-btn.ztb-hidden{display:none}",
      "#zcode-tokenbank-btn svg{width:16px;height:16px;pointer-events:none}",
      "#ztb-panel{position:fixed;z-index:2147483000;width:300px;padding:14px 16px 12px;border-radius:12px;",
      "background:#151718;color:#e8eaed;font-size:13px;line-height:1.5;box-shadow:0 12px 32px rgba(0,0,0,.45);",
      "border:1px solid rgba(240,89,42,.25);font-family:inherit}",
      "#ztb-panel .ztb-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}",
      "#ztb-panel .ztb-logo{width:20px;height:20px;flex:none}",
      "#ztb-panel .ztb-title{font-weight:700;font-size:14px;letter-spacing:.02em;color:#fff}",
      "#ztb-panel .ztb-refresh{margin-left:auto;background:transparent;border:none;color:#9aa0a6;cursor:pointer;",
      "padding:2px 4px;border-radius:4px;font-size:12px}",
      "#ztb-panel .ztb-refresh:hover{color:#f0592a}",
      "#ztb-panel .ztb-refresh.ztb-spinning{animation:ztbSpin 1s linear infinite}",
      "#ztb-panel .ztb-balance{font-size:26px;font-weight:700;color:#fff;margin:2px 0 10px}",
      "#ztb-panel .ztb-balance .ztb-unit{font-size:14px;color:#9aa0a6;font-weight:400;margin-right:2px}",
      "#ztb-panel .ztb-checkin{display:flex;align-items:center;justify-content:space-between;gap:8px;",
      "background:rgba(240,89,42,.10);border:1px solid rgba(240,89,42,.28);border-radius:8px;padding:8px 10px;margin-bottom:10px}",
      "#ztb-panel .ztb-checkin.ztb-done{background:rgba(52,199,89,.10);border-color:rgba(52,199,89,.30)}",
      "#ztb-panel .ztb-checkin .ztb-ci-label{color:#c9ccd1}",
      "#ztb-panel .ztb-checkin .ztb-ci-streak{color:#9aa0a6;font-size:12px}",
      "#ztb-panel .ztb-ci-btn{background:#f0592a;color:#fff;border:none;border-radius:6px;padding:5px 14px;",
      "font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}",
      "#ztb-panel .ztb-ci-btn:hover{background:#ff6c3d}",
      "#ztb-panel .ztb-ci-btn:disabled{opacity:.6;cursor:default}",
      "#ztb-panel .ztb-checkin.ztb-done .ztb-ci-btn{background:rgba(52,199,89,.25);color:#7ee2a0;cursor:default}",
      "#ztb-panel .ztb-pos{display:flex;align-items:baseline;justify-content:space-between;margin-bottom:2px}",
      "#ztb-panel .ztb-pos .ztb-wc{font-size:15px;font-weight:600;color:#e8eaed}",
      "#ztb-panel .ztb-pnl{font-size:12px;font-weight:600}",
      "#ztb-panel .ztb-pnl.ztb-up{color:#34c759}",
      "#ztb-panel .ztb-pnl.ztb-down{color:#ff5f57}",
      "#ztb-panel .ztb-sub{color:#9aa0a6;font-size:11px;margin-top:6px;display:flex;justify-content:space-between}",
      "#ztb-panel.ztb-error .ztb-balance{color:#ff5f57;font-size:15px;font-weight:400}",
      "#ztb-panel .ztb-err{color:#ff9f6b;font-size:12px;margin-bottom:8px}",
      "#ztb-panel .ztb-actions{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px;",
      "padding-top:10px;border-top:1px solid rgba(255,255,255,.08)}",
      "#ztb-panel .ztb-act-btn{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.10);",
      "color:#c9ccd1;border-radius:6px;padding:6px 2px;font-size:11px;cursor:pointer;line-height:1.2}",
      "#ztb-panel .ztb-act-btn:hover{background:rgba(240,89,42,.16);border-color:rgba(240,89,42,.42);color:#ffd9cc}",
      "#ztb-panel .ztb-act-btn:disabled{opacity:.5;cursor:default}",
      "#ztb-panel .ztb-subhead{display:flex;align-items:center;gap:8px;margin-bottom:8px}",
      "#ztb-panel .ztb-back{background:transparent;border:none;color:#9aa0a6;cursor:pointer;",
      "padding:0 4px 0 0;font-size:16px;line-height:1}",
      "#ztb-panel .ztb-back:hover{color:#f0592a}",
      "#ztb-panel .ztb-section-title{font-weight:600;font-size:13px;color:#fff}",
      "#ztb-panel .ztb-dep-list{max-height:230px;overflow:auto;margin:8px -4px 6px;padding:0 4px}",
      "#ztb-panel .ztb-dep-row{display:flex;align-items:center;gap:8px;padding:8px 6px;border-radius:6px;",
      "background:rgba(255,255,255,.04);margin-bottom:6px}",
      "#ztb-panel .ztb-dep-main{min-width:0;flex:1}",
      "#ztb-panel .ztb-dep-name{font-size:12px;color:#e8eaed;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      "#ztb-panel .ztb-dep-meta{font-size:10px;color:#9aa0a6;margin-top:2px}",
      "#ztb-panel .ztb-dep-toggle{background:rgba(52,199,89,.18);color:#7ee2a0;border:1px solid rgba(52,199,89,.35);",
      "border-radius:5px;padding:3px 7px;font-size:10px;cursor:pointer;white-space:nowrap}",
      "#ztb-panel .ztb-dep-toggle.ztb-off{background:rgba(255,95,87,.12);color:#ff9f9a;",
      "border-color:rgba(255,95,87,.30)}",
      "#ztb-panel .ztb-dep-toggle:disabled{opacity:.5;cursor:default}",
      "#ztb-panel .ztb-empty{color:#9aa0a6;font-size:12px;padding:14px 4px;text-align:center;line-height:1.6}",
      "#ztb-panel .ztb-form label{display:block;font-size:11px;color:#9aa0a6;margin:8px 0 4px}",
      "#ztb-panel .ztb-form textarea,#ztb-panel .ztb-form input[type=text]{width:100%;box-sizing:border-box;",
      "background:#0e1011;color:#e8eaed;border:1px solid rgba(255,255,255,.12);border-radius:6px;",
      "padding:7px 8px;font-family:inherit;font-size:11px;resize:vertical}",
      "#ztb-panel .ztb-form textarea{min-height:64px}",
      "#ztb-panel .ztb-form-actions{display:flex;gap:8px;margin-top:10px}",
      "#ztb-panel .ztb-primary{flex:1;background:#f0592a;color:#fff;border:none;border-radius:6px;",
      "padding:7px 0;font-size:12px;font-weight:600;cursor:pointer}",
      "#ztb-panel .ztb-primary:hover{background:#ff6c3d}",
      "#ztb-panel .ztb-primary:disabled{opacity:.6;cursor:default}",
      "#ztb-panel .ztb-ghost{background:transparent;color:#9aa0a6;border:1px solid rgba(255,255,255,.12);",
      "border-radius:6px;padding:7px 12px;font-size:12px;cursor:pointer}",
      "#ztb-panel .ztb-ghost:hover{color:#e8eaed}",
      "#ztb-panel .ztb-flash{font-size:11px;margin-top:8px;border-radius:6px;padding:6px 8px;",
      "line-height:1.4;word-break:break-all}",
      "#ztb-panel .ztb-flash.ztb-ok{background:rgba(52,199,89,.12);color:#8ce6ab}",
      "#ztb-panel .ztb-flash.ztb-err{background:rgba(255,95,87,.12);color:#ffb0ab}",
      "#ztb-panel .ztb-hint{font-size:10px;color:#7d8288;margin-top:6px;line-height:1.4}",
      "@keyframes ztbSpin{to{transform:rotate(360deg)}}",
    ].join("");
    document.head.appendChild(st);
  }

  /* ---------- 图标（TokenBank 保险箱风格 logo） ---------- */

  function logoSvgSVG() {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.innerHTML =
      '<rect x="3" y="4.5" width="18" height="15" rx="3.2" fill="currentColor"/>' +
      '<circle cx="12" cy="12" r="4.1" fill="var(--color-background,#fff)"/>' +
      '<circle cx="12" cy="12" r="1.9" fill="currentColor"/>' +
      '<rect x="5.4" y="7.2" width="2.6" height="1.5" rx="0.75" fill="var(--color-background,#fff)" opacity="0.9"/>' +
      '<rect x="16" y="7.2" width="2.6" height="1.5" rx="0.75" fill="var(--color-background,#fff)" opacity="0.9"/>';
    return svg;
  }

  function logoSvgSmall(cls) {
    var svg = logoSvgSVG();
    if (cls) svg.setAttribute("class", cls);
    return svg;
  }

  /* ---------- 工具 ---------- */

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fmtUsd(nano) {
    if (typeof nano !== "number" || !isFinite(nano)) return "--";
    return (nano / 1e9).toFixed(2);
  }

  function fmtWc(nano) {
    if (typeof nano !== "number" || !isFinite(nano)) return "--";
    var v = nano / 1e9;
    if (v >= 1000000) return (v / 1000000).toFixed(2) + " 亿";
    if (v >= 10000) return (v / 10000).toFixed(1) + " 万";
    return v.toFixed(0);
  }

  function fmtTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch (e) { return ""; }
  }

  function hasAction() {
    return !!(api && typeof api.tokenbankAction === "function");
  }

  function flashHtml() {
    if (!flash) return "";
    return '<div class="ztb-flash ' + (flash.kind === "ok" ? "ztb-ok" : "ztb-err") + '">' +
      esc(flash.text) + "</div>";
  }

  /* ---------- 面板：三个视图 ---------- */

  function renderMain(data) {
    panel.classList.remove("ztb-error");
    var html = "";
    if (!data || data.error === "logged_out") {
      html =
        '<div class="ztb-head">' + logoSvgSmall("ztb-logo").outerHTML + '<span class="ztb-title">TOKENBANK</span></div>' +
        '<div class="ztb-err">TokenBank 未登录或会话已过期</div>' +
        '<button class="ztb-primary" data-ztb-open-portal>打开连接网页 ↗</button>' +
        (flash ? flashHtml() : "") +
        '<div class="ztb-sub"><span>在网页端登录后此处自动恢复；或在 ZCode 里运行 /tokenbank 配对登录</span></div>';
      return panel.innerHTML = html;
    }
    if (!data || data.success !== true) {
      var msg = (data && (data.error || data.message)) || "数据获取失败";
      html =
        '<div class="ztb-head">' + logoSvgSmall("ztb-logo").outerHTML + '<span class="ztb-title">TOKENBANK</span></div>' +
        '<div class="ztb-err">' + esc(msg) + "</div>" +
        '<button class="ztb-primary" data-ztb-open-portal>打开连接网页 ↗</button>' +
        (flash ? flashHtml() : "") +
        '<div class="ztb-sub"><span>连接失败时可直接打开 TokenBank 网页端；稍后再点挂件按钮自动重试</span></div>';
      panel.classList.add("ztb-error");
      return panel.innerHTML = html;
    }

    var pnlCls = data.pnlUsd >= 0 ? "ztb-up" : "ztb-down";
    var pnlSign = data.pnlUsd >= 0 ? "+" : "";
    var checked = !!data.checkedToday;
    var ciBtn = checked
      ? '<button class="ztb-ci-btn" disabled>已签 ✓</button>'
      : '<button class="ztb-ci-btn" data-ztb-checkin>签到</button>';
    html =
      '<div class="ztb-head">' + logoSvgSmall("ztb-logo").outerHTML +
      '<span class="ztb-title">TOKENBANK</span>' +
      '<button class="ztb-refresh" data-ztb-refresh title="刷新">↻</button></div>' +
      '<div class="ztb-balance"><span class="ztb-unit">$</span>' + fmtUsd(data.balanceUsd) + "</div>" +
      '<div class="ztb-checkin' + (checked ? " ztb-done" : "") + '" data-ztb-ci-box>' +
      '<span><span class="ztb-ci-label">每日签到</span>' +
      (data.streak > 0 ? ' <span class="ztb-ci-streak">连续 ' + data.streak + " 天</span>" : "") +
      "</span>" + ciBtn + "</div>" +
      '<div class="ztb-pos"><span class="ztb-wc">' + fmtWc(data.wcBalance) + " WC</span>" +
      '<span class="ztb-pnl ' + pnlCls + '">' + pnlSign + fmtUsd(data.pnlUsd) + " (" + pnlSign +
      (typeof data.pnlPercent === "number" ? (data.pnlPercent / 10000).toFixed(1) : "--") + "%)</span></div>" +
      '<div class="ztb-sub"><span>现价 $' + (typeof data.price === "number" ? (data.price / 1e9).toFixed(4) : "--") + " / WC</span>" +
      "<span>" + fmtTime(data.ts) + "</span></div>";
    if (flash) html += flashHtml();
    if (hasAction()) {
      html += '<div class="ztb-actions">' +
        '<button class="ztb-act-btn" data-ztb-view="add">添加托管</button>' +
        '<button class="ztb-act-btn" data-ztb-view="deposits">托管状态</button>' +
        '<button class="ztb-act-btn" data-ztb-open-portal title="挂起 TokenBank 网页端（在系统浏览器打开并保持）">挂起网页端 ↗</button>' +
        "</div>";
    }
    panel.innerHTML = html;
  }

  function isEnabled(d) {
    return !(d.enabled === false || d.status === "disabled" || d.status === 0 || d.active === false);
  }

  function renderDeposits() {
    panel.classList.remove("ztb-error");
    var list = depCache ? depCache.list : null;
    var html =
      '<div class="ztb-subhead">' +
      '<button class="ztb-back" data-ztb-back title="返回">‹</button>' +
      '<span class="ztb-section-title">托管账号</span>' +
      '<button class="ztb-refresh" data-ztb-dep-refresh title="刷新">↻</button></div>';
    if (flash) html += flashHtml();
    if (!list && !depError) {
      html += '<div class="ztb-empty">加载中…</div>';
      return panel.innerHTML = html;
    }
    if (depError) {
      html += '<div class="ztb-err">' + esc(depError) + "</div>" +
        '<div class="ztb-sub"><span>点右上 ↻ 重试</span></div>';
      return panel.innerHTML = html;
    }
    if (!list || !list.length) {
      html += '<div class="ztb-empty">暂无托管账号<br>点下方按钮存入 API Key</div>';
    } else {
      html += '<div class="ztb-dep-list">';
      list.forEach(function (d, i) {
        var enabled = isEnabled(d);
        var name = d.name || d.label || d.key_prefix || d.mask ||
          ("凭证 #" + (d.id != null ? d.id : i + 1));
        var meta = [];
        if (d.group_name || d.groupName) meta.push(String(d.group_name || d.groupName));
        else if (d.group_id != null) meta.push("组 " + d.group_id);
        if (d.key_prefix) meta.push(String(d.key_prefix));
        if (d.created_at || d.createdAt) meta.push(String(d.created_at || d.createdAt));
        html += '<div class="ztb-dep-row"><div class="ztb-dep-main">' +
          '<div class="ztb-dep-name">' + esc(name) + "</div>" +
          (meta.length ? '<div class="ztb-dep-meta">' + esc(meta.join(" · ")) + "</div>" : "") +
          '</div><button class="ztb-dep-toggle' + (enabled ? "" : " ztb-off") + '"' +
          ' data-ztb-dep-toggle data-id="' + esc(d.id) + '" data-enabled="' + (enabled ? "0" : "1") + '"' +
          (busy ? " disabled" : "") + ">" + (enabled ? "启用中" : "已停用") + "</button></div>";
      });
      html += "</div>";
    }
    html += '<div class="ztb-form-actions"><button class="ztb-primary" data-ztb-view="add">+ 添加托管账号</button></div>' +
      '<div class="ztb-hint">点「启用中 / 已停用」可切换状态</div>';
    panel.innerHTML = html;
  }

  function renderAdd() {
    panel.classList.remove("ztb-error");
    var html =
      '<div class="ztb-subhead">' +
      '<button class="ztb-back" data-ztb-back title="返回">‹</button>' +
      '<span class="ztb-section-title">添加托管账号</span></div>' +
      '<div class="ztb-form">' +
      "<label>API Key（一行一个，支持多个）</label>" +
      '<textarea data-ztb-keys placeholder="sk-…&#10;sk-…"' + (busy ? " disabled" : "") + ">" +
      esc(addKeys) + "</textarea>" +
      "<label>分组 ID（可选，留空自动识别）</label>" +
      '<input type="text" data-ztb-group value="' + esc(addGroupId) + '" placeholder="例如 1"' +
      (busy ? " disabled" : "") + ">" +
      '<div class="ztb-form-actions">' +
      '<button class="ztb-primary" data-ztb-add-submit' + (busy ? " disabled" : "") + ">" +
      (busy ? "提交中…" : "确认托管") + "</button>" +
      '<button class="ztb-ghost" data-ztb-back>取消</button>' +
      "</div>" +
      '<div class="ztb-hint">托管会把闲置额度转为永久余额，提交后不可自动撤销，请确认 Key 无误。</div>' +
      "</div>";
    if (flash) html += flashHtml();
    panel.innerHTML = html;
  }

  function renderPanel() {
    if (!panel) return;
    if (view === "deposits") renderDeposits();
    else if (view === "add") renderAdd();
    else renderMain(panelData);
    if (panelOpen) placePanel();
  }

  function setPanelContent(data) {
    panelData = data;
    renderPanel();
  }

  /* ---------- 数据请求 & 动作 ---------- */

  function fetchData(force) {
    if (!api || typeof api.tokenbankFetch !== "function") return Promise.resolve(null);
    if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return Promise.resolve(cache.data);
    if (inflight) return inflight;
    inflight = api
      .tokenbankFetch()
      .then(function (data) {
        cache = { data: data, at: Date.now() };
        return data;
      })
      .catch(function (err) {
        diag.lastError = String((err && err.message) || err);
        return { success: false, error: "桥调用失败" };
      })
      .finally(function () { inflight = null; });
    return inflight;
  }

  function fetchDeposits(force) {
    if (!hasAction()) return Promise.resolve(null);
    if (!force && depCache && Date.now() - depCache.at < DEP_TTL_MS) return Promise.resolve(depCache.list);
    if (depFetch) return depFetch;
    depError = null;
    if (view === "deposits") renderPanel();
    depFetch = api
      .tokenbankAction({ op: "deposits_list" })
      .then(function (res) {
        if (!res || res.success !== true) {
          depError = (res && (res.error || res.message)) || "获取托管账号失败";
          depCache = null;
        } else {
          depCache = {
            list: Array.isArray(res.deposits) ? res.deposits : [],
            at: Date.now(),
          };
        }
        return depCache && depCache.list;
      })
      .catch(function (err) {
        depError = String((err && err.message) || err);
        depCache = null;
        return null;
      })
      .finally(function () {
        depFetch = null;
        if (view === "deposits") renderPanel();
      });
    return depFetch;
  }

  function doAddDeposits() {
    if (!hasAction() || busy) return;
    var keys = addKeys.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!keys.length) {
      flash = { kind: "err", text: "请至少填写一个 API Key" };
      renderPanel();
      return;
    }
    var payload = { op: "deposits_add", keys: keys };
    var gid = addGroupId.trim();
    if (gid && /^\d+$/.test(gid)) payload.groupId = Number(gid);
    busy = true;
    flash = null;
    renderPanel();
    api
      .tokenbankAction(payload)
      .then(function (res) {
        if (!res || res.success !== true) {
          flash = { kind: "err", text: (res && (res.error || res.message)) || "托管失败" };
          return null;
        }
        addKeys = ""; // 提交成功后清空敏感输入
        depCache = null;
        flash = { kind: "ok", text: "已提交托管 " + keys.length + " 个 Key" };
        return fetchDeposits(true);
      })
      .then(function () {
        if (flash && flash.kind === "ok") view = "deposits";
        busy = false;
        renderPanel();
      })
      .catch(function (err) {
        busy = false;
        flash = { kind: "err", text: String((err && err.message) || err) };
        renderPanel();
      });
  }

  function doToggleDeposit(id, enabled) {
    if (!hasAction() || busy || id == null) return;
    busy = true;
    flash = null;
    renderPanel();
    api
      .tokenbankAction({ op: "deposits_status", id: id, enabled: enabled })
      .then(function (res) {
        if (!res || res.success !== true) {
          flash = { kind: "err", text: (res && (res.error || res.message)) || "状态更新失败" };
        } else {
          flash = { kind: "ok", text: enabled ? "已启用" : "已停用" };
        }
        depCache = null;
        return fetchDeposits(true);
      })
      .then(function () { busy = false; renderPanel(); })
      .catch(function (err) {
        busy = false;
        flash = { kind: "err", text: String((err && err.message) || err) };
        renderPanel();
      });
  }

  function openPortal() {
    if (!hasAction()) {
      // preload 桥缺失（旧版注入）：退回 renderer 直接开新窗
      try {
        window.open("https://bank.skillpie.cn", "_blank", "noopener,noreferrer");
        flash = { kind: "ok", text: "已在浏览器打开 TokenBank 网页端" };
      } catch (e) {
        flash = { kind: "err", text: "无法打开网页端，请手动访问 bank.skillpie.cn" };
      }
      renderPanel();
      return;
    }
    api
      .tokenbankAction({ op: "open-portal" })
      .then(function (res) {
        if (res && res.success === true) {
          flash = { kind: "ok", text: "已在浏览器打开 TokenBank 网页端" };
        } else {
          var url = (res && res.url) || "https://bank.skillpie.cn";
          try {
            window.open(url, "_blank", "noopener,noreferrer");
            flash = { kind: "ok", text: "已在浏览器打开 TokenBank 网页端" };
          } catch (e) {
            flash = { kind: "err", text: "无法打开网页端：" + url };
          }
        }
        renderPanel();
      })
      .catch(function (err) {
        flash = { kind: "err", text: String((err && err.message) || err) };
        renderPanel();
      });
  }

  // 点击挂件、数据仍是连接失败时，自动弹出连接网页（60s 节流，避免连点开一堆标签页）
  function maybeAutoOpenPortal(data) {
    if (!data || data.success === true) return;
    var now = Date.now();
    if (now - lastAutoPortAt < 60000) return;
    lastAutoPortAt = now;
    openPortal();
  }

  /* ---------- 面板开合 / 定位 ---------- */

  function refreshSpin(on) {
    var b = panel && panel.querySelector("[data-ztb-refresh]");
    if (b) b.classList.toggle("ztb-spinning", !!on);
  }

  function openPanel() {
    if (!panel) {
      panel = document.createElement("div");
      panel.id = PANEL_ID;
      panel.setAttribute(MARK, "panel");
      document.body.appendChild(panel);
    }
    view = "main";
    flash = null;
    setPanelContent(cache ? cache.data : null);
    placePanel();
    panel.style.display = "block";
    panelOpen = true;
    diag.panelOpens++;
    btn && btn.setAttribute("data-ztb-open", "1");
    fetchData(false).then(function (data) {
      if (panelOpen && data) {
        setPanelContent(data);
        maybeAutoOpenPortal(data);  // 连接失败：点击挂件自动弹出连接网页
      }
    });
  }

  function placePanel() {
    if (!panel || !btn) return;
    var r = btn.getBoundingClientRect();
    var w = 300, h = panel.offsetHeight || 190;
    var x = Math.min(Math.max(8, r.right - w), window.innerWidth - w - 8);
    var y = r.top - h - 10;
    if (y < 8) y = Math.min(r.bottom + 10, window.innerHeight - h - 8);
    panel.style.left = x + "px";
    panel.style.top = y + "px";
  }

  function closePanel() {
    if (!panel) return;
    panel.style.display = "none";
    panelOpen = false;
    view = "main";
    flash = null;
    addKeys = "";
    addGroupId = "";
    btn && btn.removeAttribute("data-ztb-open");
  }

  function doCheckin() {
    if (!api || typeof api.tokenbankCheckin !== "function" || checkinBusy) return;
    checkinBusy = true;
    var box = panel && panel.querySelector("[data-ztb-ci-box]");
    var b = box && box.querySelector("[data-ztb-checkin]");
    if (b) { b.disabled = true; b.textContent = "签到中…"; }
    api
      .tokenbankCheckin()
      .then(function (res) {
        if (res && (res.success || res.alreadyChecked)) {
          cache = null;
          return fetchData(true).then(function (data) {
            if (panelOpen && data) setPanelContent(data);
          });
        }
        var msg = (res && (res.error || res.message)) || "签到失败";
        if (b) { b.disabled = false; b.textContent = "签到"; }
        flash = { kind: "err", text: msg };
        renderPanel();
      })
      .catch(function (err) {
        diag.lastError = String((err && err.message) || err);
        if (b) { b.disabled = false; b.textContent = "签到"; }
      })
      .finally(function () { checkinBusy = false; });
  }

  /* ---------- 按钮挂载 ---------- */

  function findMount() {
    var card = document.querySelector("[data-v4-composer-dock='true']") ||
      document.querySelector("[data-testid='v4-composer']");
    if (!card) return null;
    var trailing = card.querySelector("[data-composer-trailing-actions]");
    if (trailing) return { host: trailing, where: "prepend" };
    var send = card.querySelector("[data-testid='v4-composer-send'], [data-testid='v4-stop']");
    if (send && send.parentElement) return { host: send.parentElement, where: "prepend" };
    return null;
  }

  function ensureButton() {
    if (document.hidden) return;
    ensureStyle();
    var mount = findMount();
    if (!mount || !mount.host) {
      if (btn && btn.isConnected) { btn.remove(); diag.buttonAttached = false; }
      return;
    }
    if (!btn) {
      btn = document.createElement("button");
      btn.id = BTN_ID;
      btn.type = "button";
      btn.setAttribute(MARK, "1");
      btn.title = "TokenBank 余额 / 签到 / 托管 / 网页端";
      btn.appendChild(logoSvgSVG());
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        panelOpen ? closePanel() : openPanel();
      });
    }
    if (!api) { btn.classList.add("ztb-hidden"); }
    else { btn.classList.remove("ztb-hidden"); }

    var inPlace = btn.parentElement === mount.host &&
      (mount.where === "append" ? true : mount.host.firstChild === btn);
    if (!inPlace) {
      if (mount.where === "append") mount.host.appendChild(btn);
      else mount.host.insertBefore(btn, mount.host.firstChild);
      if (diag.buttonAttached) diag.reattaches++;
      diag.buttonAttached = true;
    }
  }

  /* ---------- 全局监听 ---------- */

  document.addEventListener("mousedown", function (ev) {
    if (!panelOpen) return;
    var t = ev.target;
    if (panel && panel.contains(t)) return;
    if (btn && btn.contains(t)) return;
    closePanel();
  }, true);

  document.addEventListener("keydown", function (ev) {
    if (panelOpen && ev.key === "Escape") closePanel();
  }, true);

  window.addEventListener("resize", function () {
    if (panelOpen) placePanel();
  });

  document.addEventListener("input", function (ev) {
    if (!panel || !panelOpen) return;
    var t = ev.target;
    if (!t || !t.matches) return;
    if (t.matches("[data-ztb-keys]")) addKeys = t.value;
    else if (t.matches("[data-ztb-group]")) addGroupId = t.value;
  }, true);

  document.addEventListener("click", function (ev) {
    if (!panel || !panelOpen) return;
    var t = ev.target.closest;
    if (!t) return;
    if (ev.target.closest("[data-ztb-checkin]")) { ev.stopPropagation(); doCheckin(); return; }
    if (ev.target.closest("[data-ztb-refresh]")) {
      ev.stopPropagation();
      refreshSpin(true);
      fetchData(true).then(function (data) {
        refreshSpin(false);
        if (panelOpen && data) setPanelContent(data);
      });
      return;
    }
    if (ev.target.closest("[data-ztb-back]")) {
      ev.stopPropagation();
      view = "main";
      flash = null;
      renderPanel();
      return;
    }
    var vw = ev.target.closest("[data-ztb-view]");
    if (vw) {
      ev.stopPropagation();
      view = vw.getAttribute("data-ztb-view");
      flash = null;
      if (view === "deposits") fetchDeposits(false);
      renderPanel();
      return;
    }
    if (ev.target.closest("[data-ztb-dep-refresh]")) {
      ev.stopPropagation();
      fetchDeposits(true);
      return;
    }
    var tg = ev.target.closest("[data-ztb-dep-toggle]");
    if (tg) {
      ev.stopPropagation();
      doToggleDeposit(tg.getAttribute("data-id"), tg.getAttribute("data-enabled") === "1");
      return;
    }
    if (ev.target.closest("[data-ztb-add-submit]")) {
      ev.stopPropagation();
      doAddDeposits();
      return;
    }
    if (ev.target.closest("[data-ztb-open-portal]")) {
      ev.stopPropagation();
      openPortal();
    }
  }, true);

  setInterval(function () { ensureButton(); }, POLL_MS);
  ensureButton();
})();
