/** T11 verification: serve-mode wallpaper URL payloads, MIME, stale temp cleanup. */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { buildPayload, DEFAULT_CONFIG } from "../src/core/inject.js";
import { buildBootstrapScript } from "../src/core/cdp.js";
import { cleanupStaleTemps, getCachePath, scenesCacheRoot } from "../src/core/cacheManager.js";
import { loadWallpaper } from "../src/core/monet.js";
import { sendMediaFile } from "../src/core/media.js";

process.env.ZCODE_BEAUTIFY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "t11-"));

let failed = 0;
function check(label: string, cond: boolean, extra = "") {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${extra ? ` (${extra})` : ""}`);
}

const assets = await loadWallpaper("./test/fixtures/sample.jpg");
const URL_SRC = "http://127.0.0.1:9223/media/wallpaper?v=123";
const cfg = { ...DEFAULT_CONFIG, wallpaperPath: "C:/x.jpg", monet: true, wallpaperVisible: true };

// --- serve-mode payload: URL instead of an inline data URI -------------------
const payload = buildPayload(cfg, assets, { wallpaperUrl: URL_SRC });
check("payload uses the served wallpaper URL", payload.wallpaperDataUri === URL_SRC);
check("CSS still carries the Monet tokens", payload.css.includes("--color-primary"));
const bootstrap = buildBootstrapScript({
  css: payload.css,
  wallpaperDataUri: payload.wallpaperDataUri,
  videoSrc: payload.videoSrc,
  fit: payload.fit,
});
check("bootstrap embeds the URL", bootstrap.includes(URL_SRC));
check("bootstrap carries no data URI", !bootstrap.includes("data:image"));

// URL changes must not be swallowed by the no-op guard.
check("bootstrap guards on the wallpaper source", bootstrap.includes("wallpaperSrc"));

// --- no colors available: wallpaper still shows with native translucency ----
const noAssets = buildPayload(cfg, undefined, { wallpaperUrl: URL_SRC });
check("URL kept without Monet assets", noAssets.wallpaperDataUri === URL_SRC);
check("transparency fallback keeps the wallpaper visible", noAssets.css.includes("--color-background:transparent"));

// Undecodable image without URL (CLI path): still translucent, no layer source.
const undecodable = buildPayload(cfg, undefined);
check("undecodable image has no source", undecodable.wallpaperDataUri === undefined);
check("undecodable image still gets transparency", undecodable.css.includes("--color-background:transparent"));

// --- hidden wallpaper never sends the source --------------------------------
const hidden = buildPayload({ ...cfg, wallpaperVisible: false }, assets, { wallpaperUrl: URL_SRC });
check("hidden wallpaper has no source", hidden.wallpaperDataUri === undefined);

// --- stale temp cleanup (interrupted import leftovers) ----------------------
const hash = "a".repeat(32);
const tmpLoop = getCachePath(hash) + ".tmp.mp4";
const raw = path.join(path.dirname(getCachePath(hash)), "raw-123.mp4");
fs.mkdirSync(path.dirname(tmpLoop), { recursive: true });
fs.writeFileSync(tmpLoop, "partial");
fs.writeFileSync(raw, "partial");
const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
fs.utimesSync(tmpLoop, old, old);
fs.utimesSync(raw, old, old);
const freshTmp = path.join(path.dirname(getCachePath(hash)), "raw-live.mp4");
fs.writeFileSync(freshTmp, "in progress");
const removed = cleanupStaleTemps();
check("stale tmp removed", !fs.existsSync(tmpLoop), `removed=${removed}`);
check("stale raw removed", !fs.existsSync(raw));
check("fresh tmp kept (may belong to a live import)", fs.existsSync(freshTmp));
check("scenes root created", scenesCacheRoot().length > 0);

// --- media MIME --------------------------------------------------------------
const jpg = path.resolve("./test/fixtures/sample.jpg");
const server = http.createServer((req, res) => { sendMediaFile(req, res, jpg); });
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
const headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
  http.get(`http://127.0.0.1:${port}/x`, (res) => { res.resume(); resolve(res.headers); }).on("error", reject);
});
server.close();
check("jpg served as image/jpeg", headers["content-type"] === "image/jpeg", String(headers["content-type"]));
check("range support advertised", headers["accept-ranges"] === "bytes");

fs.rmSync(process.env.ZCODE_BEAUTIFY_DATA_DIR!, { recursive: true, force: true });

if (failed > 0) { console.error(`T11 FAIL (${failed})`); process.exit(1); }
console.log("T11 PASS");