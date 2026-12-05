import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { after, it } from "node:test";

/**
 * GET /v2/agents/:id reports `activeRunId` / `status` (and getRunState its `activeRunId`). The in-memory
 * `activeRunId` is null after the object restarts mid-run until pi next touches the run, while the run's row still
 * says `running`: on the camelRun pilot a run's agent read `activeRunId: null, status: "idle"` mid-run, and camelAI's
 * chat view took that for the run having ended. The stored row answers when memory has nothing.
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

const { reportedActiveRunId } = await import("../worker/src/agent/runs.ts");

function agent(rows: Array<{ id: string; status: string; started_at: number; batched_into?: string }>, activeRunId: string | null) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT, started_at INTEGER, batched_into TEXT)");
  for (const row of rows) db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?)").run(row.id, row.status, row.started_at, row.batched_into ?? null);
  const sql = { exec: (query: string, ...args: unknown[]) => { const list = db.prepare(query).all(...(args as never[])); return { toArray: () => list }; } };
  return { activeRunId, ctx: { storage: { sql } } } as never;
}

it("reports the in-memory active run when there is one", () => {
  assert.equal(reportedActiveRunId(agent([{ id: "run_a", status: "running", started_at: 1 }], "run_a")), "run_a");
});

it("reports a stored running run while memory has none (the object restarted mid-run)", () => {
  assert.equal(reportedActiveRunId(agent([
    { id: "run_old", status: "completed", started_at: 1 },
    { id: "run_now", status: "running", started_at: 2 },
    { id: "run_next", status: "queued", started_at: 3 },
  ], null)), "run_now");
});

it("reports no run when none is running: queued, paused on input, and batched followers are not the active run", () => {
  assert.equal(reportedActiveRunId(agent([
    { id: "run_done", status: "completed", started_at: 1 },
    { id: "run_wait", status: "input_required", started_at: 2 },
    { id: "run_q", status: "queued", started_at: 3 },
  ], null)), null);
  assert.equal(reportedActiveRunId(agent([{ id: "run_f", status: "running", started_at: 1, batched_into: "run_gone" }], null)), null);
});
