/**
 * What a cold isolate parses and runs before its first request (v2/docs/COLD_BOOT.md): the deployed build's static
 * import closure from `index.js` (scripts/split-build.mjs). The compatibility layers load on their first request, and
 * no zod schema is built at module load (docs/perf/worker-profile-2026-12-05.md).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isAgentCorePath } from "../worker/src/compat/agentcore/paths.ts";
import { lazy } from "../worker/src/lib/lazy.ts";

const out = mkdtempSync(join(tmpdir(), "camelrun-cold-load-"));
after(() => rmSync(out, { recursive: true, force: true }));

test("a cold isolate does not load the OpenAI Agents, Managed Agents or AgentCore routes", async () => {
  const { buildSplit } = await import("../scripts/split-build.mjs");
  const result = await buildSplit({ outdir: out });
  const outputs = result.metafile.outputs as Record<string, { imports: Array<{ path: string; kind: string }>; inputs: Record<string, unknown> }>;
  const entry = Object.keys(outputs).find((k) => k.endsWith("/index.js"));
  assert.ok(entry, "the build has index.js");
  const loaded = new Set<string>();
  const walk = (k: string) => {
    if (loaded.has(k)) return;
    loaded.add(k);
    for (const i of outputs[k]!.imports) if (i.kind === "import-statement" && outputs[i.path]) walk(i.path);
  };
  walk(entry);
  const inputs = new Set([...loaded].flatMap((k) => Object.keys(outputs[k]!.inputs)));
  for (const lazyModule of [
    "worker/src/compat/openai/routes.ts",
    "worker/src/compat/anthropic/routes.ts",
    "worker/src/compat/agentcore/routes.ts",
    "worker/src/compat/agentcore/importer.ts",
    "worker/src/compat/agentcore/memory.ts",
    "worker/src/production-config.ts",
  ]) {
    assert.ok(![...inputs].some((i) => i.endsWith(lazyModule)), `${lazyModule} is in a cold isolate's static imports`);
  }
  // Still loaded statically: the Workflow and Durable Object classes the entry exports.
  assert.ok([...inputs].some((i) => i.endsWith("worker/src/compat/openai/automation-workflow.ts")));
  assert.ok([...inputs].some((i) => i.endsWith("worker/src/compat/agentcore/store.ts")));
});

test("isAgentCorePath owns exactly the AgentCore paths", () => {
  for (const p of ["/agentcore", "/agentcore/", "/agentcore/memories/x", "/agentcore/control", "/agentcore/control/memories", "/v2/agentcore", "/v2/agentcore/access-keys", "/v2/import/agentcore"]) {
    assert.equal(isAgentCorePath(p), true, p);
  }
  for (const p of ["/", "/agentcorex", "/v2/agentcorex", "/v2/import/agentcore/x", "/v2/import", "/v2/agents/agentcore"]) {
    assert.equal(isAgentCorePath(p), false, p);
  }
});

test("lazy builds its value once, on first use", () => {
  let builds = 0;
  const value = lazy(() => ({ n: ++builds }));
  assert.equal(builds, 0, "nothing is built at definition");
  const first = value();
  assert.equal(builds, 1);
  assert.equal(value(), first, "the same value every time");
  assert.equal(builds, 1);
  const undef = lazy(() => { builds++; return undefined; });
  undef();
  undef();
  assert.equal(builds, 2, "an undefined value is still built once");
});

test("the voice schemas, built on first use, validate as before", async () => {
  const { voiceSchemas } = await import("../worker/src/voice/schema.ts");
  const schemas = voiceSchemas();
  assert.equal(voiceSchemas(), schemas, "built once");
  assert.equal(schemas.VoiceCallInput.safeParse({ agent: "agt_abcd", provider: "elevenlabs" }).success, true);
  const noSdp = schemas.VoiceCallInput.safeParse({ agent: "agt_abcd", provider: "openai" });
  assert.equal(noSdp.success, false, "OpenAI calls need sdp");
  assert.deepEqual(noSdp.error?.issues[0]?.path, ["sdp"]);
  assert.equal(schemas.VoiceCallInput.safeParse({ agent: "agt_abcd", provider: "elevenlabs", extra: 1 }).success, false, "strict");
  assert.equal(schemas.VoiceCallUpdate.safeParse({ metadata: { big: "x".repeat(5000) } }).success, false, "metadata is at most 4 KB");
  assert.equal(schemas.VoiceTranscriptInput.safeParse({ speaker: "a", text: "hi" }).success, true);
  assert.equal(schemas.VoiceCallEndInput.safeParse({ reason: "done" }).success, true);
});
