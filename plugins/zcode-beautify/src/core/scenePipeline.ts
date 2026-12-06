/**
 * End-to-end scene wallpaper import pipeline:
 *
 *   detect -> check deps -> hash -> cache lookup -> open WE window -> record
 *   (ddagrab) -> close window -> seamless loop -> poster frame -> cache -> LRU
 *
 * Every stage reports progress via onProgress. Rendering happens on the
 * machine itself, so the panel just passes the local wallpaper path — no
 * upload — and the result is served over the serve-mode media endpoint.
 *
 * The whole pipeline is cancellable through `options.signal`: the panel's
 * cancel button / a stuck import aborts the running ffmpeg or PowerShell and
 * the half-written temp files are removed instead of being left behind.
 */

import fs from "node:fs";
import path from "node:path";
import { detectWallpaperType } from "./wallpaperType.js";
import { execFileP } from "./exec.js";
import { isAbortError } from "./abort.js";
import { checkWallpaperEngine, checkFfmpeg } from "./dependencyCheck.js";
import { openSceneWindow, closeSceneWindow } from "./weLauncher.js";
import { recordSceneWindow, analyzeBlackness } from "./recorder.js";
import { makeSeamless, probeVideo, copyVideoSegment } from "./loopProcessor.js";
import {
  computeHash,
  getCachePath,
  hasCache,
  touchCache,
  enforceLimit,
  cleanupStaleTemps,
} from "./cacheManager.js";

export interface SceneImportOptions {
  width?: number;
  height?: number;
  fps?: number;
  /** Raw capture length in seconds; the loop ends up duration - fade. */
  duration?: number;
  fadeSec?: number;
  /** Video imports longer than this are truncated to a middle segment. */
  maxSeconds?: number;
  /**
   * Video wallpapers: crossfade the loop seam instead of a hard cut. Slow
   * (full re-encode); the default stream-copies the segment in ~1 s.
   */
  seamless?: boolean;
  /** Window title for the temporary WE render window. Must be unique per job. */
  title?: string;
  maxCacheBytes?: number;
  /** Cancels the pipeline (kills child processes, removes temp files). */
  signal?: AbortSignal;
}

export interface SceneImportResult {
  /** Cached seamless loop video, ready to serve. */
  loopPath: string;
  /** Extracted poster frame (for Monet theming), next to the loop. */
  posterPath: string;
  hash: string;
  /** Advisory footage check: dark wallpapers legitimately score low. */
  blackness: { blackFraction: number; meanLuma: number; durationSec: number };
  /** True when an existing cache entry was reused (no rendering happened). */
  fromCache: boolean;
}

export class MissingDependencyError extends Error {
  constructor(public readonly missing: Array<"we" | "ffmpeg">) {
    super(`Missing dependencies: ${missing.join(", ")}`);
  }
}

export class SceneImportError extends Error {}

/** First .mp4/.webm in the directory root, then its files/ subfolder. */
function findVideoInDir(dir: string): string | undefined {
  for (const subdir of ["", "files"]) {
    const base = path.join(dir, subdir);
    let entries: string[];
    try {
      entries = fs.readdirSync(base);
    } catch {
      continue;
    }
    const hit = entries.find((e) => /\.(mp4|webm)$/i.test(e));
    if (hit) return path.join(base, hit);
  }
  return undefined;
}

/**
 * Accepts the many ways a user can point at a scene wallpaper: a `.pkg`
 * file, the wallpaper directory, or ANY file inside it (file dialogs make
 * users pick something concrete like preview.gif) — walks up to the nearest
 * enclosing `project.json` in that case.
 */
export function resolveSceneInput(input: string): string {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(input);
  } catch {
    return input; // nonexistent: let detectWallpaperType report it
  }
  if (stat.isDirectory()) return input;
  if (input.toLowerCase().endsWith(".pkg")) return input;
  let dir = path.dirname(path.resolve(input));
  for (let hop = 0; hop < 4; hop++) {
    if (fs.existsSync(path.join(dir, "project.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return input;
}

export const DEFAULT_SCENE_OPTIONS: Required<Pick<SceneImportOptions, "width" | "height" | "fps" | "duration" | "fadeSec" | "title" | "maxCacheBytes" | "maxSeconds" | "seamless">> = {
  width: 1920,
  height: 1080,
  fps: 30,
  duration: 15,
  fadeSec: 1,
  title: "WE_Render",
  maxCacheBytes: 10 * 1024 ** 3,
  maxSeconds: 60,
  seamless: false,
};

export async function importScene(
  pkgPath: string,
  onProgress: (stage: string, detail?: string) => void = () => undefined,
  options: SceneImportOptions = {},
  ffmpegPath?: string,
): Promise<SceneImportResult> {
  const opts = { ...DEFAULT_SCENE_OPTIONS, ...options };
  const signal = opts.signal;

  onProgress("detect", pkgPath);
  let type = detectWallpaperType(pkgPath);

  // A video input stays a file (the footage itself); a video-type DIRECTORY
  // (WE video wallpapers have project.json too) resolves to the video inside.
  // Everything else may point at any file inside the wallpaper directory.
  try {
    if (type === "video" && fs.statSync(pkgPath).isDirectory()) {
      const videoFile = findVideoInDir(pkgPath);
      if (!videoFile) throw new SceneImportError(`No .mp4/.webm inside video wallpaper directory: ${pkgPath}`);
      pkgPath = videoFile;
    } else if (type !== "video") {
      pkgPath = resolveSceneInput(pkgPath);
      type = detectWallpaperType(pkgPath);
    }
  } catch (err) {
    if (err instanceof SceneImportError) throw err;
    /* stat failed on a nonexistent path — detect below reports it */
  }
  if (type !== "scene" && type !== "video") {
    throw new SceneImportError(
      type === "web"
        ? `网页壁纸暂不支持 (${pkgPath}) — 请选择「场景」(.pkg)或「视频」(.mp4/.webm)类型的壁纸`
        : `Not a scene or video wallpaper (${type}): ${pkgPath}`,
    );
  }
  const isVideo = type === "video";

  onProgress("deps");
  // Video imports need no Wallpaper Engine — ffmpeg alone suffices.
  const missing: Array<"we" | "ffmpeg"> = [];
  if (!isVideo && !(await checkWallpaperEngine()).ok) missing.push("we");
  const ffmpegCheck = await checkFfmpeg();
  if (!ffmpegCheck.ok) missing.push("ffmpeg");
  if (missing.length > 0) throw new MissingDependencyError(missing);
  const ffmpeg = ffmpegPath ?? ffmpegCheck.path;

  onProgress("hash", path.basename(pkgPath));
  const hash = isVideo
    ? await computeHash(pkgPath, {
        kind: "video",
        mode: opts.seamless ? "seamless" : "fast",
        maxWidth: 1920,
        maxSeconds: opts.maxSeconds,
        fadeSec: opts.fadeSec,
      })
    : await computeHash(pkgPath, {
        width: opts.width,
        height: opts.height,
        fps: opts.fps,
        duration: opts.duration,
        fadeSec: opts.fadeSec,
      });
  const loopPath = getCachePath(hash);
  const posterPath = path.join(path.dirname(loopPath), "poster.jpg");

  if (hasCache(hash)) {
    onProgress("cache-hit", hash);
    touchCache(hash);
    enforceLimit(opts.maxCacheBytes);
    return { loopPath, posterPath, hash, blackness: { blackFraction: -1, meanLuma: -1, durationSec: -1 }, fromCache: true };
  }

  // An import interrupted earlier leaves a `loop.mp4.tmp.mp4` behind; clear
  // abandoned leftovers so a new attempt starts clean (a running import is
  // protected by the age check).
  cleanupStaleTemps();

  if (isVideo) {
    // Direct video wallpaper: no WE window, no recording — the source IS the
    // footage. Fast default: trim/remux with stream copy (a 400 MB 4K clip is
    // ready in under a second). Only an explicit seamless request re-encodes.
    onProgress("analyzing", pkgPath);
    const probe = await probeVideo(pkgPath, ffmpeg!, signal);
    const sourceDuration = probe.duration;
    const trim =
      sourceDuration > opts.maxSeconds
        ? { startAt: (sourceDuration - opts.maxSeconds) / 2, seconds: opts.maxSeconds }
        : undefined;
    if (trim) onProgress("truncating", `${sourceDuration.toFixed(1)}s -> ${opts.maxSeconds}s`);

    const tmpLoop = `${loopPath}.tmp.mp4`;
    try {
      if (opts.seamless) {
        onProgress("processing", `crossfade ${opts.fadeSec}s`);
        await makeSeamless(pkgPath, tmpLoop, opts.fadeSec, ffmpeg, {
          startAt: trim?.startAt,
          seconds: trim?.seconds,
          maxWidth: 1920,
          maxFps: 30,
          signal,
        });
      } else {
        onProgress("processing", "快速导入");
        const copied = await copyVideoSegment(pkgPath, tmpLoop, ffmpeg, {
          startAt: trim?.startAt,
          seconds: trim?.seconds,
          maxWidth: 1920,
          maxFps: 30,
          signal,
          probe,
        });
        if (copied.transcoded) onProgress("processing", "转码中(源格式浏览器不支持)");
      }

      onProgress("poster");
      await extractPosterBestEffort(tmpLoop, posterPath, ffmpeg, signal);

      onProgress("saving", hash);
      fs.mkdirSync(path.dirname(loopPath), { recursive: true });
      fs.renameSync(tmpLoop, loopPath);

      enforceLimit(opts.maxCacheBytes);
      onProgress("done", loopPath);
      // Blackness is advisory only and would cost two more full decodes.
      return { loopPath, posterPath, hash, blackness: { blackFraction: -1, meanLuma: -1, durationSec: -1 }, fromCache: false };
    } catch (err) {
      await removeWithRetry(tmpLoop);
      throw err;
    }
  }

  onProgress("opening", `window "${opts.title}"`);
  // Do NOT hand the abort signal to the close path: after a cancel the window
  // must still be closed.
  const handle = await openSceneWindow(pkgPath, {
    width: opts.width,
    height: opts.height,
    title: opts.title,
    signal,
  });
  let rawPath: string | undefined;
  let tmpLoop: string | undefined;
  let committed = false;
  try {
    onProgress("render-ready", JSON.stringify(handle.client));
    await new Promise((r) => setTimeout(r, 3000)); // let the scene settle

    onProgress("recording", `${opts.duration}s @ ${opts.fps}fps`);
    rawPath = path.join(path.dirname(loopPath), `raw-${Date.now()}.mp4`);
    fs.mkdirSync(path.dirname(rawPath), { recursive: true });
    await recordSceneWindow(
      handle,
      rawPath,
      { duration: opts.duration, fps: opts.fps, outWidth: opts.width, outHeight: opts.height, signal },
      ffmpeg,
    );

    onProgress("closing");
    await closeSceneWindow(handle).catch(() => undefined);

    onProgress("processing", `crossfade ${opts.fadeSec}s`);
    tmpLoop = `${loopPath}.tmp.mp4`;
    await makeSeamless(rawPath, tmpLoop, opts.fadeSec, ffmpeg, { signal });

    onProgress("poster");
    const [, blackness] = await Promise.all([
      extractPosterBestEffort(tmpLoop, posterPath, ffmpeg, signal),
      analyzeBlackness(tmpLoop, ffmpeg, signal),
    ]);

    onProgress("saving", hash);
    fs.mkdirSync(path.dirname(loopPath), { recursive: true });
    fs.renameSync(tmpLoop, loopPath);
    committed = true;

    enforceLimit(opts.maxCacheBytes);
    onProgress("done", loopPath);
    return { loopPath, posterPath, hash, blackness, fromCache: false };
  } finally {
    // Never leave a WE window or a half-written loop behind, including after
    // an abort/error.
    if (!committed && tmpLoop) await removeWithRetry(tmpLoop);
    if (rawPath) await removeWithRetry(rawPath);
    await closeSceneWindow(handle).catch(() => undefined);
  }
}

/**
 * Windows keeps a just-killed ffmpeg's output handle open for a moment, so a
 * single rmSync right after an abort fails with EBUSY and leaves the fragment
 * behind. Retry briefly until the handle is released.
 */
async function removeWithRetry(file: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.rmSync(file, { force: true });
      return;
    } catch {
      if (Date.now() >= deadline) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** Grabs a representative frame for Monet color extraction. */
export async function extractPoster(
  loopFile: string,
  posterPath: string,
  ffmpegPath?: string,
  signal?: AbortSignal,
  seekSec = 1,
): Promise<void> {
  const ffmpeg = ffmpegPath ?? (await checkFfmpeg()).path;
  if (!ffmpeg) throw new SceneImportError("ffmpeg not found");
  fs.mkdirSync(path.dirname(path.resolve(posterPath)), { recursive: true });
  await execFileP(ffmpeg, [
    "-y", "-loglevel", "error",
    "-ss", String(seekSec), // skip the crossfade's darkest opening moment
    "-i", loopFile,
    "-frames:v", "1", "-update", "1",
    "-q:v", "2",
    posterPath,
  ], { timeout: 60_000, signal });
}

/**
 * Poster extraction only feeds Monet colors, so a frame-grab failure must not
 * throw away an otherwise good loop. Try the usual 1s offset, then frame 0.
 */
async function extractPosterBestEffort(
  loopFile: string,
  posterPath: string,
  ffmpegPath: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await extractPoster(loopFile, posterPath, ffmpegPath, signal, 1);
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) throw err;
    try {
      await extractPoster(loopFile, posterPath, ffmpegPath, signal, 0);
    } catch (retryErr) {
      if (signal?.aborted || isAbortError(retryErr)) throw retryErr;
      /* no poster: the wallpaper still works, Monet colors fall back to native */
    }
  }
}