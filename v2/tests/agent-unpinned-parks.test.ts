import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";

const ADMIN_SECRET = "test-admin-secret-unpinned-parks";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const toolKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

interface InspectState {
  activeWaitUntils: number;
  totalWaitUntils: number;
  drainWaitStarted: number;
  drainWaitPending: number;
  drainWaitSettled: number;
  trackWaitStarted: number;
  trackWaitPending: number;
  trackWaitSettled: number;
  parkedWaitCount: number;
  piSleepPushCount: number;
  piActiveCancelCount: number;
  activeRunId: string | null;
  alarmJobs: Array<{ id: string; fn: string; time: number }>;
  piCrashStrikes: string | null;
  piCrashSealed: string | null;
  runs: Array<{
    id: string;
    status: string;
    text: string;
    agent_seg_started_at: number | null;
    usage_json: string;
    error_json: string | null;
  }>;
  parkedWaits: Array<{
    task_id: number;
    run_id: string;
    kind: string;
    until_at: number;
    call_id: string | null;
  }>;
}

async function eventually<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await delay(35);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

async function startUnpinnedWorker() {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-unpinned-parks-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(
    config,
    JSON.stringify({
      name: "camelrun-unpinned-parks",
      main: fileURLToPath(new URL("./fixtures/agent-unpinned-parks-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        DEFAULT_MODEL: "mock/default",
        TOOL_IDENTITY_ISSUER: "http://127.0.0.1:9/v2",
        TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolKey, kid: "k1" }),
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
    }),
  );
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  const baseUrl = (await worker.url).origin;
  const doCall = async <T>(agentId: string, action: string, method = "GET"): Promise<T> => {
    const res = await fetch(`${baseUrl}/_unpinned/agent/${encodeURIComponent(agentId)}/${action}`, { method });
    assert.equal(res.status, 200);
    return (await res.json()) as T;
  };
  return {
    baseUrl,
    inspect: (agentId: string) => doCall<InspectState>(agentId, "inspect"),
    resetAgent: (agentId: string) => doCall<{ reset: true }>(agentId, "reset", "POST"),
    triggerAlarm: (agentId: string) => doCall<{ alarmed: true }>(agentId, "alarm", "POST"),
    probeHost: (agentId: string) => doCall<Record<string, unknown>>(agentId, "probe-host", "POST"),
    dispose: async () => {
      await worker.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("AgentDO unpinned parks", () => {
  let toolServer: ReturnType<typeof createServer>;
  let toolBaseUrl = "";
  const webhookCalls: Array<{
    callId: string;
    tag: string;
    callbackUrl: string;
    token: string;
  }> = [];

  before(async () => {
    toolServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length
        ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>)
        : {};

      if (url.pathname === "/async-hook") {
        const args = (body.args ?? {}) as { tag?: string };
        const callId = (body.callId as string | undefined) ?? "";
        const callback = body.callback as { url: string; token: string } | undefined;
        if (callback) {
          webhookCalls.push({
            callId,
            tag: args.tag ?? "default",
            callbackUrl: callback.url,
            token: callback.token,
          });
        }
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }

      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => toolServer.listen(0, "127.0.0.1", resolve));
    const addr = toolServer.address() as { port: number };
    toolBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(() => {
    toolServer?.closeAllConnections();
    toolServer?.close();
  });

  it("PiHarnessHost.waitWhileActive detaches on ToolPark sleep, reattaches on onActive/dispatch, handles settled/closed", async () => {
    const w = await startUnpinnedWorker();
    try {
      const probe = await w.probeHost("probe-harness-host");
      assert.deepEqual(probe.firstWait, { parked: true });
      assert.equal(probe.execCountAtPark, 1);
      assert.equal(probe.execCountAfterWake, 2);
      assert.equal(probe.activeAfterPark, false);
      assert.equal(probe.sleepJob, probe.sleepUntil);
      assert.equal(probe.activeJobDuringPark, false);
      assert.ok(Number(probe.onActiveAfterWake) >= 1);
      assert.deepEqual(probe.reattachedOutcome, {
        parked: false,
        result: { operationId: "op_sleep", status: "done", text: "[mock/default] Nap complete. — Tools: nap=woke_up" },
      });
      assert.deepEqual(probe.settledAfterAlreadyDone, {
        parked: false,
        result: { operationId: "op_sleep", status: "done", text: "[mock/default] Nap complete. — Tools: nap=woke_up" },
      });
      assert.equal(probe.isOpenAfterDispose, false);
      const disp = probe.disposeResult as { ok: boolean; v?: { parked: boolean } };
      assert.ok(!disp.ok || disp.v?.parked === false, `unexpected dispose outcome: ${JSON.stringify(disp)}`);
    } finally {
      await w.dispose();
    }
  });

  it("unpins waitUntil across ask_human and async_webhook parks, keeps status/reportedActiveRunId across eviction, handles inactive alarm ticks, pauses agent time, and drains queued runs", async () => {
    const w = await startUnpinnedWorker();
    let camel: CamelRun | undefined;
    try {
      const { apiKey } = await CamelRun.createTenant({
        baseUrl: w.baseUrl,
        adminKey: ADMIN_SECRET,
        name: "Unpinned Parks Tenant",
        initialCreditsUsd: 10,
      });
      camel = new CamelRun({ baseUrl: w.baseUrl, apiKey });

      const getAgentState = async (agentId: string) => {
        const res = await fetch(`${w.baseUrl}/v2/agents/${encodeURIComponent(agentId)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        assert.equal(res.status, 200);
        return (await res.json()) as { status: string; activeRunId: string | null };
      };

      // 1. ask_human park: verify waitUntil unpins while input_required + batched followers + agent time paused
      const humanAgent = await camel.agents.upsert("human-unpin", {
        model: "mock/default",
        builtins: ["human"],
        // The follower must reach the agent inside the batch window. 120 ms was missed on a loaded CI runner (PR #1722:
        // the follower ran alone and completed); 1 s still keeps the test quick.
        queue: { mode: "batch", windowMs: 1_000 },
      });

      const [primaryPaused, followerPaused] = await Promise.all([
        humanAgent.run('[CALL:ask_human({"question":"Ship release?"})] Human approved.', {
          wait: true,
        }),
        humanAgent.run("Batch follower check.", { wait: true }),
      ]);
      assert.equal(primaryPaused.status, "input_required");
      assert.equal(followerPaused.status, "input_required");
      // The pause starts no later than here; it ends when the answer is sent (pausedMs is a lower bound of it).
      const pausedAt = Date.now();

      const pausedState = await eventually(async () => {
        const s = await w.inspect(humanAgent.id);
        return s.activeWaitUntils === 0 && s.drainWaitPending === 0 && s.trackWaitPending === 0
          ? s
          : false;
      }, "ask_human unpinned all waitUntil promises");

      assert.ok(pausedState.drainWaitSettled >= 1);
      assert.ok(pausedState.trackWaitSettled >= 1);
      assert.ok(pausedState.parkedWaitCount >= 1);
      assert.equal(pausedState.runs[0]?.agent_seg_started_at, null, "agent-time segment closed while paused");
      assert.ok(!pausedState.alarmJobs.some((j) => j.id === "pi:active"), "pi:active cancelled while parked");
      assert.ok(pausedState.alarmJobs.some((j) => j.id === "pi:sleep"), "pi:sleep armed for input expiry");

      const humanAgentState = await getAgentState(humanAgent.id);
      assert.equal(humanAgentState.status, "idle");
      assert.equal(humanAgentState.activeRunId, null);

      // Queue follow-on run while primary is parked on input_required; isolate must still not pin
      const queuedFollowOn = await humanAgent.submit("Queued after ask_human.", {
        whileRunning: "queue",
        supersedeInputs: false,
      });
      assert.equal(queuedFollowOn.status, "queued");
      await eventually(async () => {
        const s = await w.inspect(humanAgent.id);
        return s.activeWaitUntils === 0 && s.drainWaitPending === 0 ? s : false;
      }, "drainRunQueue unpinned cleanly when seeing parked input_required run");

      // Wait >1s while paused to verify human-pause time is excluded from agentMs
      await delay(1_100);
      const inputId = primaryPaused.inputs?.[0]?.id;
      assert.ok(inputId);
      const pausedMs = Date.now() - pausedAt;
      const answered = await humanAgent.answerInput(inputId, {
        answer: "yes, ship it",
        wait: true,
      });
      assert.equal(answered.status, "completed");
      const humanAgentMs = answered.usage.agentMs ?? 0;
      // Relative to the run's own wall time, not a fixed bound (a slow CI runner spends more than 850 ms on the turns
      // themselves): a leaked pause would make agentMs about the whole wall time.
      const wallMs = Date.now() - answered.startedAt;
      assert.ok(
        humanAgentMs > 0 && humanAgentMs < wallMs - pausedMs + 250,
        `human pause leaked into agentMs: ${humanAgentMs} (wall ${wallMs}, paused >= ${pausedMs})`,
      );

      const finalFollower = await eventually(async () => {
        const r = await humanAgent.getRun(followerPaused.id);
        return r.status === "completed" ? r : false;
      }, "batched follower completed after primary settled");
      assert.equal(finalFollower.text, answered.text);

      const finalFollowOn = await eventually(async () => {
        const r = await humanAgent.getRun(queuedFollowOn.id);
        return r.status === "completed" ? r : false;
      }, "queued follow-on run drained after human input run settled");
      assert.equal(finalFollowOn.status, "completed");

      // 2. async_webhook park: verify waitUntil unpins, inactive alarm tick stays unpinned,
      //    reportedActiveRunId reports running across DO eviction, signal reattaches, and agent time pauses
      const hookAgent = await camel.agents.upsert("webhook-unpin", {
        model: "mock/default",
        builtins: [],
        tools: [
          {
            name: "async_job",
            description: "Starts an async job via webhook",
            parameters: { type: "object", properties: { tag: { type: "string" } } },
            url: `${toolBaseUrl}/async-hook`,
            async: true,
          },
        ],
      });

      const hookRun = await hookAgent.submit(
        '[CALL:async_job({"tag":"unpin-test"})] Webhook done.',
      );
      const recordedCall = await eventually(
        () => webhookCalls.find((c) => c.tag === "unpin-test"),
        "async_webhook tool invoked",
      );

      const hookParkedState = await eventually(async () => {
        const s = await w.inspect(hookAgent.id);
        return s.parkedWaits.length === 1 &&
          s.activeWaitUntils === 0 &&
          s.drainWaitPending === 0 &&
          s.trackWaitPending === 0
          ? s
          : false;
      }, "async_webhook park settled drainRunQueue & trackSubmissionSettlement waitUntil");

      assert.ok(hookParkedState.drainWaitSettled >= 1);
      assert.ok(hookParkedState.trackWaitSettled >= 1);
      assert.equal(hookParkedState.piCrashStrikes, null);
      assert.equal(hookParkedState.runs[0]?.status, "running");
      assert.equal(hookParkedState.runs[0]?.agent_seg_started_at, null, "agent-time segment closed while parked");
      assert.ok(!hookParkedState.alarmJobs.some((j) => j.id === "pi:active"));

      // Inactive alarm tick while parked must not re-pin trackSubmissionSettlement or reopen agent time
      const trackStartsBeforeAlarm = hookParkedState.trackWaitStarted;
      await w.triggerAlarm(hookAgent.id);
      const postAlarmState = await eventually(async () => {
        const s = await w.inspect(hookAgent.id);
        return s.activeWaitUntils === 0 && s.drainWaitPending === 0 && s.trackWaitPending === 0
          ? s
          : false;
      }, "inactive alarm tick settled cleanly");
      assert.equal(postAlarmState.trackWaitStarted, trackStartsBeforeAlarm);
      assert.equal(postAlarmState.runs[0]?.agent_seg_started_at, null);

      // Pause 1.1s while parked, then evict DO mid-park and verify #1623 reportedActiveRunId stays running
      const hookPausedAt = Date.now();
      await delay(1_100);
      await w.resetAgent(hookAgent.id);

      const evictedInspect = await w.inspect(hookAgent.id);
      assert.equal(evictedInspect.activeRunId, null, "in-memory activeRunId is detached after eviction");
      assert.equal(evictedInspect.runs[0]?.status, "running");
      const evictedApiState = await getAgentState(hookAgent.id);
      assert.equal(evictedApiState.status, "running");
      assert.equal(evictedApiState.activeRunId, hookRun.id, "reportedActiveRunId reports parked running run");

      // Queue follow-on behind evicted parked run; drainRunQueue must inspect and leave unpinned
      const hookQueued = await hookAgent.submit("Follow-on after webhook.", {
        whileRunning: "queue",
      });
      await eventually(async () => {
        const s = await w.inspect(hookAgent.id);
        return s.activeWaitUntils === 0 && s.drainWaitPending === 0 && s.trackWaitPending === 0
          ? s
          : false;
      }, "queued run behind evicted park left waitUntil unpinned");

      // Deliver webhook callback -> reattachActiveTracker settles hookRun and drains follow-on
      const hookPausedMs = Date.now() - hookPausedAt;
      const cbPath = new URL(recordedCall.callbackUrl).pathname;
      const cbRes = await fetch(`${w.baseUrl}${cbPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${recordedCall.token}`,
        },
        body: JSON.stringify({ result: { ok: true, stage: "done" } }),
      });
      assert.equal(cbRes.status, 200);

      const hookDone = await eventually(async () => {
        const r = await hookAgent.getRun(hookRun.id);
        return r.status === "completed" ? r : false;
      }, "async_webhook run settled after eviction + callback");
      const hookAgentMs = hookDone.usage.agentMs ?? 0;
      // Same relative-to-wall-time check as humanAgentMs above (slow CI runners can exceed 850 ms on the
      // turns + cold start after resetAgent; a leaked park would make agentMs approach hookWallMs).
      const hookWallMs = Date.now() - hookDone.startedAt;
      assert.ok(
        hookAgentMs > 0 && hookAgentMs < hookWallMs - hookPausedMs + 250,
        `parked webhook wait leaked into agentMs: ${hookAgentMs} (wall ${hookWallMs}, paused >= ${hookPausedMs})`,
      );

      const hookFollowOnDone = await eventually(async () => {
        const r = await hookAgent.getRun(hookQueued.id);
        return r.status === "completed" ? r : false;
      }, "queued run drained cleanly after webhook run completed");
      assert.equal(hookFollowOnDone.status, "completed");

      const finalHookInspect = await w.inspect(hookAgent.id);
      assert.equal(finalHookInspect.piCrashStrikes, null, "zero crash strikes after parked DO eviction");
    } finally {
      camel?.close();
      await w.dispose();
    }
  });

  it("aborts a parked unpinned run cleanly (both in-memory and after DO eviction), clearing parked_waits and releasing its slot", async () => {
    const w = await startUnpinnedWorker();
    let camel: CamelRun | undefined;
    try {
      const { apiKey } = await CamelRun.createTenant({
        baseUrl: w.baseUrl,
        adminKey: ADMIN_SECRET,
        name: "Abort Parked Tenant",
        initialCreditsUsd: 10,
      });
      camel = new CamelRun({ baseUrl: w.baseUrl, apiKey });

      const tools = [
        {
          name: "async_job",
          description: "Starts an async job via webhook",
          parameters: { type: "object", properties: { tag: { type: "string" } } },
          url: `${toolBaseUrl}/async-hook`,
          async: true,
        },
      ];

      // A. Abort while parked in the same isolate
      const memAgent = await camel.agents.upsert("abort-in-mem", {
        model: "mock/default",
        builtins: [],
        tools,
      });
      const r1 = await memAgent.submit('[CALL:async_job({"tag":"abort-mem"})] Done.');
      await eventually(() => webhookCalls.find((c) => c.tag === "abort-mem"), "abort-mem hook called");
      await eventually(async () => {
        const s = await w.inspect(memAgent.id);
        return s.parkedWaits.length === 1 && s.activeWaitUntils === 0 ? s : false;
      }, "abort-mem parked and unpinned");

      const aborted1 = await memAgent.abort();
      assert.equal(aborted1.aborted, true);

      const cancelled1 = await eventually(async () => {
        const r = await memAgent.getRun(r1.id);
        return r.status === "cancelled" ? r : false;
      }, "in-memory parked run cancelled");
      assert.equal(cancelled1.status, "cancelled");

      const afterAbort1 = await eventually(async () => {
        const s = await w.inspect(memAgent.id);
        return s.activeWaitUntils === 0 && s.parkedWaits.length === 0 ? s : false;
      }, "parked_waits and waitUntil cleared on abort");
      assert.equal(afterAbort1.activeRunId, null);

      const postAbortRun = await memAgent.run("Post-abort sanity check.", { wait: true });
      assert.equal(postAbortRun.status, "completed");

      // B. Abort after DO eviction while parked
      const evictAgent = await camel.agents.upsert("abort-evicted", {
        model: "mock/default",
        builtins: [],
        tools,
      });
      const r2 = await evictAgent.submit('[CALL:async_job({"tag":"abort-evict"})] Done.');
      await eventually(() => webhookCalls.find((c) => c.tag === "abort-evict"), "abort-evict hook called");
      await eventually(async () => {
        const s = await w.inspect(evictAgent.id);
        return s.parkedWaits.length === 1 && s.activeWaitUntils === 0 ? s : false;
      }, "abort-evict parked and unpinned");

      await w.resetAgent(evictAgent.id);
      const aborted2 = await evictAgent.abort();
      assert.equal(aborted2.aborted, true);

      const cancelled2 = await eventually(async () => {
        const r = await evictAgent.getRun(r2.id);
        return r.status === "cancelled" ? r : false;
      }, "evicted parked run cancelled");
      assert.equal(cancelled2.status, "cancelled");

      const afterAbort2 = await eventually(async () => {
        const s = await w.inspect(evictAgent.id);
        return s.activeWaitUntils === 0 && s.parkedWaits.length === 0 ? s : false;
      }, "evicted abort cleared parked_waits and waitUntil");
      assert.equal(afterAbort2.activeRunId, null);
      assert.equal(afterAbort2.piCrashStrikes, null);

      const postEvictAbortRun = await evictAgent.run("Post-evict-abort sanity check.", { wait: true });
      assert.equal(postEvictAbortRun.status, "completed");
    } finally {
      camel?.close();
      await w.dispose();
    }
  });
});
