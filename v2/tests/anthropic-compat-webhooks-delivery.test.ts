/**
 * Managed Agents webhooks without workerd: the Standard Webhooks signature (checked by the official
 * `@anthropic-ai/sdk` `unwrap()`, which verifies with the `standardwebhooks` library, and by a spec-faithful HMAC),
 * the payload of every event type against the SDK's own types, how a run maps to session events, the events queue's
 * retries and dead-letter queue, auto-disable on a redirect or an address that is not public, and the endpoint store.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import type { WebhookDeliveryResult } from "../worker/src/tenant-do.ts";
import type { Env, QueueMessagePayload } from "../worker/src/types.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { mintStandardWebhookSecret, openSecret, sealSecret, signStandardWebhook } = await import("../worker/src/crypto.ts");
const { EVENTS_QUEUE_MAX_RETRIES, processEventsQueueBatch } = await import("../worker/src/webhooks.ts");
const { processDeadLetterBatch } = await import("../worker/src/events-dlq.ts");
const ev = await import("../worker/src/compat/anthropic/webhook-events.ts");
const store = await import("../worker/src/compat/anthropic/webhook-store.ts");
const { childThreadId } = await import("../worker/src/compat/anthropic/multiagent.ts");

const VAULT_SECRET = "test-vault-secret-cma-webhooks-32bytes!";
const TENANT = "tnt_cma_hooks";
const OPS = "tnt_ops";
const ENDPOINT = "whep_0123456789abcdef01234567";

type Msg = { id: string; body: QueueMessagePayload; attempts: number; acked: number; retries: Array<{ delaySeconds?: number } | undefined> };
function message(body: QueueMessagePayload, attempts: number, id = "msg_1"): Msg & { ack(): void; retry(o?: { delaySeconds?: number }): void } {
  const m = {
    id, body, attempts, acked: 0, retries: [] as Msg["retries"],
    ack() { m.acked++; },
    retry(o?: { delaySeconds?: number }) { m.retries.push(o); },
  };
  return m;
}
const batchOf = (queue: string, ...messages: ReturnType<typeof message>[]) => ({ queue, messages }) as unknown as MessageBatch<QueueMessagePayload>;

async function fixture(opts: { url?: string; state?: "enabled" | "disabled"; missing?: boolean } = {}) {
  const secret = mintStandardWebhookSecret();
  const sealedSecret = await sealSecret(secret, VAULT_SECRET);
  const records: Array<{ result: WebhookDeliveryResult; disable?: string }> = [];
  const target = { id: ENDPOINT, url: opts.url ?? "https://hooks.example.com/anthropic", state: opts.state ?? "enabled", sealedSecret, lastDeliveryAt: null, lastSuccessAt: null };
  const tenant = {
    async getCmaWebhookTarget(id: string) { return opts.missing || id !== ENDPOINT ? null : target; },
    async recordCmaWebhookDelivery(result: WebhookDeliveryResult, disable?: string) { records.push({ result, disable }); },
    async listEnabledWebhookTargets() { return []; },
    async recordWebhookDeliveries() {},
  };
  const alerts: unknown[] = [];
  const env = {
    VAULT_SECRET,
    CAMELFS_BACKEND: "cloudflare", // the production SSRF rules: no loopback
    OPS_ABUSE_ALERT_TENANT_ID: OPS,
    TENANT_DO: { idFromName: (n: string) => n, get: (id: string) => (id === TENANT ? tenant : id === OPS ? tenant : assert.fail(`tenant ${id}`)) },
    ANALYTICS: { writeDataPoint(p: unknown) { alerts.push(p); } },
  } as unknown as Env;
  const item: Extract<QueueMessagePayload, { kind: "cma_webhook" }> = {
    kind: "cma_webhook", tenantId: TENANT, endpointId: ENDPOINT, eventType: "session.status_idled", eventId: "whe_0011223344",
    createdAt: Date.parse("2026-12-04T10:00:00.000Z"),
    data: ev.cmaWebhookData(TENANT, { type: "session.status_idled", id: "sesn_01abc" }),
  };
  return { env, item, secret, records, target, alerts };
}

function capture(t: TestContext, respond: () => Response) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body) });
    return respond();
  });
  return calls;
}

describe("Managed Agents webhook signature and payload", () => {
  it("is Standard Webhooks signed: the official SDK's unwrap() verifies it, and the HMAC matches the spec", async (t) => {
    const { env, item, secret } = await fixture();
    const calls = capture(t, () => new Response(null, { status: 204 }));
    const m = message(item, 1);
    await processEventsQueueBatch(batchOf("camelrun-v2-prod-events", m), env);
    assert.equal(m.acked, 1);
    assert.equal(calls.length, 1);
    const { headers, body } = calls[0]!;
    assert.equal(headers["webhook-id"], item.eventId);
    assert.match(headers["webhook-timestamp"]!, /^\d{10}$/);
    assert.match(headers["webhook-signature"]!, /^v1,[A-Za-z0-9+/]+=*$/);
    assert.ok(!Object.keys(headers).some((h) => h.startsWith("x-camelrun")), "no camelRun signature headers");
    assert.match(secret, /^whsec_[A-Za-z0-9+/]{43}=$/);
    assert.equal(Buffer.from(secret.slice(6), "base64").length, 32);

    const client = new Anthropic({ apiKey: "unused", webhookKey: secret });
    const event = client.beta.webhooks.unwrap(body, { headers });
    assert.deepEqual(event, {
      type: "event",
      id: item.eventId,
      created_at: "2026-12-04T10:00:00.000Z",
      data: { type: "session.status_idled", id: "sesn_01abc", organization_id: TENANT, workspace_id: TENANT },
    });
    // Spec-faithful: HMAC-SHA256 over `${id}.${timestamp}.${body}` keyed with the bytes after `whsec_`.
    const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
      .update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
    assert.equal(headers["webhook-signature"], `v1,${expected}`);
    assert.equal(await signStandardWebhook(secret, headers["webhook-id"]!, Number(headers["webhook-timestamp"]), body), `v1,${expected}`);

    assert.throws(() => client.beta.webhooks.unwrap(body.replace("sesn_01abc", "sesn_01xyz"), { headers }), "a changed body fails");
    assert.throws(() => client.beta.webhooks.unwrap(body, { headers, key: mintStandardWebhookSecret() }), "another key fails");
    const stale = { ...headers, "webhook-timestamp": String(Number(headers["webhook-timestamp"]) - 600) };
    assert.throws(() => client.beta.webhooks.unwrap(body, { headers: stale }), "older than 5 minutes fails");
  });

  it("names exactly the SDK's workspace event types, with each type's own ids", () => {
    const sdkDir = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/sdk"));
    const dts = readFileSync(join(sdkDir, "resources/beta/webhooks.d.ts"), "utf8");
    const sdk = new Map<string, string[]>();
    for (const m of dts.matchAll(/export interface BetaWebhook\w+EventData \{([\s\S]*?)\n\}/g)) {
      const fields = [...m[1]!.matchAll(/^\s{4}(\w+): /gm)].map((f) => f[1]!);
      const type = /type: '([^']+)'/.exec(m[1]!)?.[1];
      if (type) sdk.set(type, fields.sort());
    }
    assert.ok(sdk.size > 40, `parsed ${sdk.size} SDK event types`);
    // Workspace events (they carry workspace_id). The session.created/pending/running/idled/requires_action/archived
    // types are in the SDK's union but not in Managed Agents' event table, and Anthropic sends none of them.
    const legacy = new Set(["session.created", "session.pending", "session.running", "session.idled", "session.requires_action", "session.archived"]);
    const workspace = [...sdk].filter(([, f]) => f.includes("workspace_id")).map(([t]) => t).filter((t) => !legacy.has(t)).sort();
    assert.deepEqual([...ev.CMA_WEBHOOK_EVENT_TYPES].sort(), workspace);
    for (const type of ev.CMA_WEBHOOK_EVENT_TYPES) {
      const extra = Object.fromEntries(ev.cmaWebhookExtraKeys(type).map((k) => [k, `${k}_1`]));
      const data = ev.cmaWebhookData(TENANT, { type, id: "res_1", extra });
      assert.deepEqual(Object.keys(data).sort(), sdk.get(type), type);
      assert.equal(data.type, type);
    }
    const body = JSON.parse(ev.cmaWebhookEnvelope("whe_1", 0 + Date.parse("2026-01-02T03:04:05Z"), { type: "agent.created", id: "agent_1" }));
    assert.deepEqual(Object.keys(body), ["type", "id", "created_at", "data"]);
    assert.equal(body.created_at, "2026-01-02T03:04:05.000Z");
  });

  it("maps a facade session's run events to session events, as its event stream reads them", () => {
    assert.equal(ev.cmaSessionIdOfKey("cma_sesn_01ABCdef"), "sesn_01ABCdef");
    assert.equal(ev.cmaSessionIdOfKey("my-agent"), null);
    assert.equal(ev.cmaSessionIdOfKey("cma_other"), null);
    const types = (type: string, data: Record<string, unknown> = {}) => ev.cmaSessionRunEvents("sesn_1", type, data).events.map((e) => e.type);
    assert.deepEqual(types("run_started"), ["session.status_run_started"]);
    assert.deepEqual(types("run_resumed"), ["session.status_run_started"]);
    assert.deepEqual(types("run_completed"), ["session.status_idled"]);
    assert.deepEqual(types("run_cancelled"), ["session.status_idled"]);
    assert.deepEqual(types("input_required"), ["session.status_idled"]);
    assert.deepEqual(types("run_failed", { error: { code: "model_error" } }), ["session.status_idled"]);
    const budget = ev.cmaSessionRunEvents("sesn_1", "run_failed", { error: { code: "spend_limit_exceeded" } });
    assert.deepEqual(budget.events.map((e) => e.type), ["session.budget_reached", "session.status_idled"]);
    assert.equal(budget.budgetReached, true);
    assert.deepEqual(types("outcome_evaluation", { startedAt: 1 }), []);
    assert.deepEqual(types("outcome_evaluation", { startedAt: 1, endedAt: 2 }), ["session.outcome_evaluation_ended"]);
    assert.deepEqual(types("run_queued"), []);
    assert.deepEqual(types("context_compacted"), []);
    assert.equal(ev.cmaThreadIdOfHandle("sub_0123456789abcdef"), childThreadId("sub_0123456789abcdef"));
  });
});

describe("Managed Agents webhook delivery", () => {
  it("retries a failed delivery with the events queue's backoff, records each attempt, and logs the last", async (t) => {
    const { env, item, records } = await fixture();
    capture(t, () => new Response("down", { status: 503 }));
    const errors: unknown[][] = [];
    t.mock.method(console, "error", (...a: unknown[]) => { errors.push(a); });
    const delays: number[] = [];
    for (let attempts = 1; attempts <= EVENTS_QUEUE_MAX_RETRIES + 1; attempts++) {
      const m = message(item, attempts);
      await processEventsQueueBatch(batchOf("camelrun-v2-prod-events", m), env);
      assert.equal(m.acked, 0);
      delays.push(m.retries[0]!.delaySeconds!);
    }
    assert.deepEqual(delays, [30, 60, 120, 240, 480, 900]);
    assert.equal(records.length, EVENTS_QUEUE_MAX_RETRIES + 1);
    assert.deepEqual(records.map((r) => r.result.attempt), [1, 2, 3, 4, 5, 6]);
    assert.ok(records.every((r) => !r.result.ok && r.result.error === "http_503" && r.disable === undefined));
    const exhausted = errors.map(([l]) => { try { return JSON.parse(String(l)); } catch { return {}; } }).filter((e) => e.event === "event_delivery_exhausted");
    assert.equal(exhausted.length, 1);
    assert.equal(exhausted[0].endpointId, ENDPOINT);
    assert.doesNotMatch(JSON.stringify(errors), /sesn_01abc/, "the payload is never logged");
  });

  it("retries a 4xx too (Anthropic retries any non-2xx) and lets Retry-After set the delay", async (t) => {
    const { env, item } = await fixture();
    capture(t, () => new Response("no", { status: 400 }));
    const m = message(item, 1);
    await processEventsQueueBatch(batchOf("q", m), env);
    assert.deepEqual(m.retries, [{ delaySeconds: 30 }]);
    t.mock.restoreAll();
    capture(t, () => new Response("slow", { status: 429, headers: { "Retry-After": "9" } }));
    const m2 = message(item, 2);
    await processEventsQueueBatch(batchOf("q", m2), env);
    assert.deepEqual(m2.retries, [{ delaySeconds: 9 }]);
  });

  it("dead-letters with ids only: the logged line and the analytics point name the event, never the payload", async (t) => {
    const fx = await fixture();
    const posts: string[] = [];
    t.mock.method(globalThis, "fetch", async (_i: RequestInfo, init?: RequestInit) => { posts.push(String(init?.body)); return new Response(null, { status: 204 }); });
    const errors: unknown[][] = [];
    t.mock.method(console, "error", (...a: unknown[]) => { errors.push(a); });
    const m = message(fx.item, 1, "dlq_1");
    await processDeadLetterBatch(batchOf("camelrun-v2-prod-events-dlq", m), fx.env);
    assert.equal(m.acked, 1);
    const line = errors.map(([l]) => { try { return JSON.parse(String(l)); } catch { return {}; } }).find((e) => e.event === "event_dead_lettered");
    assert.equal(line?.endpointId, ENDPOINT);
    assert.equal(line?.eventType, "session.status_idled");
    const alertsText = JSON.stringify(fx.alerts);
    assert.match(alertsText, /session\.status_idled/);
    assert.doesNotMatch(JSON.stringify([errors, fx.alerts, posts]), /sesn_01abc/);
  });

  it("disables the endpoint on a redirect without following or retrying it", async (t) => {
    const { env, item, records } = await fixture();
    const calls = capture(t, () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } }));
    t.mock.method(console, "warn", () => {});
    const m = message(item, 1);
    await processEventsQueueBatch(batchOf("q", m), env);
    assert.equal(calls.length, 1);
    assert.equal(m.acked, 1);
    assert.deepEqual(m.retries, []);
    assert.equal(records[0]!.disable, store.DISABLED_REDIRECT);
    assert.equal(records[0]!.result.error, "redirect");
  });

  it("refuses an address that is not public at send time (SSRF): nothing is sent and the endpoint is disabled", async (t) => {
    for (const url of ["https://10.0.0.1/hook", "https://169.254.169.254/latest", "https://localhost/hook", "http://127.0.0.1:9/hook", "https://[::1]/x"]) {
      const { env, item, records } = await fixture({ url });
      const calls = capture(t, () => new Response(null, { status: 204 }));
      t.mock.method(console, "warn", () => {});
      const m = message(item, 1);
      await processEventsQueueBatch(batchOf("q", m), env);
      assert.equal(calls.length, 0, url);
      assert.equal(m.acked, 1, url);
      assert.equal(records[0]!.disable, store.DISABLED_INVALID_ADDRESS, url);
      t.mock.restoreAll();
    }
  });

  it("sends nothing to a disabled or deleted endpoint, and does not retry", async (t) => {
    for (const opts of [{ state: "disabled" as const }, { missing: true }]) {
      const { env, item, records } = await fixture(opts);
      const calls = capture(t, () => new Response(null, { status: 204 }));
      const m = message(item, 1);
      await processEventsQueueBatch(batchOf("q", m), env);
      assert.equal(calls.length, 0);
      assert.equal(m.acked, 1);
      assert.equal(records.length, 0);
      t.mock.restoreAll();
    }
  });
});

describe("Managed Agents webhook endpoint store", () => {
  const events = (n: number) => Array.from({ length: n }, () => ({ type: "agent.created" as const, id: "agent_1" }));

  it("seals the secret, returns it once, caps endpoints at 32, and fans an event out to subscribed enabled endpoints", async () => {
    const sql = nodeSqlStorage();
    store.ensureCmaWebhookSchema(sql);
    const a = await store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: "https://a.example.com/h", enabledEvents: ["agent.created", "session.status_idled"], name: "A" });
    assert.match(a.signingSecret, /^whsec_/);
    assert.match(a.endpoint.id, /^whep_[0-9a-f]{24}$/);
    assert.ok(!JSON.stringify(a.endpoint).includes(a.signingSecret));
    const row = sql.exec<{ sealed_secret: string }>("SELECT sealed_secret FROM cma_webhook_endpoints").one();
    assert.ok(!row.sealed_secret.includes(a.signingSecret.slice(6)), "sealed at rest");
    assert.equal(await openSecret(row.sealed_secret, VAULT_SECRET), a.signingSecret);
    assert.ok(!JSON.stringify(store.listCmaWebhookEndpoints(sql)).includes(a.signingSecret), "no read returns it");

    const b = await store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: "https://b.example.com/h", enabledEvents: ["agent.created"] });
    const c = await store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: "https://c.example.com/h", enabledEvents: ["vault.created"] });
    store.updateCmaWebhookEndpoint(sql, b.endpoint.id, { state: "disabled" });
    const msgs = await store.cmaWebhookMessages(sql, TENANT, events(1));
    assert.deepEqual(msgs.map((m) => m.endpointId), [a.endpoint.id]);
    assert.equal(msgs[0]!.data.id, "agent_1");

    store.updateCmaWebhookEndpoint(sql, b.endpoint.id, { state: "enabled" });
    const two = await store.cmaWebhookMessages(sql, TENANT, events(1));
    assert.deepEqual(two.map((m) => m.endpointId).sort(), [a.endpoint.id, b.endpoint.id].sort());
    assert.equal(two[0]!.eventId, two[1]!.eventId, "one event id across endpoints");
    assert.match(two[0]!.eventId, /^whe_/);
    const keyed1 = await store.cmaWebhookMessages(sql, TENANT, [{ type: "agent.created", id: "agent_1", key: "dep:1" }]);
    const keyed2 = await store.cmaWebhookMessages(sql, TENANT, [{ type: "agent.created", id: "agent_1", key: "dep:1" }]);
    assert.equal(keyed1[0]!.eventId, keyed2[0]!.eventId, "a keyed event's id is stable");
    assert.deepEqual(await store.cmaWebhookMessages(sql, TENANT, [{ type: "memory_store.created", id: "m" }]), [], "no subscriber, nothing queued");
    // A thread or credential event without its own id is refused rather than sent in the wrong shape.
    store.updateCmaWebhookEndpoint(sql, c.endpoint.id, { enabledEvents: ["vault_credential.created"] });
    const errs: unknown[] = [];
    const orig = console.error;
    console.error = (...x: unknown[]) => { errs.push(x); };
    try {
      assert.deepEqual(await store.cmaWebhookMessages(sql, TENANT, [{ type: "vault_credential.created", id: "vcrd_1" }]), []);
    } finally {
      console.error = orig;
    }
    assert.equal(errs.length, 1);
    const cred = await store.cmaWebhookMessages(sql, TENANT, [{ type: "vault_credential.created", id: "vcrd_1", extra: { vault_id: "vlt_1" } }]);
    assert.equal(cred[0]!.data.vault_id, "vlt_1");

    for (let i = 3; i < store.CMA_WEBHOOK_MAX_ENDPOINTS; i++) {
      await store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: `https://x${i}.example.com/h`, enabledEvents: ["agent.created"] });
    }
    await assert.rejects(store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: "https://y.example.com/h", enabledEvents: ["agent.created"] }), /at most 32/);
    await assert.rejects(store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: "https://y.example.com/h", enabledEvents: ["run.completed"] }), /enabled_events/);
  });

  it("updates only what it is sent, records deliveries, auto-disables, and regenerates the secret", async () => {
    const sql = nodeSqlStorage();
    store.ensureCmaWebhookSchema(sql);
    const { endpoint } = await store.createCmaWebhookEndpoint(sql, VAULT_SECRET, { url: "https://a.example.com/h", enabledEvents: ["agent.created"] });
    const same = store.updateCmaWebhookEndpoint(sql, endpoint.id, { enabledEvents: [] });
    assert.deepEqual(same!.enabledEvents, ["agent.created"], "an empty list leaves the set unchanged");
    const named = store.updateCmaWebhookEndpoint(sql, endpoint.id, { name: "n", description: "d" });
    assert.equal(named!.name, "n");
    assert.deepEqual(named!.enabledEvents, ["agent.created"]);
    const at = Date.now();
    const result = { webhookId: endpoint.id, url: endpoint.url, at, eventId: "whe_1", eventType: "agent.created", ok: false, status: 302, error: "redirect" as const, attempt: 1, durationMs: 3 };
    store.recordCmaWebhookDelivery(sql, result, store.DISABLED_REDIRECT);
    const off = store.getCmaWebhookEndpoint(sql, endpoint.id)!;
    assert.equal(off.state, "disabled");
    assert.equal(off.disabledReason, store.DISABLED_REDIRECT);
    assert.equal(off.consecutiveFailures, 1);
    assert.equal(off.lastDelivery?.status, 302);
    const on = store.updateCmaWebhookEndpoint(sql, endpoint.id, { state: "enabled" })!;
    assert.equal(on.state, "enabled");
    assert.equal(on.disabledReason, "", "re-enabling clears the reason");
    const before = store.getCmaWebhookTarget(sql, endpoint.id)!.sealedSecret;
    const fresh = await store.regenerateCmaWebhookSecret(sql, VAULT_SECRET, endpoint.id);
    assert.match(fresh!, /^whsec_/);
    assert.notEqual(store.getCmaWebhookTarget(sql, endpoint.id)!.sealedSecret, before);
    assert.equal(await store.regenerateCmaWebhookSecret(sql, VAULT_SECRET, "whep_missing"), null);
    assert.equal(store.deleteCmaWebhookEndpoint(sql, endpoint.id), true);
    assert.equal(store.deleteCmaWebhookEndpoint(sql, endpoint.id), false);
  });
});
