/**
 * Monet / Material Design 3 dynamic color extraction from a wallpaper image.
 *
 * The heavy part (decode + quantize) runs in a worker thread by default so the
 * serve process's HTTP loop keeps answering panel/status requests while a
 * large photo is being analyzed. In-process execution remains as a fallback
 * for source/tsx runs and as the synchronous-compatible `loadWallpaper` path
 * used by the CLI.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { themeFromSourceColor, type Theme } from "@material/material-color-utilities";
import {
  analyzeWallpaperFile,
  type AnalyzeOptions,
  type ImageFocus,
  type WallpaperAnalysis,
} from "./monetCore.js";

export type { ImageFocus, WallpaperAnalysis };

export interface WallpaperAssets {
  /** Processed wallpaper as a data URI (resized + JPEG-compressed); serve mode omits it. */
  dataUri?: string;
  /** MD3 source color extracted from the image (ARGB int). */
  sourceArgb: number;
  /** Light and dark MD3 themes generated from the source color. */
  theme: Theme;
  /** Saliency-based framing suggestion for `fit: "smart"`. */
  focus: ImageFocus;
}

const MAX_WIDTH = 2560;

export interface AssetsOptions extends AnalyzeOptions {
  /** Hard cap for one analysis; a timed-out worker is killed and falls back. */
  timeoutMs?: number;
}

/**
 * Builds the full assets (theme + optional data URI) for a wallpaper, using a
 * worker thread when the bundled worker is available.
 */
export async function loadWallpaperAssets(
  imagePath: string,
  opts: AssetsOptions = {},
): Promise<WallpaperAssets> {
  const analysis = await analyzeOffThread(imagePath, opts);
  return toAssets(analysis);
}

/** In-process variant (blocking the caller while it runs), kept for the CLI. */
export async function loadWallpaper(imagePath: string, maxDimension = MAX_WIDTH): Promise<WallpaperAssets> {
  return toAssets(await analyzeWallpaperFile(imagePath, { maxDimension, needDataUri: true }));
}

function toAssets(analysis: WallpaperAnalysis): WallpaperAssets {
  return {
    dataUri: analysis.dataUri,
    sourceArgb: analysis.sourceArgb,
    theme: themeFromSourceColor(analysis.sourceArgb),
    focus: analysis.focus,
  };
}

// --- worker plumbing ---------------------------------------------------------

const DEFAULT_WORKER_TIMEOUT_MS = 20_000;
let workerFileCache: string | null | undefined;

/** Finds the bundled `monetWorker.js` next to cli.js or one directory up (mcp/). */
function findWorkerFile(): string | undefined {
  if (workerFileCache !== undefined) return workerFileCache ?? undefined;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "monetWorker.js"),
    path.join(here, "..", "monetWorker.js"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      workerFileCache = candidate;
      return candidate;
    }
  }
  // Source / tsx run: no bundle to load, stay in-process.
  workerFileCache = null;
  return undefined;
}

async function analyzeOffThread(
  imagePath: string,
  opts: AssetsOptions,
): Promise<WallpaperAnalysis> {
  const workerFile = findWorkerFile();
  if (!workerFile) {
    return analyzeWallpaperFile(imagePath, {
      maxDimension: opts.maxDimension,
      needDataUri: opts.needDataUri,
      jpegQuality: opts.jpegQuality,
    });
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  return new Promise<WallpaperAnalysis>((resolve, reject) => {
    const worker = new Worker(workerFile, {
      workerData: {
        imagePath,
        maxDimension: opts.maxDimension,
        needDataUri: opts.needDataUri,
        jpegQuality: opts.jpegQuality,
      },
    });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => undefined);
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new Error(`Monet analysis timed out after ${timeoutMs}ms`))),
      timeoutMs,
    );
    worker.once("message", (msg: { ok: boolean; result?: WallpaperAnalysis; error?: string }) => {
      finish(() =>
        msg.ok && msg.result
          ? resolve(msg.result)
          : reject(new Error(msg.error ?? "Monet worker failed")),
      );
    });
    worker.once("error", (err) => finish(() => reject(err)));
    worker.once("exit", (code) => {
      if (code !== 0) finish(() => reject(new Error(`Monet worker exited with code ${code}`)));
    });
  });
}

// --- color helpers -----------------------------------------------------------

export function argbToCss(argb: number, alpha = 1): string {
  const r = (argb & 0xff0000) >> 16;
  const g = (argb & 0x00ff00) >> 8;
  const b = argb & 0x0000ff;
  return alpha >= 1
    ? `#${toHex(r)}${toHex(g)}${toHex(b)}`
    : `rgba(${r}, ${g}, ${b}, ${round2(alpha)})`;
}

function toHex(v: number): string {
  return v.toString(16).padStart(2, "0");
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}