/** T12 verification: WE-free live scenes (registry, asset safety, injection payload). */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

process.env.ZCODE_BEAUTIFY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "t12-"));
const tmp = process.env.ZCODE_BEAUTIFY_DATA_DIR!;

const {
  registerLiveScene,
  listLiveScenes,
  getLiveScene,
  renameLiveScene,
  removeLiveScene,
  previewImagePath,
  findScenePreviewImage,
  resolveLiveAsset,
  liveProjectJson,
  liveSceneViewUrl,
  buildLiveSceneViewHtml,
} = await import("../src/core/liveScenes.js");
const { buildPayload, DEFAULT_CONFIG } = await import("../src/core/inject.js");
const { buildBootstrapScript, buildResetScript } = await import("../src/core/cdp.js");

let failed = 0;
function check(label: string, cond: boolean, extra = "") {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? ` (${extra})` : ""}`);
}

// --- registry ----------------------------------------------------------------
const sceneDir = path.join(tmp, "my scene");
fs.mkdirSync(sceneDir, { recursive: true });
fs.writeFileSync(path.join(sceneDir, "project.json"), JSON.stringify({ type: "scene", file: "scene.json" }));
fs.writeFileSync(path.join(sceneDir, "scene.json"), JSON.stringify({ general: {}, objects: [] }));
fs.writeFileSync(path.join(sceneDir, "preview.gif"), "GIF89a");
const first = registerLiveScene(sceneDir);
check("dir registers as live scene", first.entry.kind === "dir" && first.entry.type === "scene");
check("dir registration is new", first.created);
const again = registerLiveScene(path.join(sceneDir, "preview.gif"));
check("registering a file inside reuses the entry", !again.created && again.entry.id === first.entry.id);
check("list contains the scene", listLiveScenes().some((e) => e.id === first.entry.id));
check("preview image detected", previewImagePath(first.entry) === path.join(sceneDir, "preview.gif"));
check("fallback preview animation flagged", findScenePreviewImage(sceneDir)?.animated === true);

// pkg with a valid header (magic length + PKGV version + zero entries)
const pkgDir = path.join(tmp, "pkg only");
fs.mkdirSync(pkgDir, { recursive: true });
const pkg = path.join(pkgDir, "scene.pkg");
const pkgBytes = Buffer.alloc(16);
pkgBytes.writeUInt32LE(8, 0);
pkgBytes.write("PKGV0012", 4, "ascii");
pkgBytes.writeUInt32LE(0, 12);
fs.writeFileSync(pkg, pkgBytes);
const pkgEntry = registerLiveScene(pkg).entry;
check("valid pkg registers", pkgEntry.kind === "pkg");
check("synthesized project.json points at the pkg", liveProjectJson(pkgEntry).includes("scene.pkg"));
check("pkg project.json is absent on disk", resolveLiveAsset(pkgEntry, "project.json") === undefined);

const badPkg = path.join(tmp, "bad.pkg");
fs.writeFileSync(badPkg, "not a pkg at all");
let rejected = false;
try { registerLiveScene(badPkg); } catch { rejected = true; }
check("invalid pkg rejected before import", rejected);

// --- asset safety ------------------------------------------------------------
check("traversal rejected", resolveLiveAsset(first.entry, "../config.json") === undefined);
check("absolute path rejected", resolveLiveAsset(first.entry, "C:/Windows/win.ini") === undefined);
check("project.json served from the dir", resolveLiveAsset(first.entry, "project.json") === path.join(sceneDir, "project.json"));
check("nested asset served", resolveLiveAsset({ ...first.entry, path: sceneDir }, "project.json") !== undefined);

// --- rename / remove ---------------------------------------------------------
renameLiveScene(first.entry.id, "重命名场景");
check("rename persists", getLiveScene(first.entry.id)?.name === "重命名场景");
check("remove drops the entry", removeLiveScene(first.entry.id) && !getLiveScene(first.entry.id));
check("remove never touches user files", fs.existsSync(path.join(sceneDir, "project.json")));

// --- injection payload -------------------------------------------------------
const liveUrl = liveSceneViewUrl(pkgEntry, 9223);
const payload = buildPayload(
  { ...DEFAULT_CONFIG, mediaType: "scene-live", liveSceneId: pkgEntry.id, wallpaperVisible: true },
  undefined,
  { liveSceneUrl: liveUrl },
);
check("payload carries the live scene URL", payload.liveSceneSrc === liveUrl);
check("live payload has no image/video source", !payload.wallpaperDataUri && !payload.videoSrc);
check("css styles the live iframe", payload.css.includes("zcode-beautify-wallpaper > iframe"));
const bootstrap = buildBootstrapScript({
  css: payload.css,
  wallpaperDataUri: payload.wallpaperDataUri,
  videoSrc: payload.videoSrc,
  liveSceneSrc: payload.liveSceneSrc,
  fit: payload.fit,
});
check("bootstrap creates the live iframe", bootstrap.includes("'-live'"));
check("live iframe is sandboxed", bootstrap.includes("allow-scripts allow-same-origin"));
check("fit changes are posted, not navigated", bootstrap.includes("wwgl-fit"));
check("bootstrap guards on the live source", bootstrap.includes("liveSrc"));
check("reset removes the live iframe", buildResetScript().includes("'-live'"));
check("hidden wallpaper drops the live source", buildPayload(
  { ...DEFAULT_CONFIG, mediaType: "scene-live", liveSceneId: pkgEntry.id, wallpaperVisible: false },
  undefined,
  { liveSceneUrl: liveUrl },
).liveSceneSrc === undefined);

// --- engine page -------------------------------------------------------------
const { buildPanelScript } = await import("../src/panel/panelScript.js");
const panel = buildPanelScript(9223);
check("panel lists live scenes", panel.includes("lib.lives"));
check("panel surfaces engine failures", panel.includes("wwgl-error"));
check("panel mentions the WE-free route", panel.includes("无需 Wallpaper Engine"));

const html = buildLiveSceneViewHtml();
check("engine page loads the vendored bundle", html.includes("/wwgl/webwallgl.global.min.js"));
check("engine page mounts from the asset route", html.includes("/media/wwgl/"));
check("engine page reports errors to the parent", html.includes("wwgl-error"));
check("engine page pauses when hidden", html.includes("visibilitychange"));

// For the headless-browser probe: write the exact bootstrap this plugin injects.
const outDir = path.resolve("./test/out");
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "live-bootstrap.js"), bootstrap);
fs.writeFileSync(path.join(outDir, "live-bootstrap.url"), liveUrl);
console.log("wrote test/out/live-bootstrap.js");

fs.rmSync(tmp, { recursive: true, force: true });
if (failed > 0) { console.error(`T12 FAIL (${failed})`); process.exit(1); }
console.log("T12 PASS");