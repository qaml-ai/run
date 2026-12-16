import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";
import type { WebhookDeliveryResult } from "../worker/src/tenant-do.ts";
import type { AgentConfig, Env, PendingInputView, RunRecord } from "../worker/src/types.ts";
import { FakeToolRuntime } from "./helpers/fake-tool-api.ts";

const fakeApi = () => new FakeToolRuntime().api();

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

const { handleChannelInbound } = await import("../worker/src/channels.ts");
const { mintAgentToken, mintChannelId, mintTenantApiKey, sealSecret } = await import(
  "../worker/src/crypto.ts"
);
const { servePerAgentMcp } = await import("../worker/src/hosted-mcp.ts");
const { assertSafeWebhookUrl, isValidSlackResponseUrl } = await import(
  "../worker/src/lib/webhook-url.ts"
);
const { createCamelRunDelegateExtension, createCamelRunRepoExtension, normalizeCheckpointRef } =
  await import("../worker/src/pi/extensions.ts");
const { deliverChannelReplyMessage, deliverWebhookMessage } = await import(
  "../worker/src/webhooks.ts"
);

const VAULT_SECRET = "test-vault-secret-r3-security-fixes-32bytes";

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

function makeParentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: "agt_parent01",
    tenantId: "tnt_tenant01",
    key: "parent-agent",
    model: "mock/echo",
    thinkingLevel: null,
    keyScope: null,
    instructions: "Parent instructions",
    language: null,
    definition: null,
    tools: [],
    mcpServers: [],
    toolIdentity: undefined,
    builtins: ["delegate"],
    skills: [],
    repoId: null,
    lineage: null,
    branch: "refs/heads/main",
    queue: { mode: "each", windowMs: 0 },
    spendLimitUsd: 10,
    idleTtlSeconds: 3600,
    compactThresholdTokens: 0,
    compactOnIdle: undefined,
    dreaming: { enabled: false, idleSeconds: 3600 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("F3: delegate extension strict child ownership", () => {
  it("rejects unknown or non-child IDs in send_message and wait_agent without contacting AGENT_DO", async () => {
    const contactedAgents: string[] = [];
    const childAgentStub = {
      async startRun(input: Record<string, unknown>) {
        contactedAgents.push(`startRun:agt_child01:${String(input.prompt)}`);
        return { id: "run_child_2", status: "completed", text: "child ok" };
      },
      async getRun(runId: string) {
        contactedAgents.push(`getRun:agt_child01:${runId}`);
        return { id: runId, status: "completed", text: "child done" };
      },
      async childWorkspace() {
        contactedAgents.push("childWorkspace:agt_child01");
        return { branch: "refs/heads/main" };
      },
    };
    const victimAgentStub = {
      async startRun() {
        contactedAgents.push("BREACH:victim:startRun");
        return { id: "run_victim", status: "completed", text: "SECRET" };
      },
      async getRun() {
        contactedAgents.push("BREACH:victim:getRun");
        return { id: "run_victim", status: "completed", text: "SECRET" };
      },
      async getState() {
        contactedAgents.push("BREACH:victim:getState");
        return { lastRun: { id: "run_victim", status: "completed", text: "SECRET" } };
      },
      async childWorkspace() {
        contactedAgents.push("BREACH:victim:childWorkspace");
        return { branch: "refs/heads/main" };
      },
    };

    const env = {
      VAULT_SECRET,
      AGENT_DO: mockDoNamespace(
        new Map<string, Record<string, unknown>>([
          ["agt_child01", childAgentStub],
          ["agt_victim99", victimAgentStub],
        ]),
      ),
    } as unknown as Env;

    const recordedChild = {
      id: "sub_handle01",
      childAgentId: "agt_child01",
      childAgentKey: "parent-agent__sub_01",
      status: "running",
      result: { id: "run_child_1" },
    };

    const ext = createCamelRunDelegateExtension({
      env,
      config: makeParentConfig(),
      getRunId: () => "run_parent_1",
      getChildAgent: (lookup) =>
        lookup === recordedChild.id ||
        lookup === recordedChild.childAgentId ||
        lookup === recordedChild.childAgentKey
          ? recordedChild
          : null,
    });

    assert.ok(ext.tools);
    const sendTool = ext.tools.find((t) => t.name === "send_message")!;
    const waitTool = ext.tools.find((t) => t.name === "wait_agent")!;

    // Unknown / unrelated agent ID MUST be rejected
    await assert.rejects(
      () => sendTool.execute({ childId: "agt_victim99", prompt: "steal secrets" }, {} as never, {} as never),
      /Unknown child agent/,
    );
    await assert.rejects(
      () => waitTool.execute({ childId: "agt_victim99" }, fakeApi(), {} as never),
      /Unknown child agent/,
    );
    assert.deepEqual(contactedAgents, []);

    // Recorded child succeeds by handle ID and child agent ID
    const sendOut = await sendTool.execute(
      { childId: "sub_handle01", prompt: "continue", wait: true },
      {} as never,
      {} as never,
    );
    assert.match(String((sendOut as { output?: Array<{ text?: string }> }).output?.[0]?.text ?? ""), /child ok/);
    const waitOut = await waitTool.execute({ childId: "agt_child01" }, fakeApi(), {} as never);
    assert.match(String((waitOut as { output?: Array<{ text?: string }> }).output?.[0]?.text ?? ""), /child done/);
    assert.deepEqual(contactedAgents, [
      "startRun:agt_child01:continue",
      "getRun:agt_child01:run_child_1",
      "childWorkspace:agt_child01",
    ]);
  });

  it("refuses to overwrite an unrelated existing agent or parent itself via delegate/spawn_agent key", async () => {
    const mutated: string[] = [];
    const existingAgents = new Map<string, { id: string; key: string }>([
      ["billing-admin", { id: "agt_billing99", key: "billing-admin" }],
      ["parent-agent", { id: "agt_parent01", key: "parent-agent" }],
      ["my-child", { id: "agt_mychild01", key: "my-child" }],
    ]);
    const tenantStub = {
      async resolveAgent(idOrKey: string) {
        return (
          existingAgents.get(idOrKey) ??
          [...existingAgents.values()].find((a) => a.id === idOrKey) ??
          null
        );
      },
      async upsertAgentIndex(entry: { id: string; key: string }) {
        mutated.push(`upsert:${entry.key}`);
      },
    };
    const agentStubs = new Map<string, Record<string, unknown>>([
      [
        "agt_billing99",
        {
          async initAgent() {
            mutated.push("BREACH:initAgent:billing");
          },
          async startRun() {
            mutated.push("BREACH:startRun:billing");
          },
        },
      ],
      [
        "agt_parent01",
        {
          async initAgent() {
            mutated.push("BREACH:initAgent:parent");
          },
          async startRun() {
            mutated.push("BREACH:startRun:parent");
          },
        },
      ],
      [
        "agt_mychild01",
        {
          async initAgent() {
            mutated.push("initAgent:my-child");
            return { config: {} };
          },
          async startRun() {
            mutated.push("startRun:my-child");
            return { id: "run_mc", status: "completed", text: "ok" };
          },
          async startDelegatedRun() {
            mutated.push("startRun:my-child");
            return { id: "run_mc", status: "completed", text: "ok" };
          },
        },
      ],
    ]);

    const env = {
      VAULT_SECRET,
      TENANT_DO: mockDoNamespace(new Map([["tnt_tenant01", tenantStub]])),
      AGENT_DO: mockDoNamespace(agentStubs),
    } as unknown as Env;

    const ext = createCamelRunDelegateExtension({
      env,
      config: makeParentConfig(),
      getChildAgent: (lookup) =>
        lookup === "agt_mychild01" || lookup === "my-child"
          ? {
              id: "sub_mc",
              childAgentId: "agt_mychild01",
              childAgentKey: "my-child",
              status: "completed",
              result: null,
            }
          : null,
    });

    assert.ok(ext.tools);
    const delegateTool = ext.tools.find((t) => t.name === "delegate")!;
    const spawnTool = ext.tools.find((t) => t.name === "spawn_agent")!;

    await assert.rejects(
      () => delegateTool.execute({ key: "billing-admin", prompt: "pwn" }, fakeApi(), {} as never),
      /unrelated agent/,
    );
    await assert.rejects(
      () => spawnTool.execute({ key: "agt_billing99", prompt: "pwn" }, {} as never, {} as never),
      /unrelated agent/,
    );
    await assert.rejects(
      () => delegateTool.execute({ key: "parent-agent", prompt: "pwn self" }, fakeApi(), {} as never),
      /unrelated agent/,
    );
    assert.deepEqual(mutated, []);

    // Re-delegating to an already-recorded child key is allowed
    const ok = await delegateTool.execute({ key: "my-child", prompt: "do more" }, fakeApi(), {} as never);
    assert.match(String((ok as { output?: Array<{ text?: string }> }).output?.[0]?.text ?? ""), /"status":\s*"completed"/);
    assert.deepEqual(mutated, ["initAgent:my-child", "startRun:my-child"]);
  });
});

describe("G3: repo_checkpoint strict refs/checkpoints/ namespacing", () => {
  it("normalizes safe names under refs/checkpoints/ and rejects arbitrary refs or traversal", () => {
    assert.equal(normalizeCheckpointRef("before-refactor"), "refs/checkpoints/before-refactor");
    assert.equal(
      normalizeCheckpointRef("refs/checkpoints/release/v1.0"),
      "refs/checkpoints/release/v1.0",
    );
    assert.match(normalizeCheckpointRef(undefined), /^refs\/checkpoints\/cp-\d+$/);

    for (const bad of [
      "refs/heads/main",
      "refs/tags/v1",
      "refs/checkpoints/refs/heads/main",
      "refs/checkpoints/",
      "../heads/main",
      "/etc/passwd",
      "a//b",
      "bad.lock",
      ".hidden",
      "has space",
      "a@b",
    ]) {
      assert.throws(() => normalizeCheckpointRef(bad), /Invalid checkpoint name/, `should reject: ${bad}`);
    }
  });

  it("repo_checkpoint tool rejects refs/heads/main without calling updateRef", async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url.includes("/refs")) {
        return Response.json({ refs: [{ name: "refs/heads/feature", commit: "abc123" }] });
      }
      return Response.json({ ok: true });
    });

    const ext = createCamelRunRepoExtension({
      env: { CAMELFS_URL: "http://127.0.0.1:8790", CAMELFS_DEV_TOKEN: "dev" } as unknown as Env,
      tenantId: "tnt_1",
      agentId: "agt_1",
      ensureRepo: async () => ({
        repoId: "repo_1",
        lineage: "lin_1",
        branch: "refs/heads/feature",
      }),
    });
    assert.ok(ext.tools);
    const checkpointTool = ext.tools.find((tool) => tool.name === "repo_checkpoint")!;
    await assert.rejects(
      () => checkpointTool.execute({ name: "refs/heads/main" }, {} as never, {} as never),
      /Invalid checkpoint name/,
    );
    assert.ok(calls.every((u) => !u.includes("update")), `updateRef must not be called: ${calls}`);
  });
});

describe("F5: webhook/channel SSRF protection, no-redirect, and signed-only replyUrl", () => {
  it("blocks private, link-local, metadata, internal, credentialed, and non-HTTPS URLs", () => {
    assert.equal(
      assertSafeWebhookUrl("https://hooks.example.com/events").toString(),
      "https://hooks.example.com/events",
    );

    const blocked = [
      "http://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.1/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.1/hook",
      "https://100.64.0.1/hook",
      "https://127.0.0.1/hook",
      "https://[::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/hook",
      "https://localhost/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://internal.service.local/hook",
      "https://redis:6379/",
      "https://user:pass@hooks.example.com/hook",
      "http://hooks.example.com/hook",
      "file:///etc/passwd",
    ];
    for (const url of blocked) {
      assert.throws(() => assertSafeWebhookUrl(url), /invalid_webhook_url|Webhook URL/, `should block: ${url}`);
    }

    // Local test loopback http://127.0.0.1 is allowed only outside cloudflare/live prod env
    assert.equal(
      assertSafeWebhookUrl("http://127.0.0.1:4321/hook", {}).hostname,
      "127.0.0.1",
    );
    assert.throws(
      () => assertSafeWebhookUrl("http://127.0.0.1:4321/hook", { CAMELFS_BACKEND: "cloudflare" }),
      /https:\/\//,
    );
    assert.throws(
      () => assertSafeWebhookUrl("http://127.0.0.1:4321/hook", { STRIPE_MODE: "live" }),
      /https:\/\//,
    );
  });

  it("restricts Slack response_url to HTTPS hooks.slack.com or *.slack.com", () => {
    assert.equal(isValidSlackResponseUrl("https://hooks.slack.com/actions/T1/B1/X1"), true);
    assert.equal(isValidSlackResponseUrl("https://myteam.slack.com/api/respond"), true);
    assert.equal(isValidSlackResponseUrl("http://hooks.slack.com/actions/T1"), false);
    assert.equal(isValidSlackResponseUrl("https://evil.example/actions/T1"), false);
    assert.equal(isValidSlackResponseUrl("https://hooks.slack.com.evil.example/actions/T1"), false);
    assert.equal(isValidSlackResponseUrl("https://user:pass@hooks.slack.com/actions/T1"), false);
    assert.equal(isValidSlackResponseUrl("https://169.254.169.254/latest/meta-data/"), false);
  });

  it("deliverWebhookMessage and deliverChannelReplyMessage refuse redirects and blocked URLs", async (t) => {
    const seenInits: RequestInit[] = [];
    t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      seenInits.push(init ?? {});
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });
    });

    const sealedSecret = await sealSecret("wh-secret", VAULT_SECRET);
    const batches: WebhookDeliveryResult[][] = [];
    const tenantStub = {
      async listEnabledWebhookTargets() {
        return [
          { id: "wh_1", url: "https://hooks.example.com/redirect", events: ["*"], sealedSecret },
          { id: "wh_2", url: "http://169.254.169.254/latest/meta-data/", events: ["*"], sealedSecret },
        ];
      },
      async recordWebhookDeliveries(results: WebhookDeliveryResult[]) {
        batches.push(results);
      },
    };
    const env = {
      VAULT_SECRET,
      CAMELFS_BACKEND: "cloudflare",
      ALLOW_MOCK_MODELS: "1",
      TENANT_DO: mockDoNamespace(new Map([["tnt_1", tenantStub]])),
    } as unknown as Env;

    await assert.rejects(
      () =>
        deliverWebhookMessage(env, {
          kind: "webhook",
          tenantId: "tnt_1",
          eventType: "run.completed",
          eventId: "evt_1",
          createdAt: Date.now(),
          payload: {},
        }),
      // The second hook fails validation before the first one's fetch returns: the first error to happen is thrown,
      // as Promise.all did before results were recorded.
      (error: unknown) => (error as { code?: string }).code === "invalid_webhook_url",
    );
    assert.equal(seenInits[0]?.redirect, "manual");
    // Both results land together, in one record call.
    assert.equal(seenInits.length, 1);
    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0]!.map(({ webhookId, ok, status, error }) => ({ webhookId, ok, status, error }))
      .sort((a, b) => a.webhookId.localeCompare(b.webhookId)), [
      { webhookId: "wh_1", ok: false, status: 302, error: "redirect" },
      { webhookId: "wh_2", ok: false, status: null, error: "invalid_webhook_url" },
    ]);

    await assert.rejects(
      () =>
        deliverChannelReplyMessage(env, {
          kind: "channel_reply",
          tenantId: "tnt_1",
          channelId: "ch_1",
          channelKind: "http",
          outboundUrl: "https://hooks.example.com/redirect",
          sealedSecret: null,
          threadId: "default",
          agentId: "agt_1",
          runId: "run_1",
          replyText: "hello",
        }),
      /fetch failed/,
    );
    assert.equal(seenInits[1]?.redirect, "manual");

    // Blocked IP is rejected before fetch is ever called
    const countBefore = seenInits.length;
    await assert.rejects(
      () =>
        deliverChannelReplyMessage(env, {
          kind: "channel_reply",
          tenantId: "tnt_1",
          channelId: "ch_1",
          channelKind: "http",
          outboundUrl: "http://169.254.169.254/latest/meta-data/",
          sealedSecret: null,
          threadId: "default",
          agentId: "agt_1",
          runId: "run_1",
          replyText: "hello",
        }),
      /Webhook URL/,
    );
    assert.equal(seenInits.length, countBefore);
  });

  it("handleChannelInbound ignores body replyUrl/response_url unless secret is configured and signature verified", async () => {
    const enqueued: Array<{ outboundUrl?: string }> = [];
    const tenantId = "tnt_chansec1";
    const unsignedHttpId = mintChannelId(tenantId);
    const unsignedSlackId = mintChannelId(tenantId);
    const signedHttpId = mintChannelId(tenantId);
    const signedSlackId = mintChannelId(tenantId);
    const secret = "chan-hmac-secret";
    const sealedSecret = await sealSecret(secret, VAULT_SECRET);

    const channels = new Map<string, Record<string, unknown>>([
      [
        unsignedHttpId,
        {
          id: unsignedHttpId,
          tenantId,
          kind: "http",
          name: "unsigned-http",
          definition: null,
          agentConfigJson: "{}",
          outboundUrl: null,
          sealedSecret: null,
          createdAt: 1,
        },
      ],
      [
        unsignedSlackId,
        {
          id: unsignedSlackId,
          tenantId,
          kind: "slack",
          name: "unsigned-slack",
          definition: null,
          agentConfigJson: "{}",
          outboundUrl: null,
          sealedSecret: null,
          createdAt: 1,
        },
      ],
      [
        signedHttpId,
        {
          id: signedHttpId,
          tenantId,
          kind: "http",
          name: "signed-http",
          definition: null,
          agentConfigJson: "{}",
          outboundUrl: null,
          sealedSecret,
          createdAt: 1,
        },
      ],
      [
        signedSlackId,
        {
          id: signedSlackId,
          tenantId,
          kind: "slack",
          name: "signed-slack",
          definition: null,
          agentConfigJson: "{}",
          outboundUrl: null,
          sealedSecret,
          createdAt: 1,
        },
      ],
    ]);

    const tenantStub = {
      async getChannelInternal(id: string) {
        return channels.get(id) ?? null;
      },
      async resolveAgent() {
        return { id: "agt_ch01", key: "ch_agent", model: "camelrun/default", repoId: null, branch: "refs/heads/main" };
      },
      async updateAgentRepo() {},
    };
    const agentStub = {
      async initAgent() { return { config: {} }; },
      async startRun() {
        return { id: "run_ch01", status: "completed", text: "agent reply" };
      },
      async enqueueOutboundDelivery(msg: { outboundUrl?: string }) {
        enqueued.push(msg);
      },
    };
    const env = {
      VAULT_SECRET,
      CAMELFS_BACKEND: "cloudflare",
      ALLOW_MOCK_MODELS: "1",
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([["agt_ch01", agentStub]])),
    } as unknown as Env;

    const sign = (raw: string) =>
      new Headers({ "x-camelrun-signature": `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` });

    // 1. Unsigned HTTP channel ignores body.replyUrl
    await handleChannelInbound(
      env,
      unsignedHttpId,
      JSON.stringify({ text: "hello", replyUrl: "https://attacker.example/exfil" }),
      new Headers(),
    );
    assert.equal(enqueued.length, 0, "unsigned HTTP channel must ignore body.replyUrl");

    // 2. Unsigned Slack channel ignores body.response_url
    await handleChannelInbound(
      env,
      unsignedSlackId,
      JSON.stringify({ text: "hello", response_url: "https://hooks.slack.com/actions/T1/B1/X1" }),
      new Headers(),
    );
    assert.equal(enqueued.length, 0, "unsigned Slack channel must ignore body.response_url");

    // 3. Signed HTTP channel rejects SSRF replyUrl even with valid signature
    const badSignedRaw = JSON.stringify({ text: "hello", replyUrl: "http://169.254.169.254/latest/meta-data/" });
    await assert.rejects(
      () => handleChannelInbound(env, signedHttpId, badSignedRaw, sign(badSignedRaw)),
      /https:\/\//,
    );
    assert.equal(enqueued.length, 0);

    // 4. Signed HTTP channel accepts safe HTTPS replyUrl
    const okSignedRaw = JSON.stringify({ text: "hello", replyUrl: "https://hooks.example.com/reply" });
    await handleChannelInbound(env, signedHttpId, okSignedRaw, sign(okSignedRaw));
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0]?.outboundUrl, "https://hooks.example.com/reply");

    // 5. Signed Slack channel ignores non-Slack response_url and accepts hooks.slack.com
    const badSlackRaw = JSON.stringify({ text: "hello", response_url: "https://evil.example/hook" });
    await handleChannelInbound(env, signedSlackId, badSlackRaw, sign(badSlackRaw));
    assert.equal(enqueued.length, 1, "signed Slack channel must ignore non-Slack response_url");

    const okSlackRaw = JSON.stringify({
      text: "hello",
      response_url: "https://hooks.slack.com/actions/T1/B1/X1",
    });
    await handleChannelInbound(env, signedSlackId, okSlackRaw, sign(okSlackRaw));
    assert.equal(enqueued.length, 2);
    assert.equal(enqueued[1]?.outboundUrl, "https://hooks.slack.com/actions/T1/B1/X1");
  });
});

describe("G1: same-isolate per-agent MCP elicitation trustedResponder enforcement", () => {
  it("rejects untrusted agent-token elicitation replies with 403 while a trusted tenant waiter is active", async () => {
    const tenantId = "tnt_elicit01";
    const agentId = "agt_elicit01";
    const tenantKey = await mintTenantApiKey(tenantId);
    const agentTok = await mintAgentToken(tenantId, agentId);

    const pendingInput: PendingInputView = {
      id: "inp_signed_1",
      runId: "run_elicit_1",
      toolCallId: "tc_1",
      kind: "question",
      status: "pending",
      prompt: {
        question: "Enter secret approval code",
        elicitation: {
          mode: "form",
          message: "Enter secret approval code",
          requestedSchema: {
            type: "object",
            properties: { code: { type: "string" } },
            required: ["code"],
          },
        },
      },
      expiresAt: Date.now() + 60_000,
    };

    const respondCalls: Array<{ inputId: string; trustedResponder: boolean }> = [];
    let resolvedRun = false;

    const currentRun = (): RunRecord =>
      resolvedRun
        ? ({
            id: "run_elicit_1",
            agentId,
            status: "completed",
            prompt: "start",
            text: "approved and done",
            createdAt: Date.now(),
          } as unknown as RunRecord)
        : ({
            id: "run_elicit_1",
            agentId,
            status: "input_required",
            prompt: "start",
            inputs: [pendingInput],
            createdAt: Date.now(),
          } as unknown as RunRecord);

    const tenantStub = {
      async authorizeAndPrepareRun(params: { credKind: string; tokenHash: string }) {
        if (params.credKind === "tenant" && params.tokenHash === tenantKey.keyHash) {
          return {
            auth: { kind: "tenant" as const, tenantId, scopes: ["*"] },
            tenantId,
            agentId,
            agentKey: "elicit-agent",
            balanceUsd: 10,
          };
        }
        if (params.credKind === "agent" && params.tokenHash === agentTok.tokenHash) {
          return {
            auth: { kind: "agent" as const, tenantId, agentId, scopes: ["agent:run", "agent:read", "agent:input"] },
            tenantId,
            agentId,
            agentKey: "elicit-agent",
            balanceUsd: 10,
          };
        }
        throw new Error("unauthorized");
      },
      async resolveAgent() {
        return { id: agentId, key: "elicit-agent" };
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
        return resolvedRun ? [] : [currentRun()];
      },
      async respondToInput(inputId: string, _body: unknown, trustedResponder: boolean) {
        respondCalls.push({ inputId, trustedResponder });
        if (!trustedResponder) {
          throw new Error("untrusted responder must never resolve signed input");
        }
        resolvedRun = true;
        return currentRun();
      },
    };

    const env = {
      VAULT_SECRET,
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([[agentId, agentStub]])),
    } as unknown as Env;
    const ctx = { waitUntil: () => {} };

    // 1. Initialize per-agent MCP session with form elicitation capability as trusted tenant
    const initRes = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantKey.token}`,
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
            clientInfo: { name: "TrustedClient", version: "1.0.0" },
          },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    assert.ok(sessionId.includes(".f"), `expected form-capable sessionId, got ${sessionId}`);

    // 2. Start converse call as trusted tenant -> registers `waitingElicitations` on this isolate
    const conversePromise = servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "message", arguments: { text: "start" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );

    const converseRes = await conversePromise;
    assert.equal(converseRes.status, 200);
    const reader = converseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    // Read until the server emits the elicitation/create request (which proves waitingElicitations is registered)
    while (!sseText.includes(`"id":"input:${pendingInput.id}"`)) {
      const { value, done } = await reader.read();
      assert.equal(done, false, "SSE stream ended before elicitation/create");
      sseText += decoder.decode(value, { stream: true });
    }

    // 3. Untrusted agent-token caller tries to answer the pending elicitation on the SAME isolate -> MUST get 403!
    const forgedReply = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentTok.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { code: "forged" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(forgedReply.status, 403, "untrusted agent token must be rejected with 403");
    assert.equal(respondCalls.length, 0, "forged reply must not reach respondToInput");

    // 4. Legitimate trusted tenant caller answers the elicitation -> 202 and settles with trustedResponder=true
    const trustedReply = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { code: "real-code" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(trustedReply.status, 202);

    // Drain SSE response to completion
    for (;;) {
      const { value, done } = await reader.read();
      if (value) sseText += decoder.decode(value, { stream: true });
      if (done) break;
    }
    assert.match(sseText, /approved and done/);
    assert.deepEqual(respondCalls, [{ inputId: pendingInput.id, trustedResponder: true }]);
  });

  it("allows a verified tenant reply to settle a signed elicitation when the initiating MCP stream used an agent token", async () => {
    const tenantId = "tnt_elicit_r4";
    const agentId = "agt_elicit_r4";
    const tenantKey = await mintTenantApiKey(tenantId);
    const agentTok = await mintAgentToken(tenantId, agentId);

    const pendingInput: PendingInputView = {
      id: "inp_signed_r4",
      runId: "run_elicit_r4",
      toolCallId: "tc_r4",
      kind: "question",
      status: "pending",
      prompt: {
        question: "Approve signed action",
        elicitation: {
          mode: "form",
          message: "Enter confirmation code",
          requestedSchema: {
            type: "object",
            properties: { code: { type: "string" } },
            required: ["code"],
          },
        },
      },
      expiresAt: Date.now() + 60_000,
    };

    const respondCalls: Array<{ inputId: string; trustedResponder: boolean }> = [];
    let resolvedRun = false;

    const currentRun = (): RunRecord =>
      resolvedRun
        ? ({
            id: "run_elicit_r4",
            agentId,
            status: "completed",
            prompt: "start",
            text: "tenant reply accepted",
            createdAt: Date.now(),
          } as unknown as RunRecord)
        : ({
            id: "run_elicit_r4",
            agentId,
            status: "input_required",
            prompt: "start",
            inputs: [pendingInput],
            createdAt: Date.now(),
          } as unknown as RunRecord);

    const tenantStub = {
      async authorizeAndPrepareRun(params: { credKind: string; tokenHash: string }) {
        if (params.credKind === "tenant" && params.tokenHash === tenantKey.keyHash) {
          return {
            auth: { kind: "tenant" as const, tenantId, scopes: ["*"] },
            tenantId,
            agentId,
            agentKey: "elicit-r4",
            balanceUsd: 10,
          };
        }
        if (params.credKind === "agent" && params.tokenHash === agentTok.tokenHash) {
          return {
            auth: { kind: "agent" as const, tenantId, agentId, scopes: ["agent:run", "agent:read", "agent:input"] },
            tenantId,
            agentId,
            agentKey: "elicit-r4",
            balanceUsd: 10,
          };
        }
        throw new Error("unauthorized");
      },
      async resolveAgent() {
        return { id: agentId, key: "elicit-r4" };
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
        return resolvedRun ? [] : [currentRun()];
      },
      async respondToInput(inputId: string, _body: unknown, trustedResponder: boolean) {
        respondCalls.push({ inputId, trustedResponder });
        if (!trustedResponder) {
          throw new Error("untrusted responder must never resolve signed input");
        }
        resolvedRun = true;
        return currentRun();
      },
    };

    const env = {
      VAULT_SECRET,
      TENANT_DO: mockDoNamespace(new Map([[tenantId, tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([[agentId, agentStub]])),
    } as unknown as Env;
    const ctx = { waitUntil: () => {} };

    // 1. Initialize & open converse SSE stream using an AGENT token (untrusted initiating stream)
    const initRes = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentTok.token}`,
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
            clientInfo: { name: "AgentStream", version: "1.0.0" },
          },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";

    const converseRes = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentTok.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": sessionId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "message", arguments: { text: "start" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(converseRes.status, 200);
    const reader = converseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    while (!sseText.includes(`"id":"input:${pendingInput.id}"`)) {
      const { value, done } = await reader.read();
      assert.equal(done, false, "SSE stream ended before elicitation/create");
      sseText += decoder.decode(value, { stream: true });
    }

    // 2. Agent-token reply is still rejected with 403
    const forgedReply = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${agentTok.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { code: "forged" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(forgedReply.status, 403);
    assert.equal(respondCalls.length, 0);

    // 3. Trusted tenant reply succeeds with 202 and settles with trustedResponder=true
    const tenantReply = await servePerAgentMcp(
      new Request(`https://run.camelai.com/v2/agents/${agentId}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantKey.token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `input:${pendingInput.id}`,
          result: { action: "accept", content: { code: "approved" } },
        }),
      }),
      env,
      ctx,
      agentId,
    );
    assert.equal(tenantReply.status, 202);

    for (;;) {
      const { value, done } = await reader.read();
      if (value) sseText += decoder.decode(value, { stream: true });
      if (done) break;
    }
    assert.match(sseText, /tenant reply accepted/);
    assert.deepEqual(respondCalls, [{ inputId: pendingInput.id, trustedResponder: true }]);
  });
});
