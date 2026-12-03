/**
 * The events queue's dead-letter consumer. A message that failed every attempt on the events queue
 * (`EVENTS_QUEUE_MAX_RETRIES`, `webhooks.ts`) lands on `<events queue>-dlq`. Each one is logged at error level, written
 * to Analytics Engine and raised as an `ops.event_dead_lettered` alert.
 *
 * No loop: the alert is delivered inline to the ops alert tenant's webhooks, never through either queue. A dead-lettered
 * message that was itself for the ops alert tenant is logged and counted but not alerted again, since the receiver
 * that just failed it is the one the alert would go to.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { recordCamelRunAnalyticsEffect } from "./analytics.ts";
import { sendOpsAlertEffect } from "./canary.ts";
import { describeQueueMessage } from "./webhooks.ts";
import type { Env, QueueMessagePayload } from "./types.ts";

/** The dead-letter consumer's `max_retries` (an alert that could not be delivered is tried again, then given up). */
export const EVENTS_DLQ_MAX_RETRIES = 3;
export const EVENTS_DLQ_RETRY_DELAY_SECONDS = 60;

/** Dead-letter queues are named `<queue>-dlq`; `index.ts` routes a batch from one here. */
export function isDeadLetterQueue(queue: string): boolean {
  return queue.endsWith("-dlq");
}

export const processDeadLetterBatchEffect = Effect.fn("EventsDlq.processBatch")(function*(
  batch: MessageBatch<QueueMessagePayload>, env: Env,
) {
  const opsTenant = env.OPS_ABUSE_ALERT_TENANT_ID?.trim() || null;
  for (const msg of batch.messages) {
    const about = describeQueueMessage(msg.body);
    const forOpsReceiver = opsTenant !== null && msg.body.tenantId === opsTenant;
    if (msg.attempts === 1) {
      console.error(JSON.stringify({ event: "event_dead_lettered", queue: batch.queue, messageId: msg.id, ...about, alerted: !forOpsReceiver }));
      yield* recordCamelRunAnalyticsEffect(env.ANALYTICS, {
        event: "event_dead_lettered",
        tenantId: msg.body.tenantId,
        agentId: "",
        errorCode: about.eventType ?? about.kind ?? "",
        errorSummary: `${batch.queue} ${msg.id}`,
      });
    }
    if (forOpsReceiver) {
      msg.ack();
      continue;
    }
    const alert = Effect.gen(function*() {
      yield* sendOpsAlertEffect(env, "ops.event_dead_lettered", `dlq_${msg.id}`, { queue: batch.queue, messageId: msg.id, ...about }, { inline: true }).pipe(
        Effect.mapError((error) => error.cause),
      );
      msg.ack();
    });
    yield* alert.pipe(Effect.catchCause((cause) => Effect.sync(() => {
      const error = Cause.squash(cause);
      if (msg.attempts > EVENTS_DLQ_MAX_RETRIES) {
        console.error(JSON.stringify({
          event: "event_dead_letter_alert_failed", queue: batch.queue, messageId: msg.id, ...about, attempts: msg.attempts,
          error: error instanceof Error ? error.message : String(error),
        }));
        msg.ack();
      } else {
        msg.retry({ delaySeconds: EVENTS_DLQ_RETRY_DELAY_SECONDS });
      }
    })));
  }
});

export async function processDeadLetterBatch(batch: MessageBatch<QueueMessagePayload>, env: Env): Promise<void> {
  return Effect.runPromise(processDeadLetterBatchEffect(batch, env));
}
