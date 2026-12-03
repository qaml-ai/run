/**
 * The Worker on the durable_object engine (DURABLE_TASK_ENGINE=durable_object, no Workflows bound), for
 * tests/durable-task-engine.test.ts: a probe task that exercises every step rule, agent deletion with injected
 * failures, and a DurableTaskDO that can be evicted just before a chosen step attempt runs
 * (tests/helpers/evictable-durable-task-do.ts).
 */
import { NonRetryableError } from "cloudflare:workflows";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import app, {
  AgentDO as RuntimeAgentDO,
  AgentDeletionWorkflow as RuntimeAgentDeletionWorkflow,
  TenantDO as RuntimeTenantDO,
} from "../../worker/src/index.ts";
import { durableTask, durableTaskStub, registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { DurableWorkflow } from "../../worker/src/lib/durable-workflow.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";
import { EvictableDurableTaskDO, evictBeforeStep, evictionCount, stepAttempts } from "../helpers/evictable-durable-task-do.ts";


/** Failures still to inject, by `<task>/<instance>/<step>` (probe) or `agent/<agentId>/<method>`. */
const failures = new Map<string, number>();
/** Instances whose run throws an uncaught NonRetryableError at the end, while set. */
const failRun = new Set<string>();
/** How often a probe step's callback itself ran. */
const callbacks = new Map<string, number>();
const called = (key: string) => callbacks.set(key, (callbacks.get(key) ?? 0) + 1);

function take(key: string): boolean {
  const left = failures.get(key) ?? 0;
  if (left <= 0) return false;
  failures.set(key, left - 1);
  return true;
}

export class DurableTaskDO extends EvictableDurableTaskDO<Env> {}

interface ProbeParams { v: 1; sleepMs: number }
type ProbeOutput = {
  v: 1;
  first: { v: 1; n: number };
  flaky: string;
  nonRetryable: { name: string; message: string } | null;
  exhausted: { name: string; message: string } | null;
  afterSleep: number;
};

/** Every rule of a step, in one flow. */
export class ProbeWorkflow extends DurableWorkflow<Env, ProbeParams> {
  protected readonly config = {
    flaky: { retries: { limit: 3, delay: 300, backoff: "exponential" as const } },
    nonRetryable: { retries: { limit: 5, delay: 100, backoff: "constant" as const } },
    exhausted: { retries: { limit: 2, delay: 100, backoff: "linear" as const } },
  };

  async run(event: WorkflowEvent<ProbeParams>, step: WorkflowStep): Promise<ProbeOutput> {
    const id = `probe/${event.instanceId}`;
    if (event.payload?.v !== 1) throw new NonRetryableError(`probe params v${String(event.payload?.v)} are not understood`);
    const first = await step.do("first", async () => ({ v: 1 as const, n: Math.random() }));
    const flaky = await step.do("flaky", this.config.flaky, async () => {
      if (take(`${id}/flaky`)) throw new Error("flaky: synthetic outage");
      return "recovered";
    });
    let nonRetryable: ProbeOutput["nonRetryable"] = null;
    try {
      await step.do("non-retryable", this.config.nonRetryable, async () => {
        throw new NonRetryableError("vm_recovery_required: the checkpoint keeps failing");
      });
    } catch (error) {
      nonRetryable = { name: (error as Error).name, message: (error as Error).message };
    }
    let exhausted: ProbeOutput["exhausted"] = null;
    try {
      await step.do("exhausted", this.config.exhausted, async () => {
        called(`${id}/exhausted`);
        throw new Error("still down");
      });
    } catch (error) {
      exhausted = { name: (error as Error).name, message: (error as Error).message };
    }
    await step.sleep("nap", event.payload.sleepMs);
    const afterSleep = await step.do("after sleep", async () => Date.now());
    if (failRun.has(event.instanceId)) throw new NonRetryableError("the probe gives up");
    return { v: 1, first, flaky, nonRetryable, exhausted, afterSleep };
  }
}
registerDurableWorkflow("probe", ProbeWorkflow as never);

/** The deletion task with one-second retries (as the Workflows fixtures use). */
export class AgentDeletionWorkflow extends RuntimeAgentDeletionWorkflow {
  protected override readonly retries = {
    step: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
    flush: { retries: { limit: 120, delay: "1 second" as const, backoff: "constant" as const } },
    vm: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
    repos: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
  };
}
registerDurableWorkflow("agent_deletion", AgentDeletionWorkflow as never);

/** TenantDO that can answer as code from before `deleteAgentOwnedRepos` (version skew), `tenant/deleteAgentOwnedRepos/<agentId>`. */
export class TenantDO extends RuntimeTenantDO {
  override async deleteAgentOwnedRepos(agentId: string) {
    if (take(`tenant/deleteAgentOwnedRepos/${agentId}`)) {
      throw new TypeError(`The RPC receiver does not implement the method "deleteAgentOwnedRepos".`);
    }
    return super.deleteAgentOwnedRepos(agentId);
  }
}

/** AgentDO whose deletion steps can be made to fail. */
export class AgentDO extends RuntimeAgentDO {
  private agentId(): string {
    return (this as unknown as { readConfigOrNull(): { id: string } | null }).readConfigOrNull()?.id ?? "";
  }
  override async deletionListVms() {
    if (take(`agent/${this.agentId()}/deletionListVms`)) throw new Error("synthetic: listing VMs failed");
    return super.deletionListVms();
  }
}

const json = (value: unknown) => Response.json(value ?? null);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const m = /^\/_fixture\/([a-z-]+)$/.exec(url.pathname);
    if (!m) return app.fetch(request, env, ctx);
    const q = url.searchParams;
    const task = q.get("task") ?? "probe";
    const id = q.get("id") ?? "";
    try {
      switch (m[1]) {
        case "start": {
          const params = request.method === "POST" ? await request.json() : { v: 1, sleepMs: Number(q.get("sleepMs") ?? "1500") };
          if (task === "agent_deletion") return json(await durableTask(env, "agent_deletion").start(id, params as never));
          return json(await durableTaskStub(env, task, id).start(task, id, params));
        }
        case "status": return json(await durableTaskStub(env, task, id).status());
        case "describe": return json(await durableTaskStub(env, task, id).describe());
        case "restart": await durableTaskStub(env, task, id).restart(); return json({ ok: true });
        case "attempts": return json(stepAttempts(task, id));
        case "evictions": return json({ evictions: evictionCount(task, id), callbacks: Object.fromEntries([...callbacks].filter(([k]) => k.startsWith(`${task}/${id}/`)).map(([k, v]) => [k.slice(task.length + id.length + 2), v])) });
        case "evict": evictBeforeStep(task, id, q.get("step") ?? ""); return json({ ok: true });
        case "fail": failures.set(q.get("key") ?? "", Number(q.get("count") ?? "1")); return json({ ok: true });
        case "fail-run": if (q.get("on") === "1") failRun.add(id); else failRun.delete(id); return json({ ok: true });
      }
      return new Response(null, { status: 404 });
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
