#!/usr/bin/env node
/**
 * Where a cold isolate's startup goes (docs/perf/worker-profile-2026-12-05.md). Run from v2/ on a sprite:
 *
 *   node scripts/profile-startup.mjs [--runs 25] [--out .perf/startup]
 *
 * 1. Builds the production Worker as deploys do (`wrangler deploy --dry-run --outfile`, which runs
 *    scripts/split-build.mjs), with source maps (SPLIT_SOURCEMAP=1; deploys never set it).
 * 2. Runs `wrangler check startup` `--runs` times and aggregates the profiles: the time before the first sample
 *    (V8 parsing and compiling the loaded modules, before any of our code runs), then self time by package, source
 *    file and function, mapped through the source maps. Module top-level code is one frame per chunk (minified ESM
 *    has no per-module function), so it is reported per chunk with the chunk's composition.
 * 3. Prints what a cold isolate loads: the static import closure of index.js, by package.
 *
 * Without Docker (a sprite), set WRANGLER_DOCKER_BIN=/bin/true: the dry run only checks the container image's
 * Dockerfile. Numbers are this machine's: compare trees on one machine (scripts/perf-budget.ts --base-dir).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const RUNS = Number(opt("runs", "25"));
const OUT = resolve(opt("out", ".perf/startup"));
const CONFIG = "worker/wrangler.production.jsonc";
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const env = { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: ".wrangler/logs", NO_COLOR: "1", SPLIT_SOURCEMAP: "1", SPLIT_DRY_RUN: "1" };
const wrangler = (wargs) => {
  const r = spawnSync("node_modules/.bin/wrangler", wargs, { env, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`wrangler ${wargs.join(" ")} failed:\n${(r.stdout + r.stderr).split("\n").slice(-20).join("\n")}`);
};
const bundle = join(OUT, "worker.bundle");
wrangler(["deploy", "--dry-run", "-c", CONFIG, "--outfile", bundle]);
const profiles = [];
for (let i = 1; i <= RUNS; i++) {
  const p = join(OUT, `startup-${i}.cpuprofile`);
  wrangler(["check", "startup", "-c", CONFIG, "--worker", bundle, "--outfile", p]);
  profiles.push(JSON.parse(readFileSync(p, "utf8")));
}

// ---- Aggregate. ----
const require = createRequire(join(process.cwd(), "package.json"));
const { TraceMap, originalPositionFor } = require("@jridgewell/trace-mapping");
const splitDir = "worker/.split";
const maps = new Map();
const mapFor = (url) => {
  const b = basename(url || "");
  if (!b) return null;
  if (!maps.has(b)) maps.set(b, existsSync(join(splitDir, `${b}.map`)) ? new TraceMap(readFileSync(join(splitDir, `${b}.map`), "utf8")) : null);
  return maps.get(b);
};
const pkgOf = (src) => {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(src ?? "");
  return m ? `npm:${m[1]}` : (src ?? "(unknown)").replace(/^(\.\.\/)+/, "").replace(/^.*?(worker\/src\/|shared\/)/, "$1");
};
const add = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v);
const byPkg = new Map(), byFn = new Map();
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
const spans = [], gaps = [], sampled = [];
for (const p of profiles) {
  spans.push((p.endTime - p.startTime) / 1000);
  gaps.push(p.timeDeltas[0] / 1000);
  const nodes = new Map(p.nodes.map((n) => [n.id, n]));
  let total = 0;
  for (let i = 0; i < p.samples.length; i++) {
    const dt = (p.timeDeltas[i + 1] ?? 0) / 1000;
    const cf = nodes.get(p.samples[i])?.callFrame;
    if (!cf) continue;
    total += dt;
    let src = cf.url ? `${basename(cf.url)}${cf.lineNumber < 0 ? " (module top level)" : ""}` : cf.functionName;
    let fn = cf.functionName || "(anonymous)";
    let line = cf.lineNumber;
    const tm = cf.lineNumber >= 0 ? mapFor(cf.url) : null;
    if (tm) {
      const o = originalPositionFor(tm, { line: cf.lineNumber + 1, column: Math.max(0, cf.columnNumber) });
      if (o.source) { src = o.source; line = o.line; if (o.name) fn = o.name; }
    }
    add(byPkg, pkgOf(src).startsWith("worker/src") ? "worker/src" : pkgOf(src), dt);
    add(byFn, `${fn} ${pkgOf(src)}:${line}`, dt);
  }
  sampled.push(total);
}
const n = profiles.length;
const top = (m, k) => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([name, v]) => `${(v / n).toFixed(2).padStart(8)} ms  ${name}`).join("\n");
console.log(`${n} profiles: startup span median ${median(spans)} ms; before the first sample (parse/compile) median ${median(gaps)} ms; sampled median ${median(sampled).toFixed(1)} ms`);
console.log(`\n## Self time by package (mean per startup)\n${top(byPkg, 25)}`);
console.log(`\n## Self time by function (mean per startup)\n${top(byFn, 40)}`);

// ---- What a cold isolate loads. ----
const { buildSplit } = await import(resolve("scripts/split-build.mjs"));
const result = await buildSplit({ entryPoints: { index: resolve("worker/src/entry-api.ts") }, outdir: join(OUT, "split") });
const outputs = result.metafile.outputs;
const entry = Object.keys(outputs).find((k) => k.endsWith("/index.js"));
const loaded = new Set();
const walk = (k) => {
  if (loaded.has(k)) return;
  loaded.add(k);
  for (const i of outputs[k].imports) if (i.kind === "import-statement" && outputs[i.path]) walk(i.path);
};
walk(entry);
const cold = new Map();
let coldBytes = 0;
for (const k of loaded) {
  for (const [inp, v] of Object.entries(outputs[k].inputs)) {
    const parts = (inp.split("node_modules/").pop() ?? inp).split("/");
    const key = inp.includes("node_modules/") ? (parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]) + (inp.includes("/providers/data/") ? " (model data JSON)" : "")
      : inp.replace(/^.*?(worker\/src\/)/, "$1").split("/").slice(0, 3).join("/");
    add(cold, key, v.bytesInOutput);
    coldBytes += v.bytesInOutput;
  }
}
console.log(`\n## A cold isolate loads ${(coldBytes / 1024).toFixed(0)} KiB (minified) in ${loaded.size} modules`);
console.log([...cold].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => `${(v / 1024).toFixed(1).padStart(8)} KiB  ${k}`).join("\n"));
