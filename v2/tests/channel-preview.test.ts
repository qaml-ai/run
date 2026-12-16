import assert from "node:assert/strict";
import { test } from "node:test";
import { ctxFor, json, stubFetch } from "./helpers/channel-adapter.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";

const hooks = workerHooks();
const { ChannelDO } = await import("../worker/src/channels/channel-do.ts");
const { slackAdapter } = await import("../worker/src/channels/adapters/slack.ts");
hooks.deregister();

for (const [scenario, replacement] of [["shorter text", "new"], ["empty reset", ""], ["completion before the progress timer", null]] as const) {
  test(`Slack replaces an interrupted preview on ${scenario}`, async t => {
    const sql = nodeSqlStorage();
    t.after(() => sql.db.close());
    const { calls, fetcher } = stubFetch(() => json({ ok: true, ts: "123.000001" }));
    const ctx = ctxFor(slackAdapter, { botToken: "fixture" }, fetcher);
    const channel = new ChannelDO({ storage: { sql } } as unknown as DurableObjectState, {} as never);
    Object.assign(channel, {
      cfg: { adapter: "slack" }, ctxFor: async () => ctx, retentionArmed: true,
      takeTokens: () => true, drainOutbox: async () => {}, scheduleAlarm: async () => {},
    });
    channel["sql"]();
    sql.exec("INSERT INTO threads (target_key, conversation, thread, updated_at) VALUES ('target', 'C1', '123.000000', 1)");
    sql.exec("INSERT INTO turns (run_id, agent_id, target_key, asker, status, started_at) VALUES ('run', 'a', 'target', 'u', 'running', 1)");
    await channel.onRunProgress({ runId: "run", text: "old draft" });
    if (replacement !== null) {
      sql.exec("UPDATE turns SET last_edit_at = 0");
      await channel.onRunProgress({ runId: "run", text: replacement });
    }
    await channel.onRunEvent({ runId: "run", agentId: "a", tenantId: "t", channelId: "c", type: "completed", text: "new answer" });
    const methods = calls.map(call => call.url.split("/").pop());
    const parts = sql.exec<{ body_json: string }>("SELECT body_json FROM outbox ORDER BY id").toArray().map(row => JSON.parse(row.body_json));
    if (replacement !== null) {
      assert.deepEqual(methods, ["chat.startStream", "chat.stopStream", "chat.update"]);
      assert.equal(JSON.parse(calls.at(-1)!.body).text, replacement || "…");
      assert.equal(parts.length, 1);
    } else {
      assert.deepEqual(methods, ["chat.startStream"]);
      assert.deepEqual(parts.map(p => p.op), ["stream_end", "edit"]);
      assert.equal(parts[0].text, "");
    }
    assert.deepEqual(parts.at(-1), { op: "edit", ref: "C1:123.000001", part: { type: "text", markdown: "new answer" } });
  });
}
