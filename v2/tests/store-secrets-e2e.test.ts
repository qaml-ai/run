import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * Secrets Store in workerd (`shared/secret-sources.ts`, `lib/tool-header-seal.ts`), with real `secrets_store_secrets`
 * bindings: ADMIN_SECRET read from the store and never from a Worker secret of the same name; a store secret that
 * does not exist is `secret_store_unavailable` on the requests that need it only; tool header key ss1 seals new values
 * while vs1 values keep opening; an ss1 value with no binding fails by name.
 */

// Fixture values (not real).
const STORE_ADMIN = "fake-store-admin-secret-1b7e";
const WORKER_ADMIN = "fake-worker-copy-admin-secret-9c2d";
const TOOL_KEY = "fake-store-tool-header-key-32-bytes-0a1b2c3d";
const VAULT = "fake-secrets-store-vault-32-bytes-minimum";
const MCP_TOKEN = "Bearer fake-store-mcp-token-4f1a";
const STORE = "0123456789abcdef0123456789abcdef";

describe("Secrets Store bindings, end to end", { timeout: 240_000 }, () => {
  let dir: string;
  let mcp: Server;
  let mcpBase: string;
  const seen: Array<string | undefined> = [];

  type Started = Awaited<ReturnType<typeof unstable_startWorker>>;
  async function start(vars: Record<string, string>, bindings: Array<[string, string]>, persist: string): Promise<Started> {
    const config = join(dir, `wrangler-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(config, JSON.stringify({
      name: "secrets-store-e2e",
      main: fileURLToPath(new URL("./fixtures/store-secrets-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", VAULT_SECRET: VAULT, ...vars },
      secrets_store_secrets: bindings.map(([binding, secret]) => ({ binding, store_id: STORE, secret_name: secret })),
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      ] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO"] }],
    }));
    return unstable_startWorker({
      config,
      dev: { persist: persist as never, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
  }

  async function json(w: Started, method: string, path: string, headers: Record<string, string>, body?: unknown) {
    const res = await w.fetch(`https://store.test${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    for (const s of [STORE_ADMIN, TOOL_KEY, MCP_TOKEN]) assert.ok(!text.includes(s), `${method} ${path} returned a secret value`);
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function storeCreate(w: Started, binding: string, value: string) {
    const res = await w.fetch("https://store.test/_store/create", { method: "POST", body: JSON.stringify({ binding, value }) });
    assert.equal(res.status, 200, await res.text());
  }

  async function op(w: Started, name: string, body: Record<string, unknown>) {
    const res = await w.fetch(`https://store.test/_test/${name}`, { method: "POST", body: JSON.stringify(body) });
    const out = await res.json() as { result?: Record<string, unknown> | null; error?: { message: string; code: string } };
    if (out.error) throw new Error(`${name}: ${out.error.code} ${out.error.message}`);
    return out.result!;
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "v2-secrets-store-"));
    mcp = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        let rpc: { id?: number | string; method?: string } = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        if (rpc.method === "tools/call") seen.push(req.headers.authorization);
        if (rpc.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result = rpc.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } }] }
            : rpc.method === "tools/call" ? { content: [{ type: "text", text: "found" }] } : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
    mcpBase = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;
  });

  after(async () => {
    await new Promise<void>((r) => mcp?.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads ADMIN_SECRET from the store only, and names a store secret that does not exist", async () => {
    const w = await start(
      { SECRET_SOURCES: "ADMIN_SECRET=store", ADMIN_SECRET: WORKER_ADMIN },
      [["STORE_ADMIN_SECRET", "CAMELRUN_TEST_ADMIN_SECRET"]],
      join(dir, "admin"),
    );
    try {
      // The store secret does not exist yet: admin requests fail by name; requests that don't need it are served.
      const before = await json(w, "POST", "/v2/tenants", { "X-Admin-Key": WORKER_ADMIN }, { name: "t" });
      assert.equal(before.status, 503, JSON.stringify(before.body));
      assert.equal(before.body.error.code, "secret_store_unavailable");
      assert.match(before.body.error.message, /ADMIN_SECRET from Secrets Store binding STORE_ADMIN_SECRET/);
      assert.equal((await json(w, "GET", "/v2/health", {})).status, 200);

      await storeCreate(w, "STORE_ADMIN_SECRET", STORE_ADMIN);
      // The next request uses it; the Worker secret of the same name is never read in its place.
      const wrong = await json(w, "POST", "/v2/tenants", { "X-Admin-Key": WORKER_ADMIN }, { name: "t" });
      assert.equal(wrong.status, 401, JSON.stringify(wrong.body));
      const ok = await json(w, "POST", "/v2/tenants", { "X-Admin-Key": STORE_ADMIN }, { name: "t", initialCreditsUsd: 1 });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
    } finally {
      await w.dispose();
    }

    // SECRET_SOURCES names the store but the Worker has no binding: a named error, not the Worker secret.
    const unbound = await start({ SECRET_SOURCES: "ADMIN_SECRET=store", ADMIN_SECRET: WORKER_ADMIN }, [], join(dir, "unbound"));
    try {
      const res = await json(unbound, "POST", "/v2/tenants", { "X-Admin-Key": WORKER_ADMIN }, { name: "t" });
      assert.equal(res.status, 503, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "secret_binding_missing");
      assert.match(res.body.error.message, /no STORE_ADMIN_SECRET binding/);
    } finally {
      await unbound.dispose();
    }
  });

  it("seals new tool headers with ss1 from the store while vs1 values keep opening", async () => {
    const state = join(dir, "headers");
    const admin = { "X-Admin-Key": "fake-store-test-admin" };
    const servers = [{ name: "crm", url: `${mcpBase}/mcp`, deferred: false, headers: { Authorization: MCP_TOKEN } }];
    const binding: Array<[string, string]> = [["STORE_TOOL_HEADER_KEY", "CAMELRUN_TEST_TOOL_HEADER_KEY_SS1"]];
    let tenant: { tenantId: string; apiKey: string };
    const auth = () => ({ Authorization: `Bearer ${tenant.apiKey}` });
    const runCrm = async (w: Started, key: string) => {
      seen.length = 0;
      return json(w, "POST", `/v2/agents/${key}/runs`, auth(), { prompt: "[CALL:crm__lookup {}]", wait: true });
    };

    // Deploy 1: the binding is there, new values are still vs1.
    let w = await start({ ADMIN_SECRET: admin["X-Admin-Key"] }, binding, state);
    try {
      await storeCreate(w, "STORE_TOOL_HEADER_KEY", TOOL_KEY);
      const created = await json(w, "POST", "/v2/tenants", admin, { name: "headers", initialCreditsUsd: 5 });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      tenant = { tenantId: created.body.tenantId, apiKey: created.body.apiKey };
      const old = await json(w, "PUT", "/v2/agents/old", auth(), { mcpServers: servers });
      assert.ok([200, 201].includes(old.status), JSON.stringify(old.body));
      const raw = await op(w, "agent-raw", { agentId: old.body.id });
      assert.equal(raw.headers_sealed_by, "vs1");
    } finally {
      await w.dispose();
    }

    // Deploy 2: TOOL_HEADER_KEY_ID=ss1.
    w = await start({ ADMIN_SECRET: admin["X-Admin-Key"], TOOL_HEADER_KEY_ID: "ss1" }, binding, state);
    let oldId: string;
    let newId: string;
    try {
      const fresh = await json(w, "PUT", "/v2/agents/new", auth(), { mcpServers: servers });
      assert.ok([200, 201].includes(fresh.status), JSON.stringify(fresh.body));
      newId = fresh.body.id;
      const raw = await op(w, "agent-raw", { agentId: newId });
      assert.equal(raw.headers_sealed_by, "ss1");
      assert.ok(String(raw.config_json).includes("crsh1.ss1."));
      assert.ok(!String(raw.config_json).includes(MCP_TOKEN));
      oldId = (await json(w, "GET", "/v2/agents/old", auth())).body.id;
      assert.equal((await op(w, "agent-raw", { agentId: oldId })).headers_sealed_by, "vs1", "a vs1 row is not rewritten");
      for (const key of ["old", "new"]) {
        const run = await runCrm(w, key);
        assert.equal(run.body.status, "completed", JSON.stringify(run.body.error));
        assert.deepEqual(seen, [MCP_TOKEN], `${key}: the MCP server got the wrong header`);
      }
    } finally {
      await w.dispose();
    }

    // Rolled back to vs1 without the binding: vs1 values open, an ss1 value fails by name.
    w = await start({ ADMIN_SECRET: admin["X-Admin-Key"] }, [], state);
    try {
      const run = await runCrm(w, "old");
      assert.equal(run.body.status, "completed", JSON.stringify(run.body.error));
      const broken = await runCrm(w, "new");
      assert.notEqual(broken.body.status, "completed");
      assert.match(JSON.stringify(broken.body), /tool_header_key_unavailable|no STORE_TOOL_HEADER_KEY binding/);
      assert.deepEqual(seen, [], "no request went out without its header");
    } finally {
      await w.dispose();
    }
  });
});
