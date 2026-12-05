/**
 * The DO script-split prototype (docs/perf/do-script-split-2026-12-05.md): a cold isolate of the camelfs script
 * (worker/src/entry-camelfs.ts) loads CamelfsLineageDO and CamelfsContainerDO and not the agent engine, pi-ai, the
 * provider SDKs or TenantDO. One wrong import (getTenantStub from tenant-do.ts) pulled in 2.3 MB.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const out = mkdtempSync(join(tmpdir(), "camelrun-do-split-"));
after(() => rmSync(out, { recursive: true, force: true }));

test("the camelfs script's cold isolate loads only camelfs code", async () => {
  const { buildSplit } = await import("../scripts/split-build.mjs");
  const result = await buildSplit({ entryPoints: { index: join(import.meta.dirname, "../worker/src/entry-camelfs.ts") }, outdir: out });
  const outputs = result.metafile.outputs as Record<string, { bytes: number; imports: Array<{ path: string; kind: string }>; inputs: Record<string, unknown> }>;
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
  assert.ok(kib < 400, `the camelfs script loads ${kib.toFixed(0)} KiB (budget 400)`);
});
