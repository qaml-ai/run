import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, CamelRunError } from "../sdk/src/index.ts";

/**
 * Agent recovery after an eviction or restart (#1444): a workspace stays attached across a TenantDO from before
 * `createRepo({ forAgent })`, an answer refused a slot stays pending, a cancelled queued turn's lease is released also
 * across a restart, a batch keeps its followers across a restart, and a replayed delegation hands its child the parent's
 * real remaining budget. Parallel delegations (#1511) all start with the parent's real remaining and succeed. The fixture is `fixtures/agent-recovery-worker.ts`; a restart is `ctx.abort()`.
 */

const ADMIN_SECRET = "test-admin-secret-agent-recovery";

async function eventually(check: () => boolean | Promise<boolean>, description: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(description);
}

type RunRow = { id: string; status: string; batched_into: string | null; spend_limit_usd: number | null; pi_progress_json: string | null };

function reservations(row: RunRow | undefined): Record<string, number> {
  const progress = row?.pi_progress_json ? JSON.parse(row.pi_progress_json) as { reservedDelegatedCosts?: Record<string, number> } : {};
  return progress.reservedDelegatedCosts ?? {};
}

describe("agent recovery (#1444)", () => {
  let dir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let baseUrl: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "camelrun-agent-recovery-"));
    const config = join(dir, "wrangler.json");
    writeFileSync(config, JSON.stringify({
      name: "camelrun-agent-recovery-1444-test",
      main: fileURLToPath(new URL("./fixtures/agent-recovery-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!",
        CAMELFS_URL: "http://127.0.0.1:9",
        DEFAULT_MODEL: "mock/default",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
    baseUrl = (await worker.url).origin;
  });

  after(async () => {
    await worker?.dispose();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function setup(name: string) {
    const { apiKey, tenantId } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 10 });
    const camel = new CamelRun({ baseUrl, apiKey });
    const call = async <T = unknown>(kind: "tenant" | "agent", id: string, action: string, body: Record<string, unknown> = {}) => {
      const res = await fetch(`${baseUrl}/_recovery/${kind}/${id}/${action}`, {
        method: "POST",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      assert.equal(res.status, 200, `${kind} ${action}: ${text.slice(0, 500)}`);
      return JSON.parse(text) as T;
    };
    return {
      camel,
      tenant: <T = unknown>(action: string, body?: Record<string, unknown>) => call<T>("tenant", tenantId, action, body),
      agent: <T = unknown>(agentId: string, action: string, body?: Record<string, unknown>) => call<T>("agent", agentId, action, body),
    };
  }

  it("leaves an answer refused a slot pending, and delivers the retried answer once", { timeout: 60_000 }, async () => {
    const { camel, tenant } = await setup("recovery-answer");
    try {
      const handle = await camel.agents.upsert("ask-1444", { model: "mock/default", builtins: ["human"] });
      const paused = await handle.run(`Choose [CALL:ask_human {"question":"A or B?"}]`);
      assert.equal(paused.status, "input_required");
      const inputId = paused.inputs[0]!.id;

      await tenant("refuse-acquire-once", { agentId: handle.id });
      await assert.rejects(handle.answerInput(inputId, { answer: "ANSWER_1444" }), (error: unknown) => {
        assert.ok(error instanceof CamelRunError);
        assert.equal(error.status, 429);
        return true;
      });
      const refused = await handle.getRun(paused.id);
      assert.equal(refused.status, "input_required");
      assert.equal(refused.inputs[0]?.status, "pending", "an answer pi never received must not resolve the input");

      const answered = await handle.answerInput(inputId, { answer: "ANSWER_1444" });
      assert.equal(answered.status, "completed", JSON.stringify(answered.error));
      const events = await handle.events({ runId: paused.id });
      const resolved = events.filter((event) => event.type === "input_resolved");
      assert.deepEqual(resolved.map((event) => (event.data as { id?: string }).id), [inputId]);
      const toolResults = (await handle.history({ limit: 100 }))
        .filter((message) => message.role === "tool" && JSON.stringify(message.content).includes("ANSWER_1444"));
      assert.equal(toolResults.length, 1, "pi must receive the answer exactly once");
    } finally {
      await camel.close();
    }
  });

  it("releases a cancelled queued turn's slot, also when the object restarts during the release", { timeout: 60_000 }, async () => {
    const { camel, tenant, agent } = await setup("recovery-queued-abort");
    try {
      await tenant("limit", { limit: 1 });
      const parked = await camel.agents.upsert("parked-1444", { model: "mock/default", builtins: ["human"] });
      const paused = await parked.run(`Hold [CALL:ask_human {"question":"Proceed?"}]`);
      assert.equal(paused.status, "input_required");
      const queued = await parked.submit("Later turn", { supersedeInputs: false });
      assert.equal(queued.status, "queued");

      const key = `release:${queued.id}`;
      await tenant("hold", { key });
      await parked.abort();
      assert.equal((await parked.getRun(queued.id)).status, "cancelled");
      await eventually(async () => (await tenant<number>("hold-calls", { key })) >= 1,
        "aborting a queued turn must release the slot its admission took");

      await agent(parked.id, "reset");
      await tenant("unhold", { key });
      await agent(parked.id, "jobs"); // a new isolate re-arms the pending release

      const other = await camel.agents.upsert("other-1444", { model: "mock/default" });
      let started: Awaited<ReturnType<typeof other.run>> | undefined;
      await eventually(async () => {
        try {
          started = await other.run("Hello");
          return true;
        } catch (error) {
          if (error instanceof CamelRunError && error.status === 429) return false;
          throw error;
        }
      }, "another agent must start once the cancelled turn's lease is released (not after its ten-minute TTL)");
      assert.equal(started?.status, "completed");
    } finally {
      await camel.close();
    }
  });

  it("starts a batch leader with its stored followers' prompts and files after a restart", { timeout: 60_000 }, async () => {
    const { camel, agent } = await setup("recovery-batch");
    try {
      const handle = await camel.agents.upsert("batch-1444", { model: "mock/default", queue: { mode: "batch", windowMs: 300 } });
      await agent(handle.id, "hold-starts");
      const first = await handle.submit("FIRST_1444");
      const second = await handle.submit("SECOND_1444");
      await eventually(async () => (await agent<unknown[]>(handle.id, "starts")).length === 1, "the batch leader did not start");
      const assigned = await agent<RunRow[]>(handle.id, "runs");
      assert.equal(assigned.find((row) => row.id === second.id)?.batched_into, first.id);
      assert.equal(assigned.find((row) => row.id === first.id)?.status, "queued");

      await agent(handle.id, "reset");
      await agent(handle.id, "record-starts", { files: { [first.id]: "first.txt", [second.id]: "second.txt" } });
      await eventually(async () => (await handle.getRun(first.id)).status === "completed", "the batch leader did not complete");

      assert.deepEqual(await agent(handle.id, "starts"), [{
        runId: first.id,
        prompt: "FIRST_1444\n\nSECOND_1444",
        files: ["first.txt", "second.txt"],
      }]);
      const follower = await handle.getRun(second.id);
      assert.equal(follower.status, "completed");
      assert.ok(follower.text?.includes("SECOND_1444"), follower.text);
    } finally {
      await camel.close();
    }
  });

  it("gives a replayed delegation's child the parent's real remaining budget", { timeout: 60_000 }, async () => {
    const { camel, tenant, agent } = await setup("recovery-delegate");
    try {
      const parent = await camel.agents.upsert("parent-1444", { model: "mock/default", builtins: ["delegate"] });
      const key = "index:child-1444";
      await tenant("hold", { key });
      const run = await parent.submit(`Delegate [CALL:delegate {"prompt":"Child work","key":"child-1444"}]`, { spendLimitUsd: 1 });
      await eventually(async () => (await tenant<number>("hold-calls", { key })) >= 1, "the delegation did not reach child creation");
      // Nothing is reserved for the child in flight (#1511): it is handed the parent's real remaining.
      assert.deepEqual(reservations((await agent<RunRow[]>(parent.id, "runs")).find((row) => row.id === run.id)), {});

      await agent(parent.id, "reset");
      await tenant("unhold", { key });
      await agent(parent.id, "wake");
      await eventually(async () => ["completed", "failed", "cancelled"].includes((await parent.getRun(run.id)).status),
        "the replayed delegation did not finish");

      const child = await tenant<{ id: string } | null>("agent", { key: "child-1444" });
      assert.ok(child, "the replay must create the child");
      const childRuns = await agent<RunRow[]>(child.id, "runs");
      // One child run, with what is left of the parent's $1 after its own (mock-priced) model calls: the replay may
      // meter a few more micro-dollars first, so exact cents are not asserted (#1444 asks for a sensible, non-zero budget).
      assert.equal(childRuns.length, 1);
      const childLimit = childRuns[0]!.spend_limit_usd ?? 0;
      assert.ok(childLimit > 0.99 && childLimit <= 1, `child limit ${childLimit}`);
      const parentRow = (await agent<RunRow[]>(parent.id, "runs")).find((row) => row.id === run.id);
      assert.deepEqual(reservations(parentRow), {}, "no reservation is held for a delegation");
      assert.equal(parentRow?.status, "completed");
    } finally {
      await camel.close();
    }
  });

  /** `[PARALLEL_CALL:delegate …]` directives for `n` children; `[` keeps a child's mock tags out of the parent's. */
  const parallelDelegates = (tag: string, n: number, childTags: string) =>
    Array.from({ length: n }, (_, i) =>
      `[PARALLEL_CALL:delegate {"prompt":"${childTags.replaceAll("[", "\\u005b")} ${tag} part ${i}","key":"${tag}-child-${i}"}]`,
    ).join(" ");

  async function childRunsOf(tenant: <T>(action: string, body?: Record<string, unknown>) => Promise<T>,
    agent: <T>(agentId: string, action: string, body?: Record<string, unknown>) => Promise<T>, tag: string, n: number) {
    const out: RunRow[] = [];
    for (let i = 0; i < n; i++) {
      const child = await tenant<{ id: string } | null>("agent", { key: `${tag}-child-${i}` });
      assert.ok(child, `child ${i} was made`);
      out.push(...await agent<RunRow[]>(child.id, "runs"));
    }
    return out;
  }

  for (const limitUsd of [10, 1]) {
    it(`runs 3 parallel delegates under a $${limitUsd} parent: all start and succeed (#1511)`, { timeout: 60_000 }, async () => {
      const tag = `par${limitUsd}`;
      const { camel, tenant, agent } = await setup(`recovery-${tag}`);
      try {
        const parent = await camel.agents.upsert(`${tag}-parent`, { model: "mock/default", builtins: ["delegate"] });
        // Each child takes a while, so all three are in flight together: the first must not starve its siblings.
        const run = await parent.submit(`Fan out ${parallelDelegates(tag, 3, "[DELAY:1500]")}`, { spendLimitUsd: limitUsd });
        await eventually(async () => ["completed", "failed", "cancelled"].includes((await parent.getRun(run.id)).status),
          "the parent did not finish", 45_000);
        const done = await parent.getRun(run.id);
        assert.equal(done.status, "completed", JSON.stringify(done.error));
        const childRuns = await childRunsOf(tenant, agent, tag, 3);
        assert.equal(childRuns.length, 3);
        for (const row of childRuns) {
          assert.equal(row.status, "completed", `child run ${row.id}`);
          // Never a $0 limit while the parent's real spend is under its limit: each gets about all of it.
          assert.ok((row.spend_limit_usd ?? 0) > limitUsd - 0.01, `child limit ${row.spend_limit_usd}`);
        }
      } finally {
        await camel.close();
      }
    });
  }

  it("stops the parent once its delegates' combined real spend passes its limit (#1511)", { timeout: 60_000 }, async () => {
    const tag = "over";
    const { camel, tenant, agent } = await setup("recovery-over");
    try {
      const parent = await camel.agents.upsert(`${tag}-parent`, { model: "mock/default", builtins: ["delegate"] });
      // Three children each spend $0.50 under a $1 parent: each starts with $1 and succeeds (overshoot is accepted), and
      // the parent, at $1.50 of real spend, is stopped at its next model call.
      const run = await parent.submit(`Fan out ${parallelDelegates(tag, 3, "[COST:0.5]")}`, { spendLimitUsd: 1 });
      await eventually(async () => ["completed", "failed", "cancelled"].includes((await parent.getRun(run.id)).status),
        "the parent did not finish", 45_000);
      const done = await parent.getRun(run.id);
      assert.equal(done.status, "failed");
      assert.equal((done.error as { code?: string } | undefined)?.code, "spend_limit_exceeded", JSON.stringify(done.error));
      const childRuns = await childRunsOf(tenant, agent, tag, 3);
      for (const row of childRuns) {
        assert.equal(row.status, "completed", `child run ${row.id}`);
        assert.ok((row.spend_limit_usd ?? 0) > 0.99, `child limit ${row.spend_limit_usd}`);
      }
    } finally {
      await camel.close();
    }
  });
});
