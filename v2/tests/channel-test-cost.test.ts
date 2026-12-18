import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

/**
 * #1407: `POST /v2/channels/:id/test` returns `costUsd`, the test run's own billed cost from its run record (the same
 * figure `GET /v2/agents/:agentId/runs/:runId` returns), never an estimate.
 */

const ADMIN = "channel-test-cost-admin";

test("channel test: the response carries the run record's costUsd", { timeout: 120_000 }, async t => {
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  // A Responses-API model stub that reports real token usage, so the run has a non-zero model cost.
  const stub = createServer(async (req, res) => {
    await readBody(req);
    if (!(req.url ?? "").startsWith("/azure")) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const write = (event: Record<string, unknown>) => res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
    write({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } });
    write({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "test reply" });
    write({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "test reply" }] } });
    write({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 12_000, output_tokens: 3_000 } } });
    res.end();
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  const port = (stub.address() as { port: number }).port;

  const dir = mkdtempSync(join(tmpdir(), "camelrun-channel-test-cost-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "channel-test-cost",
    main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      ADMIN_SECRET: ADMIN,
      VAULT_SECRET: "channel-test-cost-vault-secret-32b!!",
      DEFAULT_MODEL: "mock/echo",
      AZURE_OPENAI_SOL_ENDPOINT: `http://127.0.0.1:${port}/azure`,
      AZURE_OPENAI_SOL_API_KEY: "fixture-provider-key",
      CHANNEL_PUBLIC_URL: "https://run.example",
    },
    r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "media" }],
    durable_objects: { bindings: [
      { name: "TENANT_DO", class_name: "TenantDO" }, { name: "SIGNUP_GUARD_DO", class_name: "SignupGuardDO" },
      { name: "AGENT_DO", class_name: "AgentDO" }, { name: "CHANNEL_DO", class_name: "ChannelDO" },
      { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
    ], code_update_strategy: { mode: "deferred", max_delay: 86400 } },
    migrations: [{ tag: "v1", new_sqlite_classes: ["SignupGuardDO", "TenantDO", "AgentDO", "ChannelDO", "VoiceCallDO"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({
    config,
    dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
  });
  t.after(() => worker.dispose());
  const origin = (await worker.url).origin;

  const request = async (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
  const json = async (response: Response, status = 200): Promise<any> => {
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  };

  const tenant = await json(await request("/v2/tenants", "POST", { name: "Channel test cost", initialCreditsUsd: 5 }, { "X-Admin-Key": ADMIN }), 201);
  const auth = { Authorization: `Bearer ${tenant.apiKey}` };
  await json(await request("/v2/definitions/priced", "PUT", { model: "azure/gpt-6.1-terra", instructions: "Answer." }, auth));
  const channel = await json(await request("/v2/channels", "POST", { kind: "http", definition: "priced", scope: "user" }, auth), 201);

  const out = await json(await request(`/v2/channels/${channel.id}/test`, "POST", { text: "how much?" }, auth));
  assert.equal(out.status, "completed");
  assert.equal(out.reply, "test reply");
  assert.equal(typeof out.costUsd, "number", JSON.stringify(out));
  assert.ok(out.costUsd > 0, `a priced model run costs something: ${out.costUsd}`);

  // The same figure the run record holds, not a separate estimate.
  const run = await json(await request(`/v2/agents/${encodeURIComponent(out.agentId)}/runs/${encodeURIComponent(out.runId)}`, "GET", undefined, auth));
  assert.equal(out.costUsd, run.usage.costUsd);
  assert.equal((await json(await request(`/v3/runs/${out.runId}`, "GET", undefined, auth))).title, "how much?");
  // No other field changed.
  assert.deepEqual(Object.keys(out).sort(), ["agentId", "agentKey", "costUsd", "ms", "reply", "runId", "status"]);
});
