import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { openSecret, sealSecret, vaultKeyId } from "../worker/src/crypto.ts";
import { vaultResealStep, type StepReport } from "../worker/src/lib/vault-reseal.ts";
import { signedFetch } from "./helpers/agentcore-harness.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const fresh = () => randomBytes(32).toString("base64url");

test("SQLite reseal steps preserve concurrent changes and report parked checkpoints", async t => {
  const current = fresh(), next = fresh(), value = fresh(), kvKey = fresh();
  const env = { VAULT_SECRET: current, VAULT_SECRET_NEXT: next, VAULT_SEAL_KEY: "next" };
  const legacy = await sealSecret(value, current);
  const concurrent = await sealSecret(fresh(), next);
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec("CREATE TABLE browser_profiles (id INTEGER PRIMARY KEY, sealed TEXT)");
  sql.exec("INSERT INTO browser_profiles VALUES (1, ?), (2, ?)", legacy, legacy);
  sql.exec("CREATE TABLE pi_tasks (id TEXT PRIMARY KEY, record TEXT)");
  sql.exec("INSERT INTO pi_tasks VALUES ('parked', ?)", JSON.stringify({ state: { checkpoint: { checkpoint: { sealedState: legacy } } } }));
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
    let failed = 0, resealed = 0, scannedCheckpoint = 0;
    do {
      const step = await vaultResealStep(storage, env, "AgentDO", { cursor, limit: 1 });
      const raw = JSON.stringify(step);
      for (const secret of [current, next, kvKey, value, legacy, concurrent]) assert.ok(!raw.includes(secret));
      for (const detail of step.failures) assert.deepEqual(detail, { site: "pi_tasks.record", reason: "pi_checkpoint_update_unavailable" });
      failed += step.failed;
      resealed += step.resealed;
      scannedCheckpoint += step.found["pi_tasks.record"]?.v1 ?? 0;
      cursor = step.cursor;
    } while (cursor);
    return { failed, resealed, scannedCheckpoint };
  }
  assert.deepEqual(await pass(), { failed: 1, resealed: 1, scannedCheckpoint: 1 });
  assert.deepEqual(await pass(), { failed: 1, resealed: 0, scannedCheckpoint: 1 });
  const rows = sql.exec<{ sealed: string }>("SELECT sealed FROM browser_profiles ORDER BY id").toArray();
  assert.ok(rows[0]?.sealed === concurrent);
  assert.ok(await openSecret(rows[1]!.sealed, next) === value);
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
  const bindings = { TENANT_DO: "TenantDO", AGENT_DO: "AgentDO", AGENTCORE_DO: "AgentCoreDO", CHANNEL_DO: "ChannelDO", SIGNUP_GUARD_DO: "SignupGuardDO", CODEMODE_SANDBOX: "CodemodeSandbox" };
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
  assert.deepEqual(await sweep({ op: "status" }), { current: first, next: second, sealing: second });
  async function pass(dryRun: boolean, expected: string, restart = false) {
    let resealed = 0, would = 0, counted = 0, steps = 0;
    const formats = new Set<string>();
    for (const [namespace, objectId] of Object.entries(ids)) {
      let cursor: string | undefined;
      let local = 0;
      do {
        const r = await sweep({ op: "object", namespace, objectId, dryRun, cursor, limit: restart && !resealed ? 1 : 32 }) as StepReport;
        for (const [k, n] of Object.entries(r.values)) {
          assert.ok(k === expected, "unexpected opening key");
          local += n;
        }
        for (const counts of Object.values(r.found)) for (const f of Object.keys(counts)) formats.add(f);
        assert.equal(r.failed, 0);
        assert.ok(r.done || r.cursor && r.cursor !== cursor);
        cursor = r.cursor;
        would += r.wouldReseal; resealed += r.resealed; steps++;
        if (restart && r.resealed > 0 && cursor) { restart = false; await start(rotation); }
      } while (cursor);
      assert.ok(local > 0, namespace);
      counted += local;
    }
    assert.ok(steps > Object.keys(ids).length);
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
  assert.deepEqual([...again.formats].sort(), ["b2:" + second, "crsh1:" + second, "v2:" + second]);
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
