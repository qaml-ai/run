#!/usr/bin/env node
/**
 * What a cold isolate of each Durable Object class would load if that class lived in its own Worker script
 * (docs/perf/do-script-split-2026-12-05.md). Builds one tiny entry per class (and per candidate script) with
 * scripts/split-build.mjs's exact esbuild settings, then walks each entry's static import closure in the metafile and
 * reports its size by package / source area. Run from v2/ (needs node_modules; run it on a sprite):
 *
 *   node scripts/do-closure.mjs [--json out.json]
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSplit } from "./split-build.mjs";

const V2 = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(V2, "worker/src");
const tmp = join(V2, "worker/.do-entries");
const out = join(V2, "worker/.do-closure");
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

/** Entry name -> module source (re-exports only, as a split script's entry would be). */
const entries = {
  index: `export * from "../src/index.ts"; export { default } from "../src/index.ts";`,
  TenantDO: `export { TenantDO } from "../src/tenant-do.ts";`,
  AgentDO: `export { AgentDO } from "../src/agent-do.ts";`,
  CamelfsLineageDO: `export { CamelfsLineageDO } from "../src/camelfs/lineage-do.ts";`,
  CamelfsContainerDO: `export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "../src/camelfs/container-do.ts";`,
  ChannelDO: `export { ChannelDO } from "../src/channels/channel-do.ts";`,
  AgentCoreDO: `export { AgentCoreDO } from "../src/compat/agentcore/store.ts";`,
  SignupGuardDO: `export { SignupGuardDO } from "../src/signup-guard-do.ts";`,
  VoiceCallDO: `export { VoiceCallDO } from "../src/voice-call-do.ts";`,
  DurableTaskDO: `export { DurableTaskDO } from "../src/lib/durable-task-do.ts";`,
  // Candidate scripts.
  "script:camelfs": `export { CamelfsLineageDO } from "../src/camelfs/lineage-do.ts"; export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "../src/camelfs/container-do.ts";`,
  "script:agent": `export { AgentDO } from "../src/agent-do.ts";`,
  // One script whose main module statically exports only the light DO classes (the heavy ones and the HTTP app behind
  // lazy wrappers): what a Lineage, Container or Tenant isolate would load with no split.
  "script:thin": `export { CamelfsLineageDO } from "../src/camelfs/lineage-do.ts"; export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "../src/camelfs/container-do.ts"; export { TenantDO } from "../src/tenant-do.ts"; export { SignupGuardDO } from "../src/signup-guard-do.ts"; export { AgentCoreDO } from "../src/compat/agentcore/store.ts"; export { DurableTaskDO } from "../src/lib/durable-task-do.ts";`,
  "script:tenant": `export { TenantDO } from "../src/tenant-do.ts"; export { SignupGuardDO } from "../src/signup-guard-do.ts";`,
};
const entryPoints = {};
for (const [name, src] of Object.entries(entries)) {
  const file = join(tmp, `${name.replace(":", "_")}.ts`);
  writeFileSync(file, `${src}\n`);
  entryPoints[name.replace(":", "_")] = file;
}
const result = await buildSplit({ entryPoints, outdir: out });
const { outputs } = result.metafile;

const area = (input) => {
  const m = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input);
  if (m) return m[1];
  const r = relative(SRC, join(V2, input));
  if (r.startsWith("..")) return input.replace(/^\.\.\//, "");
  const parts = r.split("/");
  return parts.length > 1 ? `src/${parts[0]}` : `src/${parts[0]}`;
};
const report = {};
for (const name of Object.keys(entryPoints)) {
  const key = Object.keys(outputs).find((k) => k.endsWith(`/${name}.js`));
  const seen = new Set();
  const walk = (k) => {
    if (seen.has(k)) return;
    seen.add(k);
    for (const i of outputs[k].imports) if (i.kind === "import-statement" && outputs[i.path]) walk(i.path);
  };
  walk(key);
  let bytes = 0;
  const byArea = {};
  for (const k of seen) {
    bytes += outputs[k].bytes;
    for (const [input, { bytesInOutput }] of Object.entries(outputs[k].inputs)) {
      const a = area(input);
      byArea[a] = (byArea[a] ?? 0) + bytesInOutput;
    }
  }
  const top = Object.entries(byArea).sort((a, b) => b[1] - a[1]);
  report[name] = { kib: Math.round(bytes / 1024), chunks: seen.size, top: top.slice(0, 14).map(([a, b]) => [a, Math.round(b / 1024)]) };
}
for (const [name, r] of Object.entries(report)) {
  console.log(`\n## ${name}: ${r.kib} KiB static closure (${r.chunks} chunks)`);
  for (const [a, k] of r.top) console.log(`  ${String(k).padStart(5)} KiB  ${a}`);
}
// --why <entry> <substring>: the shortest static import chain from the entry's source to an input matching substring.
for (let w = process.argv.indexOf("--why"); w > 0; w = process.argv.indexOf("--why", w + 1)) {
  const [name, needle] = [process.argv[w + 1].replace(":", "_"), process.argv[w + 2]];
  const { inputs } = result.metafile;
  const start = Object.keys(inputs).find((k) => k.endsWith(`.do-entries/${name}.ts`));
  const prev = new Map([[start, null]]);
  const queue = [start];
  let hit = null;
  while (queue.length && !hit) {
    const k = queue.shift();
    for (const i of inputs[k]?.imports ?? []) {
      if (i.kind !== "import-statement" || i.external || prev.has(i.path)) continue;
      prev.set(i.path, k);
      if (i.path.includes(needle)) { hit = i.path; break; }
      queue.push(i.path);
    }
  }
  const chain = [];
  for (let k = hit; k; k = prev.get(k)) chain.unshift(k.replace(/^.*node_modules\//, "nm/"));
  console.log(`\nwhy ${name} -> ${needle}:\n  ${hit ? chain.join("\n  -> ") : "(not reached)"}`);
}
// --cut <entry> <substring>: the entry's static closure (from the inputs graph, bytes in output) if every module
// matching substring were loaded on first use instead (an estimate for a follow-up cut; esbuild's chunking ignored).
const bytesIn = {};
for (const o of Object.values(outputs)) for (const [k, { bytesInOutput }] of Object.entries(o.inputs)) bytesIn[k] = Math.max(bytesIn[k] ?? 0, bytesInOutput);
for (let c = process.argv.indexOf("--cut"); c > 0; c = process.argv.indexOf("--cut", c + 1)) {
  const [name, needles] = [process.argv[c + 1].replace(":", "_"), process.argv[c + 2].split(",")];
  const { inputs } = result.metafile;
  const reach = (skip) => {
    const start = Object.keys(inputs).find((k) => k.endsWith(`.do-entries/${name}.ts`));
    const seen = new Set([start]);
    const stack = [start];
    while (stack.length) for (const i of inputs[stack.pop()]?.imports ?? []) {
      if (i.kind !== "import-statement" || i.external || seen.has(i.path) || (skip && needles.some((n) => i.path.includes(n)))) continue;
      seen.add(i.path);
      stack.push(i.path);
    }
    return Math.round([...seen].reduce((n, k) => n + (bytesIn[k] ?? 0), 0) / 1024);
  };
  console.log(`\ncut ${name} [${needles}]: ${reach(false)} KiB -> ${reach(true)} KiB`);
}
const j = process.argv.indexOf("--json");
if (j > 0) writeFileSync(process.argv[j + 1], JSON.stringify(report, null, 2));
rmSync(tmp, { recursive: true, force: true });
