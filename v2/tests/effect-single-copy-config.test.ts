// The deployed Worker bundles must carry one copy of `effect`. shared/ (outside v2) imports it, and without an alias
// esbuild resolves those imports from the repo root's node_modules: a second Effect in the bundle, and no build at
// all where only v2's dependencies are installed (the production deploy job). Each deploy config aliases every
// `effect` specifier shared/ uses to v2's copy (resolved from the config's directory).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1")) as { alias?: Record<string, string> };

const DEPLOY_CONFIGS = [
  "worker/wrangler.production.jsonc",
  "worker/wrangler.pilot.jsonc",
  "worker/wrangler.chiridion-staging.jsonc",
  "worker/wrangler.example.jsonc",
  "self-host/wrangler.jsonc",
  "self-host/wrangler.celld.jsonc",
];

/** Every `effect` and `effect/*` specifier imported by a file under the repo root's shared/. */
function sharedEffectSpecifiers(): string[] {
  const dir = new URL("../../shared/", import.meta.url);
  const out = new Set<string>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts")) continue;
    const text = readFileSync(new URL(name, dir), "utf8");
    for (const m of text.matchAll(/from\s+"(effect(?:\/[^"]+)?)"/g)) out.add(m[1]!);
  }
  return [...out].sort();
}

test("every deploy config aliases each effect specifier shared/ imports to the Worker's own copy", () => {
  const specifiers = sharedEffectSpecifiers();
  assert.ok(specifiers.length > 0, "shared/ imports effect");
  for (const path of DEPLOY_CONFIGS) {
    const alias = read(path).alias ?? {};
    for (const s of specifiers) assert.equal(alias[s], s, `${path}: alias "${s}" -> "${s}"`);
  }
});
