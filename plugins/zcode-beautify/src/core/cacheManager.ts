/**
 * Content-addressed cache for rendered scene wallpaper loops.
 *
 * Layout: <dataDir>/scenes/<hash>/loop.mp4, where <hash> is an MD5 over the
 * source content (file bytes for .pkg inputs, a manifest of relative paths +
 * sizes for extracted workshop directories) plus the normalized render
 * options — so the same wallpaper re-imported at a different path or after a
 * re-download still hits, while changed content or settings miss.
 *
 * Hashing streams the file in chunks: a 1-2 GB scene .pkg used to be pulled
 * into memory with readFileSync, which blocked the whole serve process (no
 * panel progress, no import status) and could exhaust memory. Directory
 * fingerprints keep the historical manifest format but cap how much file
 * content gets hashed, so multi-hundred-MB workshop folders stay cheap.
 *
 * The scenes/ root is capped (default 10 GB) with LRU eviction on
 * last-access time (atime if tracked, mtime otherwise).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./launch.js";

/** Files are fingerprinted in chunks instead of one readFileSync. */
const HASH_CHUNK_BYTES = 4 * 1024 * 1024;
/** Small files inside a wallpaper directory are content-hashed up to this budget. */
const DIR_CONTENT_BUDGET_BYTES = 256 * 1024 * 1024;
const DIR_CONTENT_MAX_FILE_BYTES = 16 * 1024 * 1024;
/** Leftover temp files older than this are considered abandoned. */
const STALE_TEMP_MS = 30 * 60 * 1000;

export function scenesCacheRoot(): string {
  return path.join(dataDir(), "scenes");
}

export function getCachePath(hash: string): string {
  return path.join(scenesCacheRoot(), hash, "loop.mp4");
}

export function hasCache(hash: string): boolean {
  try {
    return fs.statSync(getCachePath(hash)).isFile() && fs.statSync(getCachePath(hash)).size > 0;
  } catch {
    return false;
  }
}

/**
 * MD5 of the wallpaper's content plus JSON-normalized opts. Directory inputs
 * are fingerprinted via a stable manifest (relative path + size of every
 * file, plus the content hash of reasonably small files). Async so hashing a
 * huge .pkg never blocks the serve event loop.
 */
export async function computeHash(pkgPath: string, opts: Record<string, unknown>): Promise<string> {
  const md5 = crypto.createHash("md5");
  md5.update(await fingerprint(pkgPath));
  md5.update(JSON.stringify(normalizeOpts(opts)));
  return md5.digest("hex");
}

/** Marks a cache entry as most recently used (called on hit). */
export function touchCache(hash: string): void {
  const file = getCachePath(hash);
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    /* entry vanished — nothing to touch */
  }
}

/**
 * Deletes leftovers of interrupted imports (killed mid-encode): the raw
 * recording and the half-written `loop.mp4.tmp.mp4`. Only files older than
 * `maxAgeMs` are removed so a currently running import is never touched.
 */
export function cleanupStaleTemps(maxAgeMs = STALE_TEMP_MS): number {
  const root = scenesCacheRoot();
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    let files: string[];
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!/^loop\.mp4\.tmp\.mp4$|^raw-.*\.mp4$|^loop\.mp4\.(first|last)\.png$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs < maxAgeMs) continue;
        fs.rmSync(file, { force: true });
        removed++;
      } catch {
        /* vanished or locked — leave it */
      }
    }
  }
  return removed;
}

/**
 * Enforces the total size cap across scenes/ by deleting the least recently
 * used entries first. Safe against concurrent mutation: re-stats each entry
 * as it goes and ignores vanished ones.
 */
export function enforceLimit(maxBytes: number): number {
  const root = scenesCacheRoot();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }

  const sized = entries
    .filter((e) => e.isDirectory())
    .map((e) => {
      const dir = path.join(root, e.name);
      try {
        return { dir, size: dirSize(dir), lru: lastUseMs(dir) };
      } catch {
        return { dir, size: 0, lru: 0 };
      }
    });

  let total = sized.reduce((sum, e) => sum + e.size, 0);
  if (total <= maxBytes) return total;

  sized.sort((a, b) => a.lru - b.lru); // oldest first
  for (const entry of sized) {
    if (total <= maxBytes) break;
    try {
      fs.rmSync(entry.dir, { recursive: true, force: true });
    } catch {
      continue; // locked or already gone — keep evicting others
    }
    total -= entry.size;
  }
  return total;
}

// --- helpers ----------------------------------------------------------------

function normalizeOpts(opts: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(opts).sort()) {
    sorted[key] = opts[key];
  }
  return sorted;
}

async function fingerprint(p: string): Promise<string> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(p);
  } catch {
    return `missing:${p}`;
  }
  if (stat.isFile()) {
    return `file:${stat.size}:${await hashFileContent(p)}`;
  }
  if (stat.isDirectory()) {
    const manifest = await directoryManifest(p);
    const buf = crypto.createHash("md5");
    buf.update(manifest.join("\n"));
    return `dir:${manifest.length}:${buf.digest("hex")}`;
  }
  return `other:${p}`;
}

/** Streams a file into an MD5; keeps memory flat regardless of file size. */
async function hashFileContent(file: string): Promise<string> {
  const hash = crypto.createHash("md5");
  const stream = fs.createReadStream(file, { highWaterMark: HASH_CHUNK_BYTES });
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

interface ManifestEntry {
  rel: string;
  size: number;
}

/**
 * Sorted, deterministic walk of a wallpaper directory. Content hashing is
 * budgeted: small files are hashed (so same-size edits miss) until the total
 * budget is spent; everything beyond that contributes size metadata only.
 */
async function directoryManifest(dir: string): Promise<string[]> {
  const entries: ManifestEntry[] = [];
  await collectFiles(dir);
  const manifest: string[] = [];
  let contentBudget = DIR_CONTENT_BUDGET_BYTES;
  for (const entry of entries) {
    let content = "";
    if (entry.size <= DIR_CONTENT_MAX_FILE_BYTES && contentBudget >= entry.size) {
      contentBudget -= entry.size;
      try {
        content = await hashFileContent(path.join(dir, entry.rel));
      } catch {
        content = "unreadable";
      }
    }
    manifest.push(content ? `${entry.rel}:${entry.size}:${content}` : `${entry.rel}:${entry.size}`);
  }
  return manifest;

  async function collectFiles(abs: string, rel = ""): Promise<void> {
    let items: fs.Dirent[];
    try {
      items = await fs.promises.readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      const childAbs = path.join(abs, item.name);
      const childRel = rel ? `${rel}/${item.name}` : item.name;
      if (item.isDirectory()) {
        await collectFiles(childAbs, childRel);
      } else if (item.isFile()) {
        let size = 0;
        try {
          size = (await fs.promises.stat(childAbs)).size;
        } catch {
          /* unreadable file — size 0 keeps the manifest stable */
        }
        entries.push({ rel: childRel, size });
      }
    }
  }
}

function dirSize(dir: string): number {
  let total = 0;
  walkSize(dir, 0);
  return total;

  function walkSize(dir: string, depth: number): void {
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const child = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (depth < 64) walkSize(child, depth + 1);
      } else if (item.isFile()) {
        try {
          total += fs.statSync(child).size;
        } catch {
          /* vanished mid-walk */
        }
      }
    }
  }
}

/**
 * LRU bookkeeping uses mtime only: NTFS last-access updates are disabled by
 * default on modern Windows, so atime is meaningless there. touchCache()
 * bumps the entry file's mtime on every cache hit; eviction sorts on the
 * newest mtime found inside each entry directory.
 */
function lastUseMs(dir: string): number {
  // Only files inside count: the entry directory's own mtime is its creation
  // time and would mask the backdated mtimes that LRU bookkeeping relies on.
  let newest = 0;
  const consider = (st: fs.Stats | undefined): void => {
    if (st?.isFile()) newest = Math.max(newest, st.mtimeMs);
  };
  let items: fs.Dirent[];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const item of items) {
    try {
      const st = fs.statSync(path.join(dir, item.name));
      consider(st);
      if (item.isDirectory()) {
        // one level deep is enough — entries hold a handful of files
        for (const inner of fs.readdirSync(path.join(dir, item.name), { withFileTypes: true })) {
          try {
            consider(fs.statSync(path.join(dir, item.name, inner.name)));
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return newest;
}