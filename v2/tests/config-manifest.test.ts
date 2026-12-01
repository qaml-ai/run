import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONFIG_MANIFEST, checkWorkerConfig, missingWorkerConfig, parseJsonc } from "../worker/src/config-manifest.ts";

const V2 = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

/** `env.X`, `this.env.X`, `env?.X` (not `process.env.X`), and the keys of every `interface …Env` block. */
function referencedNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(/(?<!process\.)\benv\??\.([A-Z][A-Z0-9_]*)\b/g)) names.add(m[1]!);
  for (const block of text.matchAll(/interface \w*Env\b[^{]*\{([\s\S]*?)\n\}/g)) {
    for (const m of block[1]!.matchAll(/^\s+([A-Z][A-Z0-9_]*)\??:/gm)) names.add(m[1]!);
  }
  return names;
}

/** Every binding name a Wrangler config declares. */
function bindingNames(config: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(config)) for (const item of config) bindingNames(item, out);
  else if (config && typeof config === "object") {
    const record = config as Record<string, unknown>;
    if (typeof record.binding === "string") out.add(record.binding);
    if (typeof record.class_name === "string" && typeof record.name === "string" && !("image" in record || "images" in record)) {
      out.add(record.name);
    }
    for (const [key, value] of Object.entries(record)) if (key !== "vars") bindingNames(value, out);
  }
  return out;
}

for (const [worker, manifest] of Object.entries(CONFIG_MANIFEST)) {
  test(`${worker}: every env name the code reads is in config-manifest.ts or a binding in ${manifest.config}`, () => {
    const config = parseJsonc(readFileSync(join(V2, manifest.config), "utf8"));
    assert.equal(config.name, worker, `${manifest.config} deploys ${String(config.name)}`);
    const bindings = bindingNames(config);
    const texts = manifest.sources
      .flatMap((dir) => sourceFiles(join(V2, dir)))
      .filter((file) => !file.endsWith("config-manifest.ts"))
      .map((file) => readFileSync(file, "utf8"));
    const referenced = new Set(texts.flatMap((text) => [...referencedNames(text)]));

    const unlisted = [...referenced].filter((name) => !Object.hasOwn(manifest.env, name) && !bindings.has(name)).sort();
    assert.deepEqual(unlisted, [], `add these to CONFIG_MANIFEST["${worker}"] (worker/src/config-manifest.ts): what they power, required or optional, and where the value lives`);

    const all = texts.join("\n");
    const stale = Object.keys(manifest.env).filter((name) => !all.includes(name)).sort();
    assert.deepEqual(stale, [], `no code mentions these manifest entries any more; remove them`);

    const overlap = Object.keys(manifest.env).filter((name) => bindings.has(name));
    assert.deepEqual(overlap, [], "bindings are not manifest entries");

    for (const name of Object.keys((config.vars as Record<string, unknown> | undefined) ?? {})) {
      assert.equal(manifest.env[name]?.kind, "var", `${manifest.config} var ${name} must be a manifest "var"`);
    }
    for (const [name, entry] of Object.entries(manifest.env)) {
      assert.ok(entry.powers && entry.source, `${name} says what it powers and where its value lives`);
      if (entry.kind === "dev") assert.equal(entry.required, false, `${name}: a test-only setting is never required`);
    }
  });
}

test("checkWorkerConfig: a missing required name is an error, a pending one a warning, a stray one a notice", () => {
  const prod = CONFIG_MANIFEST["camelrun-v2-prod"]!.env;
  const required = Object.entries(prod).filter(([, e]) => e.required).map(([n]) => n);
  assert.ok(required.includes("OPENROUTER_API_KEY") && required.includes("ADMIN_SECRET"));

  const all = checkWorkerConfig("camelrun-v2-prod", Object.keys(prod).filter((n) => prod[n]!.kind !== "dev"));
  assert.deepEqual(all, { errors: [], warnings: [], notices: [] });

  // The 2026-11 incident: production without OPENROUTER_API_KEY now fails the deploy.
  const gap = checkWorkerConfig("camelrun-v2-prod", required.filter((n) => n !== "OPENROUTER_API_KEY").concat("CAMELFS_URL", "LEGACY_FLAG"));
  assert.equal(gap.errors.length, 1);
  assert.match(gap.errors[0]!, /secret OPENROUTER_API_KEY is missing/);
  assert.ok(!gap.errors[0]!.includes("sk-"), "names and sources only");
  assert.ok(gap.warnings.some((w) => w.includes("OPS_ABUSE_ALERT_TENANT_ID")));
  assert.ok(gap.warnings.every((w) => prod[/ (?:secret|var) (\w+) is missing/.exec(w)![1]!]!.pending));
  assert.ok(gap.notices.some((n) => n.includes("CAMELFS_URL is a test-only setting")));
  assert.ok(gap.notices.some((n) => n.includes("LEGACY_FLAG is set but no code reads it")));

  assert.deepEqual(checkWorkerConfig("camelrun-v2-unknown", []).errors, ["camelrun-v2-unknown is not in config-manifest.ts"]);
});

test("missingWorkerConfig names the required and pending gaps in a Worker env, never values", () => {
  const missing = missingWorkerConfig({ ADMIN_SECRET: "x", OPENROUTER_API_KEY: "  ", ANTHROPIC_API_KEY: "sk-ant-secret" });
  assert.ok(missing.required.includes("OPENROUTER_API_KEY"), "a blank value is missing");
  assert.ok(!missing.required.includes("ADMIN_SECRET") && !missing.required.includes("ANTHROPIC_API_KEY"));
  assert.ok(missing.optional.includes("CANARY_TENANT_KEY"));
  assert.ok(!missing.optional.includes("SIGNUP_IP_LIMIT"), "a defaulted tunable is not a gap");
  assert.ok(!JSON.stringify(missing).includes("sk-ant"));
});

test("parseJsonc keeps // inside strings and drops comments and trailing commas", () => {
  assert.deepEqual(parseJsonc('{\n  // c\n  "a": "https://x/y", /* b */ "b": [1, 2,],\n}'), { a: "https://x/y", b: [1, 2] });
});
