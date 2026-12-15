#!/usr/bin/env node
/**
 * Builds the API Worker as separate ES modules (esbuild code splitting) into worker/.split/, for the deployed configs
 * (`build.command`, with `no_bundle` and `find_additional_modules`). Code behind a dynamic `import()` becomes its own
 * module, which a cold isolate parses only when it is first used: the compatibility facades, hosted MCP, postal-mime and
 * the disposable-domain list. One bundle file was parsed whole by every cold isolate
 * (v2/perf/README.md, v2/docs/COLD_BOOT.md). `--report` prints the chunks and what a cold isolate loads.
 */
import { getCloudflarePreset } from "@cloudflare/unenv-preset";
import { build } from "esbuild";
import { defineEnv } from "unenv";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const V2 = join(dirname(fileURLToPath(import.meta.url)), "..");
const outdir = join(V2, "worker/.split");

// V2-L41: a secret edit can drop the version tag. Stamp the code itself, including in git archives.
function buildCommit() {
  const archive = "$Format:%H$"; // .gitattributes export-subst
  let sha = process.env.CAMELRUN_COMMIT?.trim() || (archive.startsWith("$") ? undefined : archive);
  if (!sha) {
    const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: V2, encoding: "utf8" });
    if (git.status === 0) sha = git.stdout.trim();
  }
  if (sha && /^[0-9a-f]{40}$/.test(sha)) return JSON.stringify(sha);
  // Wrangler runs the same command for deploy and --dry-run. Perf scripts can run on a plain source copy.
  if (sha || (process.argv.includes("--require-commit") && process.env.SPLIT_DRY_RUN !== "1")) {
    throw new Error("split-build: expected a full Git commit. Build from a checkout or set CAMELRUN_COMMIT to the 40-character SHA.");
  }
  return "undefined";
}

// Wrangler's own Node.js compatibility (its bundler applies the same preset for nodejs_compat): the npm packages it
// replaces with unenv's shims (node-fetch, cross-fetch, whatwg-url, ...) are replaced here too. Node's own modules are
// the runtime's at this compatibility date, so they stay imports.
// The one compatibility date and flags (v2/docs/COMPATIBILITY_DATE.md), read from the production config.
const production = readFileSync(join(V2, "worker/wrangler.production.jsonc"), "utf8");
const compatibilityDate = /"compatibility_date":\s*"([0-9-]+)"/.exec(production)?.[1];
const compatibilityFlags = JSON.parse(/"compatibility_flags":\s*(\[[^\]]*\])/.exec(production)?.[1] ?? "null");
if (!compatibilityDate || !Array.isArray(compatibilityFlags)) throw new Error("split-build: no compatibility_date or compatibility_flags in worker/wrangler.production.jsonc");
const { env: unenv } = defineEnv({
  presets: [getCloudflarePreset({ compatibilityDate, compatibilityFlags })],
  npmShims: true,
});
const npmShims = Object.fromEntries(Object.entries(unenv.alias).filter(([, to]) => String(to).startsWith("unenv/")));
if (Object.keys(unenv.inject).length || unenv.polyfill.length) {
  throw new Error(`split-build: the unenv preset now injects globals or polyfills (${JSON.stringify({ inject: unenv.inject, polyfill: unenv.polyfill })}); add them here`);
}
/**
 * The esbuild build of the deployed Worker: `entryPoints` into `outdir`, split into modules. Exported so a test can
 * build other entries exactly as the Worker is built (tests/split-build-request-bodies.test.ts).
 */
export async function buildSplit({ entryPoints = { index: join(V2, "worker/src/index.ts") }, outdir: out = outdir } = {}) {
  rmSync(out, { recursive: true, force: true });
  return build({
    entryPoints,
    outdir: out,
    bundle: true,
    splitting: true,
    format: "esm",
    target: "es2022",
    minify: true,
    // Source maps for profiling only (scripts/profile-startup.mjs sets SPLIT_SOURCEMAP=1); deploys never set it.
    sourcemap: process.env.SPLIT_SOURCEMAP === "1" ? "external" : false,
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    platform: "neutral",
    // The runtime's own modules (nodejs_compat provides Node's, with or without the node: prefix).
    external: ["cloudflare:*", ...builtinModules.flatMap((m) => [m, `node:${m}`])],
    alias: npmShims,
    loader: { ".json": "json" },
    define: { "process.env.NODE_ENV": '"production"', __CAMELRUN_COMMIT__: buildCommit() },
    // Only deep health consumes the settings manifest in the deployed Worker. Keep the full
    // manifest (documentation, source references, deploy checks) in the Node tooling.
    plugins: [{
      name: "health-settings",
      setup(builder) {
        builder.onLoad({ filter: /settings\.json$/ }, ({ path }) => {
          if (path !== join(V2, "config/settings.json")) return;
          const manifest = JSON.parse(readFileSync(path, "utf8"));
          const settings = manifest.settings.flatMap(({ name, kind, workers, required, production }) => {
            const needs = Object.entries(production ?? {}).filter(([worker, need]) =>
              need.pending || (worker === "api" && need.required));
            if (!needs.length) return [];
            return [{ name, kind, workers, required, production: Object.fromEntries(needs.map(
              ([worker, { required, pending, owner, since }]) => [worker, { required, pending, owner, since }],
            )) }];
          });
          return { loader: "json", contents: JSON.stringify({ settings }) };
        });
      },
    }, {
      name: "compact-disposable-domains",
      setup(builder) {
        builder.onLoad({ filter: /disposable-email-domains\.ts$/ }, ({ path }) => {
          if (path !== join(V2, "worker/src/data/disposable-email-domains.ts")) return;
          const src = readFileSync(path, "utf8");
          const list = JSON.parse(src.slice(src.indexOf("["), src.lastIndexOf("]") + 1));
          // Group shared suffixes, then store one base-36 digit for the prefix shared with the previous line.
          const rev = list.map((d) => d.split(".").reverse().join(".")).sort();
          let prev = "";
          const packed = rev.map((s) => {
            let p = 0;
            while (p < prev.length && p < s.length && p < 35 && prev[p] === s[p]) p++;
            prev = s;
            return p.toString(36) + s.slice(p);
          }).join("\n");
          if (!packed) return { loader: "js", contents: "export const disposableEmailDomains=[];" };
          const contents =
            `let p="";export const disposableEmailDomains=${JSON.stringify(packed)}.split("\\n").map(l=>` +
            `(p=p.slice(0,parseInt(l[0],36))+l.slice(1)).split(".").reverse().join("."));`;
          return { loader: "js", contents };
        });
      },
    }, {
      // Worker and @modelcontextprotocol/sdk types use Zod v4 exclusively; omit the SDK's unused Zod v3 fallback.
      name: "drop-zod-v3",
      setup(builder) {
        builder.onResolve({ filter: /^(?:zod\/v3|zod-to-json-schema)$/ }, ({ path }) => ({ path, namespace: "drop-zod-v3" }));
        builder.onLoad({ filter: /.*/, namespace: "drop-zod-v3" }, ({ path }) => ({
          loader: "js",
          contents: path === "zod/v3"
            ? 'export function object(){throw new Error("Zod v3 schemas are not bundled in the Worker");}'
            : 'export function zodToJsonSchema(){throw new Error("Zod v3 schemas are not bundled in the Worker");}',
        }));
      },
    }, {
      name: "zod-en-locale-only",
      setup(builder) {
        builder.onLoad({ filter: /zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, () => ({
          loader: "js",
          contents: 'export { default as en } from "./en.js";',
        }));
      },
    }],
    metafile: true,
    logLevel: "warning",
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // `--entry worker/src/entry-camelfs.ts --outdir worker/.split-camelfs`: another script of the DO split prototype
  // (docs/perf/do-script-split-2026-12-05.md). Default: the API Worker.
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? join(V2, process.argv[i + 1]) : undefined; };
  const result = await buildSplit({ ...(arg("entry") ? { entryPoints: { index: arg("entry") } } : {}), ...(arg("outdir") ? { outdir: arg("outdir") } : {}) });
  if (process.argv.includes("--report")) {
    const outputs = result.metafile.outputs;
    const js = Object.entries(outputs).filter(([k]) => k.endsWith(".js"));
    const entry = js.find(([k]) => k.endsWith("/index.js"));
    const seen = new Set();
    let statics = 0;
    const walk = (k) => {
      if (seen.has(k)) return;
      seen.add(k);
      statics += outputs[k].bytes;
      for (const i of outputs[k].imports) if (i.kind === "import-statement" && outputs[i.path]) walk(i.path);
    };
    if (entry) walk(entry[0]);
    const shims = Object.keys(result.metafile.inputs).filter((k) => k.includes("node_modules/unenv/"));
    if (shims.length) console.log(`unenv shims used: ${shims.join(", ")}`);
    const total = js.reduce((n, [, o]) => n + o.bytes, 0);
    console.log(`${js.length} modules, ${(total / 1024).toFixed(0)} KiB; a cold isolate loads ${(statics / 1024).toFixed(0)} KiB`);
}
}
