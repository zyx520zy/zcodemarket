/**
 * Worker entry for Monet analysis: decoding a large wallpaper is CPU-bound
 * JavaScript, and running it on the serve process's main thread froze the
 * panel/API (every settings change had to wait for the decode). This worker
 * keeps the HTTP server responsive; it is bundled to `dist/monetWorker.js`.
 */

import { parentPort, workerData } from "node:worker_threads";
import { analyzeWallpaperFile } from "./monetCore.js";

interface WorkerInput {
  imagePath: string;
  maxDimension?: number;
  needDataUri?: boolean;
  jpegQuality?: number;
}

const input = workerData as WorkerInput;

try {
  const result = await analyzeWallpaperFile(input.imagePath, {
    maxDimension: input.maxDimension,
    needDataUri: input.needDataUri,
    jpegQuality: input.jpegQuality,
  });
  parentPort?.postMessage({ ok: true, result });
} catch (err) {
  parentPort?.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
}