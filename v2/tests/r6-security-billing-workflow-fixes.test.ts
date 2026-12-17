import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";
import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { verifyWebhook } from "../sdk/src/index.ts";
import type { WebhookDeliveryResult, WebhookPatch, WebhookTargetRecord } from "../worker/src/tenant-do.ts";
import type { AuthContext, Env, PendingInputView, QueueMessagePayload, RunRecord } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class WorkflowEntrypoint {} export class DurableObject {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class WorkerEntrypoint {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { default: app } = await import("../worker/src/index.ts");
const { AgentDO } = await import("../worker/src/agent-do.ts");
const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
const { handleChannelInbound } = await import("../worker/src/channels.ts");
const { mintChannelId, mintTenantApiKey, sealSecret } = await import(
  "../worker/src/crypto.ts"
);
const { servePerAgentMcp } = await import("../worker/src/hosted-mcp.ts");
const { canReceiveAgentToken } = await import("../worker/src/lib/scopes.ts");
const { handleImageGetRequest } = await import("../worker/src/media.ts");
const { signMediaUrlParams } = await import("../worker/src/svg-render.ts");
const {
  DEFAULT_STATELESS_RUN_MAX_STEPS,
  executeStatelessRun,
} = await import("../worker/src/stateless-run.ts");
const { VoiceCallDO } = await import("../worker/src/voice-call-do.ts");
const { ApiError } = await import("../worker/src/types.ts");
const {
  deliverChannelReplyMessage,
  deliverWebhookMessage,
  MAX_WEBHOOK_RETRY_AFTER_MS,
  parseRetryAfterMs,
  parseWebhookEvents,
  processEventsQueueBatch,
  storedWebhookEvents,
  sendWebhookTest,
  updateWebhookRecord,
  WEBHOOK_SUCCESS_RECORD_MS,
  WebhookRetryableError,
  webhookSubscribes,
} = await import("../worker/src/webhooks.ts");
const { executeAgentWorkflow } = await import("../worker/src/workflows.ts");

const VAULT_SECRET = "test-vault-secret-r6-fixes-32bytes!!";

function mockDoNamespace(stubsByName: Map<string, Record<string, unknown>>) {
  return {
    idFromName(name: string) {
      return name;
    },
    get(id: string) {
      const stub = stubsByName.get(id);
      if (!stub) throw new Error(`Unexpected DO stub lookup: ${id}`);
      return stub;
    },
  };
}

function makeMemoryStorage() {
  const map = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
    map,
    getAlarmValue: () => alarmAt,
    storage: {
      async get<T>(keyOrKeys: string | string[]): Promise<T | Map<string, T> | undefined> {
        if (Array.isArray(keyOrKeys)) {
          const out = new Map<string, T>();
          for (const k of keyOrKeys) {
            if (map.has(k)) out.set(k, map.get(k) as T);
          }
          return out;
        }
        return map.get(keyOrKeys) as T | undefined;
      },
      async put(keyOrObj: string | Record<string, unknown>, value?: unknown): Promise<void> {
        if (typeof keyOrObj === "string") {
          map.set(keyOrObj, value);
        } else {
          for (const [k, v] of Object.entries(keyOrObj)) {
            map.set(k, v);
          }
        }
      },
      async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
        if (Array.isArray(keyOrKeys)) {
          let count = 0;
          for (const k of keyOrKeys) {
            if (map.delete(k)) count++;
          }
          return count;
        }
        return map.delete(keyOrKeys);
      },
      async list<T>(opts?: { prefix?: string }): Promise<Map<string, T>> {
        const out = new Map<string, T>();
        for (const [k, v] of map.entries()) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) {
            out.set(k, v as T);
          }
        }
        return out;
      },
      async getAlarm(): Promise<number | null> {
        return alarmAt;
      },
      async setAlarm(ts: number): Promise<void> {
        alarmAt = ts;
      },
      async deleteAlarm(): Promise<void> {
        alarmAt = null;
      },
    },
  };
}

describe("B1: agent:admin-only key cannot escalate via minted agentToken", () => {
  it("canReceiveAgentToken requires agent:run, agent:read, and agent:input", () => {
    const mk = (scopes: string[], kind: AuthContext["kind"] = "tenant"): AuthContext => ({
      kind,
      tenantId: "tnt_1",
      scopes,
    });
    assert.equal(canReceiveAgentToken(mk([], "admin")), true);
    assert.equal(canReceiveAgentToken(mk(["*"])), true);
    assert.equal(canReceiveAgentToken(mk(["agent:*"])), true);
    assert.equal(canReceiveAgentToken(mk(["agents"])), true);
    assert.equal(canReceiveAgentToken(mk(["agent:admin", "agent:run", "agent:read", "agent:input"])), true);

    assert.equal(canReceiveAgentToken(mk(["agent:admin"])), false);
    assert.equal(canReceiveAgentToken(mk(["agent:admin", "agent:read"])), false);
    assert.equal(canReceiveAgentToken(mk(["agent:admin", "agent:run", "agent:read"])), false);
    assert.equal(canReceiveAgentToken(mk(["agent:admin", "agent:run", "agent:input"])), false);
  });

  it("PUT /v2/agents/:key and POST /v2/agents/:id/fork omit agentToken for agent:admin-only keys", async () => {
    const tenantId = "tnt_r6_b1";
    const adminOnlyKey = await mintTenantApiKey(tenantId);
    const fullKey = await mintTenantApiKey(tenantId);

    const scopesByHash = new Map<string, string[]>([
      [adminOnlyKey.keyHash, ["agent:admin"]],
      [fullKey.keyHash, ["agent:admin", "agent:run", "agent:read", "agent:input"]],
    ]);

    const tenantStub = {
      async authorizeAndPrepareAgent(params: {
        tokenHash?: string;
        candidateAgentId: string;
        candidateSealedToken: string;
      }) {
        const scopes = scopesByHash.get(params.tokenHash ?? "") ?? [];
        const callerAuth: AuthContext = { kind: "tenant", tenantId, scopes };
        const allow = canReceiveAgentToken(callerAuth);
        return {
          tenantId,
          balanceUsd: 10,
          created: true,
          agentId: params.candidateAgentId,
          canReceiveAgentToken: allow,
          ...(allow ? { sealedToken: params.candidateSealedToken } : {}),
          model: "mock/default",
          keyScope: null,
          repoId: null,
          lineage: null,
          branch: "refs/heads/main",
          definitionSlug: null,
          definitionConfig: null,
          slotAcquired: false,
        };
      },
      async authorizeAndPrepareRun(params: { tokenHash?: string }) {
        const scopes = scopesByHash.get(params.tokenHash ?? "") ?? [];
        return {
          auth: { kind: "tenant" as const, tenantId, scopes },
          agentId: "agt_source_b1",
          balanceUsd: 10,
          slotAcquired: false,
          prefetchedProvider: undefined,
        };
      },
    };

    const agentStub = {
      async initAgent(cfg: { model?: string; initialModel?: string; language?: string | null }) {
        return {
          config: { model: cfg.model ?? cfg.initialModel ?? "mock/default", language: cfg.language ?? null },
        };
      },
      async forkAgent() {
        return {
          id: "agt_forked_b1",
          key: "forked-b1",
          agentToken: "cagt_secret_should_be_redacted",
          repoId: null,
          lineage: null,
          branch: "refs/heads/main",
          commit: null,
          forkedFrom: { agentId: "agt_source_b1", atSeq: 0 },
        };
      },
    };

    const env = {
      VAULT_SECRET,
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenantStub]])),
      AGENT_DO: {
        idFromName: (name: string) => name,
        get: () => agentStub,
      },
    } as unknown as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

    // 1. PUT /v2/agents/:key with agent:admin-only key omits agentToken
    const narrowPut = await app.fetch(
      new Request("https://run.camelai.com/v2/agents/narrow-bot", {
        method: "PUT",
        headers: { Authorization: `Bearer ${adminOnlyKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "mock/default" }),
      }),
      env,
      ctx,
    );
    assert.equal(narrowPut.status, 201);
    const narrowPutBody = (await narrowPut.json()) as Record<string, unknown>;
    assert.equal("agentToken" in narrowPutBody, false, "agent:admin-only PUT must not leak agentToken");

    // 2. PUT /v2/agents/:key with full agent scopes returns agentToken
    const fullPut = await app.fetch(
      new Request("https://run.camelai.com/v2/agents/full-bot", {
        method: "PUT",
        headers: { Authorization: `Bearer ${fullKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "mock/default" }),
      }),
      env,
      ctx,
    );
    assert.equal(fullPut.status, 201);
    const fullPutBody = (await fullPut.json()) as Record<string, unknown>;
    assert.equal(typeof fullPutBody.agentToken, "string");

    // 3. POST /v2/agents/:id/fork with agent:admin-only key omits agentToken
    const narrowFork = await app.fetch(
      new Request("https://run.camelai.com/v2/agents/agt_source_b1/fork", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminOnlyKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ key: "narrow-fork" }),
      }),
      env,
      ctx,
    );
    assert.equal(narrowFork.status, 200);
    const narrowForkBody = (await narrowFork.json()) as Record<string, unknown>;
    assert.equal("agentToken" in narrowForkBody, false, "agent:admin-only fork must not leak agentToken");

    // 4. POST /v2/agents/:id/fork with full agent scopes returns agentToken
    const fullFork = await app.fetch(
      new Request("https://run.camelai.com/v2/agents/agt_source_b1/fork", {
        method: "POST",
        headers: { Authorization: `Bearer ${fullKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ key: "full-fork" }),
      }),
      env,
      ctx,
    );
    assert.equal(fullFork.status, 200);
    const fullForkBody = (await fullFork.json()) as Record<string, unknown>;
    assert.equal(fullForkBody.agentToken, "cagt_secret_should_be_redacted");
  });
});

describe("B2: per-agent MCP elicitation replies require agent:input scope", () => {
  it("rejects agent:run-only keys on both live and fallback elicitation replies, accepts agent:input", async () => {
    const tenantId = "tnt_r6_mcp";
    const agentId = "agt_r6_mcp";
    const runOnlyKey = await mintTenantApiKey(tenantId);
    const runAndInputKey = await mintTenantApiKey(tenantId);

    const pendingInput: PendingInputView = {
      id: "inp_r6_mcp_1",
      runId: "run_r6_mcp_1",
      toolCallId: "tc_r6_1",
      kind: "question",
      status: "pending",
      prompt: { question: "Approve?" },
      expiresAt: Date.now() + 60_000,
    };

    const respondCalls: string[] = [];
    let resolved = false;
    const currentRun = (): RunRecord =>
      (resolved
        ? {
            id: "run_r6_mcp_1",
            agentId,
            status: "completed",
            text: "settled",
            inputs: [],
          }
        : {
            id: "run_r6_mcp_1",
            agentId,
            status: "input_required",
            text: "",
            inputs: [pendingInput],
          }) as unknown as RunRecord;

    const tenantStub = {
      async authorizeAndPrepareRun(params: { tokenHash: string }) {
        if (params.tokenHash === runOnlyKey.keyHash) {
          return {
            auth: { kind: "tenant" as const, tenantId, scopes: ["agent:run"] },
            agentId,
            balanceUsd: 10,
            slotAcquired: false,
            prefetchedProvider: undefined,
          };
        }
        if (params.tokenHash === runAndInputKey.keyHash) {
          return {
            auth: { kind: "tenant" as const, tenantId, scopes: ["agent:run", "agent:input"] },
            agentId,
            balanceUsd: 10,
            slotAcquired: false,
            prefetchedProvider: undefined,
          };
        }
        throw new Error("unauthorized");
      },
      async resolveAgent() {
        return { id: agentId, key: "mcp-r6" };
      },
      async prepareRunExecution() {
        return { tenantId, agentId, balanceUsd: 10 };
      },
    };

    const agentStub = {
      async fetch() {
        return new Response("no ws", { status: 400 });
      },
      async startRun() {
        return currentRun();
      },
      async getRun() {
        return currentRun();
      },
      async getRunsWithPendingInputs() {
        return resolved ? [] : [currentRun()];
      },
      async respondToInput(inputId: string) {
        respondCalls.push(inputId);
        resolved = true;
        return currentRun();
      },
    };

    const env = {
      VAULT_SECRET,
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([[agentId, agentStub]])),
    } as unknown as Env;
    const ctx = { waitUntil: () => {} };

    // 1. Fallback path (no live waiter on this isolate): agent:run-only key must get 403
    const fallbackForbidden = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runOnlyKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { answer: "yes" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(fallbackForbidden.status, 403);
    assert.equal(respondCalls.length, 0);

    // 2. Live waiter path: start converse stream, wait for elicitation/create, send reply with agent:run-only key
    const initRes = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runOnlyKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: { elicitation: { form: {} } },
            clientInfo: { name: "Test", version: "1.0.0" },
          },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    const converseRes = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runOnlyKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "message", arguments: { text: "go" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    const reader = converseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sse = "";
    while (!sse.includes(`"id":"input:${pendingInput.id}"`)) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      sse += decoder.decode(value, { stream: true });
    }

    const liveForbidden = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runOnlyKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { answer: "forged" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(liveForbidden.status, 403);
    assert.equal(respondCalls.length, 0);

    // 3. Key with agent:input succeeds with 202 and settles the live elicitation
    const allowedReply = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${runAndInputKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { answer: "approved" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(allowedReply.status, 202);
    for (;;) {
      const { value, done } = await reader.read();
      if (value) sse += decoder.decode(value, { stream: true });
      if (done) break;
    }
    assert.match(sse, /settled/);
    assert.deepEqual(respondCalls, [pendingInput.id]);
  });
});

describe("B3: stateless run default maxSteps cap, mid-run spend/balance caps, and SSRF guard", () => {
  it("caps infinite tool loop at DEFAULT_STATELESS_RUN_MAX_STEPS, enforces spendLimitUsd and balance, and blocks SSRF tool URLs", async (t) => {
    const frame = (event: Record<string, unknown>) =>
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    let llmCalls = 0;
    let toolCalls = 0;
    let tokensPerCall = 100;
    let nextToolName = "loop";

    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/tool/loop") {
        toolCalls++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ step: toolCalls }));
        return;
      }
      if (pathname === "/openai/v1/responses") {
        llmCalls++;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const callId = `call_${llmCalls}`;
        res.end(
          frame({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", id: `fc_${llmCalls}`, call_id: callId, name: nextToolName, arguments: "" },
          }) +
            frame({ type: "response.function_call_arguments.delta", output_index: 0, delta: "{}" }) +
            frame({
              type: "response.output_item.done",
              output_index: 0,
              item: { type: "function_call", id: `fc_${llmCalls}`, call_id: callId, name: nextToolName, arguments: "{}" },
            }) +
            frame({
              type: "response.completed",
              response: {
                id: `resp_${llmCalls}`,
                status: "completed",
                output: [],
                usage: {
                  input_tokens: tokensPerCall,
                  output_tokens: tokensPerCall,
                  total_tokens: tokensPerCall * 2,
                },
              },
            }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    let tenantBalanceUsd = 100;
    const settlements: Array<Record<string, unknown>> = [];
    const tenantStub = {
      async getProfile() {
        return { id: "t_r6_srun", balanceUsd: tenantBalanceUsd };
      },
      async admitAbuseRun() {},
      async getProviderSecret() {
        return null;
      },
      async getProviderSecretForScope() {
        return null;
      },
      async settleUsage(input: Record<string, unknown>) {
        settlements.push(input);
        return { settled: true };
      },
    };
    const env = {
      AZURE_OPENAI_LUNA_ENDPOINT: origin,
      AZURE_OPENAI_LUNA_API_KEY: "platform-key",
      TENANT_DO: mockDoNamespace(new Map([["t_r6_srun", tenantStub]])),
    } as unknown as Env;

    // 1. Default maxSteps stops an infinite tool loop at DEFAULT_STATELESS_RUN_MAX_STEPS (25)
    llmCalls = 0;
    toolCalls = 0;
    settlements.length = 0;
    tokensPerCall = 10;
    const capped = await executeStatelessRun(env, "t_r6_srun", {
      model: "azure/gpt-6-luna",
      input: "loop forever",
      // Disable the identical-tool loop guard so this test exercises DEFAULT_STATELESS_RUN_MAX_STEPS (25).
      maxIdenticalToolCalls: null,
      tools: [{ name: "loop", url: `${origin}/tool/loop` }],
    });
    assert.equal(capped.status, "failed");
    assert.equal(capped.error?.code, "max_steps_exceeded");
    assert.equal(llmCalls, DEFAULT_STATELESS_RUN_MAX_STEPS);
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0]?.responseCount, DEFAULT_STATELESS_RUN_MAX_STEPS);

    // 2. Mid-run spendLimitUsd aborts before further steps and settles spent usage
    llmCalls = 0;
    toolCalls = 0;
    settlements.length = 0;
    tokensPerCall = 50_000; // sizeable cost per step
    const spendLimited = await executeStatelessRun(env, "t_r6_srun", {
      model: "azure/gpt-6-luna",
      input: "expensive loop",
      spendLimitUsd: 0.001,
      tools: [{ name: "loop", url: `${origin}/tool/loop` }],
    });
    assert.equal(spendLimited.status, "failed");
    assert.equal(spendLimited.error?.code, "spend_limit_exceeded");
    assert.equal(llmCalls, 1, "must stop immediately after step 1 exceeds spendLimitUsd");
    assert.equal(toolCalls, 0, "must not execute tools after spend limit exceeded");
    assert.equal(settlements.length, 1);

    // 3. Mid-run platform balance exhaustion aborts tool loop before driving balance deeply negative
    llmCalls = 0;
    toolCalls = 0;
    settlements.length = 0;
    tenantBalanceUsd = 0.001;
    tokensPerCall = 50_000;
    const balanceLimited = await executeStatelessRun(env, "t_r6_srun", {
      model: "azure/gpt-6-luna",
      input: "drain balance",
      tools: [{ name: "loop", url: `${origin}/tool/loop` }],
    });
    assert.equal(balanceLimited.status, "failed");
    assert.equal(balanceLimited.error?.code, "insufficient_credits");
    assert.equal(llmCalls, 1, "must abort before step 2 once admitted balance is exhausted");
    assert.equal(toolCalls, 0);
    assert.equal(settlements.length, 1);

    // 4. SSRF tool URL is blocked before fetch
    llmCalls = 0;
    toolCalls = 0;
    tenantBalanceUsd = 100;
    tokensPerCall = 10;
    nextToolName = "ssrf";
    const ssrfRun = await executeStatelessRun(env, "t_r6_srun", {
      model: "azure/gpt-6-luna",
      input: "call metadata",
      maxSteps: 2,
      tools: [{ name: "ssrf", url: "http://169.254.169.254/latest/meta-data/" }],
    });
    assert.equal(ssrfRun.toolCalls.length, 1);
    assert.equal(ssrfRun.toolCalls[0]?.ok, false, "SSRF metadata URL must fail validation");
  });
});

describe("B4: handleImageGetRequest allows valid signed URL even with cross-tenant Bearer", () => {
  it("serves valid signed URL across tenants and rejects tampered/bare cross-tenant requests with 404", async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ownerTenant = "tnt_media_owner";
    const otherTenant = "tnt_media_other";
    const imageId = "img_r6_signed";

    const env = {
      VAULT_SECRET,
      MEDIA_BUCKET: {
        async get(key: string) {
          if (key !== `images/${imageId}`) return null;
          return {
            customMetadata: { source: "upload", tenantId: ownerTenant },
            httpMetadata: { contentType: "image/png" },
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(pngBytes);
                controller.close();
              },
            }),
          };
        },
      },
    } as unknown as Env;

    const { exp: expNum, sig } = await signMediaUrlParams(env, imageId, ownerTenant);
    const exp = String(expNum);

    // Cross-tenant Bearer + valid signed URL -> 200
    const okRes = await handleImageGetRequest(env, imageId, otherTenant, { exp, sig });
    assert.equal(okRes.status, 200);
    assert.deepEqual(new Uint8Array(await okRes.arrayBuffer()), pngBytes);

    // Cross-tenant Bearer + tampered signed URL -> 404
    await assert.rejects(
      () => handleImageGetRequest(env, imageId, otherTenant, { exp, sig: "0".repeat(64) }),
      (err: unknown) => (err as { status?: number; code?: string }).status === 404,
    );

    // Same-tenant with requireSignedUrl=true (e.g., agent token) + no signed params -> 403
    await assert.rejects(
      () => handleImageGetRequest(env, imageId, ownerTenant, { requireSignedUrl: true }),
      (err: unknown) => (err as { status?: number }).status === 403,
    );

    // Same-tenant with requireSignedUrl=true + valid signed URL -> 200
    const agentSignedRes = await handleImageGetRequest(env, imageId, ownerTenant, {
      exp,
      sig,
      requireSignedUrl: true,
    });
    assert.equal(agentSignedRes.status, 200);
  });
});

describe("B5: ElevenLabs ask_agent budget tracking & settlement preserves agentCostUsd", () => {
  it("subtracts accrued speech cost from ask_agent budget, tightens deadline, and preserves agent cost across settlement & refund", async () => {
    const mem = makeMemoryStorage();
    const waitUntils: Promise<unknown>[] = [];
    const settledCharges: Array<{ costUsd?: number; refId?: string }> = [];
    const refundedCredits: Array<{ amountUsd: number; refId: string }> = [];
    const recordedSpendLimits: Array<number | undefined> = [];

    const tenantStub = {
      async settleUsage(input: { costUsd?: number; refId?: string }) {
        settledCharges.push(input);
        return { settled: true };
      },
      async correctUsageCharge(input: { amountUsd: number; refId: string }) {
        refundedCredits.push(input);
        return { creditedUsd: input.amountUsd, balanceUsd: 10 };
      },
      async upsertVoiceCallIndex() {},
      async updateVoiceCallIndex() {},
      async releaseVoiceCall() {},
      async listEnabledWebhookTargets() {
        return [];
      },
    };

    const agentStub = {
      async startRun(input: { spendLimitUsd?: number }) {
        recordedSpendLimits.push(input.spendLimitUsd);
        return {
          id: "run_voice_ask_1",
          status: "completed",
          text: "agent answer",
          usage: { costUsd: 0.2 },
        };
      },
      async appendPassiveNote() {},
    };

    const env = {
      VAULT_SECRET,
      AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.10",
      AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.05",
      TENANT_DO: mockDoNamespace(
        new Map<string, Record<string, unknown>>([
          ["tnt_voice", tenantStub],
          [
            "camelrun:voice-elevenlabs-index",
            {
              async upsertElevenLabsConversation() {},
              async deleteElevenLabsConversation() {},
            },
          ],
        ]),
      ),
      AGENT_DO: mockDoNamespace(new Map([["agt_voice", agentStub]])),
    } as unknown as Env;

    const ctx = {
      storage: mem.storage,
      waitUntil(p: Promise<unknown>) {
        waitUntils.push(p);
      },
    } as unknown as DurableObjectState;

    const voiceDo = new VoiceCallDO(ctx, env);
    const now = Date.now();
    const startedAt = now - 60_000; // 1 minute elapsed -> ~$0.15 accrued speech cost (default ElevenLabs $0.15/min)
    const initialBudgetExpiresAt = startedAt + 300_000; // 5 min

    const row = {
      call: {
        id: "vc_r6_1",
        agent: "voice-agent",
        provider: "elevenlabs",
        model: "gemini-2.5-flash-lite",
        voice: "alloy",
        subject: "user_1",
        maxMinutes: 30,
        spendLimitUsd: 0.5,
        state: "live",
        startedAt,
        endedAt: null,
        expiresAt: initialBudgetExpiresAt,
        reason: null,
        turns: 0,
        asks: 0,
        audioSeconds: 0,
        costUsd: 0,
        speakers: {},
        metadata: {},
      },
      tenant: "tnt_voice",
      v2AgentId: "agt_voice",
      options: { model: "gemini-2.5-flash-lite", spendLimitUsd: 0.5 },
      providerCall: "conv_r6_1",
      providerAgent: "el_agt_1",
      platform: true,
      createdAt: startedAt,
      seq: 0,
      lines: [],
      budgetExpiresAt: initialBudgetExpiresAt,
    };
    await mem.storage.put("call", row);

    const internal = voiceDo as unknown as {
      ask(r: typeof row, req: string): Promise<void>;
      settleEleven(r: typeof row, seconds: number, by: { reason: string }, deadline?: boolean): Promise<void>;
      refundEleven(r: typeof row, authoritativeDuration: number): Promise<void>;
    };

    // 1. ask() subtracts accrued speech cost (~$0.15) from spendLimitUsd ($0.50 -> ~$0.35)
    await internal.ask(row, "check my calendar");
    await Promise.all(waitUntils);

    assert.equal(recordedSpendLimits.length, 1);
    const passedBudget = recordedSpendLimits[0]!;
    assert.ok(passedBudget < 0.5, `expected accrued speech cost subtracted from 0.50, got ${passedBudget}`);
    assert.ok(passedBudget > 0.2 && passedBudget < 0.45, `unexpected remaining budget ${passedBudget}`);

    type StoredVoiceRow = typeof row & { agentCostUsd?: number; speechCostUsd?: number };
    const readStoredRow = (): StoredVoiceRow => {
      const val = mem.map.get("call") as StoredVoiceRow | undefined;
      assert.ok(val, "expected stored call row");
      return val;
    };

    // 2. After ask completes ($0.20), agentCostUsd is persisted and budgetExpiresAt is tightened
    const afterAsk = readStoredRow();
    assert.equal(afterAsk.agentCostUsd, 0.2);
    assert.equal(afterAsk.call.costUsd, 0.2);
    assert.ok(
      afterAsk.budgetExpiresAt! < initialBudgetExpiresAt,
      `expected tightened budgetExpiresAt (${afterAsk.budgetExpiresAt}) < initial (${initialBudgetExpiresAt})`,
    );

    // 3. Final ElevenLabs deadline settlement (e.g. 120s) preserves agentCostUsd instead of overwriting it
    await internal.settleEleven(afterAsk, 120, { reason: "ended" }, true);
    const afterSettle = readStoredRow();
    const settledSpeech = afterSettle.speechCostUsd!;
    assert.ok(settledSpeech > 0, "speechCostUsd must be positive");
    assert.equal(afterSettle.agentCostUsd, 0.2);
    assert.equal(
      afterSettle.call.costUsd,
      Math.round((settledSpeech + 0.2) * 1_000_000) / 1_000_000,
      "total costUsd must equal speechCostUsd + agentCostUsd",
    );

    // 4. Downward authoritative reconciliation refunds ONLY speech delta, NEVER agentCostUsd
    await internal.refundEleven(afterSettle, 60);
    const afterRefund = readStoredRow();
    assert.equal(refundedCredits.length, 1);
    const expectedRefund = Math.round((settledSpeech - afterRefund.speechCostUsd!) * 1_000_000) / 1_000_000;
    assert.equal(refundedCredits[0]!.amountUsd, expectedRefund, "refund must never include agentCostUsd");
    assert.equal(
      afterRefund.call.costUsd,
      Math.round((afterRefund.speechCostUsd! + 0.2) * 1_000_000) / 1_000_000,
      "costUsd after refund must still include agentCostUsd",
    );
  });

  it("R7: preserves legacy pre-upgrade ElevenLabs and OpenAI Realtime accumulated costUsd on reload", async () => {
    const makeVoiceHarness = (provider: "elevenlabs" | "openai", initialCostUsd: number, askCostUsd: number) => {
      const mem = makeMemoryStorage();
      const waitUntils: Promise<unknown>[] = [];
      const recordedSpendLimits: Array<number | undefined> = [];
      const tenantStub = {
        async settleUsage() {
          return { settled: true };
        },
        async correctUsageCharge() {
          return { creditedUsd: 0, balanceUsd: 100 };
        },
        async upsertVoiceCallIndex() {},
        async updateVoiceCallIndex() {},
        async releaseVoiceCall() {},
        async listEnabledWebhookTargets() {
          return [];
        },
      };
      const agentStub = {
        async startRun(input: { spendLimitUsd?: number }) {
          recordedSpendLimits.push(input.spendLimitUsd);
          return {
            id: `run_legacy_${provider}`,
            status: "completed",
            text: "ok",
            usage: { inputTokens: 10, outputTokens: 10, costUsd: askCostUsd, vmMs: 0 },
          };
        },
        async appendPassiveNote() {},
      };
      const env = {
        ADMIN_SECRET: "adm",
        VAULT_SECRET,
        AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.10",
        AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.05",
        TENANT_DO: mockDoNamespace(
          new Map<string, Record<string, unknown>>([
            ["tnt_voice", tenantStub],
            [
              "camelrun:voice-elevenlabs-index",
              {
                async upsertElevenLabsConversation() {},
                async deleteElevenLabsConversation() {},
              },
            ],
          ]),
        ),
        AGENT_DO: mockDoNamespace(new Map([["agt_voice_legacy", agentStub]])),
      } as unknown as Env;
      const ctx = {
        storage: mem.storage,
        waitUntil(p: Promise<unknown>) {
          waitUntils.push(p);
        },
      } as unknown as DurableObjectState;
      const voiceDo = new VoiceCallDO(ctx, env);
      const startedAt = Date.now() - 30_000;
      const row = {
        call: {
          id: `vc_legacy_${provider}`,
          agent: "voice-agent",
          provider,
          model: provider === "elevenlabs" ? "gemini-2.5-flash-lite" : "gpt-realtime",
          voice: "alloy",
          subject: "user_1",
          maxMinutes: 30,
          spendLimitUsd: 0.5,
          state: "live",
          startedAt,
          endedAt: null,
          expiresAt: startedAt + 300_000,
          reason: null,
          turns: 1,
          asks: 1,
          audioSeconds: 0,
          costUsd: initialCostUsd, // Legacy pre-upgrade row: costUsd > 0 with agentCostUsd & speechCostUsd both undefined
          speakers: {},
          metadata: {},
        },
        tenant: "tnt_voice",
        v2AgentId: "agt_voice_legacy",
        options: { model: provider === "elevenlabs" ? "gemini-2.5-flash-lite" : "gpt-realtime", spendLimitUsd: 0.5 },
        providerCall: `conv_legacy_${provider}`,
        providerAgent: "el_agt_1",
        platform: true,
        createdAt: startedAt,
        seq: 0,
        lines: [],
        budgetExpiresAt: startedAt + 300_000,
      };
      return { mem, waitUntils, recordedSpendLimits, voiceDo, row };
    };

    // 1. Legacy live ElevenLabs call ($0.12 prior ask_agent cost) + new ask ($0.05) + settlement
    const el = makeVoiceHarness("elevenlabs", 0.12, 0.05);
    await el.mem.storage.put("call", el.row);
    const elInternal = el.voiceDo as unknown as {
      ask(r: typeof el.row, req: string): Promise<void>;
      settleEleven(r: typeof el.row, seconds: number, by: { reason: string }, deadline?: boolean): Promise<void>;
    };
    await elInternal.ask(el.row, "second ask");
    await Promise.all(el.waitUntils);
    const elAfterAsk = el.mem.map.get("call") as typeof el.row & { agentCostUsd?: number; speechCostUsd?: number };
    // Remaining budget passed to ask_agent must deduct BOTH legacy $0.12 agent cost AND accrued speech (~$0.075)
    assert.ok(
      (el.recordedSpendLimits[0] ?? 1) < 0.35,
      `expected legacy agent cost + accrued speech subtracted from $0.50, got ${el.recordedSpendLimits[0]}`,
    );
    assert.equal(elAfterAsk.agentCostUsd, 0.17, "legacy $0.12 + new $0.05 agentCostUsd must be preserved");
    assert.equal(elAfterAsk.call.costUsd, 0.17);
    await elInternal.settleEleven(elAfterAsk, 60, { reason: "ended" }, true);
    const elAfterSettle = el.mem.map.get("call") as typeof el.row & { agentCostUsd?: number; speechCostUsd?: number };
    assert.equal(elAfterSettle.agentCostUsd, 0.17);
    assert.equal(
      elAfterSettle.call.costUsd,
      Math.round(((elAfterSettle.speechCostUsd ?? 0) + 0.17) * 1_000_000) / 1_000_000,
    );

    // 2. Legacy live OpenAI Realtime call ($0.15 prior speech cost) + new ask ($0.06) preserves speechCostUsd
    const oa = makeVoiceHarness("openai", 0.15, 0.06);
    await oa.mem.storage.put("call", oa.row);
    const oaInternal = oa.voiceDo as unknown as {
      ask(r: typeof oa.row, req: string): Promise<void>;
    };
    await oaInternal.ask(oa.row, "check status");
    await Promise.all(oa.waitUntils);
    const oaAfterAsk = oa.mem.map.get("call") as typeof oa.row & { agentCostUsd?: number; speechCostUsd?: number };
    assert.equal(oa.recordedSpendLimits[0], 0.35, "OpenAI ask budget must subtract legacy $0.15 speech cost");
    assert.equal(oaAfterAsk.speechCostUsd, 0.15, "legacy OpenAI speechCostUsd must not be lost");
    assert.equal(oaAfterAsk.agentCostUsd, 0.06);
    assert.equal(oaAfterAsk.call.costUsd, 0.21, "total costUsd must equal legacy speech ($0.15) + agent ($0.06)");
  });
});

describe("B6: CamelfsLineageDO restore rechecks expectedCommit after awaited VM shutdown", () => {
  it("returns 409 cas_conflict if ref head advances while VM shutdown is awaited", async () => {
    let refHead = "commit_initial";
    let refTree = "tree_initial";
    let stopCalled = false;

    const ctx = {
      storage: {
        kv: {
          get() {
            return undefined;
          },
          put() {},
        },
        sql: {
          exec() {
            return { toArray: () => [], one: () => ({}), rowsWritten: 0 };
          },
        },
        transactionSync<T>(fn: () => T): T {
          return fn();
        },
      },
    } as unknown as DurableObjectState;

    const lineageDo = new CamelfsLineageDO(ctx, {} as Env);
    const internal = lineageDo as unknown as {
      requireLineage: () => { lineage: string };
      resolveCommit: (hash: string) => Promise<{ commit: { tree: string } }>;
      getRefRow: (ref: string) => {
        name: string;
        commit_hash: string;
        tree_hash: string;
        lease_holder: string | null;
        lease_expires_at: number;
      } | null;
      getRunningVmByRef: (ref: string) => { vm_id: string; holder: string; lease_expires_at: number } | null;
      stopVmInternal: (vmId: string, flush: boolean, opts: { force: boolean }) => Promise<void>;
    };

    internal.requireLineage = () => ({ lineage: "lin_r6" });
    internal.resolveCommit = async () => ({ commit: { tree: "tree_target" } });
    internal.getRefRow = (name) => ({
      name,
      commit_hash: refHead,
      tree_hash: refTree,
      lease_holder: null,
      lease_expires_at: 0,
    });
    internal.getRunningVmByRef = () =>
      stopCalled
        ? null
        : { vm_id: "vm_r6_1", holder: "holder_a", lease_expires_at: Date.now() + 60_000 };
    internal.stopVmInternal = async () => {
      stopCalled = true;
      // Simulate concurrent commit advancing the ref while stopVmInternal is awaited!
      refHead = "commit_concurrent_write";
      refTree = "tree_concurrent_write";
    };

    await assert.rejects(
      () =>
        lineageDo.restore({
          ref: "refs/heads/main",
          targetCommit: "commit_old",
          expectedCommit: "commit_initial",
          holder: "holder_a",
        }),
      (err: unknown) => {
        const e = err as { status?: number; code?: string };
        return e.status === 409 && e.code === "cas_conflict";
      },
    );
    assert.equal(stopCalled, true);
    assert.equal(refHead, "commit_concurrent_write", "restore must not overwrite moved ref head");
  });
});

describe("B7: workflow nested cached step replay and wf.agent() reentrant deadlock guard", () => {
  function makeInProcessCodemodeRemote(): CodemodeRemote {
    return {
      async execute(request, exchange) {
        let nextCallId = 1;
        const callGlobal = (name: string, spread: boolean) => async (...args: unknown[]) => {
          const id = nextCallId++;
          const rawArgs = spread ? JSON.stringify(args) : args.length ? JSON.stringify(args[0]) : undefined;
          const reply = await exchange([{ type: "call", id, target: "global", name, args: rawArgs }]);
          if (!reply || reply.type !== "result") {
            throw new Error("Remote sandbox stopped");
          }
          if (!reply.ok) {
            throw new Error(reply.payload ?? "Host call failed");
          }
          return reply.payload === undefined ? undefined : JSON.parse(reply.payload);
        };
        const names = request.data.globals.map((g) => g.name);
        const vals = request.data.globals.map((g) => callGlobal(g.name, g.spread));
        try {
          const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
            ...args: string[]
          ) => (...vals: unknown[]) => Promise<unknown>;
          const fn = new AsyncFunction(...names, request.data.code);
          const value = await fn(...vals);
          await exchange([
            {
              type: "done",
              ok: true,
              value: value === undefined ? undefined : JSON.stringify(value),
              writes: "[]",
            },
          ]);
        } catch (err) {
          await exchange([
            {
              type: "done",
              ok: false,
              error: JSON.stringify({
                name: err instanceof Error ? err.name : "Error",
                message: err instanceof Error ? err.message : String(err),
              }),
            },
          ]);
        }
      },
    };
  }

  it("replays nested wf.step() without desyncing subsequent sibling steps", async () => {
    const cache = new Map<string, unknown>();
    let innerCalls = 0;
    let bashCalls = 0;
    let siblingCalls = 0;

    const code = `
      const outer = await wf.step("outer", async () => {
        const inner = await wf.step("inner", async () => {
          return await wf.tool("count_inner", {});
        });
        const sh = await wf.bash("echo hi");
        return inner.n + ":" + sh.out;
      });
      const sibling = await wf.step("sibling", async () => {
        return await wf.tool("count_sibling", {});
      });
      return { outer, sibling: sibling.n };
    `;

    const callbacks = {
      getCachedStep: (scope: string, key: string) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope: string, key: string, val: unknown) => {
        cache.set(`${scope}:${key}`, val);
      },
      runAgentStep: async () => ({ text: "unused" }),
      runBashStep: async () => {
        bashCalls++;
        return { out: `bash-${bashCalls}` };
      },
      runCommitStep: async () => ({ commit: "c1" }),
      runToolStep: async (name: string) => {
        if (name === "count_inner") return { n: ++innerCalls };
        if (name === "count_sibling") return { n: ++siblingCalls };
        throw new Error(`unexpected tool ${name}`);
      },
    };

    const run1 = await executeAgentWorkflow("wf_1", "wf:nested-r6", code, callbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(run1.status, "completed", run1.error?.message);
    assert.deepEqual(run1.result, { outer: "1:bash-1", sibling: 1 });
    assert.equal(innerCalls, 1);
    assert.equal(bashCalls, 1);
    assert.equal(siblingCalls, 1);

    // Replay with the same scope: outer AND sibling must BOTH hit cache (zero re-execution)
    const run2 = await executeAgentWorkflow("wf_2", "wf:nested-r6", code, callbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(run2.status, "completed", run2.error?.message);
    assert.deepEqual(run2.result, { outer: "1:bash-1", sibling: 1 });
    assert.equal(innerCalls, 1, "nested inner step must not re-run");
    assert.equal(bashCalls, 1, "nested bash step must not re-run");
    assert.equal(siblingCalls, 1, "sibling step after cached nested step must hit cache");
    assert.equal(run2.stepsExecuted, 0);
    assert.equal(run2.cachedSteps, 2);
  });

  it("wf.sleep waits the time it reports, up to WF_SLEEP_MAX_MS per call, and says when it shortened a request", async () => {
    const { WF_SLEEP_MAX_MS } = await import("../worker/src/workflows.ts");
    // A timer can fire up to about 1 ms early as measured by Date.now() (libuv rounds its monotonic clock to whole
    // milliseconds); CI once saw sleptMs 9999 for a 10 000 ms wait. Allow that much, and no more.
    const TIMER_SLACK_MS = 2;
    // The clamp is tested at a lowered maximum so the test waits about 1.3 s instead of 12.5 s; the last part checks
    // that without the override a call is clamped to WF_SLEEP_MAX_MS.
    const maxMs = 1_000;
    const shortMs = 300;
    const cache = new Map<string, unknown>();
    const callbacks = {
      getCachedStep: (scope: string, key: string) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope: string, key: string, val: unknown) => {
        cache.set(`${scope}:${key}`, val);
      },
      runAgentStep: async () => ({ text: "unused" }),
      runBashStep: async () => ({ out: "unused" }),
      runCommitStep: async () => ({ commit: "c1" }),
      runToolStep: async () => ({}),
    };
    const code = (longMs: number) => `
      const t0 = Date.now();
      const short = await wf.sleep(${shortMs});
      const t1 = Date.now();
      const long = await wf.sleep(${longMs});
      const t2 = Date.now();
      const none = await wf.sleep(-3);
      return { short, long, none, shortElapsed: t1 - t0, longElapsed: t2 - t1 };
    `;
    const longMs = maxMs + 5_000;
    const run = await executeAgentWorkflow("wf_sleep_1", "wf:sleep-reported", code(longMs), callbacks, {
      remote: makeInProcessCodemodeRemote,
      sleepMaxMs: maxMs,
    });
    assert.equal(run.status, "completed", run.error?.message);
    const r = run.result as {
      short: { sleptMs: number; requestedMs?: number };
      long: { sleptMs: number; requestedMs?: number };
      none: { sleptMs: number; requestedMs?: number };
      shortElapsed: number;
      longElapsed: number;
    };
    // Before: the wait was capped at 2 s while the result reported the full request. Now the reported time is the
    // measured wait: at least what was asked (less timer slack), and within what the script itself saw.
    assert.ok(r.short.sleptMs >= shortMs - TIMER_SLACK_MS, `sleptMs ${r.short.sleptMs}`);
    assert.ok(r.short.sleptMs <= r.shortElapsed, `reported ${r.short.sleptMs} ms, the script saw ${r.shortElapsed} ms`);
    assert.equal(r.short.requestedMs, undefined);
    // A request over the maximum waits the maximum, says so, and names what was asked.
    assert.ok(r.long.sleptMs >= maxMs - TIMER_SLACK_MS, `sleptMs ${r.long.sleptMs}`);
    assert.ok(r.long.sleptMs <= r.longElapsed, `reported ${r.long.sleptMs} ms, the script saw ${r.longElapsed} ms`);
    assert.ok(r.longElapsed < longMs, `the script waited ${r.longElapsed} ms, the full request`);
    assert.equal(r.long.requestedMs, longMs);
    assert.equal(r.none.requestedMs, undefined);
    assert.ok(r.none.sleptMs < 50);
    assert.equal(run.stepsExecuted, 3);

    // A replay returns the cached results without waiting again.
    const started = Date.now();
    const replay = await executeAgentWorkflow("wf_sleep_2", "wf:sleep-reported", code(longMs), callbacks, {
      remote: makeInProcessCodemodeRemote,
      sleepMaxMs: maxMs,
    });
    assert.equal(replay.status, "completed", replay.error?.message);
    assert.equal(replay.cachedSteps, 3);
    assert.equal(replay.stepsExecuted, 0);
    assert.deepEqual((replay.result as typeof r).long, r.long);
    assert.ok(Date.now() - started < maxMs, "a replayed sleep does not wait");

    // Without the override a call is clamped to WF_SLEEP_MAX_MS. The step key holds the clamped wait, so a cache that
    // answers every lookup shows it without sleeping 10 s.
    const keys: string[] = [];
    const answering = {
      ...callbacks,
      getCachedStep: (_scope: string, key: string) => {
        keys.push(key);
        return { sleptMs: 0 };
      },
    };
    const clamped = await executeAgentWorkflow("wf_sleep_3", "wf:sleep-default", code(WF_SLEEP_MAX_MS + 5_000), answering, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(clamped.status, "completed", clamped.error?.message);
    const sleepKey = (ms: number) => createHash("sha256").update(JSON.stringify({ ms })).digest("hex").slice(0, 16);
    assert.deepEqual(keys, [`s0:sleep:${sleepKey(shortMs)}`, `s1:sleep:${sleepKey(WF_SLEEP_MAX_MS)}`, `s2:sleep:${sleepKey(0)}`]);
  });

  it("R7: replays parallel wf.step() and sibling branches without repeating completed side effects", async () => {
    const cache = new Map<string, unknown>();
    let slowCalls = 0;
    let fastCalls = 0;
    let afterCalls = 0;

    const code = `
      const [slowRes, fastRes] = await wf.parallel([
        () => wf.step("slow_branch", async () => {
          await wf.sleep(40);
          return await wf.tool("slow_side_effect", {});
        }),
        () => wf.tool("fast_side_effect", {}),
      ]);
      const after = await wf.tool("after_parallel", {});
      return { slowRes, fastRes, after };
    `;

    const callbacks = {
      getCachedStep: (scope: string, key: string) => cache.get(`${scope}:${key}`),
      putCachedStep: (scope: string, key: string, val: unknown) => {
        cache.set(`${scope}:${key}`, val);
      },
      runAgentStep: async () => ({ text: "unused" }),
      runBashStep: async () => ({ out: "unused" }),
      runCommitStep: async () => ({ commit: "c1" }),
      runToolStep: async (name: string) => {
        if (name === "slow_side_effect") return { slow: ++slowCalls };
        if (name === "fast_side_effect") return { fast: ++fastCalls };
        if (name === "after_parallel") return { after: ++afterCalls };
        throw new Error(`unexpected tool ${name}`);
      },
    };

    const run1 = await executeAgentWorkflow("wf_par_1", "wf:parallel-r7", code, callbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(run1.status, "completed", run1.error?.message);
    assert.deepEqual(run1.result, {
      slowRes: { slow: 1 },
      fastRes: { fast: 1 },
      after: { after: 1 },
    });
    assert.equal(slowCalls, 1);
    assert.equal(fastCalls, 1);
    assert.equal(afterCalls, 1);

    // Replay: slow_branch, fast_side_effect, AND after_parallel must ALL hit cache with zero side-effect repeats!
    const run2 = await executeAgentWorkflow("wf_par_2", "wf:parallel-r7", code, callbacks, {
      remote: makeInProcessCodemodeRemote,
    });
    assert.equal(run2.status, "completed", run2.error?.message);
    assert.deepEqual(run2.result, {
      slowRes: { slow: 1 },
      fastRes: { fast: 1 },
      after: { after: 1 },
    });
    assert.equal(slowCalls, 1, "slow_side_effect must not re-run on replay");
    assert.equal(fastCalls, 1, "fast_side_effect must not re-run on replay");
    assert.equal(afterCalls, 1, "after_parallel must not re-run on replay");
    assert.equal(run2.stepsExecuted, 0);
    assert.equal(run2.cachedSteps, 3);
  });

  it("a step longer than the script's own time limit completes; the script's own time and the whole workflow are still bounded", async () => {
    // Production before 2026-12-08: the script's 120 s was wall clock with its steps included, so `wf.bash("sleep 600",
    // { timeoutSeconds: 700 })` failed at 120 s ("Execution timed out after 120000 ms"). Here at 300 ms scale.
    const scriptMs = 300;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const bashMs: number[] = [];
    const callbacks = {
      getCachedStep: () => undefined,
      putCachedStep: () => {},
      runAgentStep: async () => {
        await sleep(2 * scriptMs);
        return { text: "agent done" };
      },
      runBashStep: async (command: string, opts?: Record<string, unknown>) => {
        const ms = Number(command);
        bashMs.push(ms);
        await sleep(ms);
        return { exitCode: 0, stdout: `slept ${ms}`, stderr: "", timeoutSeconds: opts?.timeoutSeconds };
      },
      runCommitStep: async () => ({ commit: "c1" }),
      runToolStep: async () => {
        await sleep(2 * scriptMs);
        return { ok: true };
      },
    };

    // One step past the limit, then parallel steps that overlap and together outlast it several times, then agent
    // and tool steps: all complete.
    const long = await executeAgentWorkflow(
      "wf_long_1",
      "wf:long-step",
      `const a = await wf.bash("${4 * scriptMs}", { timeoutSeconds: 700 });
       const [b, c] = await wf.parallel([() => wf.bash("${3 * scriptMs}"), () => wf.bash("${5 * scriptMs}")]);
       const d = await wf.agent("go");
       const e = await wf.tool("t", {});
       return [a.stdout, b.stdout, c.stdout, a.timeoutSeconds, d.text, e.ok];`,
      callbacks,
      { remote: makeInProcessCodemodeRemote, timeoutMs: scriptMs },
    );
    assert.equal(long.status, "completed", long.error?.message);
    assert.deepEqual(long.result, [`slept ${4 * scriptMs}`, `slept ${3 * scriptMs}`, `slept ${5 * scriptMs}`, 700, "agent done", true]);

    // wf.sleep is the script's own time: a script that only sleeps ends at the limit.
    const t0 = Date.now();
    const sleeper = await executeAgentWorkflow(
      "wf_long_2",
      "wf:sleep-loop",
      `for (;;) await wf.sleep(50);`,
      callbacks,
      { remote: makeInProcessCodemodeRemote, timeoutMs: scriptMs },
    );
    assert.equal(sleeper.status, "failed");
    assert.match(sleeper.error?.message ?? "", /Workflow script time limit: the script ran 0\.3 s outside its steps/);
    assert.ok(Date.now() - t0 < 5 * scriptMs, `the sleeping script ran ${Date.now() - t0} ms`);

    // Time between steps adds up across steps: 4 gaps of 100 ms pass a 300 ms limit although no gap does.
    const gaps = await executeAgentWorkflow(
      "wf_long_3",
      "wf:gaps",
      `for (let i = 0; i < 10; i++) { await wf.sleep(100); await wf.bash("10"); } return "too far";`,
      callbacks,
      { remote: makeInProcessCodemodeRemote, timeoutMs: scriptMs },
    );
    assert.equal(gaps.status, "failed");
    assert.match(gaps.error?.message ?? "", /Workflow script time limit/);

    // The whole workflow, steps included, is bounded.
    const wall = await executeAgentWorkflow(
      "wf_long_4",
      "wf:wall",
      `for (;;) await wf.bash("100");`,
      callbacks,
      { remote: makeInProcessCodemodeRemote, timeoutMs: scriptMs, maxWallMs: 3 * scriptMs },
    );
    assert.equal(wall.status, "failed");
    assert.match(wall.error?.message ?? "", /Workflow time limit: the workflow ran 0\.9 s, steps included/);
  });

  it("rejects wf.agent() immediately when invoked from inside an active run on the same agent", async () => {
    const ctx = {
      storage: {
        sql: {
          exec() {
            return { toArray: () => [], one: () => ({}), rowsWritten: 0 };
          },
        },
      },
      waitUntil() {},
    } as unknown as DurableObjectState;

    const agentDo = new AgentDO(ctx, {} as Env);
    const internal = agentDo as unknown as {
      ensureSql: () => void;
      requireConfig: () => { id: string };
      ensurePiEngine: () => {
        executeBashStep: () => Promise<unknown>;
        executeCommitStep: () => Promise<unknown>;
        executeRegisteredTool: () => Promise<unknown>;
      };
      enqueueOrRunPi: () => Promise<unknown>;
      executeWorkflowInternal: (
        body: { code: string; idempotencyKey?: string },
        insideActiveRun: boolean,
      ) => Promise<{ status: string; error: { code: string; message: string } | null }>;
    };

    let enqueueCalled = false;
    internal.ensureSql = () => {};
    internal.requireConfig = () => ({ id: "agt_wf_reentrant" });
    internal.ensurePiEngine = () => ({
      executeBashStep: async () => ({}),
      executeCommitStep: async () => ({}),
      executeRegisteredTool: async () => ({}),
    });
    internal.enqueueOrRunPi = async () => {
      enqueueCalled = true;
      return { id: "run_should_not_run", status: "completed", text: "", output: null };
    };

    // Pass a fake CODEMODE_SANDBOX binding backed by our in-process remote
    (agentDo as unknown as { env: Env }).env = {
      CODEMODE_SANDBOX: {
        getByName: () => makeInProcessCodemodeRemote(),
      },
    } as unknown as Env;

    const summary = await internal.executeWorkflowInternal(
      { code: `return await wf.agent("self deadlock");` },
      true,
    );
    assert.equal(summary.status, "failed");
    assert.match(summary.error?.message ?? "", /cannot be called from inside an active run/);
    assert.equal(enqueueCalled, false, "must reject before enqueuing a self-deadlocking run");
  });
});

describe("B8: HTTP 429 webhook retries, Slack v0:ts:body signatures, and async channel replies", () => {
  async function webhookFixture() {
    const secret = crypto.randomUUID();
    const sealedSecret = await sealSecret(secret, VAULT_SECRET);
    const targets: Array<Omit<WebhookTargetRecord, "events"> & { events: unknown; enabled?: boolean }> = [
      { id: "wh_1", url: "https://hooks.example.com/events", events: ["*"], enabled: true, sealedSecret },
    ];
    const batches: WebhookDeliveryResult[][] = [];
    const updates: Array<{ id: string; patch: WebhookPatch }> = [];
    const tenant = {
      async listEnabledWebhookTargets() { return targets.filter(hook => hook.enabled !== false); },
      async getWebhookTarget(id: string) { return targets.find(hook => hook.id === id) ?? null; },
      async updateWebhook(id: string, patch: WebhookPatch) {
        updates.push({ id, patch });
        const hook = targets.find(hook => hook.id === id);
        if (!hook) return null;
        Object.assign(hook, patch);
        return { id, url: hook.url, enabled: hook.enabled, events: hook.events, createdAt: 1 };
      },
      async recordWebhookDeliveries(results: WebhookDeliveryResult[]) { batches.push(results); },
    };
    const item: Extract<QueueMessagePayload, { kind: "webhook" }> = {
      kind: "webhook", tenantId: "tnt_wh", eventType: "run.completed", eventId: "evt_1",
      createdAt: Date.now(), payload: { ok: true },
    };
    const env = {
      VAULT_SECRET, CAMELFS_BACKEND: "cloudflare", TENANT_DO: mockDoNamespace(new Map([[item.tenantId, tenant]])),
    } as unknown as Env;
    return { env, item, tenant, targets, batches, updates, secret };
  }

  it("preserves signed voice call IDs and resolves a caller-supplied session key across the queue", async t => {
    const { env, item, targets, secret } = await webhookFixture();
    targets.push({ ...targets[0]!, id: "wh_2", schemaVersion: "v3" });
    const queued: typeof item[] = [];
    const voice = new VoiceCallDO({} as DurableObjectState, {
      ...env, EVENTS_QUEUE: { send: async (message: typeof item) => { queued.push(structuredClone(message)); } },
    } as unknown as Env) as unknown as { emitEvent(row: unknown, type: string, data: object): Promise<void> };
    const row = { tenant: item.tenantId, v2AgentId: "agt_1", call: { id: "vc_1", agent: "writer", provider: "openai" } };
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    for (const [type, projected] of Object.entries({
      "voice.session.started": "voice.call.started", "voice.session.ended": "voice.call.ended",
      "voice.utterance": "voice.utterance", "voice.agent.replied": "voice.session.replied", "usage.recorded": "usage.recorded",
    })) {
      const extra = type === "usage.recorded" ? { agentId: row.v2AgentId } : {};
      await voice.emitEvent(row, type, extra);
      const event = queued.shift()!;
      send.mock.resetCalls();
      await deliverWebhookMessage(env, event);
      const bodies = [];
      for (const call of send.mock.calls) {
        const init = call.arguments[1];
        const payload = init?.body;
        assert.ok(typeof payload === "string");
        const headers = new Headers(init?.headers);
        const verified = await verifyWebhook({ payload, signature: headers.get("X-CamelRun-Signature"), secret });
        assert.equal(headers.get("X-CamelRun-Event"), verified.type);
        bodies.push(payload);
      }
      const body = (type: string, data: object) => JSON.stringify({
        id: event.eventId, type, tenantId: item.tenantId, createdAt: event.createdAt, data,
      });
      assert.deepEqual(bodies.sort(), [
        body(type, { provider: "openai", session: "vc_1", agent: "writer", ...extra }),
        body(projected, { provider: "openai", callId: "vc_1", sessionId: "agt_1" }),
      ].sort());
    }
  });

  it("signs each schema over the same event ID on initial delivery and retry", async t => {
    const { env, item, targets, secret, batches } = await webhookFixture();
    targets.push({ ...targets[0]!, id: "wh_2", schemaVersion: "v3", events: ["session.dream_completed"] });
    targets.push({ ...targets[0]!, id: "wh_3", schemaVersion: "v3", events: ["agent.dream_completed"] });
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    const payload = { agentId: "agt_1", definition: "writer", metadata: { agentId: "opaque" } };
    const event = { ...item, payload, eventType: "agent.dream_completed" };
    for (const attempt of [1, 2]) {
      send.mock.resetCalls();
      await deliverWebhookMessage(env, event, true, attempt);
      assert.deepEqual(batches.at(-1)!.map(r => r.webhookId).sort(), ["wh_1", "wh_2"]);
      assert.equal(send.mock.callCount(), 2);
      for (const call of send.mock.calls) {
        const init = call.arguments[1];
        const headers = new Headers(init?.headers);
        const raw = init?.body;
        assert.ok(typeof raw === "string");
        const envelope = await verifyWebhook({ payload: raw, signature: headers.get("X-CamelRun-Signature"), secret });
        assert.equal(headers.get("X-CamelRun-Event"), envelope.type);
        assert.equal(headers.get("X-CamelRun-Delivery"), item.eventId);
        assert.equal(envelope.id, item.eventId);
        if (envelope.type === event.eventType) {
          assert.equal(raw, JSON.stringify({ id: item.eventId, type: event.eventType, tenantId: item.tenantId, createdAt: item.createdAt, data: payload }));
        } else {
          assert.equal(envelope.type, "session.dream_completed");
          assert.deepEqual(envelope.data, { sessionId: "agt_1", agent: "writer", metadata: payload.metadata });
        }
      }
    }
  });

  it("delivers matching webhooks when an old TenantDO returns malformed events", async t => {
    const { env, item, targets, batches } = await webhookFixture();
    const { url, sealedSecret } = targets[0]!;
    const subscriptions = {
      single: "run.completed", number: 5, object: { length: 1 }, mixed: ["run.completed", 7, ""], blank: "   ", all: ["*"],
    };
    targets.splice(0, 1, ...Object.entries(subscriptions).map(([id, events]) => ({ id, events, url: `${url}/${id}`, sealedSecret })));
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    const warn = t.mock.method(console, "warn", () => {});
    for (const eventType of ["run.completed", "run.completed", "run.failed"]) {
      send.mock.resetCalls();
      warn.mock.resetCalls();
      await deliverWebhookMessage(env, { ...item, eventType }, true);
      const expected = eventType === "run.failed" ? ["all"] : ["all", "mixed", "single"];
      assert.deepEqual(send.mock.calls.map(call => String(call.arguments[0])).sort(), expected.map(id => `${url}/${id}`));
      assert.deepEqual(batches.at(-1)!.map(r => r.webhookId).sort(), expected);
      assert.deepEqual(warn.mock.calls.map(call => call.arguments), ["number", "object", "blank"].map(webhookId => [{
        message: "Webhook skipped: its events are not a list of event types", webhookId,
        tenantId: item.tenantId, eventId: item.eventId, eventType,
      }]));
    }
  });

  it("delivers a hook with missing events and skips one with null events from an old tenant", async t => {
    const { env, item, targets, batches } = await webhookFixture();
    const hook = targets[0]!;
    hook.events = undefined;
    targets.push({ ...hook, id: "wh_null", events: null });
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    const warn = t.mock.method(console, "warn", () => {});
    await deliverWebhookMessage(env, item);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(batches.flat().map(r => r.webhookId), [hook.id]);
    assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]?.webhookId), ["wh_null"]);
  });

  it("validates the events supplied at webhook creation", () => {
    const names = ["run.completed", " run.failed "];
    assert.equal(parseWebhookEvents(names), names);
    for (const value of [undefined, null, []]) assert.deepEqual(parseWebhookEvents(value), ["*"]);
    for (const value of ["run.completed", 5, {}, true, [1], [""], ["  "], [null], ["ok", 2]]) {
      assert.throws(() => parseWebhookEvents(value), (err: unknown) =>
        err instanceof ApiError && err.status === 400 && err.code === "invalid_request" &&
        err.message === 'events must be an array of event type strings, such as ["run.completed"]. Leave it out to get every event.');
    }
  });

  it("rejects v3 on deferred objects before legacy create or WebSocket upgrade", async () => {
    const tenantId = "tnt_old";
    const key = await mintTenantApiKey(tenantId);
    const headers = { Authorization: `Bearer ${key.token}` };
    const paths: string[] = [];
    let writes = 0;
    const tenant = {
      verifyApiKey: () => ({ tenantId, keyId: key.id, scopes: ["*"] }),
      authorizeAndPrepareRun: () => ({ agentId: "agt_old", auth: { kind: "tenant", tenantId } }),
      createWebhook() { writes++; },
      createVersionedWebhook() { throw new Error('RPC receiver does not implement the method "createVersionedWebhook"'); },
    };
    const agent = { fetch(req: Request) {
      paths.push(new URL(req.url).pathname);
      return new Response(null, { status: 404 });
    } };
    const env = {
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenant]])),
      AGENT_DO: mockDoNamespace(new Map([["agt_old", agent]])),
    } as unknown as Env;
    for (const req of [
      new Request("https://fixture.test/v2/webhooks", { method: "POST", headers,
        body: JSON.stringify({ url: "https://hooks.example.com/events", schemaVersion: "v3" }) }),
      new Request("https://fixture.test/v2/agents/agt_old/ws?schema=v3", { headers: { ...headers, Upgrade: "websocket" } }),
    ]) {
      const res = await app.fetch(req, env, {} as ExecutionContext);
      assert.equal(res.status, 503);
      assert.match(await res.text(), /do_update_pending/);
    }
    assert.equal(writes, 0);
    assert.deepEqual(paths, ["/ws/v3"]);
  });

  it("passes only validated events to an old TenantDO on webhook creation", async () => {
    const tenantId = "tnt_old";
    const key = await mintTenantApiKey(tenantId);
    const inputs: unknown[] = [];
    const tenant = {
      verifyApiKey: () => ({ tenantId, keyId: key.id, scopes: ["*"] }),
      createWebhook(input: { events?: unknown }) { inputs.push(input.events); return {}; },
    };
    const env = { TENANT_DO: mockDoNamespace(new Map([[tenantId, tenant]])) } as unknown as Env;
    for (const [events, status] of [["run.completed", 400], [undefined, 201], [null, 201], [[], 201], [["run.completed"], 201]] as const) {
      const res = await app.fetch(new Request("https://fixture.test/v2/webhooks", {
        method: "POST", headers: { Authorization: `Bearer ${key.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://hooks.example.com/events", events }),
      }), env, {} as ExecutionContext);
      assert.equal(res.status, status);
    }
    assert.deepEqual(inputs, [["*"], ["*"], ["*"], ["run.completed"]]);
  });

  it("normalises usable stored event names and preserves opt-in subscriptions", () => {
    const cases: [unknown, string[] | null, boolean][] = [
      [undefined, null, true], [null, null, false], [true, null, false], [5, null, false],
      [{ length: 1 }, null, false], ["   ", null, false], [[7, "", " "], null, false],
      [[], [], true], [["*"], ["*"], true], ["run.completed", ["run.completed"], true],
      [["run.completed", 7, ""], ["run.completed"], true], [" run.completed ", [" run.completed "], false],
    ];
    for (const [value, stored, matches] of cases) {
      assert.deepEqual(storedWebhookEvents(value), stored);
      assert.equal(webhookSubscribes(value, "run.completed"), matches);
      assert.equal(webhookSubscribes(value, "usage.tool_recorded"), false);
    }
    assert.equal(webhookSubscribes([7, "usage.tool_recorded"], "usage.tool_recorded"), true);
  });

  const apiError = (status: number, code: string) => (err: unknown) =>
    err instanceof ApiError && err.status === status && err.code === code;

  it("parseRetryAfterMs parses seconds and HTTP-dates with clamping", () => {
    assert.equal(parseRetryAfterMs("12"), 12_000);
    assert.equal(parseRetryAfterMs("0"), 1_000);
    assert.equal(parseRetryAfterMs("999999"), MAX_WEBHOOK_RETRY_AFTER_MS);
    const now = 1_700_000_000_000;
    const futureDate = new Date(now + 45_000).toUTCString();
    assert.equal(parseRetryAfterMs(futureDate, now), 45_000);
    assert.equal(parseRetryAfterMs("invalid"), undefined);
    assert.equal(parseRetryAfterMs(null), undefined);
  });

  it("treats HTTP 429 as retryable with Retry-After in deliverWebhookMessage, deliverChannelReplyMessage, and queue consumer", async (t) => {
    const send = t.mock.method(globalThis, "fetch", async () => {
      return new Response("slow down", {
        status: 429,
        headers: { "Retry-After": "17" },
      });
    });

    const { env, item: webhookItem, targets, batches } = await webhookFixture();

    await assert.rejects(
      () => deliverWebhookMessage(env, webhookItem, false),
      (err: unknown) =>
        err instanceof WebhookRetryableError && err.status === 429 && err.retryAfterMs === 17_000,
    );

    const channelItem: Extract<QueueMessagePayload, { kind: "channel_reply" }> = {
      kind: "channel_reply",
      tenantId: "tnt_wh",
      channelId: "ch_429",
      channelKind: "http",
      outboundUrl: "https://hooks.example.com/reply",
      sealedSecret: targets[0]!.sealedSecret,
      threadId: "default",
      agentId: "agt_wh",
      runId: "run_wh",
      replyText: "hello",
    };

    await assert.rejects(
      () => deliverChannelReplyMessage(env, channelItem),
      (err: unknown) =>
        err instanceof WebhookRetryableError && err.status === 429 && err.retryAfterMs === 17_000,
    );

    const retryCalls: Array<{ delaySeconds?: number } | undefined> = [];
    const batch = {
      messages: [channelItem, webhookItem].map((body) => ({
        body, attempts: 2,
        ack() { assert.fail("429 must not be acked"); },
        retry(opts?: { delaySeconds?: number }) { retryCalls.push(opts); },
      })),
    } as unknown as MessageBatch<QueueMessagePayload>;
    await processEventsQueueBatch(batch, env);
    assert.deepEqual(retryCalls, [{ delaySeconds: 17 }, { delaySeconds: 17 }]);
    send.mock.mockImplementation(async () => new Response(null, { status: 200 }));
    const ack = t.mock.fn();
    const retry = t.mock.fn();
    await processEventsQueueBatch({
      messages: [{ body: webhookItem, attempts: 3, ack, retry }],
    } as unknown as MessageBatch<QueueMessagePayload>, env);
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(retry.mock.callCount(), 0);
    const delivery = { webhookId: "wh_1", url: "https://hooks.example.com/events", eventId: webhookItem.eventId, eventType: webhookItem.eventType };
    assert.deepEqual(batches.map(batch => batch.map(({ at, durationMs, ...result }) => {
      assert.ok(at >= webhookItem.createdAt && at <= Date.now());
      assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
      return result;
    })), [
      [{ ...delivery, ok: false, status: 429, error: "http_429", attempt: 1 }],
      [{ ...delivery, ok: false, status: 429, error: "http_429", attempt: 2 }],
      [{ ...delivery, ok: true, status: 200, error: null, attempt: 3 }],
    ]);
  });

  it("records a non-required 404 and acknowledges the queue message", async (t) => {
    const { env, item, batches } = await webhookFixture();
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
    const ack = t.mock.fn();
    const retry = t.mock.fn();
    await processEventsQueueBatch({
      messages: [{ body: item, attempts: 1, ack, retry }],
    } as unknown as MessageBatch<QueueMessagePayload>, env);
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(retry.mock.callCount(), 0);
    assert.deepEqual(batches.map(batch => batch.map(({ ok, status, error }) => ({ ok, status, error }))), [
      [{ ok: false, status: 404, error: "http_404" }],
    ]);
  });

  it("records a deadline abort as timeout and an independent request failure as network", async (t) => {
    const { env, item, batches } = await webhookFixture();
    const timeout = new DOMException("deadline", "TimeoutError");
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      assert.equal(ms, 10_000);
      const controller = new AbortController();
      setTimeout(() => controller.abort(timeout), 1);
      return controller.signal;
    });
    const send = t.mock.method(globalThis, "fetch", (_input: RequestInfo, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        const signal = init.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    await assert.rejects(() => deliverWebhookMessage(env, item), err => err === timeout);
    const network = new DOMException("connection interrupted", "AbortError");
    send.mock.mockImplementation(async () => { throw network; });
    await assert.rejects(() => deliverWebhookMessage(env, item), err => err === network);
    assert.deepEqual(batches.map(batch => batch.map(({ ok, status, error }) => ({ ok, status, error }))), [
      [{ ok: false, status: null, error: "timeout" }],
      [{ ok: false, status: null, error: "network" }],
    ]);
  });

  it("keeps success and Retry-After when an older TenantDO rejects the recording RPC", async (t) => {
    const { env, item, tenant } = await webhookFixture();
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(tenant, "recordWebhookDeliveries", async () => {
      throw new Error('RPC receiver does not implement the method "recordWebhookDeliveries"');
    });
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    await deliverWebhookMessage(env, item);
    send.mock.mockImplementation(async () => new Response(null, { status: 503, headers: { "Retry-After": "11" } }));
    await assert.rejects(() => deliverWebhookMessage(env, item),
      err => err instanceof WebhookRetryableError && err.status === 503 && err.retryAfterMs === 11_000);
    assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]?.message),
      ["Webhook delivery record failed", "Webhook delivery record failed"]);
  });

  it("throws the first failure to happen, not the first hook's, so a fast 429 keeps its Retry-After", async (t) => {
    const { env, item, targets, batches } = await webhookFixture();
    targets.unshift({ ...targets[0]!, id: "wh_slow", url: "https://slow.example.com/events" });
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("slow.example.com")) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return new Response(null, { status: 500 });
      }
      return new Response(null, { status: 429, headers: { "Retry-After": "300" } });
    });
    await assert.rejects(() => deliverWebhookMessage(env, item), (error: unknown) =>
      error instanceof WebhookRetryableError && error.status === 429 && error.retryAfterMs === 300_000);
    // Both sends finished and were recorded before the error was thrown.
    assert.deepEqual(batches[0]!.map((result) => result.error).sort(), ["http_429", "http_500"]);
  });

  it("records a working webhook's success at most once a minute, and every failure", async (t) => {
    const { env, item, targets, batches } = await webhookFixture();
    const hook = targets[0]!;
    let status = 200;
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));

    // It worked 10 seconds ago: nothing to record, no TenantDO call.
    hook.lastDeliveryAt = hook.lastSuccessAt = Date.now() - 10_000;
    await deliverWebhookMessage(env, item);
    assert.equal(batches.length, 0);
    // It worked over a minute ago: recorded.
    hook.lastDeliveryAt = hook.lastSuccessAt = Date.now() - WEBHOOK_SUCCESS_RECORD_MS - 1;
    await deliverWebhookMessage(env, item);
    assert.equal(batches.length, 1);
    // The last attempt failed: the success that follows is recorded at once.
    hook.lastSuccessAt = Date.now() - 20_000;
    hook.lastDeliveryAt = Date.now() - 10_000;
    await deliverWebhookMessage(env, item);
    assert.equal(batches.length, 2);
    // A failure is always recorded, however recent the last success.
    hook.lastDeliveryAt = hook.lastSuccessAt = Date.now() - 10_000;
    status = 404;
    await deliverWebhookMessage(env, item);
    assert.equal(batches.length, 3);
    assert.equal(batches[2]![0]!.error, "http_404");
  });

  it("skips recording for an unsubscribed hook and for a secret that cannot be opened", async (t) => {
    const { env, item, targets, batches } = await webhookFixture();
    const send = t.mock.method(globalThis, "fetch", async () => new Response());
    const hook = targets[0]!;
    hook.sealedSecret = "";
    hook.events = ["run.failed"];
    await deliverWebhookMessage(env, item);
    hook.events = ["*"];
    await assert.rejects(() => deliverWebhookMessage(env, item), /Malformed sealed secret/);
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual(batches, []);
  });

  it("acknowledges the queue retry and finishes the outbox retry after a failing hook is paused", async (t) => {
    const { env, item, batches } = await webhookFixture();
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
    const ack = t.mock.fn();
    const retry = t.mock.fn();
    const consume = (attempts: number) => processEventsQueueBatch({
      messages: [{ body: item, attempts, ack, retry }],
    } as unknown as MessageBatch<QueueMessagePayload>, env);
    await consume(1);
    assert.equal(ack.mock.callCount(), 0);
    assert.equal(retry.mock.callCount(), 1);
    const outbox = { ...item, eventId: "evt_outbox" };
    await assert.rejects(deliverWebhookMessage(env, outbox, true, 1),
      err => err instanceof WebhookRetryableError && err.status === 500);
    assert.equal(send.mock.callCount(), 2);
    await updateWebhookRecord(env, item.tenantId, "wh_1", { enabled: false });
    await consume(2);
    await deliverWebhookMessage(env, outbox, true, 2);
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(retry.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 2);
    assert.deepEqual(batches.flat().map(result => [result.eventId, result.attempt, result.status]), [
      [item.eventId, 1, 500], [outbox.eventId, 1, 500],
    ]);
  });

  it("signs a fresh test event and records every success despite pause, filters and recent delivery", async (t) => {
    const { env, item, targets, secret, batches } = await webhookFixture();
    const hook = targets[0]!;
    hook.enabled = false;
    hook.events = ["run.completed"];
    hook.lastSuccessAt = hook.lastDeliveryAt = Date.now() - 5_000;
    const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
    const ids = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const start = Date.now();
      const result = await sendWebhookTest(env, item.tenantId, hook.id);
      assert.equal(send.mock.callCount(), i + 1);
      const [url, init] = send.mock.calls[i]!.arguments;
      assert.equal(String(url), hook.url);
      assert.equal(init?.method, "POST");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("X-CamelRun-Delivery"), result.eventId);
      assert.equal(headers.get("X-CamelRun-Event"), "webhook.test");
      const payload = init?.body;
      assert.ok(typeof payload === "string");
      const envelope = await verifyWebhook({ payload, signature: headers.get("X-CamelRun-Signature"), secret });
      assert.deepEqual(envelope, {
        id: result.eventId, type: "webhook.test", tenantId: item.tenantId,
        createdAt: envelope.createdAt, data: { webhookId: hook.id },
      });
      assert.ok(Number.isSafeInteger(envelope.createdAt) && envelope.createdAt >= start && envelope.createdAt <= result.at);
      assert.match(result.eventId, /^evt_.+/);
      ids.add(result.eventId);
      assert.deepEqual(result, {
        at: result.at, eventId: result.eventId, eventType: "webhook.test", ok: true,
        status: 200, error: null, attempt: 1, durationMs: result.durationMs,
      });
      assert.ok(Number.isSafeInteger(result.at) && result.at <= Date.now());
      assert.ok(Number.isSafeInteger(result.durationMs) && result.durationMs >= 0);
      assert.deepEqual(batches[i], [{ ...result, webhookId: hook.id, url: hook.url }]);
    }
    assert.equal(ids.size, 2);
    assert.equal(batches.length, 2);
  });

  it("returns redirects, HTTP 500 and HTTP 429 from a single test request", async (t) => {
    const { env, item, targets, batches } = await webhookFixture();
    const hook = targets[0]!;
    const send = t.mock.method(globalThis, "fetch");
    for (const [status, error] of [[302, "redirect"], [500, "http_500"], [429, "http_429"]] as const) {
      send.mock.mockImplementation(async () => new Response(null, { status, headers: { Location: "/elsewhere" } }));
      send.mock.resetCalls();
      const result = await sendWebhookTest(env, item.tenantId, hook.id);
      assert.equal(send.mock.callCount(), 1);
      assert.equal(send.mock.calls[0]!.arguments[1]?.redirect, "manual");
      assert.deepEqual([result.ok, result.status, result.error, result.attempt], [false, status, error, 1]);
      assert.deepEqual(batches.at(-1), [{ ...result, webhookId: hook.id, url: hook.url }]);
    }
  });

  it("records a refused stored test URL without fetching it", async (t) => {
    const { env, item, targets, batches } = await webhookFixture();
    const hook = targets[0]!;
    hook.url = "http://127.0.0.1/x";
    const send = t.mock.method(globalThis, "fetch", async () => new Response());
    const result = await sendWebhookTest(env, item.tenantId, hook.id);
    assert.equal(send.mock.callCount(), 0);
    assert.deepEqual([result.ok, result.status, result.error, result.attempt], [false, null, "invalid_webhook_url", 1]);
    assert.deepEqual(batches, [[{ ...result, webhookId: hook.id, url: hook.url }]]);
  });

  it("returns and records a test delivery timeout", async (t) => {
    const { env, item, targets, batches } = await webhookFixture();
    const hook = targets[0]!;
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      assert.equal(ms, 10_000);
      return AbortSignal.abort(new DOMException("deadline", "TimeoutError"));
    });
    const send = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      init.signal!.throwIfAborted();
      return new Response();
    });
    const result = await sendWebhookTest(env, item.tenantId, hook.id);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual([result.ok, result.status, result.error, result.attempt], [false, null, "timeout", 1]);
    assert.deepEqual(batches, [[{ ...result, webhookId: hook.id, url: hook.url }]]);
  });

  it("returns the test result and warns when recording fails or the recording RPC is unavailable", async (t) => {
    const { env, item, tenant } = await webhookFixture();
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
    const record = t.mock.method(tenant, "recordWebhookDeliveries");
    for (const message of ["storage unavailable", 'RPC receiver does not implement the method "recordWebhookDeliveries"']) {
      record.mock.mockImplementation(async () => { throw new Error(message); });
      const result = await sendWebhookTest(env, item.tenantId, "wh_1");
      assert.deepEqual([result.ok, result.status, result.error], [true, 204, null]);
    }
    assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]?.message),
      ["Webhook delivery record failed", "Webhook delivery record failed"]);
  });

  it("reports an unknown test target without sending", async (t) => {
    const { env, item } = await webhookFixture();
    const send = t.mock.method(globalThis, "fetch", async () => new Response());
    await assert.rejects(sendWebhookTest(env, item.tenantId, "missing"), apiError(404, "not_found"));
    assert.equal(send.mock.callCount(), 0);
  });

  it("rejects invalid webhook patches before calling the tenant", async () => {
    const { env, item, updates } = await webhookFixture();
    for (const body of [
      null, [], "patch", {}, { foo: 1 }, { secret: "x" }, { enabled: true, secret: "x" },
      { events: "run.completed" }, { events: [""] }, { events: ["  "] }, { events: [1] },
      { enabled: "false" }, { enabled: null },
    ]) {
      await assert.rejects(updateWebhookRecord(env, item.tenantId, "wh_1", body), apiError(400, "invalid_request"));
    }
    for (const url of ["http://127.0.0.1/x", 5]) {
      await assert.rejects(updateWebhookRecord(env, item.tenantId, "wh_1", { url }), apiError(400, "invalid_webhook_url"));
    }
    assert.equal(updates.length, 0);
  });

  it("passes only supplied webhook fields, events kept as sent, null or [] as every event, and false", async () => {
    const { env, item, updates } = await webhookFixture();
    const id = "wh_1";
    const url = "https://hooks.example.com/new";
    await updateWebhookRecord(env, item.tenantId, id, { url });
    const updated = await updateWebhookRecord(env, item.tenantId, id, { events: [" run.completed "], enabled: false });
    await updateWebhookRecord(env, item.tenantId, id, { events: null });
    await updateWebhookRecord(env, item.tenantId, id, { events: [] });
    assert.deepEqual(updates, [
      { id, patch: { url } }, { id, patch: { events: [" run.completed "], enabled: false } },
      { id, patch: { events: ["*"] } }, { id, patch: { events: ["*"] } },
    ]);
    assert.deepEqual(updated, { id, url, events: [" run.completed "], enabled: false, createdAt: 1 });
  });

  it("maps a missing webhook and preserves other update errors", async (t) => {
    const { env, item, tenant } = await webhookFixture();
    const update = (id: string) => updateWebhookRecord(env, item.tenantId, id, { enabled: true });
    await assert.rejects(update("missing"), apiError(404, "not_found"));
    const other = new Error("storage unavailable");
    t.mock.method(tenant, "updateWebhook", async () => { throw other; });
    await assert.rejects(update("wh_1"), err => err === other);
  });

  it("enforces Slack v0:<timestamp>:<rawBody> signing with 300s freshness and wires async wait:false replies", async () => {
    const tenantId = "tnt_ch_r6";
    const slackId = mintChannelId(tenantId);
    const httpId = mintChannelId(tenantId);
    const secret = "slack_signing_secret_r6";
    const sealedSecret = await sealSecret(secret, VAULT_SECRET);

    const registeredAsyncReplies: Array<{ runId: string; template: Record<string, unknown> }> = [];
    const immediateReplies: Array<Record<string, unknown>> = [];

    const tenantStub = {
      async getChannelInternal(id: string) {
        if (id === slackId) {
          return {
            id: slackId,
            tenantId,
            kind: "slack" as const,
            name: "slack-r6",
            definition: null,
            agentConfigJson: "{}",
            outboundUrl: "https://hooks.slack.com/actions/T1/B1/X1",
            sealedSecret,
          };
        }
        if (id === httpId) {
          return {
            id: httpId,
            tenantId,
            kind: "http" as const,
            name: "http-r6",
            definition: null,
            agentConfigJson: "{}",
            outboundUrl: "https://hooks.example.com/async-reply",
            sealedSecret,
          };
        }
        return null;
      },
      async resolveAgent() {
        return { id: "agt_ch_r6", key: "ch_key", model: "camelrun/default", repoId: null, branch: "refs/heads/main" };
      },
      async updateAgentRepo() {},
    };

    let nextWait = true;
    const agentStub = {
      async initAgent() { return { config: {} }; },
      async startRun(input: { wait?: boolean }) {
        nextWait = input.wait ?? true;
        if (!nextWait) {
          return { id: "run_async_r6", status: "running", text: "" };
        }
        return { id: "run_sync_r6", status: "completed", text: "sync reply" };
      },
      async enqueueOutboundDelivery(msg: Record<string, unknown>) {
        immediateReplies.push(msg);
      },
      async registerChannelReplyOnRunComplete(runId: string, template: Record<string, unknown>) {
        registeredAsyncReplies.push({ runId, template });
        return { queued: false };
      },
    };

    const env = {
      VAULT_SECRET,
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([["agt_ch_r6", agentStub]])),
    } as unknown as Env;

    const raw = JSON.stringify({ text: "hello slack" });
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Missing X-Slack-Request-Timestamp rejected
    const rawOnlyHmac = createHmac("sha256", secret).update(raw).digest("hex");
    await assert.rejects(
      () =>
        handleChannelInbound(
          env,
          slackId,
          raw,
          new Headers({ "x-slack-signature": `v0=${rawOnlyHmac}` }),
        ),
      /X-Slack-Request-Timestamp/,
    );

    // 2. Stale timestamp (> 300s old) rejected even with valid HMAC
    const staleTs = String(nowSec - 600);
    const staleSig = `v0=${createHmac("sha256", secret).update(`v0:${staleTs}:${raw}`).digest("hex")}`;
    await assert.rejects(
      () =>
        handleChannelInbound(
          env,
          slackId,
          raw,
          new Headers({ "x-slack-signature": staleSig, "x-slack-request-timestamp": staleTs }),
        ),
      /skew/,
    );

    // 3. Raw-body HMAC with fresh timestamp rejected (must sign v0:<ts>:<rawBody>)
    const freshTs = String(nowSec);
    await assert.rejects(
      () =>
        handleChannelInbound(
          env,
          slackId,
          raw,
          new Headers({ "x-slack-signature": `v0=${rawOnlyHmac}`, "x-slack-request-timestamp": freshTs }),
        ),
      /signature mismatch/i,
    );

    // 4. Valid Slack v0:<ts>:<rawBody> signature succeeds
    const validSlackSig = `v0=${createHmac("sha256", secret).update(`v0:${freshTs}:${raw}`).digest("hex")}`;
    await handleChannelInbound(
      env,
      slackId,
      raw,
      new Headers({ "x-slack-signature": validSlackSig, "x-slack-request-timestamp": freshTs }),
    );
    assert.equal(immediateReplies.length, 1);

    // 5. Async wait:false delivery persists reply destination via registerChannelReplyOnRunComplete
    const asyncRaw = JSON.stringify({ text: "async webhook payload" });
    const genericSig = `sha256=${createHmac("sha256", secret).update(asyncRaw).digest("hex")}`;
    const asyncOut = await handleChannelInbound(
      env,
      httpId,
      asyncRaw,
      new Headers({ "x-camelrun-signature": genericSig }),
      undefined,
      { wait: false },
    );
    assert.equal(asyncOut.status, "running");
    assert.equal(registeredAsyncReplies.length, 1);
    assert.equal(registeredAsyncReplies[0]?.runId, "run_async_r6");
    assert.equal(registeredAsyncReplies[0]?.template.outboundUrl, "https://hooks.example.com/async-reply");
  });

  it("R7: AgentDO reconciles orphaned pending_channel_replies for already-terminal runs into the outbox", async () => {
    // Simulate a DO crash between finishTrackedRun (terminal run persisted) and onRunSettled:
    // pending_channel_replies still holds rows for a completed primary run and a follower run.
    const pendingRows = new Map<string, { run_id: string; message_json: string }>([
      [
        "run_done_primary",
        {
          run_id: "run_done_primary",
          message_json: JSON.stringify({
            kind: "channel_reply",
            tenantId: "tnt_1",
            channelId: "ch_1",
            channelKind: "http",
            outboundUrl: "https://hooks.example.com/primary-reply",
          }),
        },
      ],
      [
        "run_done_follower",
        {
          run_id: "run_done_follower",
          message_json: JSON.stringify({
            kind: "channel_reply",
            tenantId: "tnt_1",
            channelId: "ch_1",
            channelKind: "http",
            outboundUrl: "https://hooks.example.com/follower-reply",
          }),
        },
      ],
      [
        "run_still_running",
        {
          run_id: "run_still_running",
          message_json: JSON.stringify({
            kind: "channel_reply",
            tenantId: "tnt_1",
            channelId: "ch_1",
            channelKind: "http",
            outboundUrl: "https://hooks.example.com/running-reply",
          }),
        },
      ],
    ]);
    const runs = new Map<string, { id: string; status: string; text: string; batched_into: string | null }>([
      ["run_done_primary", { id: "run_done_primary", status: "completed", text: "Primary final answer", batched_into: null }],
      // Follower still marked running because DO crashed before finalizeFollowers, but primary is completed!
      ["run_done_follower", { id: "run_done_follower", status: "running", text: "", batched_into: "run_done_primary" }],
      ["run_still_running", { id: "run_still_running", status: "running", text: "", batched_into: null }],
    ]);
    const deliveries: Array<{ id: string; message: Record<string, unknown>; nextAttemptAt: number }> = [];
    let alarmScheduled = 0;

    const ctx = {
      storage: {
        transactionSync(fn: () => void) {
          fn();
        },
        sql: {
          exec(query: string, ...params: unknown[]) {
            const q = query.replace(/\s+/g, " ").trim();
            if (q.startsWith("SELECT p.run_id, p.message_json, r.status")) {
              const matched: Array<Record<string, unknown>> = [];
              for (const p of pendingRows.values()) {
                const r = runs.get(p.run_id) ?? null;
                const pr = r?.batched_into ? (runs.get(r.batched_into) ?? null) : null;
                const isTerminal = (s: string | null | undefined) =>
                  s === "completed" || s === "failed" || s === "cancelled";
                if (!r || isTerminal(r.status) || isTerminal(pr?.status)) {
                  matched.push({
                    run_id: p.run_id,
                    message_json: p.message_json,
                    status: r?.status ?? null,
                    text: r?.text ?? null,
                    primary_status: pr?.status ?? null,
                    primary_text: pr?.text ?? null,
                  });
                }
              }
              return { toArray: () => matched, one: () => matched[0], rowsWritten: 0 };
            }
            if (q.startsWith("SELECT 1 FROM pending_channel_replies")) {
              let found = false;
              for (const p of pendingRows.values()) {
                const r = runs.get(p.run_id) ?? null;
                const pr = r?.batched_into ? (runs.get(r.batched_into) ?? null) : null;
                const isTerminal = (s: string | null | undefined) =>
                  s === "completed" || s === "failed" || s === "cancelled";
                if (!r || isTerminal(r.status) || isTerminal(pr?.status)) {
                  found = true;
                  break;
                }
              }
              return { toArray: () => (found ? [{ 1: 1 }] : []), one: () => undefined, rowsWritten: 0 };
            }
            if (q.startsWith("DELETE FROM pending_channel_replies WHERE run_id")) {
              const existed = pendingRows.delete(String(params[0]));
              return { toArray: () => [], one: () => undefined, rowsWritten: existed ? 1 : 0 };
            }
            if (q.startsWith("INSERT INTO app_webhook_deliveries")) {
              deliveries.push({
                id: String(params[0]),
                message: JSON.parse(String(params[1])) as Record<string, unknown>,
                nextAttemptAt: Number(params[2]),
              });
              return { toArray: () => [], one: () => undefined, rowsWritten: 1 };
            }
            return { toArray: () => [], one: () => ({}), rowsWritten: 0 };
          },
        },
      },
      waitUntil(p: Promise<unknown>) {
        void p.catch(() => {});
      },
    } as unknown as DurableObjectState;

    const agentDo = new AgentDO(ctx, {} as Env);
    const internal = agentDo as unknown as {
      sqlReady: boolean;
      scheduleNextAlarm: () => Promise<void>;
      hasReconcilablePendingChannelReplies: () => boolean;
      reconcilePendingChannelReplies: (scheduleAlarm?: boolean, now?: number) => number;
    };
    internal.sqlReady = true;
    internal.scheduleNextAlarm = async () => {
      alarmScheduled++;
    };

    assert.equal(internal.hasReconcilablePendingChannelReplies(), true);
    const enqueued = internal.reconcilePendingChannelReplies(true, 1_700_000_000_000);
    assert.equal(enqueued, 2, "both primary and follower terminal replies must be reconciled");
    assert.equal(alarmScheduled, 1, "alarm must be scheduled to deliver reconciled replies");
    assert.equal(deliveries.length, 2);
    assert.deepEqual(
      deliveries.map((d) => ({ url: d.message.outboundUrl, text: d.message.replyText })),
      [
        { url: "https://hooks.example.com/primary-reply", text: "Primary final answer" },
        { url: "https://hooks.example.com/follower-reply", text: "Primary final answer" },
      ],
    );
    // Still-running run remains untouched in pending_channel_replies
    assert.equal(pendingRows.size, 1);
    assert.equal(pendingRows.has("run_still_running"), true);
    assert.equal(internal.hasReconcilablePendingChannelReplies(), false);

    // Idempotent second call enqueues nothing
    assert.equal(internal.reconcilePendingChannelReplies(true, 1_700_000_000_000), 0);
    assert.equal(deliveries.length, 2);
  });
});

it("projects WebSocket event frames per connection and keeps the original log", async () => {
  const { broadcastEphemeralEvent } = await import("../worker/src/agent/events.ts");
  const frames: string[] = [];
  const sockets = [false, true].map(v3 => ({
    deserializeAttachment: () => ({ v3 }), send: (frame: string) => frames.push(frame),
  }));
  const agent = {
    ctx: { storage: {}, getWebSockets: () => sockets }, eventSeqLoaded: true, lastEventSeq: 4,
    eventSeqReservedUntil: 10, ephemeralEvents: [],
  };
  const data = { agent_id: "agt_1", definition: "writer" };
  const record = broadcastEphemeralEvent(agent as unknown as Parameters<typeof broadcastEphemeralEvent>[0], null, "agent.created", data);
  assert.deepEqual(agent.ephemeralEvents, [record]);
  assert.equal(record.type, "agent.created");
  const base = { type: "event", seq: 5, runId: null };
  assert.deepEqual(frames.map(frame => JSON.parse(frame)), [
    { ...base, event: { type: "agent.created", data, createdAt: record.createdAt } },
    { ...base, event: { type: "session.created", data: { session_id: "agt_1", agent: "writer" }, createdAt: record.createdAt } },
  ]);
});

it("keeps the v2 prefix alias separate from v3 agent events and voice calls", async () => {
  const { webhookSubscribes } = await import("../worker/src/webhooks.ts");
  const { v3Event } = await import("../worker/src/event-schema.ts");
  assert.ok(webhookSubscribes(["agent.run.completed"], "run.completed"));
  assert.equal(webhookSubscribes(["agent.run.completed"], "run.completed", "v3"), false);
  assert.equal(webhookSubscribes(["created"], "agent.created", "v3"), false);
  assert.deepEqual(v3Event("voice.session.started", { session: "vc_1", agent: "agt_1" }), {
    type: "voice.call.started", data: { callId: "vc_1", sessionId: "agt_1" },
  });
});

it("retains v3 in the socket attachment when registering tools", async () => {
  const { webSocketMessage } = await import("../worker/src/agent/events.ts");
  const agent = { ensureSql() {} } as unknown as Parameters<typeof webSocketMessage>[0];
  let attachment = { id: "ws_1", tools: [] as string[], v3: true };
  const socket = {
    deserializeAttachment: () => structuredClone(attachment),
    serializeAttachment: (updated: typeof attachment) => { attachment = structuredClone(updated); },
    send() {},
  } as unknown as WebSocket;
  await webSocketMessage(agent, socket, JSON.stringify({ type: "register_tools", tools: ["lookup"] }));
  assert.deepEqual(attachment, { id: "ws_1", tools: ["lookup"], v3: true });
});

it("projects paged and SSE responses at the HTTP boundary and honors Last-Event-ID", async () => {
  const tenantId = "tnt_stream";
  const key = await mintTenantApiKey(tenantId);
  const tenant = { authorizeAndPrepareRun: () => ({ agentId: "agt_stream", auth: { kind: "tenant", tenantId } }) };
  const queries: unknown[] = [];
  const event = { seq: 4, runId: "run_1", type: "agent.created", data: { agentId: "agt_stream" }, createdAt: 42 };
  const agent = {
    getRun: async () => ({ status: "completed" }),
    fetch: async () => ({ status: 101, webSocket: Object.assign(new EventTarget(), { accept() {}, close() {} }) }),
    getEvents(query: { after: number | string }) {
      queries.push(query);
      return { events: query.after === "latest" ? [] : [event], nextAfter: 4 };
    },
  };
  const env = {
    TENANT_DO: mockDoNamespace(new Map([[tenantId, tenant]])),
    AGENT_DO: mockDoNamespace(new Map([["agt_stream", agent]])),
  } as unknown as Env;
  const read = (schema: string, accept = "application/json") => app.fetch(
    new Request(`https://fixture.test/v2/agents/agt_stream/events?schema=${schema}&after=1&runId=run_1`, {
      headers: { Authorization: `Bearer ${key.token}`, Accept: accept, "Last-Event-ID": "3" },
    }), env, {} as ExecutionContext);
  assert.equal((await read("invalid")).status, 400);
  assert.deepEqual(await (await read("v3")).json(), {
    events: [{ ...event, type: "session.created", data: { sessionId: "agt_stream" } }], nextAfter: 4,
  });
  const sse = await (await read("v3", "text/event-stream")).text();
  assert.match(sse, /id: 4\nevent: session\.created\ndata: .*"sessionId":"agt_stream"/);
  assert.deepEqual(queries, [1, "latest", 3].map(after => ({ after, runId: "run_1" })));
});
