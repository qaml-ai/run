import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { openSecretBound, openSecret, sealSecretBound, sealSecret, vaultKeyId } from "../worker/src/crypto.ts";
import { vaultResealStep, type StepReport } from "../worker/src/lib/vault-reseal.ts";
import { credentialAad, credentialSealedFields, refreshVaultCredential } from "../worker/src/compat/vault-oauth.ts";
import { vaultCredentialCasSync } from "../worker/src/tenant/compat.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import { ApiError, type Env } from "../worker/src/types.ts";
import { signedFetch } from "./helpers/agentcore-harness.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const fresh = () => randomBytes(32).toString("base64url");

test("a step refuses a different expected sealing key before any write", async t => {
  const env = { VAULT_SECRET: fresh(), VAULT_SECRET_NEXT: fresh(), VAULT_SEAL_KEY: "next" };
  const current = await vaultKeyId(env.VAULT_SECRET), next = await vaultKeyId(env.VAULT_SECRET_NEXT);
  const value = fresh(), legacy = await sealSecret(value, env.VAULT_SECRET);
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE browser_profiles(id INTEGER PRIMARY KEY, sealed TEXT)");
  sql.exec("INSERT INTO browser_profiles VALUES (1, ?)", legacy);
  let queries = 0, updates = 0, transactions = 0, puts = 0;
  const storage = { sql: { exec(query: string, ...args: SqlStorageValue[]) {
    queries++;
    if (/^UPDATE/i.test(query)) updates++;
    return sql.exec(query, ...args);
  } }, kv: { put: () => puts++ }, transactionSync(fn: () => void) { transactions++; fn(); } } as unknown as DurableObjectStorage;
  for (const dryRun of [false, true]) {
    await assert.rejects(vaultResealStep(storage, env, "AgentDO", { expectSealing: current, dryRun, cursor: "invalid" }),
      (err: Error) => err instanceof ApiError && err.code === "vault_sealing_key_mismatch" && err.status === 409
        && err.message.includes(current) && err.message.includes(next)
        && [env.VAULT_SECRET, env.VAULT_SECRET_NEXT, legacy, value].every(s => !err.message.includes(s)));
  }
  await assert.rejects(vaultResealStep(storage, env, "AgentDO", {}),
    (err: Error) => err instanceof ApiError && err.code === "invalid_request");
  assert.equal(queries, 0);
  const dry = await vaultResealStep(storage, env, "AgentDO", { dryRun: true });
  assert.equal(dry.wouldReseal, 1);
  assert.equal(dry.sealingKey, next);
  assert.ok(sql.exec("SELECT sealed FROM browser_profiles").one().sealed === legacy);
  assert.deepEqual([transactions, puts, updates], [0, 0, 0]);
});

test("SQLite reseal steps preserve concurrent changes and report parked checkpoints", async t => {
  const current = fresh(), next = fresh(), value = fresh(), kvKey = fresh();
  const env = { VAULT_SECRET: current, VAULT_SECRET_NEXT: next, VAULT_SEAL_KEY: "next" };
  const expectSealing = await vaultKeyId(next);
  const legacy = await sealSecret(value, current);
  const concurrent = await sealSecret(fresh(), next);
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE browser_profiles (id INTEGER PRIMARY KEY, sealed TEXT)");
  sql.exec("INSERT INTO browser_profiles VALUES (1, ?), (2, ?)", legacy, legacy);
  sql.exec("CREATE TABLE pi_tasks (id INTEGER PRIMARY KEY, status TEXT, record TEXT)");
  const latest = Date.now() + 86_400_000;
  const unavailable = await sealSecret(value, fresh());
  function task(status: string, sealedState: string, until?: number, abortRequested = false) {
    const state = { status, until, checkpoint: { phase: "parked", checkpoint: { sealedState } } };
    sql.exec("INSERT INTO pi_tasks(status, record) VALUES (?, ?)", status, JSON.stringify({ state, abortRequested }));
  }
  task("sleeping", legacy, latest);
  task("sleeping", legacy, latest - 1000);
  task("waiting", legacy);
  task("sleeping", concurrent, latest + 1000);
  task("sleeping", unavailable, Date.now() - 1);
  task("sleeping", unavailable, latest, true);
  for (const status of ["terminal", "completing", "running", "pending"]) task(status, unavailable, latest);
  const kv = new Map([[kvKey, legacy]]);
  let racing = true;
  const storage = {
    sql,
    kv: { list: ({ startAfter }: { startAfter?: string }) => startAfter ? new Map() : kv },
    transactionSync(fn: () => void) {
      if (racing) {
        racing = false;
        sql.exec("UPDATE browser_profiles SET sealed = ? WHERE id = 1", concurrent);
      }
      fn();
    },
  } as unknown as DurableObjectStorage;

  async function pass() {
    let cursor: string | undefined;
    let failed = 0, resealed = 0, waiting = 0, waitingUntil = 0, unopenable = 0, values = 0;
    do {
      const step = await vaultResealStep(storage, env, "AgentDO", { expectSealing, cursor, limit: 1, scan: true });
      const raw = JSON.stringify(step);
      for (const secret of [current, next, kvKey, value, legacy, concurrent, unavailable]) assert.ok(!raw.includes(secret));
      assert.equal(step.found["pi_tasks.record"], undefined);
      for (const detail of step.failures) assert.deepEqual(detail, { site: "pi_tasks.record", reason: "unopenable" });
      failed += step.failed;
      unopenable += step.unopenable;
      resealed += step.resealed;
      waiting += step.waiting;
      waitingUntil = Math.max(waitingUntil, step.waitingUntil ?? 0);
      values += Object.values(step.values).reduce((n, m) => n + m, 0);
      cursor = step.cursor;
    } while (cursor);
    return { failed, resealed, waiting, waitingUntil, unopenable, values };
  }
  const expected = { failed: 0, resealed: 1, waiting: 3, waitingUntil: latest, unopenable: 0, values: 6 };
  assert.deepEqual(await pass(), expected);
  task("sleeping", unavailable, latest);
  assert.deepEqual(await pass(), { ...expected, resealed: 0, failed: 1, unopenable: 1 });
  const rows = sql.exec<{ sealed: string }>("SELECT sealed FROM browser_profiles ORDER BY id").toArray();
  assert.ok(rows[0]?.sealed === concurrent);
  assert.ok(await openSecret(rows[1]!.sealed, next) === value);
});

test("SQLite format scan is opt-in, skips conversation tables and budgets SQL and KV rows together", async t => {
  const env = { VAULT_SECRET: fresh(), VAULT_SECRET_NEXT: fresh(), VAULT_SEAL_KEY: "next" };
  const sealed = await sealSecret(fresh(), env.VAULT_SECRET);
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  for (const table of ["pi_entries", "pi_conversations", "pi_submissions", "pi_documents", "pi_document_revisions",
    "pi_entry_meta", "messages", "compactions", "camelrun_history_turns", "camelrun_history_fts", "events"]) {
    sql.exec(`CREATE TABLE ${table}(body TEXT)`);
    sql.exec(`INSERT INTO ${table} VALUES (?)`, sealed);
  }
  sql.exec("CREATE TABLE notes(id TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID");
  sql.exec("INSERT INTO notes VALUES ('a', 'plain'), ('b', ?), ('c', ?)", sealed, sealed);
  const keys = ["a", "b", "c"];
  let lists = 0;
  const storage = { sql, kv: { list({ startAfter, limit }: { startAfter?: string; limit: number }) {
    lists++;
    return new Map(keys.filter(k => !startAfter || k > startAfter).slice(0, limit).map(k => [k, sealed]));
  } } } as unknown as DurableObjectStorage;
  const expectSealing = await vaultKeyId(env.VAULT_SECRET_NEXT);
  const skip = await vaultResealStep(storage, env, "AgentDO", { expectSealing, limit: 1 });
  assert.ok(skip.done);
  assert.deepEqual(skip.found, {});
  assert.equal(lists, 0);
  const opts = { expectSealing, limit: 1, scan: true, scanRows: 2 };
  const step = (cursor?: string) => vaultResealStep(storage, env, "AgentDO", { ...opts, cursor });
  const first = await step();
  assert.deepEqual(first.found, { "notes.body": { v1: 1 } }); // The plain row consumes one scan row.
  const second = await step(first.cursor);
  assert.deepEqual(second.found, { "notes.body": { v1: 1 }, "kv:other": { v1: 1 } });
  const third = await step(second.cursor);
  assert.deepEqual(third.found, { "kv:other": { v1: 2 } });
  assert.ok((await step(third.cursor)).done);
  await assert.rejects(vaultResealStep(storage, env, "AgentDO", { expectSealing, scanRows: 10001 }), /scanRows/);
});

test("SQLite TenantDO reseals the console session key and Context.dev grant with the format scan disabled", async t => {
  const env = { VAULT_SECRET: fresh(), VAULT_SECRET_NEXT: fresh(), VAULT_SEAL_KEY: "next" };
  const value = fresh();
  const records = new Map([
    ["console_session_key", { id: "console", sealed: await sealSecret(value, env.VAULT_SECRET) }],
    ["context_revoke:old", { version: "old", sealed: await sealSecret(value, env.VAULT_SECRET) }],
    ["context_oauth", { version: "v", sealed: await sealSecret(value, env.VAULT_SECRET) }],
  ]);
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  const storage = { sql, kv: {
    get(name: string) { assert.ok(records.has(name)); return records.get(name); },
    list: ({ prefix }: { prefix: string }) => [...records].filter(([key]) => key.startsWith(prefix)),
    put: records.set.bind(records),
  }, transactionSync: (fn: () => void) => fn() } as unknown as DurableObjectStorage;
  const result = await vaultResealStep(storage, env, "TenantDO", { expectSealing: await vaultKeyId(env.VAULT_SECRET_NEXT) });
  assert.ok(result.done);
  assert.equal(result.resealed, 3);
  assert.deepEqual(result.found, {});
  for (const record of records.values()) assert.ok(await openSecret(record.sealed, env.VAULT_SECRET_NEXT) === value);
  assert.equal(records.get("context_oauth")?.version, "v");
});

test("SQLite scan defaults to 2000 examined rows in pages of at most 500", async t => {
  const env = { VAULT_SECRET: fresh() };
  const sealed = await sealSecret(fresh(), env.VAULT_SECRET);
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE notes(body TEXT)");
  sql.exec("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 2001) INSERT INTO notes SELECT ? FROM n", sealed);
  const sizes: number[] = [];
  const storage = { sql: { exec(query: string, ...args: SqlStorageValue[]) {
    if (query.includes(" GLOB '*crsh1.*'")) sizes.push(Number(args.at(-1)));
    return sql.exec(query, ...args);
  } }, kv: { list: () => new Map() } } as unknown as DurableObjectStorage;
  const expectSealing = await vaultKeyId(env.VAULT_SECRET);
  const first = await vaultResealStep(storage, env, "AgentDO", { expectSealing, scan: true, limit: 1 });
  assert.deepEqual(sizes, [500, 500, 500, 500]);
  assert.deepEqual(first.found, { "notes.body": { v1: 2000 } });
  const last = await vaultResealStep(storage, env, "AgentDO", { expectSealing, scan: true, cursor: first.cursor });
  assert.ok(last.done);
  assert.deepEqual(last.found, { "notes.body": { v1: 1 } });
});

test("SQLite malformed rows and unopenable ciphertext are separate failures", async t => {
  const env = { VAULT_SECRET: fresh() };
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  const storage = { sql, kv: { get: () => undefined, list: () => new Map() } } as unknown as DurableObjectStorage;
  sql.exec("CREATE TABLE compat_docs(namespace TEXT, id TEXT, doc_json TEXT, PRIMARY KEY(namespace,id))");
  sql.exec("INSERT INTO compat_docs VALUES ('oai.session', 'id', '{')");
  sql.exec("CREATE TABLE webhooks(id TEXT PRIMARY KEY, sealed_secret TEXT)");
  sql.exec("INSERT INTO webhooks VALUES ('id', ?)", await sealSecret(fresh(), fresh()));
  const expectSealing = await vaultKeyId(env.VAULT_SECRET);
  const tenant = await vaultResealStep(storage, env, "TenantDO", { expectSealing, scan: true });
  assert.equal(tenant.failed, 2);
  assert.equal(tenant.unopenable, 1);
  assert.deepEqual(tenant.unopenableFormats, { "webhooks.sealed_secret": { v1: 1 } });
  assert.deepEqual(tenant.failures, [{ site: "compat_docs.doc_json", reason: "malformed" }, { site: "webhooks.sealed_secret", reason: "unopenable" }]);
  sql.exec("CREATE TABLE ac_access_keys(access_key_id TEXT PRIMARY KEY, sealed TEXT)");
  sql.exec("INSERT INTO ac_access_keys VALUES ('invalid', ?)", await sealSecret(fresh(), env.VAULT_SECRET));
  const core = await vaultResealStep(storage, env, "AgentCoreDO", { expectSealing });
  assert.deepEqual(core.failures, [{ site: "ac_access_keys.sealed", reason: "malformed" }]);
  assert.equal(core.unopenable, 0);
});

test("SQLite OAuth refresh keeps fields resealed while the token exchange was in flight", async t => {
  const env = { VAULT_SECRET: fresh(), VAULT_SECRET_NEXT: fresh(), VAULT_SEAL_KEY: "next" };
  const aad = credentialAad("tenant", "cma", "credential");
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE tenant_profile(id INTEGER PRIMARY KEY, tenant_id TEXT)");
  sql.exec("INSERT INTO tenant_profile VALUES (1, 'tenant')");
  sql.exec("CREATE TABLE compat_docs(namespace TEXT, id TEXT, doc_json TEXT, PRIMARY KEY(namespace,id))");
  const refresh = fresh(), client = fresh(), access = fresh();
  const initial = { id: "credential", auth_type: "mcp_oauth", updated_at: 1,
    sealed: await sealSecretBound(fresh(), env.VAULT_SECRET, aad),
    oauth: { expires_at: 1, sealed_refresh: await sealSecretBound(refresh, env.VAULT_SECRET, aad + ":refresh"),
      sealed_client_secret: await sealSecretBound(client, env.VAULT_SECRET, aad + ":client_secret"),
      refresh: { client_id: "app", token_endpoint: "https://auth.example.com/token", token_endpoint_auth: "client_secret_post" } } };
  sql.exec("INSERT INTO compat_docs VALUES ('cma.vault_credential','credential',?)", JSON.stringify({ credential: initial }));
  const get = () => JSON.parse(sql.exec<{doc_json: string}>("SELECT doc_json FROM compat_docs").one().doc_json);
  const storage = { sql, kv: { get: () => undefined, list: () => new Map() }, transactionSync: (fn: () => void) => fn() } as unknown as DurableObjectStorage;
  const result = await refreshVaultCredential({ env: env as Env, get,
    cas: (_ns, _id, _rev, credential) => { sql.exec("UPDATE compat_docs SET doc_json=?", JSON.stringify({ credential })); return true; },
    fetcher: async () => {
      const r = await vaultResealStep(storage, env, "TenantDO", { expectSealing: await vaultKeyId(env.VAULT_SECRET_NEXT) });
      assert.equal(r.resealed, 3);
      return Response.json({ access_token: access, token_type: "Bearer" });
    },
  }, { tenantId: "tenant", facade: "cma", credentialId: "credential", reason: "expiring" });
  assert.ok(result.ok);
  const saved = get().credential;
  assert.ok(await openSecretBound(saved.sealed, env.VAULT_SECRET_NEXT, aad) === access);
  assert.ok(await openSecretBound(saved.oauth.sealed_refresh, env.VAULT_SECRET_NEXT, aad + ":refresh") === refresh);
  assert.ok(await openSecretBound(saved.oauth.sealed_client_secret, env.VAULT_SECRET_NEXT, aad + ":client_secret") === client);
});

test("a credential CAS detects a re-seal between the read and update", async t => {
  const env = { VAULT_SECRET: fresh(), VAULT_SECRET_NEXT: fresh(), VAULT_SEAL_KEY: "next" };
  const ns = "cma.vault_credential", id = "credential", parent = "vault";
  const aad = credentialAad("tenant", "cma", id);
  const original = { id, vault_id: parent, auth_type: "mcp_oauth", updated_at: 1,
    sealed: await sealSecretBound(fresh(), env.VAULT_SECRET, aad),
    oauth: { sealed_refresh: await sealSecretBound(fresh(), env.VAULT_SECRET, aad + ":refresh"),
      sealed_client_secret: await sealSecretBound(fresh(), env.VAULT_SECRET, aad + ":client_secret") } };
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE tenant_profile(id INTEGER PRIMARY KEY, tenant_id TEXT)");
  sql.exec("INSERT INTO tenant_profile VALUES (1, 'tenant')");
  sql.exec("CREATE TABLE compat_docs(namespace TEXT, id TEXT, parent TEXT, doc_json TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY(namespace,id))");
  sql.exec("INSERT INTO compat_docs VALUES (?, ?, ?, ?, 1, 1)", ns, id, parent, JSON.stringify({ credential: original }));
  const storage = { sql, kv: { get: () => undefined, list: () => new Map() }, transactionSync: (fn: () => void) => fn() } as unknown as DurableObjectStorage;
  const tenant = { ctx: { storage } } as unknown as Tenant;
  const read = () => sql.exec<{ doc_json: string }>("SELECT doc_json FROM compat_docs").one().doc_json;
  const step = await vaultResealStep(storage, env, "TenantDO", { expectSealing: await vaultKeyId(env.VAULT_SECRET_NEXT) });
  assert.equal(step.resealed, 3);
  const raw = read();
  const rotated: typeof original = JSON.parse(raw).credential;
  assert.equal(rotated.updated_at, original.updated_at);
  const before = credentialSealedFields(original), after = credentialSealedFields(rotated);
  const update = { ...rotated, name: "updated", updated_at: 2 };
  const cas = (expectedSealed: Array<string | null>) =>
    vaultCredentialCasSync(tenant, ns, id, original.updated_at, update, parent, expectedSealed);
  assert.equal(cas(before), false);
  for (let i = 0; i < after.length; i++) assert.equal(cas(after.with(i, before[i]!)), false);
  assert.ok(read() === raw);
  assert.equal(cas(after), true);
  assert.ok(read() === JSON.stringify({ credential: update }));
  assert.equal(vaultCredentialCasSync(tenant, ns, id, original.updated_at, original, parent), false);
  assert.equal(vaultCredentialCasSync(tenant, ns, id, update.updated_at, original, parent), true);
  assert.ok(read() === JSON.stringify({ credential: original }));
});

test("a resumable vault reseal preserves API credentials across promotion", { timeout: 240_000 }, async t => {
  const a = fresh(), b = fresh(), admin = fresh(), dedicated = fresh(), header = fresh(), token = fresh(), provider = fresh();
  let webhook = "", signed = false, headerSeen = false, tokenSeen = false;
  const endpoint = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    if (req.url === "/hook") {
      const ts = req.headers["x-camelrun-timestamp"];
      signed = req.headers["x-camelrun-signature"] === `t=${ts},v1=${createHmac("sha256", webhook).update(ts + "." + raw).digest("hex")}`;
      res.writeHead(204).end();
    } else {
      const rpc = JSON.parse(raw || "{}");
      if (req.url === "/vault") tokenSeen = req.headers.authorization === "Bearer " + token;
      if (req.url === "/mcp" && rpc.method === "tools/call") headerSeen = req.headers.authorization === header;
      if (rpc.id === undefined) { res.writeHead(202).end(); return; }
      const result = rpc.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
        : rpc.method === "tools/list" ? { tools: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "found" }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    }
  });
  await new Promise<void>((resolve, reject) => endpoint.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const origin = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}`;
  const dir = mkdtempSync(join(tmpdir(), "vault-key-rotation-"));
  const forbidden = [a, b, admin, dedicated, header, token, provider];
  const bindings = { CAMELFS_OBJECT_INDEX_DO: "CamelfsObjectIndexDO", TENANT_DO: "TenantDO", AGENT_DO: "AgentDO", AGENTCORE_DO: "AgentCoreDO", CHANNEL_DO: "ChannelDO", SIGNUP_GUARD_DO: "SignupGuardDO", CODEMODE_SANDBOX: "CodemodeSandbox" };
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  async function start(vars: Record<string, string>) {
    await worker?.dispose();
    worker = undefined;
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name: "vault-reseal", main: fileURLToPath(new URL("./fixtures/vault-reseal-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05", compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ...vars, ADMIN_SECRET: admin, DEFAULT_MODEL: "mock/default", CAMELFS_URL: "http://127.0.0.1:9" },
      durable_objects: { bindings: Object.entries(bindings).map(([name, class_name]) => ({ name, class_name })),
        code_update_strategy: { mode: "deferred", max_delay: 86400 } },
      migrations: [{ tag: "v1", new_sqlite_classes: Object.values(bindings).filter(c => c !== "CodemodeSandbox"), new_classes: ["CodemodeSandbox"] }],
    }), { mode: 0o600 });
    worker = await unstable_startWorker({ config, dev: { persist: join(dir, "state") as never, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  }
  t.after(async () => { await worker?.dispose(); rmSync(dir, { recursive: true, force: true }); });
  let bearer = "";
  async function api(path: string, body: unknown, method = "POST", asAdmin = false): Promise<any> {
    const response = await worker!.fetch("http://fixture.test" + path, { method, body: JSON.stringify(body), headers: {
      "content-type": "application/json", ...(asAdmin ? { "X-Admin-Key": admin } : { authorization: "Bearer " + bearer, "x-api-key": bearer }),
    } });
    const raw = await response.text();
    if (path === "/v2/admin/vault-reseal") assert.ok(forbidden.every(s => !raw.includes(s)), "admin response contained credential material");
    assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}`);
    return JSON.parse(raw);
  }
  const sweep = (body: unknown) => api("/v2/admin/vault-reseal", body, "POST", true);
  await start({ VAULT_SECRET: a, AGENTCORE_KEY_ID_SECRET: dedicated });
  const tenant = await api("/v2/tenants", { name: "rotation", initialCreditsUsd: 10 }, "POST", true);
  bearer = tenant.apiKey;
  forbidden.push(bearer);
  await api("/v2/providers/anthropic", { apiKey: provider }, "PUT");
  const hook = await api("/v2/webhooks", { url: origin + "/hook", events: ["webhook.test"] });
  webhook = hook.secret;
  forbidden.push(webhook);
  const cfg = { mcpServers: [{ name: "crm", url: origin + "/mcp", deferred: false, headers: { Authorization: header } }],
    tools: [{ name: "notify", url: origin + "/hook", description: "Notify", headers: { "X-Auth": header }, parameters: { type: "object", properties: {} } }] };
  await api("/v2/definitions/fixture", cfg, "PUT");
  const agent = await api("/v2/agents/fixture", cfg, "PUT");
  const channel = await api("/v2/channels", { kind: "http", name: "fixture", scope: "thread", agentConfig: cfg });
  const vault = await api("/anthropic/v1/vaults", { display_name: "rotation" });
  const credPath = `/anthropic/v1/vaults/${vault.id}/credentials`;
  const cred = await api(credPath, { display_name: "rotation", auth: { type: "mcp_oauth", mcp_server_url: origin + "/vault", access_token: token } });
  const access = await api("/v2/agentcore/access-keys", { name: "rotation" });
  forbidden.push(access.secretAccessKey);
  const ids = await api("/_test/object-ids", { tenant: tenant.tenantId, agent: agent.id, channel: channel.id }) as Record<string, string>;
  const rotation = { VAULT_SECRET: a, VAULT_SECRET_NEXT: b, VAULT_SEAL_KEY: "next", AGENTCORE_KEY_ID_SECRET: dedicated };
  await start(rotation);
  const denied = await worker!.fetch("http://fixture.test/v2/admin/vault-reseal", { method: "POST", body: '{"op":"status"}' });
  assert.equal(denied.status, 401);
  const first = await vaultKeyId(a), second = await vaultKeyId(b);
  const ring = { current: first, next: second, sealing: second };
  assert.deepEqual(await sweep({ op: "status" }), { api: ring, tenant: ring, camelfs: ring });
  for (const [expectSealing, status, code] of [[true, 400, "invalid_request"], ["invalid", 400, "invalid_request"],
    [first, 409, "vault_sealing_key_mismatch"]] as const) {
    const response = await worker!.fetch("http://fixture.test/v2/admin/vault-reseal", { method: "POST",
      headers: { "X-Admin-Key": admin, "content-type": "application/json" },
      body: JSON.stringify({ op: "object", namespace: "TenantDO", objectId: ids.TenantDO, dryRun: false, expectSealing }) });
    assert.equal(response.status, status);
    const raw = await response.text();
    assert.ok(forbidden.every(s => !raw.includes(s)));
    assert.equal(JSON.parse(raw).error.code, code);
  }
  async function pass(dryRun: boolean, expected: string, restart = false) {
    let resealed = 0, would = 0, counted = 0;
    const formats = new Set<string>();
    for (const [namespace, objectId] of Object.entries(ids)) {
      let cursor: string | undefined;
      let local = 0;
      do {
        const r = await sweep({ op: "object", namespace, objectId, dryRun, expectSealing: second, scan: dryRun, cursor, limit: restart && !resealed ? 1 : 32 }) as StepReport;
        for (const [k, n] of Object.entries(r.values)) {
          assert.ok(k === expected, "unexpected opening key");
          local += n;
        }
        for (const counts of Object.values(r.found)) for (const f of Object.keys(counts)) formats.add(f);
        assert.equal(r.failed, 0);
        assert.ok(r.done || r.cursor && r.cursor !== cursor);
        cursor = r.cursor;
        would += r.wouldReseal; resealed += r.resealed;
        if (restart && r.resealed > 0 && cursor) { restart = false; await start(rotation); }
      } while (cursor);
      assert.ok(local > 0, namespace);
      counted += local;
    }
    assert.ok(!restart, "persisted sweep resumed after a write");
    return { resealed, would, counted, formats };
  }
  const dry = await pass(true, first);
  assert.equal(dry.resealed, 0);
  assert.ok(dry.counted >= 13 && dry.would === dry.counted);
  for (const format of ["v1", "b1", "crsh1:vs1"]) assert.ok(dry.formats.has(format));
  const run = await pass(false, first, true);
  assert.equal(run.resealed, dry.counted);
  const again = await pass(false, second);
  assert.equal(again.resealed, 0);
  const verify = await pass(true, second);
  assert.equal(verify.would, 0);
  assert.deepEqual([...verify.formats].sort(), ["b2:" + second, "crsh1:" + second, "v2:" + second]);
  await start({ VAULT_SECRET: b, AGENTCORE_KEY_ID_SECRET: dedicated });
  const checked = await api(`${credPath}/${cred.id}/mcp_oauth_validate`, {});
  assert.ok(checked.status === "valid" && tokenSeen);
  await api(`/v2/webhooks/${hook.id}/test`, {});
  assert.ok(signed);
  const result = await api("/v2/agents/fixture/runs", { prompt: "[CALL:crm__lookup {}]", wait: true });
  assert.ok(result.status === "completed" && headerSeen);
  const authenticated = await signedFetch({ origin: (await worker!.url).origin }, "/agentcore/control/memories/create", {
    accessKeyId: access.accessKeyId, secret: access.secretAccessKey, body: JSON.stringify({ name: "rotated", eventExpiryDuration: 3 }),
  });
  assert.ok(authenticated.ok, "promoted AgentCore access key authenticates");
});

test("native credentials (v2.credential) are re-sealed under their own id and written compare-and-set", async t => {
  const env = { VAULT_SECRET: fresh(), VAULT_SECRET_NEXT: fresh(), VAULT_SEAL_KEY: "next" };
  const ns = "v2.credential", id = "crd_RESEALRESEALRESEALRESEA";
  const aad = `vault-credential:tenant:v2:${id}`;
  const value = fresh();
  const original = { id, key: "stripe", env_name: "STRIPE_KEY", allowed_hosts: ["api.stripe.com"], updated_at: 1, sealed: await sealSecretBound(value, env.VAULT_SECRET, aad) };
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE tenant_profile(id INTEGER PRIMARY KEY, tenant_id TEXT)");
  sql.exec("INSERT INTO tenant_profile VALUES (1, 'tenant')");
  sql.exec("CREATE TABLE compat_docs(namespace TEXT, id TEXT, parent TEXT, doc_json TEXT, created_at INTEGER, updated_at INTEGER, PRIMARY KEY(namespace,id))");
  sql.exec("INSERT INTO compat_docs VALUES (?, ?, NULL, ?, 1, 1)", ns, id, JSON.stringify({ credential: original }));
  const storage = { sql, kv: { get: () => undefined, list: () => new Map() }, transactionSync: (fn: () => void) => fn() } as unknown as DurableObjectStorage;
  const step = await vaultResealStep(storage, env, "TenantDO", { expectSealing: await vaultKeyId(env.VAULT_SECRET_NEXT) });
  assert.equal(step.resealed, 1);
  const read = () => JSON.parse(sql.exec<{ doc_json: string }>("SELECT doc_json FROM compat_docs").one().doc_json).credential;
  const resealed = read();
  assert.notEqual(resealed.sealed, original.sealed);
  assert.equal(await openSecretBound(resealed.sealed, env.VAULT_SECRET_NEXT, aad), value);
  // A policy-only write that still carries the old sealed value loses the race instead of undoing the re-seal.
  const tenant = { ctx: { storage } } as unknown as Tenant;
  assert.equal(vaultCredentialCasSync(tenant, ns, id, 1, { ...original, allowed_hosts: ["x.example.com"], updated_at: 2 }, null, [original.sealed, null, null]), false);
  assert.equal(vaultCredentialCasSync(tenant, ns, id, 1, { ...resealed, allowed_hosts: ["x.example.com"], updated_at: 2 }, null, [resealed.sealed, null, null]), true);
  assert.deepEqual(read().allowed_hosts, ["x.example.com"]);
});
