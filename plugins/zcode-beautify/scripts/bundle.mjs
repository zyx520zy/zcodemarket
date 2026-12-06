// Bundles the compiled CLI and MCP server into self-contained single files so
// the repo can be installed without npm install. Run via `npm run bundle`.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

await build({
  // Object form pins output names: the worker is spawned as dist/monetWorker.js
  // next to the CLI bundle, and dist/mcp/server.js resolves it one level up.
  entryPoints: {
    cli: "dist/cli.js",
    "mcp/server": "dist/mcp/server.js",
    monetWorker: "dist/core/monetWorker.js",
  },
  outdir: "dist",
  allowOverwrite: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "inline",
  // CJS deps (jimp's gifwrap) call require("fs") at runtime; the ESM output
  // needs a real require bound to this module's URL.
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});

// Remove the tsc intermediates the bundles were built from, so dist/ holds
// exactly the shippable bundles (they regenerate on the next build).
const keep = new Set([
  path.resolve("dist/cli.js"),
  path.resolve("dist/mcp/server.js"),
  path.resolve("dist/monetWorker.js"),
]);
function clean(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.resolve(dir, entry.name);
    if (keep.has(full)) continue;
    if (entry.isDirectory()) clean(full);
    else fs.rmSync(full);
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}
clean("dist");

console.log("bundle written to dist/cli.js and dist/mcp/server.js");
