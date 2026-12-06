// What a module may import at runtime, so the Durable Objects, workflows and cron handlers that only need a stub, a
// helper or a type do not bundle another object's implementation (measured 2026-12-06: ChannelDO bundled 3.3 MiB and
// VoiceCallDO 3.2 MiB through `getTenantStub`/`getAgentStub` imported from tenant-do.ts/agent-do.ts).
// - tenant-do.ts and agent-do.ts are imported for their values only by the Worker entry (index.ts), which exports
//   the classes. Everything else imports stubs from tenant-rpc.ts / agent/shared.ts, helpers and types from
//   tenant/shared.ts, and `import type` the classes.
// - model-ids.ts imports nothing that reaches the model catalog or pi-ai, so TenantDO, auth and the compat facades
//   can name and check models without bundling prices (model-catalog-data.ts) or provider JSON.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const SRC = join(import.meta.dirname, "..", "worker", "src");

function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) out.push({ file: relative(SRC, path).split("\\").join("/"), text: readFileSync(path, "utf8") });
    }
  };
  walk(SRC);
  return out;
}

/** Specifiers this file imports or re-exports at runtime (not `import type` / `export type`, not all-`type` lists). */
function runtimeImports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^(import|export)\s+(?!type\b)([^;]*?)\s+from\s+"([^"]+)";/gms)) {
    const list = /^\{([^}]*)\}$/.exec(m[2]!.trim());
    if (list && list[1]!.split(",").map((s) => s.trim()).filter(Boolean).every((s) => s.startsWith("type "))) continue;
    out.push(m[3]!);
  }
  for (const m of text.matchAll(/^import\s+"([^"]+)";/gm)) out.push(m[1]!);
  return out;
}

test("only the Worker entry imports tenant-do.ts or agent-do.ts at runtime", () => {
  const offenders: string[] = [];
  for (const { file, text } of sources()) {
    if (file === "index.ts") continue;
    for (const spec of runtimeImports(text)) {
      if (/(^|\/)(tenant|agent)-do\.ts$/.test(spec)) offenders.push(`${file} imports ${spec}`);
    }
  }
  assert.deepEqual(offenders, [], "import stubs from tenant-rpc.ts / agent/shared.ts, helpers and types from tenant/shared.ts");
});

test("model-ids.ts reaches neither the model catalog nor pi-ai at runtime", () => {
  const all = new Map(sources().map((s) => [s.file, s.text]));
  const allowed = new Set(["model-ids.ts", "pi-ai-openai-ids.generated.ts", "types.ts"]);
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.ok(allowed.has(file), `model-ids.ts reaches ${file} at runtime`);
    for (const spec of runtimeImports(all.get(file)!)) {
      assert.ok(spec.startsWith("."), `${file} imports the package ${spec} at runtime`);
      visit(join(file, "..", spec).split("\\").join("/").replace(/^\.\//, ""));
    }
  };
  visit("model-ids.ts");
});
