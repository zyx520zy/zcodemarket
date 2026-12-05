/**
 * zcode-tokenbank-widget.js — 聊天输入框工具栏的 TokenBank 挂件（renderer 注入脚本）
 *
 * 由 zcode_patcher.py --tokenbank-widget 注入到 out/renderer/，index.html 挂载。
 * 契约（与 zcode-enhance-prompt.js 同一套纪律）：
 *   - 只挂自己的按钮/面板；不做 MutationObserver，500ms 轮询 + 位置自愈；
 *   - 不在 renderer 发网络请求：数据经 preload 桥 tokenbankFetch()/tokenbankCheckin()
 *     由主进程发起（桥缺失时按钮隐藏，不报错）；
 *   - 样式走 <style id="ztb-style"> + ztb- 前缀 + CSS 变量带回退；
 *   - 异常静默，找不到输入框时自清理。
 */
(function () {
  "use strict";
  if (window.__ztbWidget) return;
  window.__ztbWidget = { version: "1.0.0" };

  var MARK = "data-ztb";
  var BTN_ID = "zcode-tokenbank-btn";
  var PANEL_ID = "ztb-panel";
  var STYLE_ID = "ztb-style";
  var POLL_MS = 500;
  var CACHE_TTL_MS = 60000;

  var diag = (window.__ztbDiag = {
    scriptVersion: "1.0.0",
    buttonAttached: false,
    reattaches: 0,
    panelOpens: 0,
    lastError: "",
  });

  var api = window.zcode || null;
  var btn = null;
  var panel = null;
  var panelOpen = false;
  var cache = null;        // { data, at }
  var inflight = null;     // 共享中的数据请求
  var checkinBusy = false;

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

  /* ---------- 面板 ---------- */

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

  function setPanelContent(data) {
    if (!panel) return;
    panel.classList.remove("ztb-error");
    var html = "";
    if (!data || data.error === "logged_out") {
      html =
        '<div class="ztb-head">' + logoSvgSmall("ztb-logo").outerHTML + '<span class="ztb-title">TOKENBANK</span></div>' +
        '<div class="ztb-err">TokenBank 未登录或会话已过期</div>' +
        '<div class="ztb-sub"><span>在 ZCode 里运行 /tokenbank 完成配对登录</span></div>';
      panel.innerHTML = html;
      return;
    }
    if (!data || data.success !== true) {
      var msg = (data && (data.error || data.message)) || "数据获取失败";
      html =
        '<div class="ztb-head">' + logoSvgSmall("ztb-logo").outerHTML + '<span class="ztb-title">TOKENBANK</span></div>' +
        '<div class="ztb-err">' + String(msg).replace(/[<>&]/g, "") + "</div>" +
        '<div class="ztb-sub"><span>点右上 ↻ 重试</span></div>';
      panel.classList.add("ztb-error");
      panel.innerHTML = html;
      return;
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
    panel.innerHTML = html;
  }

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
    setPanelContent(cache ? cache.data : null);
    placePanel();
    panel.style.display = "block";
    panelOpen = true;
    diag.panelOpens++;
    btn && btn.setAttribute("data-ztb-open", "1");
    fetchData(false).then(function (data) {
      if (panelOpen && data) setPanelContent(data);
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
        window.alert && msg && console.warn("[ztb] checkin:", msg);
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
      btn.title = "TokenBank 余额 / 签到 / 持仓";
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

  document.addEventListener("click", function (ev) {
    if (!panel || !panelOpen) return;
    var t = ev.target.closest;
    if (!t) return;
    if (ev.target.closest("[data-ztb-checkin]")) { ev.stopPropagation(); doCheckin(); return; }
    if (ev.target.closest("[data-ztb-refresh]")) {
      refreshSpin(true);
      fetchData(true).then(function (data) {
        refreshSpin(false);
        if (panelOpen && data) setPanelContent(data);
      });
    }
  }, true);

  setInterval(function () { ensureButton(); }, POLL_MS);
  ensureButton();
})();