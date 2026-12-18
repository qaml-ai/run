/**
 * Split Worker scripts (`camelrun-v2-prod-camelfs` and `camelrun-v2-prod-tenant`;
 * docs/operations/do-script-split-runbook.md, docs/operations/tenant-do-split-runbook.md): a cold isolate of each
 * loads only its own Durable Object classes and never pulls in the agent engine, pi-ai, zod or provider SDKs. Also:
 * every env name each script's code reads is listed in `CAMELFS_SCRIPT_ENV` / `TENANT_SCRIPT_ENV`, which
 * scripts/check-worker-config.ts uses to keep the production configs' vars in step.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CAMELFS_SCRIPT_ENV, TENANT_SCRIPT_ENV } from "../scripts/check-worker-config.ts";
import { parseJsonc, stepConfig } from "../scripts/do-split-configs.mjs";

/** Static closure budgets in KiB (264 camelfs on 2026-12-05; 324 tenant on 2026-12-06). Raise only with a measurement. */
const CAMELFS_BUDGET_KIB = 400;
const TENANT_BUDGET_KIB = 450;

const out = mkdtempSync(join(tmpdir(), "camelrun-do-split-"));
after(() => rmSync(out, { recursive: true, force: true }));

type Outputs = import("esbuild").Metafile["outputs"];
const built = new Map<string, Promise<Outputs>>();
function build(name: string, entryRel?: string): Promise<Outputs> {
  let p = built.get(name);
  if (!p) {
    p = (async () => {
      const { buildSplit } = await import("../scripts/split-build.mjs");
      const result = await buildSplit({
        entryPoints: entryRel ? { index: join(import.meta.dirname, "..", entryRel) } : undefined,
        outdir: join(out, name),
      });
      return result.metafile.outputs as Outputs;
    })();
    built.set(name, p);
  }
  return p;
}

function staticClosure(outputs: Outputs): { loaded: Set<string>; inputs: string[]; kib: number } {
  const entry = Object.keys(outputs).find((k) => k.endsWith("/index.js"));
  assert.ok(entry);
  const loaded = new Set<string>();
  const walk = (k: string) => {
    if (loaded.has(k)) return;
    loaded.add(k);
    for (const i of outputs[k]!.imports) if (i.kind === "import-statement" && outputs[i.path]) walk(i.path);
  };
  walk(entry);
  const inputs = [...new Set([...loaded].flatMap((k) => Object.keys(outputs[k]!.inputs)))];
  const kib = [...loaded].reduce((n, k) => n + outputs[k]!.bytes, 0) / 1024;
  return { loaded, inputs, kib };
}

function readEnvNames(outputs: Outputs): string[] {
  // Keep esbuild's cwd-relative paths intact so shared/ and v2/shared/ stay distinct.
  const sources = new Set(Object.values(outputs).flatMap((o) => Object.keys(o.inputs))
    .filter((i) => !i.includes("node_modules") && /(?:^|\/)(?:worker\/src|shared)\//.test(i)));
  const read = new Set<string>();
  for (const file of sources) {
    const text = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    for (const m of text.matchAll(/(?<!\bprocess\.)\benv\??\.([A-Z][A-Z0-9_]+)\b/g)) read.add(m[1]!);
  }
  return [...read].sort();
}

test("the production API exports just its local classes and restores transferred classes for rollback", async () => {
  const config = (suffix: string) => parseJsonc(readFileSync(join(import.meta.dirname, `../worker/wrangler.production${suffix}.jsonc`), "utf8"));
  const main = config("");
  const entry = "worker/src/entry-api.ts";
  assert.equal(main.build.command, `node scripts/split-build.mjs --entry ${entry} --require-commit`);
  const exportsOf = (outputs: Outputs) => {
    const entry = Object.keys(outputs).find(k => k.endsWith("/index.js"));
    assert.ok(entry);
    return outputs[entry]!.exports;
  };
  const local = Object.keys(main.exports).filter(name => main.exports[name].state !== "transferred");
  const workflows = main.workflows.map((w: { class_name: string }) => w.class_name);
  const api = await build("api", entry);
  assert.ok(!staticClosure(api).inputs.some(i => i.endsWith("worker/src/otel-encoder.ts")), "trace encoding should load on demand");
  assert.deepEqual([...exportsOf(api)].sort(), ["default", ...local, ...workflows].sort());

  const full = exportsOf(await build("full"));
  for (const split of ["camelfs", "tenant"] as const) {
    const target = config(`-${split}`);
    for (const step of ["f1", "r2", "r4"]) {
      const { config: restored } = stepConfig(step, main, target, split);
      assert.equal(restored.build.command, "node scripts/split-build.mjs --require-commit");
      for (const name of Object.keys(restored.exports)) {
        if (restored.exports[name].state !== "transferred") assert.ok(full.includes(name), `${step} needs ${name}`);
      }
    }
  }
  for (const gateway of ["CamelfsEgressGateway", "CamelfsBlobGateway"]) assert.ok(full.includes(gateway));
});

test("the production API includes only Zod's default English error messages", async () => {
  // Use import * as z from "zod". The named { z } re-export pulls in the whole locales namespace.
  const api = await build("api", "worker/src/entry-api.ts");
  const locales = new Set<string>();
  for (const output of Object.values(api)) {
    for (const [path, input] of Object.entries(output.inputs)) {
      const locale = /\/zod\/v4\/locales\/([^/]+)\.js$/.exec(path);
      if (locale && input.bytesInOutput > 0) locales.add(locale[1]!);
    }
  }
  assert.deepEqual([...locales], ["en"]);
});

test("the camelfs script's cold isolate loads only camelfs code, within the budget", async () => {
  const { inputs, kib } = staticClosure(await build("camelfs", "worker/src/entry-camelfs.ts"));
  for (const heavy of ["@earendil-works/pi-ai", "@earendil-works/pi-durable", "@google/genai", "zod/", "worker/src/tenant-do.ts", "worker/src/agent-do.ts", "worker/src/pi/models.ts"]) {
    assert.ok(!inputs.some((i) => i.includes(heavy)), `${heavy} is in the camelfs script's static imports`);
  }
  assert.ok(kib < CAMELFS_BUDGET_KIB, `the camelfs script loads ${kib.toFixed(0)} KiB (budget ${CAMELFS_BUDGET_KIB}); see scripts/do-closure.mjs`);
});

test("every env name the camelfs script reads is in CAMELFS_SCRIPT_ENV", async () => {
  const read = readEnvNames(await build("camelfs", "worker/src/entry-camelfs.ts"));
  const missing = read.filter((n) => !CAMELFS_SCRIPT_ENV.includes(n));
  assert.deepEqual(missing, [], "add these to CAMELFS_SCRIPT_ENV (scripts/check-worker-config.ts), and to wrangler.production-camelfs.jsonc if production sets them");
});

test("the tenant script's cold isolate loads only tenant/signup code, within the budget", async () => {
  const { inputs, kib } = staticClosure(await build("tenant", "worker/src/entry-tenant.ts"));
  for (const heavy of [
    "@earendil-works/pi-ai",
    "@earendil-works/pi-durable",
    "@google/genai",
    "@anthropic-ai/sdk",
    "node_modules/openai/",
    "zod/",
    "worker/src/agent-do.ts",
    "worker/src/pi/models.ts",
    "worker/src/model-catalog-data.ts",
    "worker/src/credentials/aws-role.ts",
    "worker/src/credentials/aws-sign.ts",
    "worker/src/compat/agentcore/sigv4.ts",
    "worker/src/wag-issuer.ts",
    "worker/src/tenant/otel.ts",
    "worker/src/tenant/otel-outbox.ts",
    "worker/src/lib/otel-config.ts",
    "worker/src/otel-encoder.ts",
    "worker/src/camelfs/lineage-do.ts",
    "worker/src/camelfs/container-do.ts",
  ]) {
    assert.ok(!inputs.some((i) => i.includes(heavy)), `${heavy} is in the tenant script's static imports`);
  }
  assert.ok(kib < TENANT_BUDGET_KIB, `the tenant script loads ${kib.toFixed(0)} KiB (budget ${TENANT_BUDGET_KIB}); see scripts/do-closure.mjs`);
});

test("every env name the tenant script reads is in TENANT_SCRIPT_ENV", async () => {
  const read = readEnvNames(await build("tenant", "worker/src/entry-tenant.ts"));
  const missing = read.filter((n) => !TENANT_SCRIPT_ENV.includes(n));
  assert.deepEqual(missing, [], "add these to TENANT_SCRIPT_ENV (scripts/check-worker-config.ts), and to wrangler.production-tenant.jsonc if production sets them");
});
