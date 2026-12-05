import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A just-used agent stays resident while its VM does (agent/maintenance.ts KEEP_RESIDENT_JOB): an alarm tick every
 * 30 s until the VM's active idle window ends, never longer than KEEP_RESIDENT_MAX_MS after the run, and not at all for
 * a window the platform covers anyway.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
          export class WorkflowEntrypoint {}
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const m = await import("../worker/src/agent/maintenance.ts");
const { AlarmJobs } = await import("../worker/src/lib/alarm-jobs.ts");

/** An in-memory DurableObjectStorage with just what AlarmJobs and the KV read use. */
function fakeStorage(kv: Record<string, unknown> = {}) {
  const rows = new Map<string, Record<string, unknown>>();
  let alarm: number | null = null;
  const sql = {
    exec(query: string, ...args: unknown[]) {
      const q = query.trim();
      if (q.startsWith("INSERT INTO camelrun_alarm_jobs")) {
        const [id, fn, time, payload, interval_ms, retry] = args;
        rows.set(id as string, { id, fn, time, payload, interval_ms, errors: 0, retry });
      } else if (q.startsWith("DELETE FROM camelrun_alarm_jobs")) rows.delete(args[0] as string);
      else if (q.startsWith("UPDATE camelrun_alarm_jobs")) { /* errors and times: not needed here */ }
      const list: Array<Record<string, unknown>> = q.startsWith("SELECT") && q.includes("camelrun_alarm_jobs") ? [...rows.values()]
        : q.startsWith("PRAGMA") ? [{ name: "retry" }] : [];
      return { toArray: () => list, one: () => list[0] ?? {}, rowsWritten: 1, [Symbol.iterator]: () => list[Symbol.iterator]() };
    },
  };
  return {
    rows, alarm: () => alarm,
    storage: {
      sql,
      kv: { get: (k: string) => kv[k], put: (k: string, v: unknown) => { kv[k] = v; } },
      getAlarm: async () => alarm,
      setAlarm: async (t: number) => { alarm = t; },
      deleteAlarm: async () => { alarm = null; },
    },
  };
}

describe("keep a just-used agent resident", () => {
  it("lasts the VM's active idle window, capped, and not for a window the platform keeps anyway", () => {
    assert.equal(m.keepResidentUntil(1_000_000, 300), 1_000_000 + 300_000);
    assert.equal(m.keepResidentUntil(1_000_000, 3_600), 1_000_000 + m.KEEP_RESIDENT_MAX_MS, "the hard cap");
    assert.equal(m.keepResidentUntil(1_000_000, 60), null, "new accounts: 60 s, the platform keeps the object that long");
    assert.equal(m.keepResidentUntil(1_000_000, undefined), null, "no VM: nothing to match");
  });

  it("ticks every 30 s and stops when the window ends", () => {
    const endedAt = 1_000_000;
    const payload = { endedAt, until: endedAt + 300_000 };
    assert.deepEqual(m.keepResidentNext(endedAt + 30_000, payload), { rescheduleAt: endedAt + 60_000 });
    assert.deepEqual(m.keepResidentNext(endedAt + 290_000, payload), { rescheduleAt: endedAt + 300_000 });
    assert.equal(m.keepResidentNext(endedAt + 300_000, payload), undefined, "done: the job is deleted");
    assert.equal(m.keepResidentNext(endedAt + 30_000, { bad: true }), undefined, "a malformed payload stops it");
  });

  it("never keeps an object past the hard cap, whatever the payload says", () => {
    const endedAt = 1_000_000;
    const payload = { endedAt, until: endedAt + 24 * 3_600_000 };
    assert.deepEqual(m.keepResidentNext(endedAt + 30_000, payload), { rescheduleAt: endedAt + 60_000 });
    assert.equal(m.keepResidentNext(endedAt + m.KEEP_RESIDENT_MAX_MS, payload), undefined);
    // Simulate every tick: the job stops within the cap.
    let now = endedAt + m.KEEP_RESIDENT_TICK_MS; let ticks = 0;
    for (;;) {
      const next = m.keepResidentNext(now, payload);
      if (!next) break;
      assert.ok(typeof next === "object" && "rescheduleAt" in next);
      now = next.rescheduleAt; ticks++;
      assert.ok(ticks < 100, "runaway");
    }
    assert.ok(now <= endedAt + m.KEEP_RESIDENT_MAX_MS, `stopped at +${now - endedAt} ms`);
  });

  it("a run's end pushes one job through AlarmJobs and arms the alarm; a 60 s window pushes none", async () => {
    const f = fakeStorage({ [ "camelfs:vm_active_idle_s" ]: 300 });
    const waits: Promise<unknown>[] = [];
    const t = { destroying: false, sqlReady: true, alarmJobs: new AlarmJobs(f.storage as never), ctx: { storage: f.storage, waitUntil: (p: Promise<unknown>) => waits.push(p) } };
    const now = Date.now();
    m.scheduleKeepResident(t as never, now);
    m.scheduleKeepResident(t as never, now + 500); // a second run end replaces it
    await Promise.all(waits);
    assert.equal(f.rows.size, 1);
    const row = f.rows.get(m.KEEP_RESIDENT_JOB)!;
    assert.equal(row.fn, m.KEEP_RESIDENT_FN);
    assert.equal(row.time, now + 500 + m.KEEP_RESIDENT_TICK_MS);
    assert.deepEqual(JSON.parse(row.payload as string), { until: now + 500 + 300_000, endedAt: now + 500 });
    assert.equal(f.alarm(), now + 500 + m.KEEP_RESIDENT_TICK_MS);

    const g = fakeStorage({ [ "camelfs:vm_active_idle_s" ]: 60 });
    const u = { destroying: false, sqlReady: true, alarmJobs: new AlarmJobs(g.storage as never), ctx: { storage: g.storage, waitUntil: () => {} } };
    m.scheduleKeepResident(u as never, 1_000_000);
    assert.equal(g.rows.size, 0);
  });
});
