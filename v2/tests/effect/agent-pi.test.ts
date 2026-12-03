import { expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { startPreparedRun } from "../../worker/src/agent-run-start.ts";
import { initializeAgentSql } from "../../worker/src/agent/storage.ts";
import { bridgeEvents } from "../../worker/src/sse-bridge.ts";
import { ApiError, type AgentEventRecord, type Env } from "../../worker/src/types.ts";
import { nodeSqlStorage } from "../helpers/node-sql.ts";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
  WorkflowEntrypoint: class {},
}));
vi.mock("cloudflare:workflows", () => ({ NonRetryableError: class extends Error {} }));

it("keeps legacy run rows and the durable outbox schema across repeated initialization", () => {
  const sql = nodeSqlStorage();
  try {
    Effect.runSync(initializeAgentSql(sql));
    sql.exec("ALTER TABLE runs DROP COLUMN settlement_enqueued_at");
    sql.exec(`INSERT INTO runs (id, status, prompt, started_at, ended_at) VALUES
      ('legacy-closed', 'completed', 'hello', 1, 2), ('legacy-queued', 'queued', 'hello', 3, NULL)`);
    Effect.runSync(initializeAgentSql(sql));
    Effect.runSync(initializeAgentSql(sql));

    expect(sql.exec("SELECT id, status, settlement_enqueued_at FROM runs ORDER BY id").toArray()).toEqual([
      { id: "legacy-closed", status: "completed", settlement_enqueued_at: 2 },
      { id: "legacy-queued", status: "queued", settlement_enqueued_at: null },
    ]);
    for (const table of ["run_reports", "parent_notifications", "settlements", "parked_waits"]) {
      expect(sql.exec("SELECT name FROM sqlite_master WHERE name = ?", table).toArray()).toEqual([{ name: table }]);
    }
  } finally {
    sql.db.close();
  }
});

it("releases a prepared slot when the agent refuses the run and preserves the RPC error", async () => {
  const refusal = new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  const releaseSlot = vi.fn(async (_runId: string) => {});
  const namespace = (stub: object) => ({
    idFromName: (name: string) => name,
    get: () => stub,
  });
  const env = {
    AGENT_DO: namespace({}),
    TENANT_DO: namespace({ releaseSlot }),
  } as unknown as Env;
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (pending: Promise<unknown>) => { work.push(pending); } };

  await expect(startPreparedRun(env, ctx, "tenant", {
    agentId: "agent",
    balanceUsd: 4,
    slotAcquired: true,
    prefetchedProvider: undefined,
    runAdmitted: true,
  }, "run", async (_stub, hints) => {
    expect(hints).toMatchObject({ runId: "run", preacquiredSlot: true, runAdmitted: true, prefetchedBalanceUsd: 4 });
    throw refusal;
  })).rejects.toBe(refusal);
  await Promise.all(work);

  expect(releaseSlot).toHaveBeenCalledExactlyOnceWith("run");
});

it("merges live gaps into replay in sequence order and closes after the terminal frame", async () => {
  const runId = "run";
  const event = (seq: number, type = "text_delta"): AgentEventRecord => ({
    seq, runId, type, data: {}, createdAt: seq,
  });
  const socket = new EventTarget();
  const accept = vi.fn();
  const close = vi.fn();
  const upgrade = { status: 101, webSocket: Object.assign(socket, { accept, close }) };
  const push = ({ seq, runId, ...event }: AgentEventRecord) => {
    socket.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify({ type: "event", seq, runId, event }),
    }));
  };
  const stub = {
    fetch: async () => upgrade,
    getRun: async () => ({ status: "running" }),
    getEvents: async ({ after }: { after: number | "latest" }) => {
      if (after === "latest") {
        push(event(2));
        push(event(3));
        push(event(4, "run_completed"));
        return { events: [], nextAfter: 3 };
      }
      expect(after).toBe(0);
      return { events: [event(1), event(3)], nextAfter: 3 };
    },
  } as unknown as Parameters<typeof bridgeEvents>[0];

  const abort = new AbortController();
  try {
    const response = await bridgeEvents(stub, { after: 0, runId, follow: true }, abort.signal);
    const body = await response.text();
    expect([...body.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))).toEqual([1, 2, 3, 4]);
    expect(body).toContain("event: run_completed");
    expect(accept).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledExactlyOnceWith(1000, "Stream closed");
  } finally {
    abort.abort();
  }
});
