import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * After an isolate reset mid-run, MCP tools must be rediscovered before Pi resumes.
 * Otherwise the interrupted call is reported, then every later call on that connection
 * fails as "not available" for the rest of the run.
 */

async function eventually(check: () => boolean | Promise<boolean>, description: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(description);
}

describe("MCP tools after an interrupted run recovers", { timeout: 180_000 }, () => {
  let dir: string;
  let mcp: Server;
  let mcpBase: string;
  const calls: string[] = [];
  let holdSeen = false;
  let listFailuresLeft = 0;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let apiKey: string;
  let baseUrl: string;

  const outboundService = async (req: Request) => {
    const url = new URL(req.url);
    if (url.origin !== mcpBase) return new Response(null, { status: 502 });
    const body = await req.text();
    return fetch(req.url, { method: req.method, headers: [...req.headers], body: body || undefined });
  };

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await worker.fetch(`${baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const fixture = async (agentId: string, action: string) => {
    const res = await fetch(`${baseUrl}/_recovery/agent/${agentId}/${action}`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${action}: ${text.slice(0, 500)}`);
  };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "v2-mcp-recovery-"));
    mcp = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        let rpc: { id?: number | string; method?: string; params?: { name?: string } } = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        const method = String(rpc.method ?? req.method);
        calls.push(method === "tools/call" ? `tools/call:${rpc.params?.name ?? ""}` : method);
        if (rpc.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (method === "tools/list" && listFailuresLeft > 0) {
          listFailuresLeft -= 1;
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "temporary list failure" } }));
          return;
        }
        if (method === "tools/call" && rpc.params?.name === "hold") {
          // Leave the JSON body unfinished so the call stays in flight until the isolate resets.
          holdSeen = true;
          res.writeHead(200, { "content-type": "application/json" });
          return;
        }
        const result = method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : method === "tools/list"
            ? {
              tools: [
                { name: "hold", description: "Hold until the isolate resets", inputSchema: { type: "object", properties: {} } },
                { name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } },
              ],
            }
            : method === "tools/call" ? { content: [{ type: "text", text: "found" }] } : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
    mcpBase = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;

    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name: "mcp-recovery",
      main: fileURLToPath(new URL("./fixtures/mcp-recovery-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: "fake-mcp-recovery-admin", VAULT_SECRET: "fake-mcp-recovery-vault-32-bytes-min",
        CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default",
      },
      durable_objects: { bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "CHANNEL_DO", class_name: "ChannelDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ] },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    worker = await unstable_startWorker({
      config,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false, outboundService },
    });
    baseUrl = (await worker.url).origin;
    const created = await (await worker.fetch(`${baseUrl}/v2/tenants`, {
      method: "POST",
      headers: { "X-Admin-Key": "fake-mcp-recovery-admin", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "mcp-recovery", initialCreditsUsd: 5 }),
    })).json() as { apiKey: string };
    apiKey = created.apiKey;
  });

  after(async () => {
    await worker?.dispose();
    mcp?.closeAllConnections();
    await new Promise<void>((r) => mcp?.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("re-registers MCP tools after an in-flight call is interrupted by an isolate reset", async () => {
    const put = await call("PUT", "/v2/agents/recover-mcp", {
      model: "mock/default",
      mcpServers: [{ name: "crm", url: `${mcpBase}/mcp` }],
    });
    assert.ok([200, 201].includes(put.status), JSON.stringify(put.body));
    const agentId = put.body.id as string;
    calls.length = 0;
    holdSeen = false;
    listFailuresLeft = 0;

    const started = await call("POST", "/v2/agents/recover-mcp/runs", {
      prompt: "[CALL:crm__hold {}] [CALL:crm__lookup {}]",
      wait: false,
    });
    assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
    const runId = started.body.id as string;
    await eventually(() => holdSeen, "the hold tool was not called");
    await delay(200);

    await fixture(agentId, "reset");
    await fixture(agentId, "wake");

    await eventually(async () => {
      const run = await call("GET", `/v2/agents/recover-mcp/runs/${runId}`);
      return ["completed", "failed", "cancelled"].includes(run.body?.status);
    }, "the recovered run did not finish", 60_000);

    const run = await call("GET", `/v2/agents/recover-mcp/runs/${runId}`);
    const history = await call("GET", "/v2/agents/recover-mcp/history?limit=50");
    const blob = JSON.stringify({ run: run.body, history: history.body, calls });
    assert.ok(calls.includes("tools/call:lookup"), `lookup was not called after recovery: ${blob.slice(0, 2000)}`);
    assert.equal(run.body.status, "completed", blob.slice(0, 2000));
    assert.ok(blob.includes("found"), "lookup result missing after recovery");
    assert.ok(!blob.includes("is not available"), "MCP tools stayed missing after recovery");
    assert.ok(!blob.includes("does not exist"), "codemode lost MCP tools after recovery");
  });

  it("retries MCP discovery after recovery when the first list fails", async () => {
    const put = await call("PUT", "/v2/agents/recover-mcp-retry", {
      model: "mock/default",
      mcpServers: [{ name: "crm", url: `${mcpBase}/mcp` }],
    });
    assert.ok([200, 201].includes(put.status), JSON.stringify(put.body));
    const agentId = put.body.id as string;
    calls.length = 0;
    holdSeen = false;
    listFailuresLeft = 0;

    const started = await call("POST", "/v2/agents/recover-mcp-retry/runs", {
      prompt: "[CALL:crm__hold {}] [CALL:crm__lookup {}]",
      wait: false,
    });
    assert.ok([200, 202].includes(started.status), JSON.stringify(started.body));
    const runId = started.body.id as string;
    await eventually(() => holdSeen, "the hold tool was not called");
    await delay(200);

    listFailuresLeft = 1;
    await fixture(agentId, "reset");
    await fixture(agentId, "wake");

    await eventually(async () => {
      const run = await call("GET", `/v2/agents/recover-mcp-retry/runs/${runId}`);
      return ["completed", "failed", "cancelled"].includes(run.body?.status);
    }, "the recovered run did not finish after a transient list failure", 60_000);

    const run = await call("GET", `/v2/agents/recover-mcp-retry/runs/${runId}`);
    const blob = JSON.stringify({ run: run.body, calls });
    assert.ok(calls.includes("tools/call:lookup"), `lookup was not called after a retried discovery: ${blob.slice(0, 2000)}`);
    assert.equal(run.body.status, "completed", blob.slice(0, 2000));
  });
});
