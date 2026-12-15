import assert from "node:assert/strict";
import test from "node:test";
import { maskedHeaders, parseOtelConfig, traceUrl } from "../worker/src/lib/otel-config.ts";
import { FetchError } from "../worker/src/lib/reliable.ts";
import { ensureOtelSchema, isOtelEnabled } from "../worker/src/tenant/otel-storage.ts";
import {
  drainTraces, OTEL_ATTEMPTS, OTEL_QUEUE_SIZE, PartialRejection, queueTrace,
} from "../worker/src/tenant/otel-outbox.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

test("OTLP validates the public destination, preserves prefixes and masks even short values", () => {
  const env = { CAMELFS_BACKEND: "cloudflare" };
  for (const endpoint of ["https://127.0.0.1", "http://127.0.0.1", "https://[::1]", "https://metadata.internal",
    "https://169.254.169.254", "https://user@collector.example", "http://collector.example"]) {
    assert.throws(() => parseOtelConfig({ endpoint }, env));
  }
  const endpoint = "https://collector.example";
  for (const [path, expected] of [["", "/v1/traces"], ["/", "/v1/traces"], ["/v1/traces/", "/v1/traces"],
    ["/p?q=1", "/p/v1/traces?q=1"], ["/p/v1/traces", "/p/v1/traces"]]) {
    assert.equal(traceUrl(endpoint + path, env).href, endpoint + expected);
  }
  for (const headers of [[], null, { x: 0 }, { host: "example.com" }, { x: "a\nb" }, { x: "a", X: "b" },
    { "Content-Type": "text/plain" }, { "x bad": "v" }, { x: "***" }]) {
    assert.throws(() => parseOtelConfig({ endpoint, headers }, env));
  }
  assert.throws(() => parseOtelConfig({ endpoint, agentId: "a" }, env));
  const config = parseOtelConfig({ endpoint, headers: { Authorization: crypto.randomUUID(), X: "a" } }, env);
  assert.deepEqual(maskedHeaders(Object.keys(config.headers)), { Authorization: "***", X: "***" });
});

function fixture() {
  const sql = nodeSqlStorage();
  ensureOtelSchema(sql);
  sql.exec("CREATE TABLE runs_index(run_id TEXT PRIMARY KEY, last_seq INTEGER, status TEXT)");
  const add = (scope: string) => sql.exec("INSERT INTO otel_config(scope,configured_at,revision,endpoint,names,sealed_headers) VALUES (?,1,'rev','url','[]','')", scope);
  const queue = (runId: string, agent = "a") => queueTrace(sql, agent, { runId, status: "completed", at: 1, seq: 2 }, 1);
  const status = (scope = "") => sql.exec("SELECT failed,dropped,last_error,last_success FROM otel_config WHERE scope=?", scope).one();
  return { sql, add, queue, status };
}

test("queue picks one scope, ignores repeated terminal reports and counts overflow", () => {
  const { sql, add, queue, status } = fixture();
  const changes = () => sql.exec("SELECT total_changes() AS n").one().n;
  const before = changes();
  assert.equal(isOtelEnabled(sql, "a"), false);
  assert.equal(queue("disabled"), false);
  assert.equal(changes(), before, "disabled export must not write any rows");
  add("a");
  assert.equal(isOtelEnabled(sql, "b"), false);
  add("");
  assert.equal(isOtelEnabled(sql, "b"), true);
  assert.equal(queueTrace(sql, "a", { runId: "old", status: "completed", startedAt: 0, at: 2, seq: 2 }, 3), false);
  assert.equal(queue("queued"), true);
  assert.equal(queue("queued"), false);
  assert.equal(sql.exec("SELECT scope FROM otel_outbox").one().scope, "a");
  sql.exec("INSERT INTO runs_index VALUES ('sent',1,'failed'),('newer',3,'running')");
  assert.equal(queue("sent"), false);
  assert.equal(queue("newer"), false);
  for (let i = 1; i < OTEL_QUEUE_SIZE; i++) assert.equal(queue(String(i), "b"), true);
  assert.equal(queue("overflow"), false);
  assert.equal(status("a").dropped, 1);
  assert.equal(status().dropped, 0);
});

test("durable claims back off exponentially, suppress simultaneous sends, then drop", async () => {
  const { sql, add, queue, status } = fixture();
  add("");
  queue("run");
  let now = 1;
  for (let i = 0; i < OTEL_ATTEMPTS; i++) {
    const before = Date.now();
    const due = await drainTraces(sql, async () => {
      assert.ok(sql.exec<{ next_attempt_at: number }>("SELECT next_attempt_at FROM otel_outbox").one().next_attempt_at > now);
      throw new FetchError("collector", "status", "url", "private", { status: 500, body: "private" });
    }, now);
    assert.equal(status().failed, i + 1);
    assert.equal(status().last_error, "HTTP 500");
    if (i + 1 < OTEL_ATTEMPTS) {
      assert.equal(status().dropped, 0);
      assert.ok(due && due >= before + 1000 * 2 ** i && due <= Date.now() + 1000 * 2 ** i);
      assert.equal(await drainTraces(sql, async () => assert.fail(), due - 1), due);
      now = due;
    } else {
      assert.equal(due, null);
      assert.equal(status().dropped, 1);
    }
  }
});

test("nonretryable responses count once and old attempts cannot change a replacement's status", async () => {
  const { sql, add, queue, status } = fixture();
  add("");
  queue("bad");
  queue("partial");
  assert.equal(await drainTraces(sql, async row => {
    if (row.run_id === "partial") throw new PartialRejection();
    throw new FetchError("collector", "status", "url", "private", { status: 400 });
  }), null);
  assert.equal(status().dropped, 2);
  queue("edited");
  await drainTraces(sql, async () => {
    sql.exec("UPDATE otel_config SET revision='new'");
  });
  assert.equal(status().last_success, null);
  queue("good");
  assert.equal(await drainTraces(sql, async () => {}), null);
  assert.ok(status().last_success);
});

test("stored headers are encrypted, bound to the account and scope, and visible to vault rotation", async t => {
  const { otelExport } = await import("../worker/src/tenant/otel.ts");
  const { openSecretBound, vaultKeyId } = await import("../worker/src/crypto.ts");
  const { vaultResealStep } = await import("../worker/src/lib/vault-reseal.ts");
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  ensureOtelSchema(sql);
  sql.exec("CREATE TABLE tenant_profile(id INTEGER PRIMARY KEY, tenant_id TEXT)");
  sql.exec("INSERT INTO tenant_profile VALUES (1, 'tenant')");
  const storage = {
    sql, kv: { list: () => new Map(), get: () => undefined }, transactionSync: (f: () => void) => f(),
  } as unknown as DurableObjectStorage;
  const env = { VAULT_SECRET: crypto.randomUUID(), VAULT_SECRET_NEXT: crypto.randomUUID() };
  const tenant = { ctx: { storage }, schemaReady: true, env } as unknown as import("../worker/src/tenant/context.ts").Tenant;
  const value = crypto.randomUUID();
  const view = await otelExport(tenant, "set", undefined, { endpoint: "https://collector.example", headers: { token: value } });
  assert.deepEqual(view.headers, { token: "***" });
  const row = () => sql.exec<{ sealed_headers: string }>("SELECT * FROM otel_config").one();
  assert.ok(!JSON.stringify(row()).includes(value));
  await assert.rejects(openSecretBound(row().sealed_headers, env.VAULT_SECRET, "otel:other:"));
  await assert.rejects(openSecretBound(row().sealed_headers, env.VAULT_SECRET, "otel:tenant:agent"));
  const result = await vaultResealStep(storage, { ...env, VAULT_SEAL_KEY: "next" }, "TenantDO",
    { expectSealing: await vaultKeyId(env.VAULT_SECRET_NEXT) });
  assert.equal(result.resealed, 1);
  const plain = await openSecretBound(row().sealed_headers, env.VAULT_SECRET_NEXT, "otel:tenant:");
  assert.ok(JSON.parse(plain).headers.token === value);
});
