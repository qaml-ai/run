/**
 * The camelfs Worker script (worker/src/entry-camelfs.ts, deployed as camelrun-v2-prod-camelfs;
 * docs/operations/do-script-split-runbook.md): a cold isolate loads CamelfsLineageDO and CamelfsContainerDO and not
 * the agent engine, pi-ai, the provider SDKs or TenantDO. One wrong import (getTenantStub from tenant-do.ts) pulled in
 * 2.3 MB. Also: every env name its code reads is in CAMELFS_SCRIPT_ENV, which scripts/check-worker-config.ts uses to
 * keep the two production configs' vars in step.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CAMELFS_SCRIPT_ENV } from "../scripts/check-worker-config.ts";

/** The static closure's budget in KiB (264 on 2026-12-05). Raise it only with a measurement. */
const BUDGET_KIB = 400;

const out = mkdtempSync(join(tmpdir(), "camelrun-do-split-"));
after(() => rmSync(out, { recursive: true, force: true }));

type Outputs = Record<string, { bytes: number; imports: Array<{ path: string; kind: string }>; inputs: Record<string, unknown> }>;
let built: Promise<Outputs> | undefined;
function build(): Promise<Outputs> {
  built ??= (async () => {
    const { buildSplit } = await import("../scripts/split-build.mjs");
    const result = await buildSplit({ entryPoints: { index: join(import.meta.dirname, "../worker/src/entry-camelfs.ts") }, outdir: out });
    return result.metafile.outputs as Outputs;
  })();
  return built;
}

test("the camelfs script's cold isolate loads only camelfs code, within the budget", async () => {
  const outputs = await build();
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
  for (const heavy of ["@earendil-works/pi-ai", "@earendil-works/pi-durable", "@google/genai", "zod/", "worker/src/tenant-do.ts", "worker/src/agent-do.ts", "worker/src/pi/models.ts"]) {
    assert.ok(!inputs.some((i) => i.includes(heavy)), `${heavy} is in the camelfs script's static imports`);
  }
  const kib = [...loaded].reduce((n, k) => n + outputs[k]!.bytes, 0) / 1024;
  assert.ok(kib < BUDGET_KIB, `the camelfs script loads ${kib.toFixed(0)} KiB (budget ${BUDGET_KIB}); see scripts/do-closure.mjs --why`);
});

test("every env name the camelfs script reads is in CAMELFS_SCRIPT_ENV", async () => {
  const outputs = await build();
  const sources = new Set(Object.values(outputs).flatMap((o) => Object.keys(o.inputs)).filter((i) => i.includes("worker/src/")));
  const read = new Set<string>();
  for (const file of sources) {
    const text = readFileSync(join(import.meta.dirname, "..", file.slice(file.indexOf("worker/src/"))), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    for (const m of text.matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)\b/g)) read.add(m[1]!);
  }
  const missing = [...read].filter((n) => !CAMELFS_SCRIPT_ENV.includes(n)).sort();
  assert.deepEqual(missing, [], "add these to CAMELFS_SCRIPT_ENV (scripts/check-worker-config.ts), and to wrangler.production-camelfs.jsonc if production sets them");
});
