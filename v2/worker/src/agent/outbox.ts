import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { getChannelStub } from "../channels/stub.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { ServiceUnavailableError } from "../effect/errors.ts";
import { sendOutbox } from "../effect/outbox.ts";
import { deliverDueParentNotifications } from "../pi/parent-notify-outbox.ts";
import { deliverRunReports } from "../pi/run-report-outbox.ts";
import { deliverDueSettlements, flushAllSettlements, hasUnreconciledRuns, reconcileUnsettledRuns } from "../pi/settlement-outbox.ts";
import { extractApiError, type AgentConfig, type Env, type QueueMessagePayload } from "../types.ts";
import { deliverChannelReplyMessage, deliverWebhookMessage, WebhookRetryableError } from "../webhooks.ts";

/** Non-required outbox deliveries (run-terminal webhooks, channel replies) are dropped after this many attempts (~25 min). */
const APP_WEBHOOK_MAX_ATTEMPTS = 12;

function makeAgentOutbox(env: Env, sql: () => SqlStorage, readConfig: () => AgentConfig | null) {
  type Billing = Parameters<typeof reconcileUnsettledRuns>[1];

  const report = Effect.fn("AgentOutbox.deliverRunReports")((
    cfg: { id: string; tenantId: string }, firstNewSeq: number | null, stopping: () => boolean,
  ) => Effect.promise(() => deliverRunReports(env, sql(), cfg, firstNewSeq, stopping)));

  const notify = Effect.fn("AgentOutbox.deliverParentNotifications")((
    now: number, deliver: Parameters<typeof deliverDueParentNotifications>[2], stopping: () => boolean,
  ) => Effect.promise(() => deliverDueParentNotifications(sql(), now, deliver, stopping)));

  const reconcileAndDeliver = Effect.fn("AgentOutbox.reconcileAndDeliver")(function*(
    billing: Billing, now: number, stopping: () => boolean,
  ) {
    yield* Effect.promise(() => reconcileUnsettledRuns(sql(), billing, now));
    yield* Effect.promise(() => deliverDueSettlements(env, sql(), now, stopping));
  });

  const flushSettlements = Effect.fn("AgentOutbox.flushSettlements")(function*(billing: Billing | null) {
    if (billing) {
      while (hasUnreconciledRuns(sql())) {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.promise(() => reconcileUnsettledRuns(sql(), billing, now));
      }
    }
    const now = yield* Clock.currentTimeMillis;
    const { remaining } = yield* Effect.promise(() => flushAllSettlements(env, sql(), now));
    if (remaining > 0) {
      return yield* new ServiceUnavailableError({
        code: "settlement_pending",
        message: `${remaining} usage charge(s) of this agent could not be delivered yet; the deletion retries until they are`,
      });
    }
  });

  const deliverAppWebhooks = Effect.fn("AgentOutbox.deliverAppWebhooks")(function*(now: number, stopping: () => boolean) {
    const deliveries = sql()
      .exec<{ id: string; message_json: string; attempts: number; required: number }>(
        "SELECT id, message_json, attempts, required FROM app_webhook_deliveries WHERE next_attempt_at <= ? ORDER BY next_attempt_at LIMIT 10",
        now,
      )
      .toArray();
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const deliver = Effect.fn("AgentOutbox.deliverAppWebhook")(function*({ id, message_json, attempts, required }: typeof deliveries[number]) {
      const result = yield* Effect.result(sendOutbox(async () => {
        const message = JSON.parse(message_json) as QueueMessagePayload;
        if (message.kind === "channel_reply") {
          await deliverChannelReplyMessage(env, message);
        } else if (message.kind === "channel_event") {
          await getChannelStub(env, message.event.channelId).onRunEvent(message.event);
        } else {
          await deliverWebhookMessage(env, message, required === 1, attempts + 1);
        }
        if (!stopping()) {
          sql().exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
        }
      }));
      if (result._tag === "Failure") {
        const error = result.failure;
        if (stopping()) return;
        const delivery = { id, attempt: attempts + 1, code: extractApiError(error)?.code };
        // required: 1 retries any non-2xx without a cap; 2 (server_errors) retries 5xx/429/transport without a cap
        // (its other 4xx were final in deliverWebhookMessage); 0 retries 5xx/429/transport up to the cap.
        if (required === 0 && attempts + 1 >= APP_WEBHOOK_MAX_ATTEMPTS) {
          console.error({ message: "Outbound delivery dropped after retries", ...delivery });
          const cfg = readConfig();
          recordCriticalSignal(env.ANALYTICS, "outbound_delivery_dropped", { tenantId: cfg?.tenantId ?? "", agentId: cfg?.id ?? "", detail: `app delivery ${id} after ${delivery.attempt} attempts${delivery.code ? `: ${delivery.code}` : ""}` });
          sql().exec("DELETE FROM app_webhook_deliveries WHERE id = ?", id);
          return;
        }
        if (attempts === 2) {
          console.error({ message: "App turn webhook delivery delayed", ...delivery });
        } else {
          console.warn({ message: "App turn webhook delivery retry", ...delivery });
        }
        const backoffDelay = 1_000 * 2 ** Math.min(attempts, 8);
        const retryAfterMs =
          error instanceof WebhookRetryableError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : undefined;
        const delay = retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay;
        sql().exec(
          "UPDATE app_webhook_deliveries SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?",
          (yield* Clock.currentTimeMillis) + delay,
          id,
        );
      }
    });
    yield* Effect.promise(() => Promise.all(deliveries.map(row => run(deliver(row)))));
  });

  return { deliverRunReports: report, deliverParentNotifications: notify, reconcileAndDeliver, flushSettlements, deliverAppWebhooks };
}

export class AgentOutbox extends Context.Service<AgentOutbox, ReturnType<typeof makeAgentOutbox>>()("camelrun/AgentOutbox") {
  static layer(...args: Parameters<typeof makeAgentOutbox>): Layer.Layer<AgentOutbox> {
    return Layer.succeed(AgentOutbox, makeAgentOutbox(...args));
  }
}
