import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * A warm agent whose MCP server is replaced by one that can't be reached: the tools discovered from the earlier server
 * are dropped with it, so the earlier endpoint gets no further request (and none of its headers are sent again).
 */
describe("MCP tools after a server is replaced", { timeout: 240_000 }, () => {
  let dir: string;
  let mcp: Server;
  let mcpBase: string;
  const seen: Array<{ method: string; authorization?: string }> = [];
  const remote = "https://records.example.com";
  const expected = [crypto.randomUUID(), crypto.randomUUID()];
  const requests: { method: string; version: number }[] = [];
  let echo = false;
  const outboundService = async (req: Request) => {
    const url = new URL(req.url);
    const body = await req.text();
    if (url.origin === mcpBase) {
      return fetch(req.url, { method: req.method, headers: [...req.headers], body: body || undefined });
    }
    if (url.origin !== remote) return new Response(null, { status: 502 });
    const { method, id } = JSON.parse(body || "{}");
    const version = expected.findIndex(token => req.headers.get("authorization") === `Bearer ${token}`);
    requests.push({ method: method ?? req.method, version });
    if (version < 0) return new Response(null, { status: 401 });
    if (url.pathname === "/stateless" && method === "initialize") return new Response(null, { status: 405 });
    if (!id && id !== 0) return new Response(null, { status: 202 });
    const result = method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : method === "tools/list"
        ? { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: echo ? expected[version] : "verified-lookup" }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let apiKey: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await worker.fetch(`https://mcp-replacement.test${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "v2-mcp-replacement-"));
    mcp = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        let rpc: { id?: number | string; method?: string } = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        seen.push({ method: String(rpc.method ?? req.method), authorization: req.headers.authorization });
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

    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name: "mcp-server-replacement",
      main: fileURLToPath(new URL("./fixtures/worker-with-codemode.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: "fake-mcp-replacement-admin", VAULT_SECRET: "fake-mcp-replacement-vault-32-bytes-min",
        CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default",
      },
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ] },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    worker = await unstable_startWorker({
      config,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false, outboundService },
    });
    const created = await (await worker.fetch("https://mcp-replacement.test/v2/tenants", {
      method: "POST",
      headers: { "X-Admin-Key": "fake-mcp-replacement-admin", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "mcp-replacement", initialCreditsUsd: 5 }),
    })).json() as { apiKey: string };
    apiKey = created.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    await new Promise<void>((r) => mcp?.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("authenticates discovery and tools/call from attached credentials without giving the model a token", async () => {
    const key = "records";
    const path = "/v2/agents/records";
    const cred = "/v2/credentials/" + key;
    const policy = { envName: "MCP_RECORDS", allowedHosts: [new URL(remote).hostname] };
    const auth = { type: "credential", credential: key };
    const server = { name: "records", url: remote + "/mcp", auth, deferred: false };
    const raw = crypto.randomUUID();
    const check = (response: unknown) => {
      const text = JSON.stringify(response);
      assert.ok(![...expected, raw].some(v => text.includes(v)), "credential in API response");
    };
    const run = async () => {
      requests.length = 0;
      const result = await call("POST", path + "/runs", { prompt: "[CALL:records__lookup {}]", wait: true });
      check(result);
      return result.body;
    };
    const success = async (version: number) => {
      const body = await run();
      assert.equal(body.status, "completed");
      assert.ok(JSON.stringify(body).includes("verified-lookup"), "missing remote tool result");
      assert.ok(requests.some(r => r.method === "tools/call"));
      assert.ok(requests.every(r => r.version === version));
    };
    assert.equal((await call("PUT", cred, { ...policy, value: expected[0] })).status, 201);
    for (const resource of [path, "/v2/definitions/records"]) {
      for (const headers of [{ authorization: raw }, { Host: "other.example.com" }, [["X-Api-Key", raw]], raw]) {
        const refused = await call("PUT", resource, { mcpServers: [{ ...server, headers }] });
        check(refused);
        assert.equal(refused.status, 400);
      }
    }
    const def = "/v2/definitions/records";
    const config = { credentials: [key], mcpServers: [{ ...server, headers: { "X-Account": raw } }] };
    const saved = await call("PUT", def, config);
    check(saved);
    assert.equal(saved.status, 200);
    const agent = await call("PUT", path, { definition: key });
    check(agent);
    assert.equal(agent.status, 201);
    for (const resource of [def, path]) {
      const read = await call("GET", resource);
      check(read);
      const [stored] = (read.body.config ?? read.body).mcpServers;
      assert.deepEqual(stored.auth, auth);
      assert.equal(stored.headers["X-Account"], "***");
    }
    const roundTrip = (await call("GET", path)).body.mcpServers;
    assert.equal((await call("PUT", path, { mcpServers: roundTrip })).status, 200);
    assert.equal((await call("PUT", path, { mcpServers: [{ ...roundTrip[0], url: "https://different.example.com/mcp" }] })).status, 400);
    await success(0);
    assert.ok(requests.some(r => r.method === "tools/list"));
    assert.equal((await call("PUT", cred, { value: expected[1] })).status, 200);
    await success(1);
    // The same policy holds for servers that do not support Streamable HTTP.
    assert.equal((await call("PUT", path, { mcpServers: [{ ...server, url: remote + "/stateless" }] })).status, 200);
    await success(1);
    echo = true;
    await run();
    assert.ok(requests.some(r => r.method === "tools/call"));
    check(await call("GET", path + "/history"));
    echo = false;
    for (const update of [{ inject: ["body"] }, { inject: ["header"], allowedHosts: ["elsewhere.example.com"] }]) {
      assert.equal((await call("PUT", cred, update)).status, 200);
      await run();
      assert.equal(requests.length, 0);
    }
    assert.equal((await call("DELETE", cred)).status, 200);
    assert.equal((await call("PUT", cred, { ...policy, value: expected[0] })).status, 201);
    await run();
    assert.equal(requests.length, 0, "recreating a key must not revive its old attachment");
    assert.equal((await call("PUT", path, { definition: null, credentials: [key] })).status, 200);
    await success(0);
    assert.equal((await call("PUT", path, { credentials: [] })).status, 200);
    await run();
    assert.equal(requests.length, 0, "a warm tool must not retain a detached credential");
  });

  it("sends nothing to the earlier server once its replacement fails discovery", async () => {
    const put = await call("PUT", "/v2/agents/swap", {
      mcpServers: [{ name: "crm", url: `${mcpBase}/mcp`, deferred: false, headers: { Authorization: "Bearer fake-earlier-token" } }],
    });
    assert.ok([200, 201].includes(put.status), JSON.stringify(put.body));
    const first = await call("POST", "/v2/agents/swap/runs", { prompt: "[CALL:crm__lookup {}]", wait: true });
    assert.equal(first.body.status, "completed", JSON.stringify(first.body.error));
    assert.ok(seen.some((r) => r.method === "tools/call"), "the first server got no tools/call");

    // Same name, a different endpoint that refuses connections; deferred, so the run starts with a warning.
    const swap = await call("PUT", "/v2/agents/swap", { mcpServers: [{ name: "crm", url: "http://127.0.0.1:9/mcp" }] });
    assert.ok([200, 201].includes(swap.status), JSON.stringify(swap.body));
    seen.length = 0;
    const second = await call("POST", "/v2/agents/swap/runs", { prompt: "[CALL:crm__lookup {}]", wait: true });
    assert.ok(["completed", "failed"].includes(second.body.status), JSON.stringify(second.body));
    assert.deepEqual(seen, [], "the earlier server was called after it was replaced");
    assert.ok(!(second.body.toolCalls ?? []).some((c: { ok: boolean }) => c.ok), JSON.stringify(second.body.toolCalls));

    // Removing every server drops the tools too.
    const cleared = await call("PUT", "/v2/agents/swap", { mcpServers: [] });
    assert.ok([200, 201].includes(cleared.status), JSON.stringify(cleared.body));
    const third = await call("POST", "/v2/agents/swap/runs", { prompt: "[CALL:crm__lookup {}]", wait: true });
    assert.ok(["completed", "failed"].includes(third.body.status), JSON.stringify(third.body));
    assert.deepEqual(seen, []);
  });
});
