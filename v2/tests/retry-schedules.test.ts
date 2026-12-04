import assert from "node:assert/strict";
import { test } from "node:test";
import { appWebhookBackoffMs, outboxBackoffMs } from "../worker/src/lib/retry-schedules.ts";

test("the outbox schedules on backoffMs are exactly the schedules they replace", () => {
  for (let attempts = 0; attempts <= 40; attempts++) {
    assert.equal(outboxBackoffMs(attempts), 1_000 * 2 ** Math.min(attempts, 6), `channel outbox after ${attempts}`);
    assert.equal(appWebhookBackoffMs(attempts), 1_000 * 2 ** Math.min(attempts, 8), `app webhook after ${attempts}`);
  }
  assert.deepEqual([1, 2, 3, 6, 7, 20].map(outboxBackoffMs), [2_000, 4_000, 8_000, 64_000, 64_000, 64_000]);
});
