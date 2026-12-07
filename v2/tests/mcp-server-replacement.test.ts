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
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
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
