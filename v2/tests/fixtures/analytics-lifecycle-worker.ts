import { AgentDO } from "../../worker/src/agent-do.ts";
import type { Env, RunUsage, ToolCallSummary } from "../../worker/src/types.ts";

type DataPoint = NonNullable<Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0]>;

interface FinishTracker {
  runId: string;
  billingModel: string;
  billingKeyScope: string | null;
  startedAt: number;
  accumulatedText: string;
  baselineEntryId: number | null;
  usage: RunUsage;
  toolCalls: ToolCallSummary[];
  filesChanged: Set<string>;
}

type Terminal = { status: "completed"; text: string; output: unknown } |
  { status: "failed" | "cancelled"; error: { code: string; message: string } };

interface EngineInternals {
  finishTrackedRun(tracker: FinishTracker, terminal: Terminal): void;
  host: { recordAndBroadcastEvent: (...args: unknown[]) => unknown };
}

interface ExpiredInput {
  id: string;
  run_id: string;
  tool_call_id: string;
  prompt_json: string | null;
}

interface AgentInternals {
  ensurePiEngine(): EngineInternals;
  expirePendingInputRow(input: ExpiredInput): boolean;
  recordTerminalRunAnalytics(runId: string): void;
}

export class AnalyticsLifecycleAgent extends AgentDO {
  private readonly sink: { points: DataPoint[]; calls: number; throws: boolean };

  constructor(ctx: DurableObjectState, env: Env) {
    const sink = { points: [] as DataPoint[], calls: 0, throws: false };
    super(ctx, {
      ...env,
      ANALYTICS: {
        writeDataPoint(point) {
          // This fixture counts lifecycle transitions. Delivery attempts have their own analytics tests.
          if (point?.blobs?.[0] === "run_report_flush") return;
          sink.calls++;
          if (sink.throws) throw new Error("Analytics unavailable");
          if (point) sink.points.push(point);
        },
      },
    });
    this.sink = sink;
  }

  async exercise(mode: string) {
    const incoming = {
      id: "agent",
      tenantId: "tenant",
      key: "agent",
      model: "azure/gpt-6-luna",
      definition: "test-definition",
    };
    const first = await this.initAgent(incoming);
    if (mode === "creation") {
      const second = await this.initAgent({
        id: incoming.id,
        tenantId: incoming.tenantId,
        key: incoming.key,
        definition: "updated-definition",
      });
      return { created: [first.created, second.created], points: this.sink.points };
    }

    this.sink.points.length = 0;
    this.sink.calls = 0;
    const startedAt = Date.now() - 1_500;
    this.ctx.storage.sql.exec(
      "INSERT INTO runs (id, status, prompt, started_at) VALUES ('run', 'running', 'Fixture run', ?1)",
      startedAt,
    );
    const tracker: FinishTracker = {
      runId: "run",
      billingModel: "azure/gpt-6-luna",
      billingKeyScope: null,
      startedAt,
      accumulatedText: "",
      baselineEntryId: null,
      usage: {
        inputTokens: 101,
        outputTokens: 52,
        cacheReadTokens: 23,
        cacheWriteTokens: 17,
        costUsd: 0.123,
        vmMs: 3_000,
        byok: true,
      },
      toolCalls: [{ id: "call1", name: "read", ok: true }, { id: "call2", name: "write", ok: true }],
      filesChanged: new Set(["a.txt", "b.txt"]),
    };
    const internals = this as unknown as AgentInternals;
    const engine = internals.ensurePiEngine();
    const terminal: Terminal = mode === "failed" || mode === "cancelled"
      ? { status: mode, error: { code: mode === "failed" ? "model_error" : "cancelled", message: "Failed: Bearer private-token person@example.com" } }
      : { status: "completed", text: "Finished", output: null };

    let failure: string | null = null;
    let expired: boolean[] | undefined;
    let inputStatus: string | undefined;
    if (mode === "expiry" || mode === "expiry-after-cancellation") {
      if (mode === "expiry-after-cancellation") {
        engine.finishTrackedRun(tracker, {
          status: "cancelled",
          error: { code: "cancelled", message: "Cancelled via abort" },
        });
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE runs SET status = 'input_required', usage_json = ?1, tool_calls_json = ?2, files_changed_json = ?3 WHERE id = 'run'",
          JSON.stringify(tracker.usage),
          JSON.stringify(tracker.toolCalls),
          JSON.stringify([...tracker.filesChanged]),
        );
      }
      const input: ExpiredInput = {
        id: "input",
        run_id: "run",
        tool_call_id: "call1",
        prompt_json: "{}",
      };
      this.ctx.storage.sql.exec(
        "INSERT INTO inputs (id, run_id, tool_call_id, kind, prompt_json, status, expires_at) VALUES ('input', 'run', 'call1', 'question', '{}', 'pending', ?1)",
        Date.now() - 1,
      );
      expired = [
        internals.expirePendingInputRow(input),
        internals.expirePendingInputRow(input),
      ];
      inputStatus = this.ctx.storage.sql.exec<{ status: string }>(
        "SELECT status FROM inputs WHERE id = 'input'",
      ).one().status;
    } else if (mode === "stored-follower") {
      this.ctx.storage.sql.exec(
        "UPDATE runs SET status = 'failed', ended_at = ?1, usage_json = ?2, tool_calls_json = ?3, files_changed_json = ?4, error_json = ?5 WHERE id = 'run'",
        Date.now(),
        JSON.stringify(tracker.usage),
        JSON.stringify(tracker.toolCalls),
        JSON.stringify([...tracker.filesChanged]),
        JSON.stringify({ code: "missing_provider_key", message: "No provider key" }),
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO runs (id, status, prompt, started_at, ended_at, batched_into, usage_json) SELECT 'follower', status, prompt, started_at, ended_at, 'run', usage_json FROM runs WHERE id = 'run'",
      );
      internals.recordTerminalRunAnalytics("follower");
      internals.recordTerminalRunAnalytics("run");
    } else if (mode === "rollback") {
      const record = engine.host.recordAndBroadcastEvent;
      engine.host.recordAndBroadcastEvent = () => { throw new Error("Rollback fixture"); };
      try {
        engine.finishTrackedRun(tracker, terminal);
      } catch (error) {
        failure = String(error);
      } finally {
        engine.host.recordAndBroadcastEvent = record;
      }
    } else {
      this.sink.throws = mode === "throwing-sink";
      engine.finishTrackedRun(tracker, terminal);
      if (mode === "replay") engine.finishTrackedRun(tracker, terminal);
    }
    const row = this.ctx.storage.sql.exec<{
      status: string;
      started_at: number;
      ended_at: number | null;
      usage_json: string;
    }>("SELECT status, started_at, ended_at, usage_json FROM runs WHERE id = 'run'").one();
    return { row, points: this.sink.points, calls: this.sink.calls, failure, expired, inputStatus };
  }
}

export default {
  async fetch(request: Request, env: { TEST_AGENT: DurableObjectNamespace<AnalyticsLifecycleAgent> }) {
    const mode = new URL(request.url).pathname.slice(1);
    return Response.json(await env.TEST_AGENT.getByName(mode).exercise(mode));
  },
};
