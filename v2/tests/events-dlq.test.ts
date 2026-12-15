/**
 * The events queue's retries and its dead-letter queue (no workerd): the consumer backs off and logs the last
 * attempt, the dead-letter consumer logs, counts and alerts inline (never through a queue, so it cannot loop), and
 * every checked-in wrangler config wires the same retries and its `<queue>-dlq`.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { isTenantScript, parseJsonc } from "../scripts/check-worker-config.ts";
import type { WebhookDeliveryResult } from "../worker/src/tenant-do.ts";
import type { Env, QueueMessagePayload } from "../worker/src/types.ts";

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

const { sendOpsAlert } = await import("../worker/src/canary.ts");
const { sealSecret } = await import("../worker/src/crypto.ts");
const { EVENTS_QUEUE_MAX_RETRIES, eventsQueueRetryDelaySeconds, processEventsQueueBatch } = await import("../worker/src/webhooks.ts");
const { EVENTS_DLQ_MAX_RETRIES, EVENTS_DLQ_RETRY_DELAY_SECONDS, isDeadLetterQueue, processDeadLetterBatch } = await import("../worker/src/events-dlq.ts");

const VAULT_SECRET = "test-vault-secret-events-dlq-32bytes!";
const OPS = "tnt_ops";

type Msg = { id: string; body: QueueMessagePayload; attempts: number; acked: number; retries: Array<{ delaySeconds?: number } | undefined> };

function message(body: QueueMessagePayload, attempts: number, id = "msg_1"): Msg & { ack(): void; retry(o?: { delaySeconds?: number }): void } {
  const m = {
    id, body, attempts, acked: 0, retries: [] as Msg["retries"],
    ack() { m.acked++; },
    retry(o?: { delaySeconds?: number }) { m.retries.push(o); },
  };
  return m;
}

const batchOf = (queue: string, ...messages: ReturnType<typeof message>[]) =>
  ({ queue, messages }) as unknown as MessageBatch<QueueMessagePayload>;

async function fixture() {
  const sealedSecret = await sealSecret("test-hook", VAULT_SECRET);
  const deliveries: WebhookDeliveryResult[][] = [];
  const tenant = (url: string) => ({
    async listEnabledWebhookTargets() { return [{ id: `wh_${url.length}`, url, events: ["*"], sealedSecret }]; },
    async recordWebhookDeliveries(results: WebhookDeliveryResult[]) { deliveries.push(results); },
  });
  const stubs = new Map<string, unknown>([
    ["tnt_customer", tenant("https://hooks.example.com/customer")],
    [OPS, tenant("https://hooks.example.com/ops")],
  ]);
  const sent: QueueMessagePayload[] = [];
  const points: Array<{ blobs?: unknown[] }> = [];
  const env = {
    VAULT_SECRET,
    OPS_ABUSE_ALERT_TENANT_ID: OPS,
    TENANT_DO: { idFromName: (n: string) => n, get: (id: string) => stubs.get(id) ?? assert.fail(`unexpected tenant ${id}`) },
    EVENTS_QUEUE: {
      async send(m: QueueMessagePayload) { sent.push(m); },
      async sendBatch(batch: Iterable<MessageSendRequest<QueueMessagePayload>>) {
        for (const { body } of batch) sent.push(body);
      },
    },
    ANALYTICS: { writeDataPoint(p: { blobs?: unknown[] }) { points.push(p); } },
  } as unknown as Env;
  const item: Extract<QueueMessagePayload, { kind: "webhook" }> = {
    kind: "webhook", tenantId: "tnt_customer", eventType: "run.completed", eventId: "evt_1", createdAt: Date.now(),
    payload: { secretish: "never logged" },
  };
  return { env, item, sent, points, deliveries };
}

function captureErrors(t: TestContext): unknown[][] {
  const lines: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { lines.push(args); });
  return lines;
}
const events = (lines: unknown[][]) =>
  lines.map(([first]) => { try { return JSON.parse(String(first)) as Record<string, unknown>; } catch { return {}; } });

describe("events queue consumer", () => {
  it("retries only the failed channel of a queued ops alert and logs safe email diagnostics", async (t) => {
    const { env, sent: queued } = await fixture();
    const errors = captureErrors(t);
    env.OPS_ALERT_EMAIL = "ops@example.invalid";
    let failWebhook = false;
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: failWebhook ? 503 : 200 }));
    for (const channel of ["webhooks", "email"]) {
      let emails = 0;
      fetch.mock.resetCalls();
      failWebhook = channel === "webhooks";
      env.EMAIL = { async send() {
        if (++emails === 1 && channel === "email") throw new Error("E_RATE_LIMIT_EXCEEDED ops@example.invalid");
        return {};
      } };
      await sendOpsAlert(env, "ops.canary_failed", "canary:x", {});
      assert.equal(queued.length, 2);
      assert.doesNotMatch(JSON.stringify(queued), /@example/);
      const messages = queued.splice(0).map(body => message(body, 1));
      await processEventsQueueBatch(batchOf("events", ...messages), env);
      const retry = messages.filter(m => m.retries.length);
      assert.equal(retry.length, 1);
      assert.deepEqual(retry[0]!.retries, [{ delaySeconds: 30 }]);
      failWebhook = false;
      const second = message(retry[0]!.body, 2);
      await processEventsQueueBatch(batchOf("events", second), env);
      assert.equal(second.acked, 1);
      assert.equal(emails, channel === "email" ? 2 : 1);
      assert.equal(fetch.mock.callCount(), channel === "webhooks" ? 2 : 1);
    }
    assert.deepEqual(events(errors).filter(e => e.event === "ops_alert_email_failed"), [
      { event: "ops_alert_email_failed", eventType: "ops.canary_failed", eventId: "canary:x", reason: "E_RATE_LIMIT_EXCEEDED" },
    ]);
    assert.doesNotMatch(JSON.stringify(errors), /@example/);
  });

  it("backs off 30 s doubling and logs only the exhausted attempt, without the payload", async (t) => {
    const { env, item } = await fixture();
    t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 503 }));
    const errors = captureErrors(t);
    const delays: number[] = [];
    for (let attempts = 1; attempts <= EVENTS_QUEUE_MAX_RETRIES + 1; attempts++) {
      const m = message(item, attempts);
      await processEventsQueueBatch(batchOf("camelrun-v2-prod-events", m), env);
      assert.equal(m.acked, 0);
      assert.equal(m.retries.length, 1, "retried, so the platform dead-letters it after the last attempt");
      delays.push(m.retries[0]!.delaySeconds!);
      const exhausted = events(errors).filter((e) => e.event === "event_delivery_exhausted");
      assert.equal(exhausted.length, attempts > EVENTS_QUEUE_MAX_RETRIES ? 1 : 0, `attempt ${attempts}`);
    }
    assert.deepEqual(delays, [30, 60, 120, 240, 480, 900]);
    const [line] = events(errors).filter((e) => e.event === "event_delivery_exhausted");
    assert.equal(line!.eventId, "evt_1");
    assert.equal(line!.attempts, EVENTS_QUEUE_MAX_RETRIES + 1);
    assert.doesNotMatch(JSON.stringify(errors), /never logged/);
    assert.equal(eventsQueueRetryDelaySeconds(30), 900, "capped at 15 minutes");
  });

  it("lets a receiver's Retry-After set the delay", async (t) => {
    const { env, item } = await fixture();
    t.mock.method(globalThis, "fetch", async () => new Response("slow", { status: 429, headers: { "Retry-After": "7" } }));
    const m = message(item, 4);
    await processEventsQueueBatch(batchOf("camelrun-v2-prod-events", m), env);
    assert.deepEqual(m.retries, [{ delaySeconds: 7 }]);
  });
});

describe("dead-letter consumer", () => {
  it("logs, counts and alerts ops inline, never through the queue", async (t) => {
    const { env, item, sent, points } = await fixture();
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo, init?: RequestInit) => {
      posts.push({ url: String(input instanceof Request ? input.url : input), body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 200 });
    });
    const errors = captureErrors(t);
    const m = message(item, 1, "msg_dead");
    await processDeadLetterBatch(batchOf("camelrun-v2-prod-events-dlq", m), env);
    assert.equal(m.acked, 1);
    assert.deepEqual(sent, [], "nothing is enqueued, so the alert cannot loop");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.url, "https://hooks.example.com/ops");
    assert.equal(posts[0]!.body.type, "ops.event_dead_lettered");
    assert.equal(posts[0]!.body.id, "dlq_msg_dead");
    assert.deepEqual(posts[0]!.body.data, {
      queue: "camelrun-v2-prod-events-dlq", messageId: "msg_dead", kind: "webhook", tenantId: "tnt_customer", eventType: "run.completed", eventId: "evt_1",
    });
    const logged = events(errors).find((e) => e.event === "event_dead_lettered");
    assert.ok(logged, "an error-level line");
    assert.equal(logged.eventId, "evt_1");
    assert.doesNotMatch(JSON.stringify(errors) + JSON.stringify(posts), /never logged/, "the payload is never repeated");
    assert.equal(points.length, 1);
    assert.equal(points[0]!.blobs![0], "event_dead_lettered");
  });

  it("emails the dead-letter notice inline and retries transient email failures through the DLQ", async (t) => {
    const { env, item, sent } = await fixture();
    captureErrors(t);
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
    env.OPS_ALERT_EMAIL = "ops@example.invalid";
    const emails: unknown[] = [];
    env.EMAIL = { async send(mail) {
      emails.push(mail);
      if (emails.length === 1) throw new Error("network");
      return {};
    } };
    const first = message(item, 1);
    const next = message(item, 2);
    await processDeadLetterBatch(batchOf("events-dlq", first), env);
    assert.deepEqual(first.retries, [{ delaySeconds: EVENTS_DLQ_RETRY_DELAY_SECONDS }]);
    await processDeadLetterBatch(batchOf("events-dlq", next), env);
    assert.equal(next.acked, 1);
    assert.equal(emails.length, 2);
    assert.match(JSON.stringify(emails[1]), /ops.event_dead_lettered.*dlq_msg_1/);
    assert.doesNotMatch(JSON.stringify(emails), /never logged/);
    assert.deepEqual(sent, []);
  });

  it("does not alert the ops receiver about its own lost alert", async (t) => {
    const { env, sent } = await fixture();
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
    const errors = captureErrors(t);
    const lostAlert: QueueMessagePayload = { kind: "webhook", tenantId: OPS, eventType: "tenant.suspended", eventId: "abuse_1", createdAt: Date.now(), payload: {} };
    const m = message(lostAlert, 1);
    await processDeadLetterBatch(batchOf("camelrun-v2-prod-events-dlq", m), env);
    assert.equal(m.acked, 1);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(sent, []);
    assert.equal(events(errors).find((e) => e.event === "event_dead_lettered")?.alerted, false);
  });

  it("retries an alert that could not be delivered, then logs and gives up", async (t) => {
    const { env, item, sent } = await fixture();
    t.mock.method(globalThis, "fetch", async () => new Response("down", { status: 503 }));
    const errors = captureErrors(t);
    for (let attempts = 1; attempts <= EVENTS_DLQ_MAX_RETRIES + 1; attempts++) {
      const m = message(item, attempts);
      await processDeadLetterBatch(batchOf("camelrun-v2-prod-events-dlq", m), env);
      if (attempts <= EVENTS_DLQ_MAX_RETRIES) assert.deepEqual([m.acked, m.retries], [0, [{ delaySeconds: EVENTS_DLQ_RETRY_DELAY_SECONDS }]]);
      else assert.deepEqual([m.acked, m.retries], [1, []]);
    }
    assert.equal(events(errors).filter((e) => e.event === "event_dead_lettered").length, 1, "the dead letter is logged once");
    assert.equal(events(errors).filter((e) => e.event === "event_dead_letter_alert_failed").length, 1);
    assert.deepEqual(sent, []);
  });

  it("is chosen by the queue's -dlq suffix", async (t) => {
    assert.equal(isDeadLetterQueue("camelrun-v2-prod-events-dlq"), true);
    assert.equal(isDeadLetterQueue("camelrun-v2-prod-events"), false);
    const { default: app } = await import("../worker/src/index.ts");
    const { env, item } = await fixture();
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
    captureErrors(t);
    const m = message(item, 1);
    await app.queue(batchOf("camelrun-v2-prod-events-dlq", m), env, {} as ExecutionContext);
    assert.equal(m.acked, 1);
  });
});

describe("wrangler configs", () => {
  const v2 = fileURLToPath(new URL("..", import.meta.url));
  type Consumer = { queue: string; max_retries?: number; retry_delay?: number; dead_letter_queue?: string };
  const configs = ["worker", "self-host"].flatMap((dir) =>
    readdirSync(join(v2, dir)).filter((f) => /^wrangler.*\.jsonc?$/.test(f)).map((f) => ({
      file: `${dir}/${f}`,
      config: parseJsonc(readFileSync(join(v2, dir, f), "utf8")) as { queues?: { producers?: Array<{ binding: string; queue: string }>; consumers?: Consumer[] } },
    })),
  );

  it("give every events queue the same retries, a backoff and its <queue>-dlq consumer", () => {
    const problems: string[] = [];
    let checked = 0;
    const consumedQueues = new Set<string>();
    const producerOnly: Array<{ file: string; events: string }> = [];
    for (const { file, config } of configs) {
      const events = config.queues?.producers?.find((p) => p.binding === "EVENTS_QUEUE")?.queue;
      if (!events) continue;
      checked++;
      const consumers = config.queues?.consumers ?? [];
      // Split DO scripts (camelrun-v2-prod-tenant) are producer-only: Cloudflare allows one consumer Worker per queue,
      // and camelrun-v2-prod owns the events and DLQ consumers. Verify it defines no consumers and its queue is consumed.
      if (isTenantScript(config as unknown as Record<string, unknown>)) {
        if (consumers.length > 0) problems.push(`${file}: split script must be producer-only (consumers live on the API Worker)`);
        producerOnly.push({ file, events });
        continue;
      }
      const main = consumers.find((c) => c.queue === events);
      if (!main) { problems.push(`${file}: no consumer for ${events}`); continue; }
      consumedQueues.add(events);
      if (main.max_retries !== EVENTS_QUEUE_MAX_RETRIES) problems.push(`${file}: max_retries ${main.max_retries}, want EVENTS_QUEUE_MAX_RETRIES (${EVENTS_QUEUE_MAX_RETRIES})`);
      // celld (self-host/wrangler.celld.jsonc) takes no retry_delay or dead_letter_queue: the last attempt's error log is all it gets.
      if (file === "self-host/wrangler.celld.jsonc") continue;
      const dlq = `${events}-dlq`;
      if (main.dead_letter_queue !== dlq) problems.push(`${file}: dead_letter_queue ${main.dead_letter_queue}, want ${dlq}`);
      if (!main.retry_delay) problems.push(`${file}: no retry_delay`);
      const dead = consumers.find((c) => c.queue === dlq);
      if (!dead) problems.push(`${file}: no consumer for ${dlq}`);
      else {
        if (dead.max_retries !== EVENTS_DLQ_MAX_RETRIES) problems.push(`${file}: ${dlq} max_retries ${dead.max_retries}, want ${EVENTS_DLQ_MAX_RETRIES}`);
        if (dead.dead_letter_queue) problems.push(`${file}: ${dlq} must not have a dead-letter queue of its own`);
        if (!isDeadLetterQueue(dlq)) problems.push(`${file}: ${dlq} is not routed to the dead-letter consumer`);
      }
    }
    for (const { file, events } of producerOnly) {
      if (!consumedQueues.has(events)) problems.push(`${file}: producer queue ${events} has no verified consumer in any config`);
    }
    assert.ok(checked >= 5, `checked ${checked} configs`);
    assert.deepEqual(problems, [], problems.join("\n"));
  });
});
