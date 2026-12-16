/**
 * Keeps v2/config/settings.json, the code, the wrangler configs and the deploy guide in step (no network, no workerd).
 * It fails when:
 * - the Worker, ingress or another v2 Worker reads an env name (`env.X`, `c.env.X`, `(env as T).X`, an `*Env` type key,
 *   or a name a file looks up dynamically with `env[...]`) that the list does not have, or for a Worker it does not name;
 * - a list entry is not documented where its `doc` says (the doc file, and the section of its anchor);
 * - a list entry is no longer read anywhere, or an entry marked `coming` is now read (drop `status`);
 * - a checked-in wrangler config declares a var or binding the list does not have, or a binding type this test does
 *   not know;
 * - an example config (`wrangler.example.jsonc`) drifts from the production config it stands for;
 * - any wrangler config, the workerd self-host build or a test's Miniflare/wrangler setup uses a compatibility date
 *   other than the production Worker's (one date everywhere, so tests run on what production runs).
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../scripts/check-worker-config.ts";
import { stepConfig } from "../scripts/do-split-configs.mjs";

const v2 = fileURLToPath(new URL("..", import.meta.url));
const repo = join(v2, "..");

interface Setting {
  name: string;
  kind: "secret" | "var" | "binding" | "deploy";
  binding?: string;
  workers: string[];
  required: "required" | "feature" | "optional" | "internal" | "test-only" | "self-host";
  feature: string;
  default: string | null;
  doc: string;
  note: string;
  status?: string;
}

const settings = (JSON.parse(readFileSync(join(v2, "config/settings.json"), "utf8")) as { settings: Setting[] }).settings;
const byName = new Map(settings.map((s) => [s.name, s]));

/** Source directories per Worker (relative to v2/). `shared/` is used by several Workers. */
const SOURCES: Record<string, string[]> = {
  api: ["worker/src"],
  ingress: ["ingress"],
  "ops-mcp": ["ops-mcp"],
  "svg-renderer": ["svg-renderer"],
  "codemode-sandbox": ["codemode-sandbox/src"],
  "scan-login-edge": ["scan-login-edge"],
  shared: ["shared"],
};

function tsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "node_modules") tsFiles(path, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

/** Env names a source file reads, with how (for messages). */
export function envNamesIn(source: string): Set<string> {
  const text = stripComments(source);
  const names = new Set<string>();
  for (const m of text.matchAll(/(?<!\bprocess\.)\benv\??\.([A-Z][A-Z0-9_]*)\b/g)) names.add(m[1]!);
  for (const m of text.matchAll(/\benv\s+as\s+[^)]*\)\??\.([A-Z][A-Z0-9_]*)\b/g)) names.add(m[1]!);
  for (const m of text.matchAll(/\benv\??\.?\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g)) names.add(m[1]!);
  // A file that indexes env dynamically (`env[name]`): its quoted SCREAMING_CASE strings are the names it looks up.
  if (/\benv\??\.?\[\s*[A-Za-z_]/.test(text)) {
    for (const m of text.matchAll(/["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["'`]/g)) names.add(m[1]!);
  }
  // Keys of `interface FooEnv { ... }` and `type FooEnv = { ... }` declarations.
  for (const m of text.matchAll(/(?:interface\s+\w*Env\w*(?:\s+extends[^{]+)?|type\s+\w*Env\w*\s*=\s*[^{;]*)\s*\{([\s\S]*?)\n\}/g)) {
    for (const k of m[1]!.matchAll(/^\s+([A-Z][A-Z0-9_]*)\??:/gm)) names.add(k[1]!);
  }
  return names;
}

const readByWorker = new Map<string, Map<string, string>>();
for (const [worker, dirs] of Object.entries(SOURCES)) {
  const names = new Map<string, string>();
  for (const dir of dirs) {
    for (const file of tsFiles(join(v2, dir))) {
      for (const name of envNamesIn(readFileSync(file, "utf8"))) if (!names.has(name)) names.set(name, file.slice(v2.length));
    }
  }
  readByWorker.set(worker, names);
}
const readAnywhere = new Set([...readByWorker.values()].flatMap((m) => [...m.keys()]));

/** GitHub's heading anchor. */
const slug = (heading: string) =>
  heading.trim().toLowerCase().replace(/`/g, "").replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");

/** The text of the section an anchor names (its heading to the next heading of the same or a higher level). */
function section(markdown: string, anchor: string): string | undefined {
  const lines = markdown.split("\n");
  let start = -1;
  let level = 0;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("```")) inFence = !inFence;
    const h = inFence ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (!h) continue;
    if (start >= 0 && h[1]!.length <= level) return lines.slice(start, i).join("\n");
    if (start < 0 && slug(h[2]!) === anchor) {
      start = i;
      level = h[1]!.length;
    }
  }
  return start >= 0 ? lines.slice(start).join("\n") : undefined;
}

const BINDING_LISTS = ["services", "analytics_engine_datasets", "r2_buckets", "kv_namespaces", "d1_databases", "hyperdrive", "vectorize", "workflows", "send_email", "dispatch_namespaces", "mtls_certificates", "secrets_store_secrets", "pipelines"];
const BINDING_OBJECTS = ["ai", "browser", "images", "assets", "version_metadata"];
const NOT_BINDINGS = new Set(["$schema", "name", "main", "minify", "compatibility_date", "compatibility_flags", "vars", "account_id", "keep_vars", "secrets", "workers_dev", "preview_urls", "routes", "route", "observability", "migrations", "exports", "containers", "rules", "no_bundle", "find_additional_modules", "base_dir", "limits", "logpush", "placement", "triggers", "build", "dev", "upload_source_maps", "tail_consumers", "durable_objects", "queues"]);

/** Var names and binding names a wrangler config declares; throws on a top-level key this test does not know. */
export function declaredNames(config: Record<string, unknown>, file: string): { vars: string[]; bindings: string[] } {
  const vars = Object.keys((config.vars ?? {}) as Record<string, unknown>);
  const bindings: string[] = [];
  for (const key of Object.keys(config)) {
    if (BINDING_LISTS.includes(key)) {
      for (const b of config[key] as Array<{ binding?: string; name?: string }>) bindings.push(String(b.binding ?? b.name));
    } else if (BINDING_OBJECTS.includes(key)) {
      bindings.push(String((config[key] as { binding?: string }).binding));
    } else if (!NOT_BINDINGS.has(key)) {
      throw new Error(`${file}: unknown top-level key "${key}". If it declares bindings, teach tests/config-docs.test.ts about it`);
    }
  }
  const dos = (config.durable_objects as { bindings?: Array<{ name: string }> } | undefined)?.bindings ?? [];
  bindings.push(...dos.map((b) => b.name));
  const queues = (config.queues as { producers?: Array<{ binding: string }> } | undefined)?.producers ?? [];
  bindings.push(...queues.map((q) => q.binding));
  return { vars, bindings };
}

const CONFIG_DIRS = ["worker", "ingress", "ops-mcp", "svg-renderer", "codemode-sandbox", "scan-login-edge", "self-host"];
const configs = CONFIG_DIRS.flatMap((dir) =>
  readdirSync(join(v2, dir))
    .filter((f) => /^wrangler.*\.jsonc?$/.test(f))
    .map((f) => ({ file: `${dir}/${f}`, config: parseJsonc(readFileSync(join(v2, dir, f), "utf8")) })),
);
const configOf = (file: string) => configs.find((c) => c.file === file)!.config;

describe("config settings list (v2/config/settings.json)", () => {
  it("keeps preview settings test-only and absent from every checked-in Wrangler config", () => {
    for (const [name, setting] of byName) if (name.startsWith("PREVIEW_")) assert.equal(setting.required, "test-only", name);
    for (const { file, config } of configs) {
      const { vars, bindings } = declaredNames(config, file);
      assert.deepEqual([...vars, ...bindings].filter((name) => name.startsWith("PREVIEW_")), [], file);
    }
  });

  it("keeps EMAIL_OUTBOX test-only and absent from every checked-in Wrangler config", () => {
    assert.equal(byName.get("EMAIL_OUTBOX")?.required, "test-only");
    for (const { file, config } of configs) {
      assert.ok(!declaredNames(config, file).vars.includes("EMAIL_OUTBOX"), file);
    }
  });

  it("is well formed", () => {
    const seen = new Set<string>();
    for (const s of settings) {
      assert.ok(!seen.has(s.name), `${s.name} is listed twice`);
      seen.add(s.name);
      assert.ok(["secret", "var", "binding", "deploy"].includes(s.kind), `${s.name}: kind ${s.kind}`);
      assert.ok(["required", "feature", "optional", "internal", "test-only", "self-host"].includes(s.required), `${s.name}: required ${s.required}`);
      assert.ok(s.kind !== "binding" || s.binding, `${s.name}: a binding needs its type`);
      assert.ok(s.workers.length > 0 && s.feature && s.note, `${s.name}: workers, feature and note are required`);
      assert.ok(s.status === undefined || /^coming:\S+$/.test(s.status), `${s.name}: status must be coming:<branch>`);
    }
  });

  it("lists every env name the Workers read, for the Worker that reads it", () => {
    const missing: string[] = [];
    for (const [worker, names] of readByWorker) {
      for (const [name, file] of names) {
        const s = byName.get(name);
        if (!s) missing.push(`${name} (read in ${file}) is not in v2/config/settings.json`);
        else if (worker !== "shared" && !s.workers.includes(worker)) missing.push(`${name} is read by ${worker} (${file}) but its entry names ${s.workers.join(", ")}`);
      }
    }
    assert.deepEqual(missing, [], `Add these to v2/config/settings.json and document them in the deploy guide:\n${missing.join("\n")}`);
  });

  it("has no entry the code no longer reads, and no `coming` entry that has landed", () => {
    const problems: string[] = [];
    for (const s of settings) {
      if (s.kind === "deploy" || s.required === "self-host") continue;
      const read = readAnywhere.has(s.name);
      if (s.status && read) problems.push(`${s.name} is read on this branch now: drop its "status": "${s.status}"`);
      if (!s.status && !read) problems.push(`${s.name} is not read anywhere: remove it, or mark it "status": "coming:<branch>"`);
    }
    assert.deepEqual(problems, [], problems.join("\n"));
  });

  it("documents every entry where its doc field says", () => {
    const problems: string[] = [];
    const docs = new Map<string, string>();
    for (const s of settings) {
      const [path, anchor] = s.doc.split("#") as [string, string | undefined];
      if (!docs.has(path)) {
        assert.ok(existsSync(join(repo, path)), `${s.name}: ${path} does not exist`);
        docs.set(path, readFileSync(join(repo, path), "utf8"));
      }
      const text = anchor ? section(docs.get(path)!, anchor) : docs.get(path)!;
      if (text === undefined) problems.push(`${s.name}: ${path} has no heading for #${anchor}`);
      else if (!new RegExp(`\\b${s.name}\\b`).test(text)) problems.push(`${s.name}: not mentioned in ${s.doc}`);
    }
    assert.deepEqual(problems, [], problems.join("\n"));
  });

  it("covers every var and binding the checked-in wrangler configs declare", () => {
    const missing: string[] = [];
    for (const { file, config } of configs) {
      const { vars, bindings } = declaredNames(config, file);
      for (const name of [...vars, ...bindings]) if (!byName.has(name)) missing.push(`${file}: ${name}`);
      for (const name of vars) {
        const s = byName.get(name);
        if (s?.kind === "secret" && !file.endsWith("worker/wrangler.jsonc")) missing.push(`${file}: ${name} is a secret; it must not be in vars`);
      }
    }
    assert.deepEqual(missing, [], `Add these to v2/config/settings.json:\n${missing.join("\n")}`);
  });
});

describe("example configs (wrangler.example.jsonc) match production", () => {
  const pairs = [
    ["worker/wrangler.example.jsonc", "worker/wrangler.production.jsonc"],
    ["ingress/wrangler.example.jsonc", "ingress/wrangler.jsonc"],
    ["ops-mcp/wrangler.example.jsonc", "ops-mcp/wrangler.jsonc"],
    ["svg-renderer/wrangler.example.jsonc", "svg-renderer/wrangler.jsonc"],
    ["codemode-sandbox/wrangler.example.jsonc", "codemode-sandbox/wrangler.jsonc"],
  ] as const;
  for (const [example, production] of pairs) {
    it(`${example} has ${production}'s runtime, bindings, Durable Objects, migrations, containers and vars`, () => {
      const ex = configOf(example);
      // Production runs camelFS and TenantDO/SignupGuardDO in separate scripts (wrangler.production-camelfs.jsonc,
      // wrangler.production-tenant.jsonc) and declares its classes with `exports`; the example is one script with
      // `migrations`. It is compared with production as one script: both transfers' f1 configs combined
      // (scripts/do-split-configs.mjs), and by its classes, not their declaration.
      const split = production === "worker/wrangler.production.jsonc";
      const combined = split
        ? stepConfig(
            "f1",
            stepConfig("f1", configOf(production), configOf("worker/wrangler.production-camelfs.jsonc"), "camelfs").config,
            configOf("worker/wrangler.production-tenant.jsonc"),
            "tenant",
          ).config
        : configOf(production);
      // Classes born in the camelfs script (never transferred, so not in the f1 view), e.g. CamelfsObjectIndexDO, are
      // local classes of a one-script deployment too: production binds them from the camelfs script.
      const camelfsConfig = configOf("worker/wrangler.production-camelfs.jsonc");
      type Exp = Record<string, { type?: string; state?: string; storage?: string }>;
      const native = split
        ? Object.entries((camelfsConfig.exports ?? {}) as Exp)
          .filter(([cls, e]) => e.type === "durable-object" && (e.state ?? "created") === "created" && !(cls in ((combined.exports ?? {}) as Exp)))
        : [];
      const nativeNames = new Set(native.map(([cls]) => cls));
      const combinedDos = combined.durable_objects as { bindings?: Array<{ class_name?: string; script_name?: string }> } | undefined;
      const prod = !native.length ? combined : {
        ...combined,
        exports: { ...((combined.exports ?? {}) as Exp), ...Object.fromEntries(native) },
        durable_objects: {
          ...combinedDos,
          bindings: (combinedDos?.bindings ?? []).map((b) =>
            nativeNames.has(b.class_name ?? "") && b.script_name === camelfsConfig.name ? (({ script_name: _s, ...rest }) => rest)(b) : b),
        },
      };
      assert.equal(ex.account_id, undefined, `${example} must not name an account`);
      for (const key of ["main", "compatibility_date", "compatibility_flags", ...(split ? [] : ["migrations"]), "rules", "limits", "assets"]) {
        assert.deepEqual(ex[key], prod[key], `${example}: ${key} differs from ${production}`);
      }
      if (split) {
        const migrated = ((ex.migrations ?? []) as Array<{ new_sqlite_classes?: string[] }>).flatMap((m) => m.new_sqlite_classes ?? []).sort();
        const live = Object.entries((prod.exports ?? {}) as Record<string, { type?: string; state?: string; storage?: string }>)
          .filter(([, e]) => e.type === "durable-object" && (e.state ?? "created") === "created" && e.storage === "sqlite").map(([c]) => c).sort();
        assert.deepEqual(migrated, live, `${example}: its migrated classes differ from ${production}'s Durable Object classes`);
      }
      // Production adds three optional Iceberg streams to the example's bindings.
      const streams = split ? ["ANALYTICS_PIPELINE", "ANALYTICS_CALLS_PIPELINE", "ANALYTICS_ERRORS_PIPELINE"] : [];
      const expectedBindings = [...declaredNames(ex, example).bindings, ...streams];
      assert.deepEqual(declaredNames(prod, production).bindings.sort(), expectedBindings.sort(), `${example}: bindings differ`);
      const dos = (c: Record<string, unknown>) => (c.durable_objects as { bindings?: unknown[]; code_update_strategy?: unknown } | undefined);
      assert.deepEqual(dos(ex)?.bindings, dos(prod)?.bindings, `${example}: durable_objects.bindings differ`);
      assert.deepEqual(dos(ex)?.code_update_strategy, dos(prod)?.code_update_strategy, `${example}: code_update_strategy differs`);
      // Not the name, nor the image: production pins the deployed image by digest (the example builds the Dockerfile).
      const containers = (c: Record<string, unknown>) =>
        ((c.containers ?? []) as Array<Record<string, unknown>>).map(({ name: _name, images: _images, ...rest }) => rest);
      assert.deepEqual(containers(ex), containers(prod), `${example}: containers differ (other than name)`);
      // Every production var an operator outside camelAI needs is in the example (camelAI-only ones are not).
      const exVars = Object.keys((ex.vars ?? {}) as object);
      const skip = (n: string) => ["internal", "test-only"].includes(byName.get(n)?.required ?? "") || ["STRIPE_BILLING_URL", "AGENT_ADMIN_ACCESS_TEAM", "AGENT_ADMIN_ACCESS_AUD", "FREEBUFF_TAG_ID", "ANALYTICS_PIPELINE_ENABLED"].includes(n);
      const missing = Object.keys((prod.vars ?? {}) as object).filter((n) => !skip(n) && !exVars.includes(n));
      assert.deepEqual(missing, [], `${example} lacks production vars: ${missing.join(", ")}`);
    });
  }
});

describe("the env scanner", () => {
  it("finds direct, cast, bracket, dynamic and typed reads, and skips comments and process.env", () => {
    const names = envNamesIn(`
      const a = env.ONE; const b = c.env?.TWO; const d = (env as Foo).THREE; const e = env["FOUR"];
      // env.NOT_THIS
      /* env.NOR_THIS */
      const f = process.env.NOT_PROCESS;
interface WidgetEnv {
  FIVE?: string;
  lower?: string;
}
    `);
    assert.deepEqual([...names].sort(), ["FIVE", "FOUR", "ONE", "THREE", "TWO"]);
    const dynamic = envNamesIn(`const K = { exa: "SIX_KEY" }; const v = env[K.exa];`);
    assert.ok(dynamic.has("SIX_KEY"));
  });
});

describe("one compatibility date", () => {
  const pinned = configOf("worker/wrangler.production.jsonc").compatibility_date as string;
  it(`every wrangler config, the workerd build and every test use ${pinned}`, () => {
    const problems: string[] = [];
    for (const { file, config } of configs) {
      if (config.compatibility_date !== pinned) problems.push(`${file}: compatibility_date ${String(config.compatibility_date)}`);
    }
    const literal = /(?:"compatibility_date"|compatibility_date|compatibilityDate)\s*[:=]\s*["'](\d{4}-\d\d-\d\d)["']/g;
    const scan = (dir: string) => {
      for (const entry of readdirSync(join(v2, dir))) {
        const rel = `${dir}/${entry}`;
        if (entry === "node_modules" || entry === "dist") continue;
        if (statSync(join(v2, rel)).isDirectory()) { scan(rel); continue; }
        if (!/\.(ts|mjs|js|jsonc?)$/.test(entry)) continue;
        for (const m of readFileSync(join(v2, rel), "utf8").matchAll(literal)) {
          if (m[1] !== pinned) problems.push(`${rel}: compatibility date ${m[1]}`);
        }
      }
    };
    for (const dir of ["tests", "scripts", "self-host/workerd"]) scan(dir);
    const workerd = readFileSync(join(v2, "self-host/workerd/build.mjs"), "utf8").match(/const COMPAT_DATE = "([\d-]+)"/)?.[1];
    if (workerd !== pinned) problems.push(`self-host/workerd/build.mjs: COMPAT_DATE ${workerd}`);
    assert.deepEqual(problems, [], `Use ${pinned} (worker/wrangler.production.jsonc) everywhere, or move every one together:\n${problems.join("\n")}`);
  });
});
