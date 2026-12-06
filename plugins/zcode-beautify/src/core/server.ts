/**
 * `serve` mode: a localhost-only control API plus persistent injection
 * sessions.
 *
 * The injected settings panel (src/panel) talks to this API to read and change
 * the live configuration. Injection connections are held open so that
 * Page.addScriptToEvaluateOnNewDocument keeps re-running across renderer
 * reloads for as long as this process lives — no polling reinjection needed
 * while a session is healthy.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  CdpConnection,
  buildBootstrapScript,
  buildResetScript,
  listTargets,
  pickRendererTargets,
} from "./cdp.js";
import { buildPayload, DEFAULT_CONFIG, type BeautifyConfig } from "./inject.js";
import { loadWallpaperAssets, type WallpaperAssets } from "./monet.js";
import { isAbortError } from "./abort.js";
import { buildPanelScript } from "../panel/panelScript.js";
import { dataDir, loadConfig, saveConfig } from "./launch.js";
import { sendMediaFile } from "./media.js";
import { importScene, resolveSceneInput, MissingDependencyError, type SceneImportResult } from "./scenePipeline.js";
import { checkWallpaperEngine, getInstallGuide } from "./dependencyCheck.js";
import { scenesCacheRoot } from "./cacheManager.js";
import { detectWallpaperType } from "./wallpaperType.js";
import {
  buildLiveSceneViewHtml,
  findScenePreviewImage,
  getLiveScene,
  listLiveScenes,
  liveProjectJson,
  liveSceneViewUrl,
  previewImagePath,
  registerLiveScene,
  removeLiveScene,
  renameLiveScene,
  resolveLiveAsset,
  type LiveSceneEntry,
} from "./liveScenes.js";

const MAX_WALLPAPER_BYTES = 20 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_WALLPAPER_BYTES + 1024 * 1024;
const POLL_MS = 1500;
/** Monet only needs colors, not a printable copy: a small working image is plenty. */
const ASSET_MAX_DIMENSION = 640;
/** Hard ceiling for one import job; aborting cleans up its temp files/window. */
const IMPORT_TIMEOUT_MS = 15 * 60 * 1000;

export interface ServeOptions {
  cdpPort: number;
  apiPort: number;
}

interface HeldSession {
  conn: CdpConnection;
  themeScriptId?: string;
}

// One decoded image + extracted theme, reused across slider updates so the
// panel feels instant. Invalidated whenever the wallpaper file changes.
let cachedAssets: { file: string; mtimeMs: number; assets: WallpaperAssets } | undefined;
// Slider changes can arrive while a cold extraction is still running; share
// the one worker instead of spawning several decodes of the same image.
let pendingAssets: {
  file: string;
  mtimeMs: number;
  promise: Promise<WallpaperAssets | undefined>;
} | undefined;

async function getAssets(config: BeautifyConfig): Promise<WallpaperAssets | undefined> {
  const sourcePath = assetSourcePath(config);
  if (!sourcePath || !fs.existsSync(sourcePath)) return undefined;
  const mtimeMs = fs.statSync(sourcePath).mtimeMs;
  if (cachedAssets?.file === sourcePath && cachedAssets.mtimeMs === mtimeMs) {
    return cachedAssets.assets;
  }
  if (pendingAssets?.file === sourcePath && pendingAssets.mtimeMs === mtimeMs) {
    return pendingAssets.promise;
  }
  // Runs in a worker: decoding a large photo used to block the event loop,
  // which is why the panel and progress polling froze on wallpaper changes.
  const promise = loadWallpaperAssets(sourcePath, {
    maxDimension: ASSET_MAX_DIMENSION,
    needDataUri: false,
  })
    .then((assets) => {
      cachedAssets = { file: sourcePath, mtimeMs, assets };
      return assets;
    })
    .catch(() => undefined) // undecodable wallpaper: inject without Monet rather than not at all
    .finally(() => {
      if (pendingAssets?.promise === promise) pendingAssets = undefined;
    });
  pendingAssets = { file: sourcePath, mtimeMs, promise };
  return promise;
}

/**
 * In serve mode the wallpaper image is streamed by this API instead of being
 * embedded as a data URI. Every settings push then stays a few KB (blur/dim/
 * monet updates no longer resend megabytes into the renderer every 300 ms),
 * and the wallpaper still shows when Monet extraction fails.
 */
function wallpaperMediaUrl(config: BeautifyConfig, apiPort: number): string | undefined {
  const p = config.wallpaperPath;
  if (!p || config.mediaType === "video" || config.mediaType === "scene-live" || !fs.existsSync(p)) {
    return undefined;
  }
  try {
    return `http://127.0.0.1:${apiPort}/media/wallpaper?v=${Math.round(fs.statSync(p).mtimeMs)}`;
  } catch {
    return undefined;
  }
}

/**
 * The still image used for Monet colors: the loop's poster for captured
 * scenes, the workshop preview for WE-free live scenes, the image itself
 * otherwise.
 */
function assetSourcePath(config: BeautifyConfig): string | undefined {
  const p = config.wallpaperPath;
  if (!p || !fs.existsSync(p)) return undefined;
  if (config.mediaType === "scene-live") {
    const entry = config.liveSceneId ? getLiveScene(config.liveSceneId) : undefined;
    return entry ? previewImagePath(entry) : undefined;
  }
  // jimp can't decode a loop video; the poster frame next to it has the colors.
  if (config.mediaType === "video") return path.join(path.dirname(p), "poster.jpg");
  return p;
}

function liveSceneUrlFor(config: BeautifyConfig, apiPort: number): string | undefined {
  if (config.mediaType !== "scene-live" || !config.liveSceneId) return undefined;
  const entry = getLiveScene(config.liveSceneId);
  return entry ? liveSceneViewUrl(entry, apiPort) : undefined;
}

/** vendor/webwallgl next to the plugin root (dist/cli.js → ../vendor). */
function webwallglDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "..", "vendor", "webwallgl"),
    path.join(here, "..", "..", "vendor", "webwallgl"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "webwallgl.global.min.js"))) return candidate;
  }
  return candidates[0];
}

function currentConfig(): BeautifyConfig {
  return { ...DEFAULT_CONFIG, ...loadConfig() };
}

function backupFile(): string {
  return path.join(dataDir(), "config.backup.json");
}

function hasBackup(): boolean {
  return fs.existsSync(backupFile());
}

function publicConfig(config: BeautifyConfig) {
  return {
    blur: config.blur,
    dim: config.dim,
    monet: config.monet,
    wallpaperVisible: config.wallpaperVisible,
    fit: config.fit,
    wallpaperSet: Boolean(config.wallpaperPath && fs.existsSync(config.wallpaperPath)),
    hasBackup: hasBackup(),
    cdpPort: config.port,
    mediaType: config.mediaType ?? "image",
    sceneHash: config.sceneHash,
    liveSceneId: config.liveSceneId,
  };
}

function sanitize(body: any): Partial<BeautifyConfig> {
  const out: Partial<BeautifyConfig> = {};
  if (typeof body?.blur === "number" && body.blur >= 0 && body.blur <= 100) out.blur = body.blur;
  if (typeof body?.dim === "number" && body.dim >= 0 && body.dim <= 100) out.dim = body.dim;
  if (typeof body?.monet === "boolean") out.monet = body.monet;
  if (typeof body?.wallpaperVisible === "boolean") out.wallpaperVisible = body.wallpaperVisible;
  if (body?.fit === "cover" || body?.fit === "contain" || body?.fit === "smart") out.fit = body.fit;
  return out;
}

// --- scene import job (one at a time; the panel polls for progress) ----------

interface ImportJob {
  /** Monotonic id; a cancelled/aborted job may not overwrite its successor. */
  token: number;
  running: boolean;
  stage: string;
  detail?: string;
  error?: string;
  guide?: string;
  result?: {
    loopPath: string;
    posterPath: string;
    hash: string;
    fromCache: boolean;
    /** "gif" / "video" / "image" when a workshop preview replaced a scene. */
    preview?: string;
    /** True when the scene is rendered live by the built-in WebGL engine. */
    live?: boolean;
    liveId?: string;
  };
}

let importSeq = 0;
let importJob: ImportJob = { token: 0, running: false, stage: "idle" };
/** Controller of the running import; the cancel endpoint aborts it. */
let importAbort: AbortController | undefined;
let importTimeout: NodeJS.Timeout | undefined;

// --- injection session management -------------------------------------------

const held = new Map<string, HeldSession>();

async function registerScript(
  session: HeldSession,
  source: string
): Promise<string> {
  const { identifier } = await session.conn.send("Page.addScriptToEvaluateOnNewDocument", { source });
  return identifier;
}

async function holdSession(
  target: { id: string; webSocketDebuggerUrl?: string },
  config: BeautifyConfig,
  apiPort: number
): Promise<void> {
  if (!target.webSocketDebuggerUrl) return;
  const conn = await CdpConnection.connect(target.webSocketDebuggerUrl);
  await conn.send("Page.enable");
  const session: HeldSession = { conn };

  const assets = await getAssets(config);
  const payload = buildPayload(config, assets, {
    wallpaperUrl: wallpaperMediaUrl(config, apiPort),
    liveSceneUrl: liveSceneUrlFor(config, apiPort),
  });
  const bootstrap = buildBootstrapScript({
    css: payload.css,
    wallpaperDataUri: payload.wallpaperDataUri,
    videoSrc: payload.videoSrc,
    liveSceneSrc: payload.liveSceneSrc,
    fit: payload.fit,
  });
  const { identifier } = await conn.send("Page.addScriptToEvaluateOnNewDocument", {
    source: bootstrap,
  });
  session.themeScriptId = identifier;
  await conn.send("Runtime.evaluate", { expression: bootstrap, returnByValue: true });

  const panelScript = buildPanelScript(apiPort);
  await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: panelScript });
  await conn.send("Runtime.evaluate", { expression: panelScript, returnByValue: true });

  held.set(target.id, session);
}

/** Re-evaluates the theme bootstrap in every live session after a config change. */
async function pushConfigToSessions(
  config: BeautifyConfig,
  apiPort: number,
  opts: { skipAssets?: boolean } = {},
): Promise<number> {
  const assets = opts.skipAssets ? undefined : await getAssets(config);
  const payload = buildPayload(config, assets, {
    wallpaperUrl: wallpaperMediaUrl(config, apiPort),
    liveSceneUrl: liveSceneUrlFor(config, apiPort),
  });
  const bootstrap = buildBootstrapScript({
    css: payload.css,
    wallpaperDataUri: payload.wallpaperDataUri,
    videoSrc: payload.videoSrc,
    liveSceneSrc: payload.liveSceneSrc,
    fit: payload.fit,
  });
  let ok = 0;
  for (const [id, session] of held) {
    try {
      if (session.themeScriptId) {
        await session.conn
          .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: session.themeScriptId })
          .catch(() => {});
      }
      session.themeScriptId = await registerScript(session, bootstrap);
      await session.conn.send("Runtime.evaluate", { expression: bootstrap, returnByValue: true });
      ok++;
    } catch {
      session.conn.close();
      held.delete(id);
    }
  }
  return ok;
}

/**
 * Pushes a wallpaper/config change immediately (wallpaper URL only) and
 * refines Monet colors in the background once the worker finishes. Decoding a
 * 12 MP photo takes ~1 s; making the panel wait for it read as "stuck".
 */
async function pushFastThenColors(
  config: BeautifyConfig,
  apiPort: number,
  currentConfig: () => BeautifyConfig,
): Promise<number> {
  const windows = await pushConfigToSessions(config, apiPort, { skipAssets: true }).catch(() => 0);
  void (async () => {
    const assets = await getAssets(config).catch(() => undefined);
    if (!assets) return;
    const now = currentConfig();
    // Only refine if the user has not changed the wallpaper meanwhile.
    if (now.wallpaperPath !== config.wallpaperPath || now.mediaType !== config.mediaType) return;
    if (!now.monet) return;
    await pushConfigToSessions(now, apiPort).catch(() => 0);
  })();
  return windows;
}

async function poll(config: BeautifyConfig, apiPort: number): Promise<void> {
  try {
    const targets = pickRendererTargets(await listTargets(config.port));
    const current = new Set(targets.map((t) => t.id));
    for (const t of targets) {
      if (!held.has(t.id)) {
        try {
          await holdSession(t, config, apiPort);
          console.log(`serve: panel + theme injected into "${t.title}" (${t.id})`);
        } catch {
          /* retry next tick */
        }
      }
    }
    for (const id of [...held.keys()]) {
      if (!current.has(id)) {
        held.get(id)!.conn.close();
        held.delete(id);
      }
    }
  } catch {
    /* CDP not reachable; keep polling */
  }
}

// --- HTTP API ----------------------------------------------------------------

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  // The client can vanish mid-request (panel closed, renderer reloaded); a
  // write to a dead socket must not escape as a rejection.
  try {
    res.writeHead(code, {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end(JSON.stringify(body));
  } catch {
    /* response already finished or socket gone */
  }
}

/** True when another `serve` of this plugin already owns the port. */
export async function existingServePid(apiPort: number): Promise<number | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
    const body = (await res.json()) as { service?: string; pid?: number };
    return body?.service === "zcode-beautify" ? body.pid : undefined;
  } catch {
    return undefined;
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const IMAGE_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/bmp": ".bmp",
};

export async function startServe(opts: ServeOptions): Promise<void> {
  const { cdpPort, apiPort } = opts;

  // `serve --port N` must win over the port stored in the config file: reading
  // the merged config alone silently dialed the stored port while still
  // printing the flag's value.
  const runtimeConfig = (): BeautifyConfig => ({ ...currentConfig(), port: cdpPort });
  /** What actually goes to disk — the CLI's --port is not a persisted setting. */
  const persisted = (config: BeautifyConfig): BeautifyConfig => ({
    ...config,
    port: currentConfig().port,
  });

  const already = await existingServePid(apiPort);
  if (already !== undefined) {
    throw new Error(
      `a beautify service is already running on http://127.0.0.1:${apiPort} (pid ${already}) — ` +
        `open its panel, or stop that process first`
    );
  }

  // A request handler that rejects would otherwise take the whole process down
  // (unhandled rejection), killing every held injection session with it.
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      try {
        res.destroy();
      } catch {
        /* socket gone */
      }
    });
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (req.method === "OPTIONS") {
        sendJson(res, 204, {});
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/config") {
        sendJson(res, 200, publicConfig(runtimeConfig()));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/config") {
        const patch = sanitize(JSON.parse(await readBody(req)));
        const config = { ...runtimeConfig(), ...patch };
        saveConfig(persisted(config));
        const windows = await pushConfigToSessions(config, apiPort).catch(() => 0);
        sendJson(res, 200, { ok: true, windows, ...publicConfig(config) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/wallpaper") {
        const body = JSON.parse(await readBody(req));
        const dataUri = typeof body?.dataUri === "string" ? body.dataUri : "";
        const m = /^data:(image\/(?:jpeg|png|webp|gif|bmp));base64,(.+)$/.exec(dataUri);
        if (!m) throw new Error("dataUri must be a base64 image data URI");
        const bytes = Buffer.from(m[2], "base64");
        if (bytes.length > MAX_WALLPAPER_BYTES) {
          throw new Error(`image too large (max ${MAX_WALLPAPER_BYTES / 1024 / 1024} MB)`);
        }
        const config = runtimeConfig();
        fs.mkdirSync(dataDir(), { recursive: true });
        const dest = path.join(dataDir(), "wallpaper" + IMAGE_EXT[m[1]]);
        fs.writeFileSync(dest, bytes);
        // The old image's colors are stale; the push below repopulates them in
        // the worker while the renderer gets the new wallpaper URL.
        cachedAssets = undefined;
        saveConfig(persisted({ ...config, wallpaperPath: dest, mediaType: "image", sceneHash: undefined, sceneVideoUrl: undefined, liveSceneId: undefined }));
        const windows = await pushFastThenColors(
          { ...config, wallpaperPath: dest, mediaType: "image", sceneHash: undefined, sceneVideoUrl: undefined },
          apiPort,
          runtimeConfig,
        );
        sendJson(res, 200, { ok: true, windows, ...publicConfig({ ...config, wallpaperPath: dest }) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/reset") {
        const stored = loadConfig();
        // Back up the wallpaper config so /api/restore can bring it back
        // without re-importing the image.
        if (stored.wallpaperPath && fs.existsSync(stored.wallpaperPath)) {
          fs.mkdirSync(dataDir(), { recursive: true });
          fs.writeFileSync(backupFile(), JSON.stringify(stored));
        }
        for (const [id, session] of held) {
          try {
            if (session.themeScriptId) {
              await session.conn
                .send("Page.removeScriptToEvaluateOnNewDocument", { identifier: session.themeScriptId })
                .catch(() => {});
              session.themeScriptId = undefined;
            }
            await session.conn.send("Runtime.evaluate", { expression: buildResetScript() });
          } catch {
            session.conn.close();
            held.delete(id);
          }
        }
        saveConfig({ ...stored, wallpaperPath: undefined, mediaType: undefined, sceneHash: undefined, sceneVideoUrl: undefined, liveSceneId: undefined });
        cachedAssets = undefined;
        sendJson(res, 200, { ok: true, hasBackup: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/restore") {
        let saved: Partial<BeautifyConfig>;
        try {
          saved = JSON.parse(fs.readFileSync(backupFile(), "utf8"));
        } catch {
          throw new Error("no wallpaper backup available");
        }
        const config: BeautifyConfig = { ...DEFAULT_CONFIG, ...saved };
        saveConfig(config);
        const windows = await pushFastThenColors(config, apiPort, runtimeConfig);
        sendJson(res, 200, { ok: true, windows, ...publicConfig(config) });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, { ok: true, service: "zcode-beautify", pid: process.pid });
        return;
      }

      // --- scene wallpaper import -------------------------------------------

      // Opens a native file dialog and returns the picked path. The panel is
      // a web page and cannot see absolute paths (browser security), but this
      // local serve process can — so the dialog lives here.
      if (req.method === "POST" && url.pathname === "/api/pick-scene") {
        const picked = await pickFileViaDialog();
        sendJson(res, 200, { ok: Boolean(picked), path: picked });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/import-scene") {
        const body = JSON.parse(await readBody(req));
        const scenePath = typeof body?.path === "string" ? body.path.trim() : "";
        if (!scenePath) throw new Error("path is required");
        if (importJob.running) {
          sendJson(res, 409, { error: "另一个导入任务正在运行", stage: importJob.stage });
          return;
        }

        const token = ++importSeq;
        const controller = new AbortController();
        importAbort = controller;
        importJob = { token, running: true, stage: "starting" };

        const setStage = (stage: string, detail?: string): void => {
          if (importJob.token !== token) return; // superseded by cancel + restart
          importJob.stage = stage;
          importJob.detail = detail;
        };

        // A stuck WE window / encode must not leave the panel polling forever.
        importTimeout = setTimeout(() => {
          if (importJob.token !== token || !importJob.running) return;
          importJob = {
            token,
            running: false,
            stage: "error",
            error: `导入超时(${Math.round(IMPORT_TIMEOUT_MS / 60000)} 分钟),已停止 — 可重试,或改用更短的视频壁纸`,
          };
          controller.abort();
        }, IMPORT_TIMEOUT_MS);

        // Fire-and-forget: the panel polls /api/import-status for progress.
        const finishTimers = (): void => {
          if (importTimeout) {
            clearTimeout(importTimeout);
            importTimeout = undefined;
          }
          if (importAbort === controller) importAbort = undefined;
        };

        const adoptLiveScene = (entry: LiveSceneEntry): void => {
          const config = runtimeConfig();
          const next: BeautifyConfig = {
            ...config,
            mediaType: "scene-live",
            liveSceneId: entry.id,
            wallpaperPath: entry.path,
            sceneHash: undefined,
            sceneVideoUrl: undefined,
            apiPort,
          };
          saveConfig(persisted(next));
          cachedAssets = undefined;
          if (importJob.token === token) {
            importJob = {
              token,
              running: false,
              stage: "done",
              result: {
                loopPath: entry.path,
                posterPath: previewImagePath(entry) ?? "",
                hash: entry.id,
                fromCache: false,
                live: true,
                liveId: entry.id,
              },
            };
          }
          finishTimers();
          void pushFastThenColors(next, apiPort, runtimeConfig);
        };

        const adoptVideoScene = async (result: SceneImportResult): Promise<void> => {
          if (importJob.token !== token || controller.signal.aborted) {
            finishTimers();
            return;
          }
          const config = runtimeConfig();
          const next: BeautifyConfig = {
            ...config,
            mediaType: "video",
            sceneHash: result.hash,
            liveSceneId: undefined,
            wallpaperPath: result.loopPath,
            apiPort,
            sceneVideoUrl: `http://127.0.0.1:${apiPort}/media/scene/${result.hash}.mp4`,
          };
          saveConfig(persisted(next));
          if (importJob.token === token) {
            importJob = {
              token,
              running: false,
              stage: "done",
              result: {
                loopPath: result.loopPath,
                posterPath: result.posterPath,
                hash: result.hash,
                fromCache: result.fromCache,
              },
            };
          }
          finishTimers();
          await pushFastThenColors(next, apiPort, runtimeConfig);
        };

        /** Last resort: a workshop preview still beats no wallpaper at all. */
        const adoptPreviewImage = async (previewPath: string, kind: string): Promise<void> => {
          const ext = path.extname(previewPath).toLowerCase();
          let signature = previewPath;
          try {
            const st = fs.statSync(previewPath);
            signature = `${previewPath}|${st.size}|${st.mtimeMs}`;
          } catch {
            /* use path as signature */
          }
          const previewId = crypto.createHash("md5").update(signature).digest("hex").slice(0, 10);
          fs.mkdirSync(dataDir(), { recursive: true });
          const dest = path.join(dataDir(), `preview-${previewId}${ext}`);
          if (!fs.existsSync(dest)) fs.copyFileSync(previewPath, dest);
          const config = runtimeConfig();
          const next: BeautifyConfig = {
            ...config,
            wallpaperPath: dest,
            mediaType: "image",
            sceneHash: undefined,
            sceneVideoUrl: undefined,
            liveSceneId: undefined,
          };
          saveConfig(persisted(next));
          cachedAssets = undefined;
          if (importJob.token === token) {
            importJob = {
              token,
              running: false,
              stage: "done",
              result: {
                loopPath: dest,
                posterPath: dest,
                hash: previewId,
                fromCache: false,
                preview: kind,
              },
            };
          }
          finishTimers();
          await pushFastThenColors(next, apiPort, runtimeConfig);
        };

        const engine = body?.engine === "we" || body?.engine === "webgl" ? body.engine : "auto";

        void (async () => {
          try {
            setStage("detect", scenePath);
            const resolved = path.resolve(resolveSceneInput(path.resolve(scenePath)));
            const type = detectWallpaperType(resolved);
            setStage("deps", type);

            // Wallpaper Engine scenes render without WE through the bundled
            // WebGL engine; video wallpapers keep the ffmpeg loop pipeline
            // (nobody needs WE for those). "auto" prefers WE when installed.
            let useWebgl = engine === "webgl" || type === "web";
            if (!useWebgl && engine !== "we" && type === "scene") {
              useWebgl = !(await checkWallpaperEngine()).ok;
            }
            if (useWebgl) {
              if (type !== "scene" && type !== "web") {
                throw new Error(`该路径不是场景/网页壁纸 (${type}) — 视频壁纸请直接选择 .mp4/.webm`);
              }
              setStage("validating", resolved);
              const { entry } = registerLiveScene(resolved, type);
              adoptLiveScene(entry);
              return;
            }

            const result = await importScene(scenePath, setStage, {
              signal: controller.signal,
              // Video wallpapers default to a fast stream-copy; a crossfaded
              // seamless loop is opt-in (it re-encodes the whole segment).
              seamless: body?.seamless === true,
              // Unique per attempt: a stale window from an interrupted import
              // must not be mistaken for this one (and not be captured instead).
              title: `WE_Render_${process.pid.toString(36)}_${token}`,
            });
            await adoptVideoScene(result);
          } catch (err) {
            if (importJob.token !== token) return;
            if (controller.signal.aborted || isAbortError(err)) {
              finishTimers();
              // The cancel/timeout path already set the user-facing message.
              importJob = { ...importJob, running: false, stage: "error" };
              return;
            }
            let failure: unknown = err;

            // WE vanished between the check and the import: fall back to the
            // built-in engine rather than showing an install guide.
            if (err instanceof MissingDependencyError && err.missing.includes("we")) {
              try {
                const resolved = path.resolve(resolveSceneInput(path.resolve(scenePath)));
                const type = detectWallpaperType(resolved);
                if (type === "scene" || type === "web") {
                  setStage("validating", "使用内置渲染器(无需 Wallpaper Engine)");
                  const { entry } = registerLiveScene(resolved, type);
                  adoptLiveScene(entry);
                  return;
                }
              } catch (liveErr) {
                failure = liveErr;
              }
            }

            // Even a preview GIF/image is better than failing outright.
            const preview = findScenePreviewImage(scenePath);
            if (preview) {
              try {
                setStage("saving", "使用壁纸预览(无需 Wallpaper Engine)");
                await adoptPreviewImage(preview.path, preview.animated ? "gif" : "image");
                return;
              } catch {
                /* fall through to the original error */
              }
            }

            finishTimers();
            importJob = {
              token,
              running: false,
              stage: "error",
              error: failure instanceof Error ? failure.message : String(failure),
              guide: failure instanceof MissingDependencyError ? getInstallGuide(failure.missing) : undefined,
            };
          }
        })();
        sendJson(res, 200, { ok: true, started: true });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/import-cancel") {
        if (!importJob.running || !importAbort) {
          sendJson(res, 200, { ok: true, stage: importJob.stage });
          return;
        }
        importJob = { token: importJob.token, running: false, stage: "error", error: "已取消导入" };
        if (importTimeout) {
          clearTimeout(importTimeout);
          importTimeout = undefined;
        }
        const controller = importAbort;
        importAbort = undefined;
        // Kills the running ffmpeg/PowerShell; the pipeline removes temp files
        // and closes the WE window on its way out.
        controller.abort();
        sendJson(res, 200, { ok: true, cancelled: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/import-status") {
        sendJson(res, 200, importJob);
        return;
      }

      // Apply an item from the library: image by path, scene by cache hash, or a
      // WE-free live scene by registry id.
      if (req.method === "POST" && url.pathname === "/api/apply-wallpaper") {
        const body = JSON.parse(await readBody(req));
        const config = runtimeConfig();
        if (typeof body?.live === "string") {
          const entry = getLiveScene(body.live);
          if (!entry) throw new Error("unknown live scene");
          const next: BeautifyConfig = {
            ...config,
            mediaType: "scene-live",
            liveSceneId: entry.id,
            wallpaperPath: entry.path,
            sceneHash: undefined,
            sceneVideoUrl: undefined,
            apiPort,
          };
          saveConfig(persisted(next));
          cachedAssets = undefined;
          const windows = await pushFastThenColors(next, apiPort, runtimeConfig);
          sendJson(res, 200, { ok: true, windows, ...publicConfig(next) });
          return;
        }
        if (typeof body?.hash === "string") {
          const loopPath = path.join(scenesCacheRoot(), body.hash, "loop.mp4");
          if (!fs.existsSync(loopPath)) throw new Error("unknown scene hash");
          const next: BeautifyConfig = {
            ...config,
            mediaType: "video",
            sceneHash: body.hash,
            liveSceneId: undefined,
            wallpaperPath: loopPath,
            apiPort,
            sceneVideoUrl: `http://127.0.0.1:${apiPort}/media/scene/${body.hash}.mp4`,
          };
          saveConfig(persisted(next));
          cachedAssets = undefined;
          const windows = await pushFastThenColors(next, apiPort, runtimeConfig);
          sendJson(res, 200, { ok: true, windows, ...publicConfig(next) });
          return;
        }
        if (typeof body?.path === "string" && fs.existsSync(body.path)) {
          const next: BeautifyConfig = {
            ...config,
            wallpaperPath: body.path,
            mediaType: "image",
            sceneHash: undefined,
            sceneVideoUrl: undefined,
            liveSceneId: undefined,
          };
          saveConfig(persisted(next));
          cachedAssets = undefined;
          const windows = await pushFastThenColors(next, apiPort, runtimeConfig);
          sendJson(res, 200, { ok: true, windows, ...publicConfig(next) });
          return;
        }
        throw new Error("provide live, hash or existing path");
      }

      // Library listing for the panel: static images + captured scene loops +
      // WE-free live scenes.
      if (req.method === "GET" && url.pathname === "/api/library") {
        const images: Array<{ name: string; path: string }> = [];
        for (const f of fs.readdirSync(dataDir())) {
          if (/\.(jpe?g|png|webp|bmp|gif)$/i.test(f)) {
            images.push({ name: f, path: path.join(dataDir(), f) });
          }
        }
        const scenes: Array<{ hash: string; name?: string; sizeBytes: number; mtimeMs: number }> = [];
        try {
          for (const d of fs.readdirSync(scenesCacheRoot())) {
            const loop = path.join(scenesCacheRoot(), d, "loop.mp4");
            try {
              const st = fs.statSync(loop);
              let name: string | undefined;
              try {
                name = (JSON.parse(fs.readFileSync(path.join(scenesCacheRoot(), d, "name.json"), "utf8")) as { name?: string }).name;
              } catch {
                /* unnamed entry */
              }
              scenes.push({ hash: d, name, sizeBytes: st.size, mtimeMs: st.mtimeMs });
            } catch {
              /* incomplete entry */
            }
          }
        } catch {
          /* no scenes dir yet */
        }
        scenes.sort((a, b) => b.mtimeMs - a.mtimeMs);
        const lives = listLiveScenes().map((entry) => ({
          id: entry.id,
          name: entry.name,
          path: entry.path,
          type: entry.type,
        }));
        sendJson(res, 200, { images, scenes, lives });
        return;
      }

      // Rename / delete library entries. Scenes are content-addressed, so a
      // display name lives in a small sidecar (name.json) and never affects
      // cache identity; images are plain files inside dataDir.
      if (req.method === "POST" && url.pathname === "/api/library-rename") {
        const body = JSON.parse(await readBody(req));
        const name = typeof body?.name === "string" ? body.name.trim().slice(0, 60) : "";
        if (!name) throw new Error("name is required");
        if (name.includes("/") || name.includes("\\") || name.includes("..")) throw new Error("invalid name");

        if (body?.kind === "scene" && typeof body?.hash === "string" && /^[a-f0-9]{8,64}$/.test(body.hash)) {
          const dir = path.join(scenesCacheRoot(), body.hash);
          if (!fs.existsSync(dir)) throw new Error("unknown scene hash");
          fs.writeFileSync(path.join(dir, "name.json"), JSON.stringify({ name }));
          sendJson(res, 200, { ok: true });
          return;
        }
        if (body?.kind === "live" && typeof body?.id === "string") {
          const renamed = renameLiveScene(body.id, name);
          if (!renamed) throw new Error("unknown live scene");
          sendJson(res, 200, { ok: true });
          return;
        }
        if (body?.kind === "image" && typeof body?.path === "string") {
          const oldPath = path.resolve(body.path);
          const renamed = renameLibraryImage(oldPath, name);
          if (runtimeConfig().wallpaperPath === oldPath) {
            saveConfig(persisted({ ...runtimeConfig(), wallpaperPath: renamed }));
          }
          sendJson(res, 200, { ok: true, path: renamed });
          return;
        }
        throw new Error("kind must be scene (with hash), live (with id) or image (with path)");
      }

      if (req.method === "POST" && url.pathname === "/api/library-delete") {
        const body = JSON.parse(await readBody(req));
        const config = runtimeConfig();
        if (body?.kind === "scene" && typeof body?.hash === "string" && /^[a-f0-9]{8,64}$/.test(body.hash)) {
          if (config.sceneHash === body.hash) {
            throw new Error("该壁纸正在使用中 — 先切换到其他壁纸再删除");
          }
          const dir = path.join(scenesCacheRoot(), body.hash);
          if (!fs.existsSync(dir)) throw new Error("unknown scene hash");
          fs.rmSync(dir, { recursive: true, force: true });
          sendJson(res, 200, { ok: true });
          return;
        }
        if (body?.kind === "live" && typeof body?.id === "string") {
          if (config.liveSceneId === body.id) {
            throw new Error("该壁纸正在使用中 — 先切换到其他壁纸再删除");
          }
          if (!removeLiveScene(body.id)) throw new Error("unknown live scene");
          sendJson(res, 200, { ok: true });
          return;
        }
        if (body?.kind === "image" && typeof body?.path === "string") {
          const target = path.resolve(body.path);
          if (config.wallpaperPath === target) {
            throw new Error("该壁纸正在使用中 — 先切换到其他壁纸再删除");
          }
          if (!isInsideDataDir(target) || !/\.(jpe?g|png|webp|bmp|gif)$/i.test(target)) {
            throw new Error("only plugin-managed wallpapers can be deleted here");
          }
          fs.rmSync(target, { force: true });
          sendJson(res, 200, { ok: true });
          return;
        }
        throw new Error("kind must be scene (with hash), live (with id) or image (with path)");
      }

      // --- WE-free live scenes (WebWallGL) ---------------------------------------
      // The engine page is a normal http document in a cross-origin iframe; it
      // fetches the wallpaper bytes (pkg / loose project files) below.
      if (req.method === "GET" && url.pathname === "/wwgl/view.html") {
        const body = buildLiveSceneViewHtml();
        try {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          });
          res.end(body);
        } catch {
          /* socket gone */
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/wwgl/webwallgl.global.min.js") {
        const file = path.join(webwallglDir(), "webwallgl.global.min.js");
        if (!sendMediaFile(req, res, file)) {
          sendJson(res, 404, { error: "webwallgl bundle missing" });
        }
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/media/wwgl/")) {
        const match = /^\/media\/wwgl\/([a-f0-9]{8,32})\/(.+)$/.exec(url.pathname);
        if (!match) {
          sendJson(res, 400, { error: "bad live scene path" });
          return;
        }
        const entry = getLiveScene(match[1]);
        if (!entry) {
          sendJson(res, 404, { error: "unknown live scene" });
          return;
        }
        let rel: string;
        try {
          rel = decodeURIComponent(match[2]);
        } catch {
          sendJson(res, 400, { error: "bad live scene path" });
          return;
        }
        // A bare .pkg has no project.json on disk; every WebWallGL source is
        // fetched through project metadata, so synthesize one.
        if (rel === "project.json") {
          const real = resolveLiveAsset(entry, "project.json");
          if (real && sendMediaFile(req, res, real)) return;
          try {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "Access-Control-Allow-Origin": "*",
            });
            res.end(liveProjectJson(entry));
          } catch {
            /* socket gone */
          }
          return;
        }
        const file = resolveLiveAsset(entry, rel);
        if (!file || !sendMediaFile(req, res, file)) {
          sendJson(res, 404, { error: "live asset not found" });
        }
        return;
      }

      // Static wallpaper image for the injected background layer. Serving it over
// localhost keeps settings pushes tiny (no multi-MB data URI per change) and
// keeps the picture visible even when Monet color extraction fails.
      if (req.method === "GET" && url.pathname === "/media/wallpaper") {
        const config = runtimeConfig();
        const file = config.wallpaperPath;
        if (!file || config.mediaType === "video" || !fs.existsSync(file)) {
          sendJson(res, 404, { error: "wallpaper not found" });
          return;
        }
        if (!sendMediaFile(req, res, file)) {
          sendJson(res, 404, { error: "wallpaper not found" });
        }
        return;
      }

      // Loop video streaming for the injected <video> layer (Range-capable).
      if (req.method === "GET" && url.pathname.startsWith("/media/scene/")) {
        const hash = /^\/media\/scene\/([a-f0-9]{8,64})\.mp4$/.exec(url.pathname)?.[1];
        if (!hash) {
          sendJson(res, 400, { error: "bad scene media path" });
          return;
        }
        const file = path.join(scenesCacheRoot(), hash, "loop.mp4");
        if (!sendMediaFile(req, res, file)) {
          sendJson(res, 404, { error: "scene media not found" });
        }
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(apiPort, "127.0.0.1", resolve);
  });

  // The listen-time listener above is one-shot; without a permanent one, any
  // later server error would be an unhandled 'error' event and crash serve.
  server.on("error", (err) => {
    console.error(`serve: http server error — ${(err as Error).message}`);
  });

  console.log(`serve: control API on http://127.0.0.1:${apiPort} — Ctrl+C to stop`);
  console.log(`serve: injecting into ZCode renderers on CDP port ${cdpPort}`);

  // Initial pass, then keep polling so restarts of the app get re-injected.
  await poll(runtimeConfig(), apiPort);
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    await poll(runtimeConfig(), apiPort);
  }
}

/**
 * Native wallpaper file picker, shown from the serve process via PowerShell
 * WinForms (STA + a topmost owner form so it surfaces above ZCode). The
 * panel is a web page and cannot read absolute paths from <input type=file>,
 * so the dialog has to live in this local process. Resolves "" on cancel.
 */
async function pickFileViaDialog(): Promise<string> {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$d = New-Object System.Windows.Forms.OpenFileDialog
$d.Title = '选择动态壁纸 (场景 .pkg / 视频 .mp4, 或壁纸目录内任意文件)'
$d.Filter = '动态壁纸 (*.pkg;*.json;*.gif;*.jpg;*.png;*.mp4;*.webm)|*.pkg;*.json;*.gif;*.jpg;*.png;*.mp4;*.webm|所有文件 (*.*)|*.*'
if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.FileName }`;
  try {
    const { stdout } = await promisify(execFile)("powershell", ["-STA", "-NoProfile", "-Command", script], { timeout: 180_000, windowsHide: true });
    return stdout.trim();
  } catch {
    return "";
  }
}

/** Renames a plugin-managed wallpaper image, keeping its extension. */
function renameLibraryImage(oldPath: string, name: string): string {
  if (!isInsideDataDir(oldPath) || !/\.(jpe?g|png|webp|bmp|gif)$/i.test(oldPath)) {
    throw new Error("only plugin-managed wallpapers can be renamed here");
  }
  const ext = path.extname(oldPath);
  const safe = name.replace(/[\/:*?"<>|]/g, "").trim() || "wallpaper";
  const newPath = path.join(path.dirname(oldPath), safe + ext);
  if (newPath !== oldPath) fs.renameSync(oldPath, newPath);
  return newPath;
}

function isInsideDataDir(target: string): boolean {
  const rel = path.relative(path.resolve(dataDir()), path.resolve(target));
  return rel !== "" && !rel.startsWith("..");
}
