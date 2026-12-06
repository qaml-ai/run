#!/usr/bin/env node
// Builds each probe script with split-build's exact esbuild settings into .out/<name>/, and writes a minimal Wrangler
// config next to it for `wrangler check startup`. Run from v2/.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSplit } from "../split-build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
for (const name of ["front", "big", "camelfs", "agent", "trivial"]) {
  const outdir = join(here, ".out", name);
  await buildSplit({ entryPoints: { index: join(here, `${name}.ts`) }, outdir });
  writeFileSync(join(outdir, "..", `${name}.wrangler.json`), JSON.stringify({
    name: `dosplit-probe-${name}`, main: `${name}/index.js`, no_bundle: true, find_additional_modules: true,
    base_dir: name, rules: [{ type: "ESModule", globs: ["**/*.js"], fallthrough: false }],
    compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
  }, null, 2));
}
