import { createRegistry, defineExtension, defineTool, Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { obj } from "@earendil-works/pi-schema";
import app, { AgentDO as RuntimeAgentDO, TenantDO, VoiceCallDO } from "../../worker/src/index.ts";
import { AlarmJobs } from "../../worker/src/lib/alarm-jobs.ts";
import { PiHarnessHost } from "../../worker/src/pi/harness-host.ts";
import { buildPiModels } from "../../worker/src/pi/models.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";

export { TenantDO, VoiceCallDO };
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";

interface WaitTrackerState {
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
}

function instrumentWaitUntil(ctx: DurableObjectState, state: WaitTrackerState): void {
  const origWaitUntil = ctx.waitUntil.bind(ctx);
  (ctx as unknown as { waitUntil: (promise: Promise<unknown>) => void }).waitUntil = (
    promise: Promise<unknown>,
  ) => {
    state.activeWaitUntils += 1;
    state.totalWaitUntils += 1;
    const tracked = Promise.resolve(promise).finally(() => {
      state.activeWaitUntils = Math.max(0, state.activeWaitUntils - 1);
    });
    origWaitUntil(tracked);
  };
}

export class AgentDO extends RuntimeAgentDO {
  private readonly parkTracker: WaitTrackerState;

  constructor(ctx: DurableObjectState, env: Env) {
    const state: WaitTrackerState = {
      activeWaitUntils: 0,
      totalWaitUntils: 0,
      drainWaitStarted: 0,
      drainWaitPending: 0,
      drainWaitSettled: 0,
      trackWaitStarted: 0,
      trackWaitPending: 0,
      trackWaitSettled: 0,
      parkedWaitCount: 0,
      piSleepPushCount: 0,
      piActiveCancelCount: 0,
    };
    instrumentWaitUntil(ctx, state);
    super(ctx, env);
    this.parkTracker = state;

    const self = this as unknown as {
      drainRunQueue: () => Promise<void>;
      ensurePiEngine: () => {
        trackSubmissionSettlement: (
          tracker: { watchPromise?: Promise<void> | null },
          attachWatch?: boolean,
        ) => Promise<void>;
        harness: {
          waitWhileActive: (opId: string) => Promise<{ parked: boolean }>;
        };
      };
      alarmJobs: {
        pushSync: (job: { id: string; fn: string; time: number }) => boolean;
        cancelSync: (id: string) => boolean;
      };
    };

    const origDrain = self.drainRunQueue.bind(this);
    self.drainRunQueue = () => {
      this.parkTracker.drainWaitStarted += 1;
      this.parkTracker.drainWaitPending += 1;
      return origDrain().finally(() => {
        this.parkTracker.drainWaitPending = Math.max(0, this.parkTracker.drainWaitPending - 1);
        this.parkTracker.drainWaitSettled += 1;
      });
    };

    const origPushSync = self.alarmJobs.pushSync.bind(self.alarmJobs);
    self.alarmJobs.pushSync = (job) => {
      if (job.id === "pi:sleep") this.parkTracker.piSleepPushCount += 1;
      return origPushSync(job);
    };

    const origCancelSync = self.alarmJobs.cancelSync.bind(self.alarmJobs);
    self.alarmJobs.cancelSync = (id) => {
      const removed = origCancelSync(id);
      if (id === "pi:active" && removed) this.parkTracker.piActiveCancelCount += 1;
      return removed;
    };

    let instrumentedEngine: object | null = null;
    const origEnsureEngine = self.ensurePiEngine.bind(this);
    self.ensurePiEngine = () => {
      const eng = origEnsureEngine();
      if (instrumentedEngine !== eng) {
        instrumentedEngine = eng;
        const origTrack = eng.trackSubmissionSettlement.bind(eng);
        eng.trackSubmissionSettlement = (runTracker, attachWatch) => {
          const alreadyTracking = Boolean(runTracker?.watchPromise);
          const work = origTrack(runTracker, attachWatch);
          if (!alreadyTracking) {
            this.parkTracker.trackWaitStarted += 1;
            this.parkTracker.trackWaitPending += 1;
            return work.finally(() => {
              this.parkTracker.trackWaitPending = Math.max(0, this.parkTracker.trackWaitPending - 1);
              this.parkTracker.trackWaitSettled += 1;
            });
          }
          return work;
        };

        const origWaitWhileActive = eng.harness.waitWhileActive.bind(eng.harness);
        eng.harness.waitWhileActive = async (opId) => {
          const outcome = await origWaitWhileActive(opId);
          if (outcome.parked) this.parkTracker.parkedWaitCount += 1;
          return outcome;
        };
      }
      return eng;
    };
  }

  async inspectState(): Promise<Record<string, unknown>> {
    (this as unknown as { ensureSql(): void }).ensureSql();
    const sql = this.ctx.storage.sql;
    const alarmJobs = sql
      .exec<{ id: string; fn: string; time: number }>("SELECT id, fn, time FROM camelrun_alarm_jobs ORDER BY id")
      .toArray();
    const piCrashStrikes =
      sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'pi_crash_strikes'").toArray()[0]?.v ?? null;
    const piCrashSealed =
      sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = 'pi_crash_sealed'").toArray()[0]?.v ?? null;
    const runs = sql
      .exec<{
        id: string;
        status: string;
        text: string;
        agent_seg_started_at: number | null;
        usage_json: string;
        error_json: string | null;
      }>("SELECT id, status, text, agent_seg_started_at, usage_json, error_json FROM runs ORDER BY started_at, rowid")
      .toArray();
    let parkedWaits: Array<Record<string, unknown>> = [];
    try {
      parkedWaits = sql.exec("SELECT task_id, run_id, kind, until_at, call_id FROM parked_waits").toArray();
    } catch {
      // parked_waits table is created lazily on first park.
    }
    return {
      ...this.parkTracker,
      activeRunId: (this as unknown as { activeRunId: string | null }).activeRunId,
      alarmJobs,
      piCrashStrikes,
      piCrashSealed,
      runs,
      parkedWaits,
    };
  }

  async triggerAlarm(): Promise<void> {
    await this.alarm();
  }

  /**
   * Direct unit probe of `PiHarnessHost.waitWhileActive` + `onActive` + `dispose()` over real DO SQLite:
   * verifies detaching across a `ToolPark` sleep, waking via `dispatch()`, settling before attach, and
   * closing mid-wait without reopening.
   */
  async probeHarnessHost(): Promise<Record<string, unknown>> {
    const jobs = new AlarmJobs(this.ctx.storage, { onError: () => {} });
    await jobs.start();
    const models = await buildPiModels({ env: this.env, tenantId: "tnt_probe", credentialLookup: async () => null });

    let execCount = 0;
    let onActiveCalls = 0;
    let onActiveAfterWake = 0;
    let listeningForWake = false;
    let sleepUntil = 0;
    let host!: PiHarnessHost;
    let reattachedOutcome: unknown = null;
    let reattachDone: Promise<void> | null = null;
    let slowStartedResolve!: () => void;
    const slowStarted = new Promise<void>((r) => {
      slowStartedResolve = r;
    });

    const ext = defineExtension({
      name: "probe-sleep",
      tools: [
        defineTool({
          name: "nap",
          description: "Sleep once then finish",
          parameters: obj({}),
          async execute(_args, api) {
            execCount += 1;
            if (!api.wake) {
              // The run must still be asleep when the probe first waits. 80 ms had passed on a loaded CI runner by then
              // (PR #2074: the nap woke before it parked); 1 s keeps the probe quick.
              sleepUntil = api.now() + 1_000;
              return { kind: "sleep", checkpoint: { slept: true }, signals: [], until: sleepUntil };
            }
            return { output: [{ type: "text", text: "woke_up" }] };
          },
        }),
        defineTool({
          name: "slow_active",
          description: "Stays active until disposed or timer",
          parameters: obj({}),
          async execute(_args, _api, context) {
            slowStartedResolve();
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 150);
              context.abortSignal?.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true },
              );
            });
            return { output: [{ type: "text", text: "slow_done" }] };
          },
        }),
      ],
    });
    const piRegistry = createRegistry();
    piRegistry.install(ext);

    host = new PiHarnessHost({
      ctx: this.ctx,
      jobs,
      onActive: () => {
        onActiveCalls += 1;
        if (listeningForWake) {
          onActiveAfterWake += 1;
          reattachDone ??= host.waitWhileActive("op_sleep").then((o) => {
            reattachedOutcome = o;
          });
        }
      },
      open: async (storage, onWake) =>
        Harness.open(
          storage,
          {
            models: () => models,
            registry: piRegistry,
            onWake,
          },
          BACKGROUND_CONTEXT,
        ),
    });

    await host.root({ agent: { model: { provider: "mock", modelId: "default" } } });
    await host.submit('[CALL:nap({})] Nap complete.', { operationId: "op_sleep" });
    const firstWait = await host.waitWhileActive("op_sleep");
    const execCountAtPark = execCount;
    const sleepUntilAtPark = sleepUntil;
    const activeAfterPark = host.isActive();
    const sleepJob = jobs.get("pi:sleep")?.time ?? null;
    const activeJobDuringPark = jobs.get("pi:active") !== undefined;

    // Wait past sleep deadline and dispatch alarm wake -> onActive reattaches and settles.
    listeningForWake = true;
    await new Promise((r) => setTimeout(r, Math.max(0, sleepUntil - Date.now()) + 40));
    await host.dispatch();
    if (reattachDone) await reattachDone;
    listeningForWake = false;
    const execCountAfterWake = execCount;
    const settledAfterAlreadyDone = await host.waitWhileActive("op_sleep");

    // Verify waitWhileActive when disposed mid-wait settles/rejects cleanly without reopening.
    await host.submit('[CALL:slow_active({})] Done.', { operationId: "op_dispose" });
    const waitAcrossDispose = host.waitWhileActive("op_dispose");
    await slowStarted;
    await host.dispose();
    const disposeResult = await waitAcrossDispose.then(
      (v) => ({ ok: true, v }),
      (e) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }),
    );

    return {
      firstWait,
      execCountAtPark,
      execCountAfterWake,
      activeAfterPark,
      sleepUntil: sleepUntilAtPark,
      sleepJob,
      activeJobDuringPark,
      onActiveCalls,
      onActiveAfterWake,
      reattachedOutcome,
      settledAfterAlreadyDone,
      disposeResult,
      isOpenAfterDispose: host.isOpen(),
    };
  }

  resetForTest(): void {
    this.ctx.abort("fixture isolate reset");
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_unpinned\/agent\/([^/]+)\/(inspect|reset|alarm|probe-host)$/.exec(
      new URL(request.url).pathname,
    );
    if (!match) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    try {
      switch (match[2]) {
        case "inspect":
          return Response.json(await stub.inspectState());
        case "alarm":
          await stub.triggerAlarm();
          return Response.json({ alarmed: true });
        case "probe-host":
          return Response.json(await stub.probeHarnessHost());
        case "reset":
          await stub.resetForTest();
          return Response.json({ reset: true });
      }
      return app.fetch(request, env, ctx);
    } catch (error) {
      if (match[2] === "reset") return Response.json({ reset: true });
      return toApiErrorResponse(error);
    }
  },
};
