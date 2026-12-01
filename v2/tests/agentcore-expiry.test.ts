/**
 * AgentCore expiry and the forward-recovery switch, across Worker restarts on one Durable Object directory:
 *  - a session that filled its 20,000-event quota and then expired accepts new events (expired rows do not count);
 *  - an expired event's clientToken does not deduplicate a new event;
 *  - AgentCoreDO's own alarm deletes expired events in bounded batches and expired records (with their FTS entries)
 *    on their own budget, re-arms itself while a backlog remains, and the re-armed alarm runs again;
 *  - AGENTCORE_COMPAT_ENABLED=false answers 404 on every AgentCore route while the class, binding and data stay,
 *    and turning it back on serves the same data.
 * Rows are aged by editing the stopped object's SQLite file, and the alarm is moved the same way (workerd keeps it in
 * the object's `_cf_METADATA` and the namespace's `_cf_ALARM`).
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AgentCoreWorld, createTenant, type Harness } from "./helpers/agentcore-harness.ts";

const world = new AgentCoreWorld();
test.after(async () => { await world.dispose(); });

const DAY = 86_400_000;
const AGED = 20_000;
const conv = (text: string) => [{ conversational: { role: "USER", content: { text } } }];

async function call(h: Harness, path: string, body: unknown, bearer: string, method = "POST") {
  const res = await h.fetch(path, { method, bearer, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not json */ }
  return { status: res.status, json, text };
}

function agentCoreDb(): string {
  const files = world.doFiles("AgentCoreDO").filter((f) => f.endsWith(".sqlite") && !f.endsWith("metadata.sqlite"));
  assert.equal(files.length, 1, files.join(", "));
  return join(world.persistDir, files[0]!);
}

function countAged(memoryId: string): number {
  const db = new DatabaseSync(agentCoreDb());
  try {
    return Number((db.prepare("SELECT COUNT(*) AS n FROM ac_events WHERE memory_id = ? AND created_at < ?").get(memoryId, Date.now() - 5 * DAY) as { n: number }).n);
  } finally {
    db.close();
  }
}

function countRecords(memoryId: string): { expired: number; live: number } {
  const db = new DatabaseSync(agentCoreDb());
  try {
    const r = db.prepare("SELECT SUM(expires_at IS NOT NULL AND expires_at <= ?) AS expired, SUM(expires_at IS NULL) AS live FROM ac_records WHERE memory_id = ?").get(Date.now(), memoryId) as { expired: number | null; live: number | null };
    return { expired: Number(r.expired ?? 0), live: Number(r.live ?? 0) };
  } finally {
    db.close();
  }
}

/** Move the object's alarm (both places workerd keeps it) to `ms` from now. */
function moveAlarm(ms: number): void {
  const soon = BigInt(Date.now() + ms) * 1_000_000n;
  const meta = new DatabaseSync(agentCoreDb());
  meta.prepare("UPDATE _cf_METADATA SET value = ? WHERE key = 1").run(soon);
  meta.close();
  const ns = new DatabaseSync(join(world.persistDir, "do", "camelrun-worker-v2-AgentCoreDO", "metadata.sqlite"));
  ns.prepare("UPDATE _cf_ALARM SET scheduled_time = ?").run(soon);
  ns.close();
}

function alarmAt(): number | null {
  const db = new DatabaseSync(agentCoreDb(), { readBigInts: true });
  try {
    const row = db.prepare("SELECT value FROM _cf_METADATA WHERE key = 1").get() as { value: bigint } | undefined;
    return row ? Number(row.value / 1_000_000n) : null;
  } finally {
    db.close();
  }
}

test("an expired-full session accepts events, expired tokens do not deduplicate, the alarm prunes in batches, and the kill switch keeps the data", async () => {
  let h = await world.start();
  const a = await createTenant(h, "agentcore-expiry");
  const created = await call(h, "/agentcore/control/memories/create", { name: "exp_mem", eventExpiryDuration: 3 }, a.apiKey);
  assert.equal(created.status, 202, created.text);
  const memoryId = String((created.json.memory as { id: string }).id);
  const keep = await call(h, `/agentcore/memories/${memoryId}/events`, { actorId: "u1", sessionId: "keep", eventTimestamp: Date.now() / 1000, payload: conv("still here") }, a.apiKey);
  assert.equal(keep.status, 201, keep.text);
  const notes = Array.from({ length: 30 }, (_, i) => ({ requestIdentifier: `n${i}`, namespaces: ["/notes/"], content: { text: `${i < 20 ? "expiring" : "lasting"} note ${i}` }, timestamp: Date.now() / 1000 }));
  assert.equal((await call(h, `/agentcore/memories/${memoryId}/memoryRecords/batchCreate`, { records: notes }, a.apiKey)).status, 201);
  const keyRes = await call(h, "/v2/agentcore/access-keys", {}, a.apiKey);
  const accessKeyId = String(keyRes.json.accessKeyId);
  await h.stop();

  // A session that reached its 20,000-event quota ten days ago (the memory keeps events three days); one of those
  // events carried clientToken "old-token".
  const now = Date.now();
  const db = new DatabaseSync(agentCoreDb());
  db.exec("BEGIN");
  const ins = db.prepare(`INSERT INTO ac_events (memory_id, actor_id, session_id, event_id, event_ts, branch_name, branch_root, payload, metadata, created_at, client_token)
    VALUES (?, 'u1', 'full', ?, ?, NULL, NULL, ?, NULL, ?, ?)`);
  const payload = JSON.stringify(conv("old"));
  for (let i = 0; i < AGED; i++) {
    const ts = now - 10 * DAY + i;
    ins.run(memoryId, `${ts}#${randomBytes(8).toString("hex")}`, ts, payload, ts, i === 0 ? "old-token" : null);
  }
  db.exec("COMMIT");
  // Twenty records reached their expiresAt (the API has no way to set it, so it is set here).
  db.prepare("UPDATE ac_records SET expires_at = ? WHERE memory_id = ? AND text LIKE 'expiring%'").run(now - 1000, memoryId);
  db.close();
  assert.deepEqual(countRecords(memoryId), { expired: 20, live: 10 });
  assert.equal(countAged(memoryId), AGED);

  // Move the cleanup alarm (armed by the first write) to three seconds from now.
  const armed = alarmAt();
  assert.ok(armed && armed > now, "the first write armed AgentCoreDO's own cleanup alarm");
  moveAlarm(3_000);

  // Forward recovery: the routes are off, the rest of /v2 works, and the alarm still cleans up.
  h = await world.start({ AGENTCORE_COMPAT_ENABLED: "false" });
  for (const [method, path] of [["POST", `/agentcore/memories/${memoryId}/actors`], ["POST", "/agentcore/control/memories/create"], ["GET", "/v2/agentcore/access-keys"], ["POST", "/v2/import/agentcore"], ["POST", "/agentcore"],
    ["DELETE", `/v2/agentcore/access-keys/${accessKeyId}`], ["DELETE", `/agentcore/control/memories/${memoryId}/delete`],
    ["DELETE", `/agentcore/memories/${memoryId}/actor/u1/sessions/keep/events/1#00`]] as const) {
    const r = await h.fetch(path, { method, bearer: a.apiKey, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(r.status, 404, `${method} ${path}`);
  }
  assert.equal((await h.fetch("/v2/me", { bearer: a.apiKey })).status, 200);
  await new Promise((r) => setTimeout(r, 7_000));
  await h.stop();
  assert.equal(countAged(memoryId), AGED - 2_000, "one alarm run deletes one bounded batch");
  assert.deepEqual(countRecords(memoryId), { expired: 0, live: 10 }, "expired records have their own budget, so the event backlog does not starve them");
  const rearmed = alarmAt();
  assert.ok(rearmed && rearmed > Date.now() - 10_000 && rearmed < Date.now() + 60_000, `more remains, so it re-armed soon: ${rearmed}`);

  // The re-armed alarm runs again: move it close, start, and let it fire before any write.
  moveAlarm(2_000);
  h = await world.start();
  await new Promise((r) => setTimeout(r, 6_000));
  await h.stop();
  assert.equal(countAged(memoryId), AGED - 4_000, "the re-armed alarm deleted the next batch");

  // Back on: the same data, and the expired-full session takes new events.
  h = await world.start();
  const keyList = (await call(h, "/v2/agentcore/access-keys", undefined, a.apiKey, "GET")).json.accessKeys as Array<{ accessKeyId: string }>;
  assert.deepEqual(keyList.map((k) => k.accessKeyId), [accessKeyId], "the DELETE was not served while the switch was off");
  const found = await call(h, `/agentcore/memories/${memoryId}/retrieve`, { namespace: "/notes/", searchCriteria: { searchQuery: "note", topK: 100 } }, a.apiKey);
  const texts = (found.json.memoryRecordSummaries as Array<{ content: { text: string } }>).map((r) => r.content.text);
  assert.equal(texts.length, 10, found.text);
  assert.ok(texts.every((x) => x.startsWith("lasting")), "the FTS index lost the deleted records too");
  const fresh = await call(h, `/agentcore/memories/${memoryId}/events`, { actorId: "u1", sessionId: "full", eventTimestamp: Date.now() / 1000, payload: conv("new turn") }, a.apiKey);
  assert.equal(fresh.status, 201, `expired events do not count toward the session quota: ${fresh.text}`);
  const tokenAgain = await call(h, `/agentcore/memories/${memoryId}/events`, { actorId: "u1", sessionId: "full", eventTimestamp: Date.now() / 1000, payload: conv("retry"), clientToken: "old-token" }, a.apiKey);
  assert.equal(tokenAgain.status, 201);
  const tokenEvent = tokenAgain.json.event as { eventId: string; payload: Array<{ conversational: { content: { text: string } } }> };
  assert.equal(tokenEvent.payload[0]!.conversational.content.text, "retry", "an expired event with the same clientToken is not returned");
  const listed = await call(h, `/agentcore/memories/${memoryId}/actor/u1/sessions/full`, { includePayloads: true, maxResults: 100 }, a.apiKey);
  assert.deepEqual((listed.json.events as Array<{ payload: Array<{ conversational: { content: { text: string } } }> }>).map((e) => e.payload[0]!.conversational.content.text).sort(), ["new turn", "retry"]);
  assert.equal(listed.json.nextToken, undefined);
  const kept = await call(h, `/agentcore/memories/${memoryId}/actor/u1/sessions/keep`, { includePayloads: true }, a.apiKey);
  assert.equal((kept.json.events as unknown[]).length, 1, "data written before the switch is still served");
  const sessions = await call(h, `/agentcore/memories/${memoryId}/actor/u1/sessions`, {}, a.apiKey);
  assert.deepEqual((sessions.json.sessionSummaries as Array<{ sessionId: string }>).map((s) => s.sessionId).sort(), ["full", "keep"]);
  await h.stop();
  assert.equal(countAged(memoryId), AGED - 4_000 - 2 * 500, "each write prunes a bounded batch before its quota and deduplication checks");
});
