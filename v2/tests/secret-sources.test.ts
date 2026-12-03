import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ingress from "../ingress/index.ts";
import { checkSecretSources, checkWorkerConfig as checkConfigFile, parseJsonc, type ConfigReport } from "../scripts/check-worker-config.ts";
import { handleScanLoginEdge } from "../scan-login-edge/worker.ts";
import {
  parseSecretSources,
  readSecret,
  readStoreBinding,
  SecretSourceError,
  STORE_SECRET_BINDINGS,
  withSecretSources,
} from "../shared/secret-sources.ts";
import { checkWorkerConfig, missingWorkerConfig, workerSettings } from "../worker/src/production-config.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

/**
 * Where shared secrets come from (`shared/secret-sources.ts`): SECRET_SOURCES parsing, store reads with no fallback,
 * per-invocation resolution, the ingress and scan-login edge entry points, the config checks, and a guard that
 * Durable Object and Workflow code never reads a store-capable secret straight off its env.
 */

// Fixture values (not real).
const STORE_VALUE = "fake-store-value-5d1c";
const WORKER_VALUE = "fake-worker-value-0e3a";

function binding(value: string | Error) {
  const store = { calls: 0, async get() {
    store.calls++;
    if (value instanceof Error) throw value;
    return value;
  } };
  return store;
}

const named = (code: string, text?: RegExp) => (e: unknown) =>
  e instanceof SecretSourceError && e.code === code && e.status === 503 && (!text || text.test(e.message));

describe("SECRET_SOURCES", () => {
  it("parses NAME=source entries, comma or space separated; unlisted names are Worker secrets", () => {
    assert.deepEqual([...parseSecretSources(undefined)], []);
    assert.deepEqual([...parseSecretSources(" ")], []);
    assert.deepEqual([...parseSecretSources("ADMIN_SECRET=store, TURNSTILE_SECRET=env SCAN_LOGIN_SECRET=worker")], [
      ["ADMIN_SECRET", "store"], ["TURNSTILE_SECRET", "env"], ["SCAN_LOGIN_SECRET", "worker"],
    ]);
  });

  it("refuses an unknown name, an unknown source and a name listed twice", () => {
    assert.throws(() => parseSecretSources("OPENAI_API_KEY=store"), named("secret_sources_invalid", /"OPENAI_API_KEY", which can't be configured/));
    assert.throws(() => parseSecretSources("ADMIN_SECRET=vault"), named("secret_sources_invalid", /ADMIN_SECRET=store/));
    assert.throws(() => parseSecretSources("ADMIN_SECRET"), named("secret_sources_invalid"));
    assert.throws(() => parseSecretSources("ADMIN_SECRET=store,ADMIN_SECRET=worker"), named("secret_sources_invalid", /twice/));
  });
});

describe("reading a secret", () => {
  it("reads the store binding for store, never the Worker secret of the same name", async () => {
    const store = binding(STORE_VALUE);
    const env = { SECRET_SOURCES: "ADMIN_SECRET=store", ADMIN_SECRET: WORKER_VALUE, STORE_ADMIN_SECRET: store };
    assert.equal(await readSecret(env, "ADMIN_SECRET"), STORE_VALUE);
    assert.equal(await readSecret({ ADMIN_SECRET: WORKER_VALUE }, "ADMIN_SECRET"), WORKER_VALUE);
    assert.equal(await readSecret({ SECRET_SOURCES: "ADMIN_SECRET=env", ADMIN_SECRET: WORKER_VALUE }, "ADMIN_SECRET"), WORKER_VALUE);
    assert.equal(await readSecret({}, "ADMIN_SECRET"), undefined, "an unset Worker secret is unset, as before");
  });

  it("names a missing binding and a failed read, without a value", async () => {
    await assert.rejects(
      readSecret({ SECRET_SOURCES: "ADMIN_SECRET=store", ADMIN_SECRET: WORKER_VALUE }, "ADMIN_SECRET"),
      named("secret_binding_missing", /ADMIN_SECRET comes from Secrets Store, but this Worker has no STORE_ADMIN_SECRET binding/),
    );
    await assert.rejects(
      readSecret({ SECRET_SOURCES: "ADMIN_SECRET=store", STORE_ADMIN_SECRET: binding(new Error('Secret "X" not found')) }, "ADMIN_SECRET"),
      named("secret_store_unavailable", /Reading ADMIN_SECRET from Secrets Store binding STORE_ADMIN_SECRET failed: Secret "X" not found/),
    );
    await assert.rejects(readStoreBinding({ STORE_X: "a string, not a binding" }, "STORE_X", "X"), named("secret_binding_missing"));
  });

  it("resolves store secrets once per invocation; one that fails throws only where it is read", async () => {
    const admin = binding(STORE_VALUE);
    const turnstile = binding(new Error("store down"));
    const raw = {
      SECRET_SOURCES: "ADMIN_SECRET=store,TURNSTILE_SECRET=store",
      ADMIN_SECRET: WORKER_VALUE,
      STORE_ADMIN_SECRET: admin,
      STORE_TURNSTILE_SECRET: turnstile,
      OTHER: "kept",
    };
    const env = await withSecretSources(raw);
    assert.notEqual(env, raw, "the runtime's env is not changed");
    assert.equal(raw.ADMIN_SECRET, WORKER_VALUE);
    assert.equal(env.ADMIN_SECRET, STORE_VALUE);
    assert.equal(env.OTHER, "kept");
    assert.equal(env.STORE_ADMIN_SECRET, admin, "bindings stay on the env");
    assert.throws(() => (env as Record<string, unknown>).TURNSTILE_SECRET, named("secret_store_unavailable", /TURNSTILE_SECRET.*store down/));
    await assert.rejects(readSecret(env, "TURNSTILE_SECRET"), named("secret_store_unavailable"));
    assert.equal(await readSecret(env, "ADMIN_SECRET"), STORE_VALUE);
    assert.equal(await withSecretSources(env), env, "an env already resolved is not read again");
    assert.equal(admin.calls, 1);
    // A second invocation reads again: an updated store value is used by the next request.
    await withSecretSources(raw);
    assert.equal(admin.calls, 2);
    const plain = { ADMIN_SECRET: WORKER_VALUE };
    assert.equal(await withSecretSources(plain), plain, "nothing from the store: the env as it is");
    await assert.rejects(withSecretSources({ SECRET_SOURCES: "NOPE=store" }), named("secret_sources_invalid"));
  });
});

describe("entry points", () => {

  it("ingress: /ops takes the store's ADMIN_SECRET, refuses the Worker copy, and forwards /v2 without reading the store", async () => {
    const store = binding(STORE_VALUE);
    const upstream: Request[] = [];
    const env = {
      ...CAMELAI_INGRESS,
      ASSETS: { fetch: async () => new Response("asset") },
      SECRET_SOURCES: "ADMIN_SECRET=store",
      ADMIN_SECRET: WORKER_VALUE,
      STORE_ADMIN_SECRET: store,
      CONSOLE_SESSION_SECRET: "fake-session-secret-0123456789abcdef",
      V2: { fetch: async (r: Request) => (upstream.push(r), Response.json({ ok: true })) },
    };
    const v2 = await ingress.fetch(new Request("https://run.camelai.com/v2/health"), env);
    assert.equal(v2.status, 200);
    assert.equal(store.calls, 0, "a forwarded API request does not wait for a store read");

    const ok = await ingress.fetch(new Request("https://run.camelai.com/ops/api/overview", { headers: { "X-Admin-Key": STORE_VALUE } }), env);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.equal(upstream.at(-1)!.headers.get("X-Admin-Key"), STORE_VALUE, "the ingress forwards the store value");
    const wrong = await ingress.fetch(new Request("https://run.camelai.com/ops/api/overview", { headers: { "X-Admin-Key": WORKER_VALUE } }), env);
    assert.equal(wrong.status, 401);

    const missing = await ingress.fetch(
      new Request("https://run.camelai.com/ops/api/overview", { headers: { "X-Admin-Key": STORE_VALUE } }),
      { ...env, STORE_ADMIN_SECRET: undefined },
    );
    assert.equal(missing.status, 503);
    const body = await missing.json() as { error: { code: string; message: string } };
    assert.equal(body.error.code, "secret_binding_missing");
    assert.ok(!JSON.stringify(body).includes(WORKER_VALUE));
  });

  it("scan-login edge: reads SCAN_LOGIN_SECRET from the store; a failed read is the door's fixed 503", async () => {
    const seen: Request[] = [];
    const base = {
      ...CAMELAI_INGRESS,
      SECRET_SOURCES: "SCAN_LOGIN_SECRET=store",
      SCAN_LOGIN_SECRET: WORKER_VALUE,
      V2: { fetch: async (r: Request) => (seen.push(r), new Response(null, { status: 303 })) },
    };
    const url = `https://run.camelai.com/__scan/login?t=${"A".repeat(43)}`;
    const ok = await handleScanLoginEdge(new Request(url, { headers: { "CF-Connecting-IP": "192.0.2.1" } }), { ...base, STORE_SCAN_LOGIN_SECRET: binding(STORE_VALUE) });
    assert.equal(ok.status, 303);
    assert.equal(seen.length, 1);
    const down = await handleScanLoginEdge(new Request(url), { ...base, STORE_SCAN_LOGIN_SECRET: binding(new Error("down")) });
    assert.equal(down.status, 503);
    const text = await down.text();
    assert.ok(!text.includes("STORE_") && !text.includes("down"), "the door names nothing");
    assert.equal((await handleScanLoginEdge(new Request(url), { ...base, STORE_SCAN_LOGIN_SECRET: undefined })).status, 503);
  });
});

describe("config checks", () => {
  const v2 = fileURLToPath(new URL("..", import.meta.url));
  const config = (file: string) => parseJsonc(readFileSync(join(v2, file), "utf8"));
  const report = (cfg: Record<string, unknown>): ConfigReport => {
    const r: ConfigReport = { config: "x", errors: [], notes: [] };
    checkSecretSources(cfg, r);
    return r;
  };
  const bound = (b: string, name = "S") => ({ binding: b, store_id: "store1", secret_name: name });

  it("passes the checked-in configs, which bind the store but read nothing from it yet", () => {
    for (const file of ["worker/wrangler.production.jsonc", "worker/wrangler.pilot.jsonc", "ingress/wrangler.jsonc", "scan-login-edge/wrangler.jsonc"]) {
      const r = report(config(file));
      assert.deepEqual(r.errors, [], `${file}: ${r.errors.join("; ")}`);
      assert.ok(r.notes.some((n) => n.startsWith("Secrets: all Worker secrets")), `${file}: ${r.notes.join("\n")}`);
    }
    const prod = checkConfigFile("prod", config("worker/wrangler.production.jsonc"));
    assert.deepEqual(prod.errors, []);
    assert.ok(prod.notes.some((n) => n.includes("Tool headers: new values sealed with vs1 (VAULT_SECRET); vs1 and ss1 values open")), prod.notes.join("\n"));
    // Each store-capable secret production shares has its binding on every production Worker that reads it.
    const prodBindings = (config("worker/wrangler.production.jsonc").secrets_store_secrets as Array<{ binding: string }>).map((b) => b.binding);
    assert.deepEqual(prodBindings.sort(), [...Object.values(STORE_SECRET_BINDINGS), "STORE_TOOL_HEADER_KEY"].sort());
  });

  it("fails a store source without its binding, a binding without its store, a secret in vars and a bad key id", () => {
    assert.match(report({ vars: { SECRET_SOURCES: "ADMIN_SECRET=store" } }).errors.join(";"), /no STORE_ADMIN_SECRET binding/);
    assert.match(report({ vars: { SECRET_SOURCES: "ADMIN_SECRET=cloud" } }).errors.join(";"), /ADMIN_SECRET=store/);
    assert.match(report({ secrets_store_secrets: [{ binding: "STORE_ADMIN_SECRET" }] }).errors.join(";"), /needs binding, store_id and secret_name/);
    assert.match(
      report({ vars: { SECRET_SOURCES: "ADMIN_SECRET=store", ADMIN_SECRET: "x" }, secrets_store_secrets: [bound("STORE_ADMIN_SECRET")] }).errors.join(";"),
      /ADMIN_SECRET is in vars/,
    );
    assert.match(report({ vars: { TOOL_HEADER_KEY_ID: "ss2" } }).errors.join(";"), /TOOL_HEADER_KEY_ID must be one of vs1, ss1/);
    assert.match(report({ vars: { TOOL_HEADER_KEY_ID: "ss1" } }).errors.join(";"), /no STORE_TOOL_HEADER_KEY binding/);
    const ok = report({ vars: { SECRET_SOURCES: "ADMIN_SECRET=store", TOOL_HEADER_KEY_ID: "ss1" }, secrets_store_secrets: [bound("STORE_ADMIN_SECRET", "A"), bound("STORE_TOOL_HEADER_KEY", "K")] });
    assert.deepEqual(ok.errors, []);
    assert.ok(ok.notes.includes("Secrets from Secrets Store: ADMIN_SECRET (STORE_ADMIN_SECRET = A); the rest are Worker secrets (or env vars self-hosted)"), ok.notes.join("\n"));
    assert.ok(ok.notes.some((n) => n.startsWith("Tool headers: new values sealed with ss1 (STORE_TOOL_HEADER_KEY = K)")));
  });

  it("the deploy gate: a store-sourced secret is present by its binding, and a leftover Worker secret is reported", () => {
    const names = workerSettings("api").filter((s) => s.required !== "test-only").map((s) => s.name);
    const store = new Map([["ADMIN_SECRET", "store"]]) as Parameters<typeof checkWorkerConfig>[2];
    const withBinding = checkWorkerConfig("camelrun-v2-prod", [...names, "STORE_ADMIN_SECRET"], store);
    assert.deepEqual(withBinding.errors, []);
    assert.ok(withBinding.notices.some((n) => /ADMIN_SECRET comes from Secrets Store \(STORE_ADMIN_SECRET\); the Worker secret ADMIN_SECRET is unused: remove it/.test(n)));
    const migrated = checkWorkerConfig("camelrun-v2-prod", [...names.filter((n) => n !== "ADMIN_SECRET"), "STORE_ADMIN_SECRET"], store);
    assert.deepEqual(migrated, { errors: [], warnings: [], notices: [] });
    const unbound = checkWorkerConfig("camelrun-v2-prod", names.filter((n) => n !== "ADMIN_SECRET"), store);
    assert.match(unbound.errors.join(";"), /no STORE_ADMIN_SECRET binding/);
    assert.deepEqual(checkWorkerConfig("camelrun-v2-prod", [...names, "STORE_TURNSTILE_SECRET"]).notices, [], "an unused binding is listed, not stray");

    const health = missingWorkerConfig({ SECRET_SOURCES: "ADMIN_SECRET=store", STORE_ADMIN_SECRET: binding(STORE_VALUE) });
    assert.ok(!health.required.includes("ADMIN_SECRET"));
    assert.ok(missingWorkerConfig({ SECRET_SOURCES: "ADMIN_SECRET=store", ADMIN_SECRET: "x" }).required.includes("ADMIN_SECRET"));
  });
});

describe("Durable Objects and Workflows read store-capable secrets with readSecret", () => {
  it("no class on the runtime's own env reads one as env.NAME", () => {
    const src = fileURLToPath(new URL("../worker/src", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith(".ts")) files.push(path);
      }
    };
    walk(src);
    const names = Object.keys(STORE_SECRET_BINDINGS).join("|");
    const direct = new RegExp(`\\benv\\??\\.(${names})\\b`);
    const problems: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (!/extends (DurableObject|WorkflowEntrypoint)\b/.test(text)) continue;
      text.split("\n").forEach((line, i) => {
        if (direct.test(line) && !/^\s*(\/\/|\*)/.test(line)) problems.push(`${file.slice(src.length + 1)}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.deepEqual(problems, [], `A Durable Object's env has the Secrets Store binding, not the value: use await readSecret(this.env, NAME)\n${problems.join("\n")}`);
  });
});
