/**
 * Pure wallpaper image analysis shared by the in-process path and the worker.
 *
 * Decoding a photo/PNG is the expensive part of Monet theming (hundreds of ms
 * up to several seconds of CPU). Running this module from a worker thread
 * (see monetWorker.ts) keeps the control API responsive while it runs.
 */

import { Jimp } from "jimp";
import {
  QuantizerCelebi,
  Score,
  argbFromRgb,
} from "@material/material-color-utilities";

export interface ImageFocus {
  /** Salient-region center, normalized 0-1. */
  x: number;
  y: number;
  /** Whether the image suits full cover cropping or letterboxed contain. */
  fit: "cover" | "contain";
}

export interface WallpaperAnalysis {
  /** MD3 source color extracted from the image (ARGB int). */
  sourceArgb: number;
  /** Saliency-based framing suggestion for `fit: "smart"`. */
  focus: ImageFocus;
  /** Resized + JPEG-compressed image, only when `needDataUri` was set. */
  dataUri?: string;
}

export interface AnalyzeOptions {
  /** Longest edge of the working copy (default 2560). */
  maxDimension?: number;
  /** Encode a data URI (CLI / standalone injection); serve mode does not. */
  needDataUri?: boolean;
  /** JPEG quality for the data URI. */
  jpegQuality?: number;
}

const DEFAULT_MAX_DIMENSION = 2560;
const DEFAULT_JPEG_QUALITY = 82;
/** Pixel budget for quantization: enough for Celebi, cheap enough to stay fast. */
const SAMPLE_TARGET = 16_000;

export async function analyzeWallpaperFile(
  imagePath: string,
  opts: AnalyzeOptions = {},
): Promise<WallpaperAnalysis> {
  const maxDimension = opts.maxDimension ?? DEFAULT_MAX_DIMENSION;
  const image = await Jimp.read(imagePath);

  // Downscale so the quantizer (and the optional data URI) stay small.
  const { width, height } = image.bitmap;
  if (Math.max(width, height) > maxDimension) {
    const scale = maxDimension / Math.max(width, height);
    image.resize({
      w: Math.max(1, Math.round(width * scale)),
      h: Math.max(1, Math.round(height * scale)),
    });
  }

  const { focus, pixels } = sampleImage(image.bitmap);
  const sourceArgb = extractSourceColor(pixels);

  let dataUri: string | undefined;
  if (opts.needDataUri) {
    const jpeg = await image.getBuffer("image/jpeg", {
      quality: opts.jpegQuality ?? DEFAULT_JPEG_QUALITY,
    });
    dataUri = `data:image/jpeg;base64,${jpeg.toString("base64")}`;
  }

  return { sourceArgb, focus, dataUri };
}

/**
 * One pass over a decimated pixel grid: mean color, saliency-weighted centroid
 * (pixels far from the mean get the most weight) and the quantizer input.
 * Extreme aspect ratios switch to letterboxed contain mode so a panorama or a
 * phone wallpaper is never cropped beyond recognition.
 */
function sampleImage(bitmap: { width: number; height: number; data: Uint8Array | Buffer }): {
  focus: ImageFocus;
  pixels: number[];
} {
  const { width, height, data } = bitmap;
  const aspect = width / height;
  const fit: ImageFocus["fit"] = aspect > 2.4 || aspect < 0.42 ? "contain" : "cover";

  const stride = Math.max(1, Math.floor(Math.sqrt((width * height) / SAMPLE_TARGET)));
  const capacity = Math.ceil(width / stride) * Math.ceil(height / stride);
  const xs = new Int32Array(capacity);
  const ys = new Int32Array(capacity);
  const rs = new Uint8Array(capacity);
  const gs = new Uint8Array(capacity);
  const bs = new Uint8Array(capacity);

  let n = 0;
  let sumR = 0, sumG = 0, sumB = 0;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 255) continue; // transparent pixels carry no color
      const r = data[i], g = data[i + 1], b = data[i + 2];
      xs[n] = x; ys[n] = y; rs[n] = r; gs[n] = g; bs[n] = b;
      sumR += r; sumG += g; sumB += b;
      n++;
    }
  }
  if (n === 0) return { focus: { x: 0.5, y: 0.5, fit }, pixels: [argbFromRgb(255, 255, 255)] };

  const mr = sumR / n, mg = sumG / n, mb = sumB / n;
  let wx = 0, wy = 0, wsum = 0;
  const pixels = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const dr = rs[i] - mr, dg = gs[i] - mg, db = bs[i] - mb;
    const w = dr * dr + dg * dg + db * db + 1;
    wx += xs[i] * w;
    wy += ys[i] * w;
    wsum += w;
    pixels[i] = argbFromRgb(rs[i], gs[i], bs[i]);
  }

  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return {
    focus: { x: clamp(wx / wsum / width), y: clamp(wy / wsum / height), fit },
    pixels,
  };
}

/** Celebi quantization + MD3 scoring over the sampled pixels. */
function extractSourceColor(pixels: number[]): number {
  const quantized = QuantizerCelebi.quantize(pixels, 64);
  const ranked = Score.score(quantized);
  return ranked[0] ?? argbFromRgb(103, 80, 164);
}