/**
 * WE-free scene wallpapers.
 *
 * Wallpaper Engine scenes are normally rendered by the official client and
 * screen-captured. When Wallpaper Engine is not installed we render the very
 * same `scene.pkg` / loose project in the renderer's own Chromium through
 * WebWallGL (MIT, vendored under vendor/webwallgl) inside an isolated iframe.
 * The serve process only feeds the assets over localhost HTTP.
 *
 * This module owns the persistent registry of live scene sources and the
 * traversal-safe asset resolution used by the /media/wwgl route.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WallpaperType } from "./wallpaperType.js";
import { detectWallpaperType } from "./wallpaperType.js";
import { resolveSceneInput } from "./scenePipeline.js";
import { dataDir } from "./launch.js";

export type LiveSceneKind = "dir" | "pkg";

export interface LiveSceneEntry {
  id: string;
  /** Absolute source path: a wallpaper directory or a single .pkg file. */
  path: string;
  name: string;
  kind: LiveSceneKind;
  /** Detected wallpaper type (scene / web / video inside a scene folder). */
  type: WallpaperType;
  addedAt: number;
}

function registryFile(): string {
  return path.join(dataDir(), "live-scenes.json");
}

export function listLiveScenes(): LiveSceneEntry[] {
  return readRegistry().filter((entry) => fs.existsSync(entry.path));
}

export function getLiveScene(id: string): LiveSceneEntry | undefined {
  return readRegistry().find((entry) => entry.id === id && fs.existsSync(entry.path));
}

/**
 * Registers a wallpaper folder / .pkg (or any file inside the folder) as a
 * live scene. Returns the entry plus whether it was newly added.
 */
export function registerLiveScene(input: string, type?: WallpaperType): { entry: LiveSceneEntry; created: boolean } {
  let resolved = path.resolve(input);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`壁纸路径不存在: ${resolved}`);
  }
  if (!stat.isDirectory() && input.toLowerCase().endsWith(".pkg")) {
    // keep the pkg itself
  } else if (!stat.isDirectory()) {
    resolved = path.resolve(resolveSceneInput(resolved));
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`无法定位壁纸目录: ${input}`);
    }
  }

  const kind: LiveSceneKind = stat.isDirectory() ? "dir" : "pkg";
  if (kind === "pkg" && !/\.pkg$/i.test(resolved)) {
    throw new Error(`不是 Wallpaper Engine 场景包 (.pkg): ${resolved}`);
  }
  if (kind === "pkg") assertValidPkg(resolved);
  if (kind === "dir" && !hasSceneEntrypoint(resolved)) {
    throw new Error(
      `目录里没有 project.json / scene.pkg / scene.json / index.html: ${resolved}`,
    );
  }

  // Stable id per source location: the same folder re-imported reuses its
  // library entry (content is re-read by the engine on each mount).
  const id = crypto.createHash("md5").update(resolved.toLowerCase()).digest("hex").slice(0, 16);
  const displayName = liveDisplayName(resolved, kind);
  const entries = readRegistry();
  const existing = entries.find((entry) => entry.id === id);
  if (existing) {
    existing.path = resolved;
    existing.name = displayName;
    existing.kind = kind;
    existing.type = type ?? existing.type;
    writeRegistry(entries);
    return { entry: existing, created: false };
  }

  const entry: LiveSceneEntry = {
    id,
    path: resolved,
    name: displayName,
    kind,
    type: type ?? (kind === "pkg" ? "scene" : detectWallpaperType(resolved)),
    addedAt: Date.now(),
  };
  entries.push(entry);
  writeRegistry(entries);
  return { entry, created: true };
}

export function renameLiveScene(id: string, name: string): LiveSceneEntry | undefined {
  const entries = readRegistry();
  const entry = entries.find((item) => item.id === id);
  if (!entry) return undefined;
  entry.name = name.trim().slice(0, 60) || entry.name;
  writeRegistry(entries);
  return entry;
}

/** Removes only the registry entry — never the user's wallpaper files. */
export function removeLiveScene(id: string): boolean {
  const entries = readRegistry();
  const next = entries.filter((entry) => entry.id !== id);
  if (next.length === entries.length) return false;
  writeRegistry(next);
  return true;
}

/** The still image used for Monet colors and the engine's error fallback. */
export function previewImagePath(entry: LiveSceneEntry): string | undefined {
  const dir = entry.kind === "dir" ? entry.path : path.dirname(entry.path);
  return findFileIgnoreCase(dir, ["preview.jpg", "preview.jpeg", "preview.png", "preview.webp", "preview.gif"]);
}

/**
 * Last-resort source for wallpapers the engine cannot render: the workshop
 * preview GIF (animated) or image next to project.json / scene.pkg.
 */
export function findScenePreviewImage(input: string): { path: string; animated: boolean } | undefined {
  let resolved = path.resolve(input);
  if (!fs.existsSync(resolved)) return undefined;
  try {
    if (!fs.statSync(resolved).isDirectory()) {
      const narrowed = path.resolve(resolveSceneInput(resolved));
      if (fs.existsSync(narrowed) && fs.statSync(narrowed).isDirectory()) resolved = narrowed;
    }
  } catch {
    return undefined;
  }
  const dir = fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  const gif = findFileIgnoreCase(dir, ["preview.gif"]);
  if (gif) return { path: gif, animated: true };
  const image = findFileIgnoreCase(dir, ["preview.webp", "preview.png", "preview.jpg", "preview.jpeg"]);
  return image ? { path: image, animated: false } : undefined;
}

/**
 * Resolves a request path under a live scene to a file on disk. Rejects
 * traversal and anything outside the registered source.
 */
export function resolveLiveAsset(entry: LiveSceneEntry, rel: string): string | undefined {
  const parts = rel.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  if (parts.some((part) => part === "." || part === ".." || part.includes("\\") || part.includes(":"))) {
    return undefined;
  }
  const name = parts.join("/");

  if (entry.kind === "pkg") {
    const base = path.dirname(entry.path);
    const lower = name.toLowerCase();
    if (lower === "project.json") return findFileIgnoreCase(base, ["project.json"]);
    if (lower === path.basename(entry.path).toLowerCase()) return entry.path;
    if (lower === "scene.pkg" && path.basename(entry.path).toLowerCase() === "scene.pkg") return entry.path;
    // The engine page may show the workshop preview when rendering fails.
    if (/^preview\.(jpe?g|png|webp|gif)$/.test(lower)) return findFileIgnoreCase(base, [lower]);
    return undefined;
  }

  const target = path.resolve(entry.path, name);
  const root = path.resolve(entry.path);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  try {
    return fs.statSync(target).isFile() ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Synthesized project.json for a bare .pkg (Wallpaper Engine itself does not
 * need one, but all WebWallGL sources go through the project metadata).
 */
export function liveProjectJson(entry: LiveSceneEntry): string {
  if (entry.kind === "pkg") {
    return JSON.stringify({ type: "scene", file: path.basename(entry.path), title: entry.name });
  }
  return JSON.stringify({ type: entry.type === "web" ? "web" : "scene", file: "scene.pkg", title: entry.name });
}

// --- internals ---------------------------------------------------------------

function hasSceneEntrypoint(dir: string): boolean {
  return Boolean(
    findFileIgnoreCase(dir, ["project.json", "scene.pkg", "scene.json", "index.html"]),
  );
}

/** Workshop pkgs are all called scene.pkg; the folder name identifies them. */
function liveDisplayName(resolved: string, kind: LiveSceneKind): string {
  if (kind === "dir") return path.basename(resolved);
  const stem = path.basename(resolved, path.extname(resolved));
  if (stem.toLowerCase() === "scene") {
    return path.basename(path.dirname(resolved)) || stem;
  }
  return stem;
}

/** The engine would reject this at mount time; fail the import early instead. */
function assertValidPkg(file: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(24);
    const read = fs.readSync(fd, head, 0, head.length, 0);
    if (read < 16) throw new Error(`不是有效的 scene.pkg(文件过小): ${file}`);
    const magicLen = head.readUInt32LE(0);
    if (magicLen < 4 || magicLen > 16 || read < 4 + magicLen) {
      throw new Error(`不是有效的 scene.pkg(魔数长度异常): ${file}`);
    }
    const magic = head.subarray(4, 4 + magicLen).toString("ascii");
    if (!magic.startsWith("PKGV")) {
      throw new Error(`不是有效的 scene.pkg(魔数: ${magic}): ${file}`);
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function findFileIgnoreCase(dir: string, names: string[]): string | undefined {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!wanted.has(entry.toLowerCase())) continue;
    const full = path.join(dir, entry);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      /* unreadable */
    }
  }
  return undefined;
}

function readRegistry(): LiveSceneEntry[] {
  try {
    const file = registryFile();
    const stat = fs.statSync(file);
    // The engine fetches many assets while a scene loads; avoid re-reading and
    // re-parsing the registry file for every request.
    if (registryCache && registryCache.mtimeMs === stat.mtimeMs && registryCache.size === stat.size) {
      return registryCache.entries;
    }
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(raw)) return [];
    const entries = raw.filter(
      (entry): entry is LiveSceneEntry =>
        Boolean(entry) &&
        typeof entry.id === "string" &&
        typeof entry.path === "string" &&
        typeof entry.name === "string" &&
        (entry.kind === "dir" || entry.kind === "pkg"),
    );
    registryCache = { mtimeMs: stat.mtimeMs, size: stat.size, entries };
    return entries;
  } catch {
    return [];
  }
}

function writeRegistry(entries: LiveSceneEntry[]): void {
  fs.mkdirSync(dataDir(), { recursive: true });
  const file = registryFile();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2));
  fs.renameSync(tmp, file);
  try {
    const stat = fs.statSync(file);
    registryCache = { mtimeMs: stat.mtimeMs, size: stat.size, entries };
  } catch {
    registryCache = undefined;
  }
}

let registryCache: { mtimeMs: number; size: number; entries: LiveSceneEntry[] } | undefined;
// --- renderer page -----------------------------------------------------------

/** URL of the iframe that renders the scene (identity: id only). */
export function liveSceneViewUrl(entry: LiveSceneEntry, apiPort: number): string {
  return `http://127.0.0.1:${apiPort}/wwgl/view.html?id=${entry.id}`;
}

/**
 * The engine page: loads WebWallGL from the serve origin and mounts the scene
 * into a full-viewport canvas. Runs in a cross-origin iframe, so wallpaper
 * SceneScript cannot reach the ZCode renderer's globals; it only posts status
 * messages to the parent.
 */
export function buildLiveSceneViewHtml(): string {
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: transparent; }
  #host { position: fixed; inset: 0; background: transparent; }
</style>
<script defer src="/wwgl/webwallgl.global.min.js"></script>
</head><body>
<div id="host"></div>
<script>
(function () {
  var params = new URLSearchParams(location.search);
  var id = params.get("id") || "";
  var base = "/media/wwgl/" + encodeURIComponent(id);
  var fit = params.get("fit") === "contain" ? "contain" : "cover";
  var scripts = params.get("scripts") !== "0";
  var instance = null;
  var pendingFit = null;
  function setState(state) { window.__zbWwglState = state; }
  function send(type, data) {
    try {
      var msg = Object.assign({ __zcodeBeautify: true, type: type }, data || {});
      if (parent !== window) parent.postMessage(msg, "*");
    } catch (e) { /* parent gone */ }
  }
  function applyFit(value) {
    if (value !== "contain" && value !== "cover") return;
    pendingFit = value;
    if (instance) { try { instance.setFit(value); } catch (e) { /* remount pending */ } }
  }
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.__zcodeBeautify !== true) return;
    if (data.type === "wwgl-fit") applyFit(data.fit);
  });
  function showPreview(message) {
    var names = ["preview.jpg", "preview.png", "preview.webp"];
    (function next(i) {
      if (i >= names.length) { setState("error"); return; }
      fetch(base + "/" + names[i]).then(function (res) {
        if (!res.ok) throw new Error("no preview");
        return res.blob();
      }).then(function (blob) {
        document.body.style.background = 'url("' + URL.createObjectURL(blob) + '") center / cover no-repeat';
        setState("preview");
      }).catch(function () { next(i + 1); });
    })(0);
    send("wwgl-error", { message: message });
  }
  function boot() {
    if (!window.WebWallGL || typeof window.WebWallGL.mount !== "function") {
      showPreview("渲染引擎加载失败");
      return;
    }
    var host = document.getElementById("host");
    window.WebWallGL.mount(host, {
      source: window.WebWallGL.httpSource(base),
      fit: fit,
      // A wallpaper sits behind translucent UI: 30 fps and CSS-pixel backing
      // store keep the GPU cost down without looking soft.
      fps: 30,
      renderDpr: 1,
      volume: 0,
      autoplay: true,
      scripts: scripts,
      autoQuality: true,
      fadeIn: true,
      mountTimeoutMs: 60000
    }).then(function (inst) {
      instance = inst;
      window.__zbWwglInstance = inst;
      if (pendingFit) { try { inst.setFit(pendingFit); } catch (e) {} }
      setState("ready");
      send("wwgl-ready");
      document.addEventListener("visibilitychange", function () {
        try { if (document.hidden) inst.pause(); else inst.resume(); } catch (e) {}
      });
    }).catch(function (err) {
      showPreview("场景渲染失败: " + (err && err.message ? err.message : String(err)));
    });
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
</script>
</body></html>`;
}
