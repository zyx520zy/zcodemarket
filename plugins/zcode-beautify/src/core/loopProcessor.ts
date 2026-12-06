/**
 * Seamless-loop processing for scene wallpaper captures.
 *
 * Construction (mathematically seam-free, verified by SSIM first-vs-last
 * frame check in test/t5-verify.ts):
 *
 *   output = crossfade( tail=input[D-f..D] (head image fades IN over it)
 *                     , main=input[f..D-f] )
 *   total duration = D - f
 *
 * Seams: output(0) is exactly input(D-f) (crossfade alpha 0), which equals
 * output(D-f) (main's last frame) -> the wrap is the same frame. At t=f the
 * crossfade ends on input(f), where main picks up. Every frame of the source
 * appears exactly once.
 *
 * Note: the originally specced chain ([b]trim=1 as base, fading head overlay
 * setpts-shifted to [D-1..D]) drops the overlay frames entirely — overlay
 * output ends with its main input, so frames past the main's end are never
 * composited. See docs/spike-notes.md.
 *
 * Audio is stripped (WE scenes may carry audio; a wallpaper must be silent)
 * and +faststart is applied for immediate playback when served over HTTP.
 */

import { mkdirSync } from "node:fs";
import path from "node:path";
import { checkFfmpeg } from "./dependencyCheck.js";
import { execFileP } from "./exec.js";

const exec = execFileP;

export class LoopError extends Error {}

export interface SeamlessOptions {
  /** Cut the source from startAt for `seconds` before looping (long inputs). */
  startAt?: number;
  seconds?: number;
  /** Downscale so width <= maxWidth (keeps aspect, even heights). Default no scaling. */
  maxWidth?: number;
  /** Cap the output frame rate (a wallpaper does not need 60 fps). */
  maxFps?: number;
  /** Cancels the encode (kills ffmpeg) when the import is aborted. */
  signal?: AbortSignal;
}

export async function makeSeamless(
  input: string,
  output: string,
  fadeSec: number,
  ffmpegPath?: string,
  options: SeamlessOptions = {},
): Promise<{ inputDuration: number; outputDuration: number }> {
  const ffmpeg = ffmpegPath ?? (await checkFfmpeg()).path;
  if (!ffmpeg) throw new LoopError("ffmpeg not found — cannot process loop");

  const fullDuration = await probeDuration(input, ffmpeg, options.signal);
  if (!Number.isFinite(fullDuration) || fullDuration <= fadeSec + 1) {
    throw new LoopError(
      Number.isFinite(fullDuration)
        ? `Input too short for a ${fadeSec}s crossfade (duration ${fullDuration}s)`
        : `无法读取视频时长 — 文件可能已损坏或不是有效的视频 (${input})`,
    );
  }
  // Long inputs are truncated to a middle segment before the crossfade; the
  // whole file would balloon the cache for minutes-long sources.
  const duration = Math.min(fullDuration, options.seconds ?? fullDuration);
  const startAt = Math.min(options.startAt ?? 0, fullDuration - duration);
  if (duration <= fadeSec + 1) {
    throw new LoopError(`Truncated input too short for a ${fadeSec}s crossfade (duration ${duration}s)`);
  }

  const tailStart = duration - fadeSec;
  const mainEnd = duration - fadeSec;
  const scale =
    options.maxWidth && options.maxWidth > 0
      ? `scale=w='min(${options.maxWidth}\\,iw)':h=-2,`
      : "";
  const fps = options.maxFps && options.maxFps > 0 ? `fps=${options.maxFps},` : "";
  const filter = [
    `[0:v]split[base][src]`,
    // crossfade base: the source tail, head image fades in over it
    `[src]trim=start=${tailStart.toFixed(4)},setpts=PTS-STARTPTS[tail]`,
    `[base]trim=end=${fadeSec.toFixed(4)},setpts=PTS-STARTPTS,format=yuva420p,fade=t=in:d=${fadeSec.toFixed(4)}:alpha=1[head]`,
    `[tail][head]overlay=format=auto[xfade]`,
    // main body: the source between the crossfade end and the tail start
    `[base]trim=start=${fadeSec.toFixed(4)}:end=${mainEnd.toFixed(4)},setpts=PTS-STARTPTS[main]`,
    `[xfade][main]concat=n=2:v=1:a=0[joined]`,
    `[joined]${scale}${fps}format=yuv420p[out]`,
  ].join(";");

  mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  await exec(ffmpeg, [
    "-y", "-hide_banner", "-loglevel", "warning",
    // -ss/-t BEFORE -i: they must limit what the FILTERS see (an output-side
    // -t would cap the result while the trims ran on the whole stream).
    ...(options.startAt ? ["-ss", startAt.toFixed(3)] : []),
    ...(options.seconds ? ["-t", duration.toFixed(3)] : []),
    "-i", input,
    "-filter_complex", filter,
    "-map", "[out]",
    "-c:v", "libx264",
    "-crf", "18",
    "-preset", "veryfast",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    "-an",
    output,
  ], { timeout: 600_000, maxBuffer: 16 * 1024 * 1024, signal: options.signal });

  const outputDuration = await probeDuration(output, ffmpeg, options.signal);
  return { inputDuration: duration, outputDuration };
}

/** First-frame vs last-frame SSIM: ~1.0 proves the loop wraps on the same frame. */
export async function loopSeamSsim(file: string, ffmpegPath?: string): Promise<number> {
  const ffmpeg = ffmpegPath ?? (await checkFfmpeg()).path;
  if (!ffmpeg) throw new LoopError("ffmpeg not found");

  const tmpLast = `${file}.last.png`;
  const tmpFirst = `${file}.first.png`;
  try {
    await exec(ffmpeg, ["-y", "-loglevel", "error", "-i", file, "-frames:v", "1", "-update", "1", tmpFirst], { timeout: 30_000 });
    // -sseof grabs the very last frame regardless of container duration rounding.
    await exec(ffmpeg, ["-y", "-loglevel", "error", "-sseof", "-0.05", "-i", file, "-frames:v", "1", "-update", "1", tmpLast], { timeout: 30_000 });
    const { stderr } = await exec(ffmpeg, [
      "-hide_banner", "-loglevel", "info",
      "-i", tmpFirst, "-i", tmpLast,
      "-filter_complex", "ssim", "-f", "null", "-",
    ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
    const m = /All:(\d+\.?\d*)/.exec(stderr);
    return m ? Number(m[1]) : -1;
  } finally {
    for (const f of [tmpLast, tmpFirst]) {
      try { await exec("cmd", ["/c", "del", "/q", path.resolve(f)], { timeout: 5000 }); } catch { /* temp file */ }
    }
  }
}

/** Container duration in seconds (ffprobe with an ffmpeg -i fallback). */
export async function probeDuration(file: string, ffmpegPath: string, signal?: AbortSignal): Promise<number> {
  // ffprobe ships next to ffmpeg in standard distributions; fall back to ffmpeg -i.
  const ffprobe = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1");
  try {
    const { stdout } = await exec(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { timeout: 30_000, signal });
    return Number(stdout.trim());
  } catch (err) {
    if (signal?.aborted) throw err;
    const { stderr } = await exec(ffmpegPath, ["-hide_banner", "-i", file, "-f", "null", "-"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal });
    const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number.NaN;
  }
}

export interface VideoProbe {
  codec: string;
  width: number;
  height: number;
  pixFmt: string;
  fps: number;
  duration: number;
}

/** Reads the first video stream + container duration via ffprobe JSON. */
export async function probeVideo(file: string, ffmpegPath: string, signal?: AbortSignal): Promise<VideoProbe> {
  const ffprobe = ffmpegPath.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1");
  let stdout = "";
  try {
    ({ stdout } = await exec(ffprobe, [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,width,height,pix_fmt,avg_frame_rate,r_frame_rate:format=duration",
      "-of", "json",
      file,
    ], { timeout: 30_000, signal }));
  } catch (err) {
    if (signal?.aborted) throw err;
    // Fall back to the plain duration probe below; stream metadata is unknown.
  }
  let stream: Record<string, unknown> = {};
  let duration = Number.NaN;
  try {
    const parsed = JSON.parse(stdout) as { streams?: Array<Record<string, unknown>>; format?: { duration?: string } };
    stream = parsed.streams?.[0] ?? {};
    duration = Number(parsed.format?.duration);
  } catch {
    /* keep defaults */
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    duration = await probeDuration(file, ffmpegPath, signal);
  }
  const rate = parseRate(String(stream.avg_frame_rate ?? stream.r_frame_rate ?? ""));
  return {
    codec: String(stream.codec_name ?? ""),
    width: Number(stream.width) || 0,
    height: Number(stream.height) || 0,
    pixFmt: String(stream.pix_fmt ?? ""),
    fps: rate,
    duration,
  };
}

function parseRate(value: string): number {
  const [num, den] = value.split("/").map(Number);
  if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
  const plain = Number(value);
  return Number.isFinite(plain) ? plain : 0;
}

/** Chromium decodes these codecs/pixel formats from an MP4 container directly. */
function isDirectlyPlayable(probe: VideoProbe): boolean {
  if (!probe.width || !probe.height) return false;
  if (probe.codec !== "h264" && probe.codec !== "av1") return false;
  return probe.pixFmt === "" || probe.pixFmt === "yuv420p" || probe.pixFmt === "yuvj420p";
}

export interface CopyVideoOptions {
  startAt?: number;
  seconds?: number;
  /** Downscale only when a transcode is required. Default 1920. */
  maxWidth?: number;
  maxFps?: number;
  signal?: AbortSignal;
  probe?: VideoProbe;
}

/**
 * Fast video-wallpaper import: trim/remux with stream copy (no re-encode), so
 * even a 400 MB 4K clip takes well under a second. The injected <video loop>
 * repeats the segment; use makeSeamless() when the user explicitly wants a
 * crossfaded seamless loop.
 *
 * Sources Chromium cannot play from MP4 (HEVC, VP9, 10-bit, odd pixel formats)
 * are transcoded with a fast x264 preset instead, which is slower but still
 * bounded by the trimmed segment rather than the whole file.
 */
export async function copyVideoSegment(
  input: string,
  output: string,
  ffmpegPath?: string,
  options: CopyVideoOptions = {},
): Promise<{ inputDuration: number; outputDuration: number; transcoded: boolean }> {
  const ffmpeg = ffmpegPath || (await checkFfmpeg()).path;
  if (!ffmpeg) throw new LoopError("ffmpeg not found — cannot import video");
  const probe = options.probe ?? await probeVideo(input, ffmpeg, options.signal);
  if (!Number.isFinite(probe.duration) || probe.duration <= 0) {
    throw new LoopError(`无法读取视频时长 — 文件可能已损坏 (${input})`);
  }

  const startAt = Math.max(0, Math.min(options.startAt ?? 0, Math.max(0, probe.duration - 1)));
  const duration = Math.min(options.seconds ?? probe.duration, probe.duration - startAt);
  if (!(duration > 0)) throw new LoopError(`截取区间为空 (duration ${probe.duration}s)`);
  const transcoded = !isDirectlyPlayable(probe);
  const maxWidth = options.maxWidth ?? 1920;
  const maxFps = options.maxFps ?? 30;

  mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  const seek = startAt > 0.05 ? ["-ss", startAt.toFixed(3)] : [];
  const trim = options.seconds ? ["-t", duration.toFixed(3)] : [];
  const common = ["-y", "-hide_banner", "-loglevel", "warning", ...seek, ...trim, "-i", input];
  const tail = ["-an", "-movflags", "+faststart", output];

  const args = transcoded
    ? [
        ...common,
        "-vf", `scale=w='min(${maxWidth}\,iw)':h=-2:flags=fast_bilinear,fps=${maxFps},format=yuv420p`,
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-crf", "20",
        "-pix_fmt", "yuv420p",
        ...tail,
      ]
    : [...common, "-map", "0:v:0", "-c:v", "copy", "-avoid_negative_ts", "make_zero", ...tail];

  await exec(ffmpeg, args, {
    timeout: transcoded ? 15 * 60_000 : 120_000,
    maxBuffer: 16 * 1024 * 1024,
    signal: options.signal,
  });

  const outputDuration = await probeDuration(output, ffmpeg, options.signal);
  return { inputDuration: duration, outputDuration, transcoded };
}
