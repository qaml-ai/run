import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";
import type { Env } from "../worker/src/types.ts";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class WorkflowEntrypoint {}
          export class DurableObject {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class WorkerEntrypoint {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const {
  ASK_RECOVERY_MS,
  ASK_WATCHDOG_MS,
  CHARGE_RETRY_MS,
  VoiceCallDO,
} = await import("../worker/src/voice-call-do.ts");
const { ApiError } = await import("../worker/src/types.ts");

function mockDoNamespace(stubsByName: Map<string, Record<string, unknown>>) {
  return {
    idFromName(name: string) {
      return name;
    },
    get(id: string) {
      const stub = stubsByName.get(id);
      if (!stub) throw new Error(`Unexpected DO stub lookup: ${id}`);
      return stub;
    },
  };
}

function makeMemoryStorage() {
  const map = new Map<string, unknown>();
  let alarmAt: number | null = null;
  return {
    map,
    getAlarmValue: () => alarmAt,
    storage: {
      async get<T>(keyOrKeys: string | string[]): Promise<T | Map<string, T> | undefined> {
        if (Array.isArray(keyOrKeys)) {
          const out = new Map<string, T>();
          for (const k of keyOrKeys) {
            if (map.has(k)) out.set(k, map.get(k) as T);
          }
          return out;
        }
        return map.get(keyOrKeys) as T | undefined;
      },
      async put(keyOrObj: string | Record<string, unknown>, value?: unknown): Promise<void> {
        if (typeof keyOrObj === "string") {
          map.set(keyOrObj, structuredClone(value));
        } else {
          for (const [k, v] of Object.entries(keyOrObj)) {
            map.set(k, structuredClone(v));
          }
        }
      },
      async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
        if (Array.isArray(keyOrKeys)) {
          let count = 0;
          for (const k of keyOrKeys) {
            if (map.delete(k)) count++;
          }
          return count;
        }
        return map.delete(keyOrKeys);
      },
      async list<T>(opts?: { prefix?: string; limit?: number }): Promise<Map<string, T>> {
        const out = new Map<string, T>();
        for (const [k, v] of map.entries()) {
          if (!opts?.prefix || k.startsWith(opts.prefix)) {
            out.set(k, structuredClone(v) as T);
            if (opts?.limit !== undefined && out.size >= opts.limit) break;
          }
        }
        return out;
      },
      async getAlarm(): Promise<number | null> {
        return alarmAt;
      },
      async setAlarm(ts: number): Promise<void> {
        alarmAt = ts;
      },
      async deleteAlarm(): Promise<void> {
        alarmAt = null;
      },
    },
  };
}

function makeCallRow(overrides: {
  id: string;
  provider: "openai" | "elevenlabs";
  spendLimitUsd?: number | null;
  startedAt?: number;
  expiresAt?: number;
  v2AgentId?: string;
  tenant?: string;
  providerCall?: string;
}) {
  const startedAt = overrides.startedAt ?? Date.now();
  return {
    call: {
      id: overrides.id,
      agent: "voice-dur-agent",
      provider: overrides.provider,
      model: overrides.provider === "openai" ? "gpt-realtime-2.1" : "gemini-2.5-flash-lite",
      voice: "alloy",
      subject: "user:dur",
      maxMinutes: 30,
      spendLimitUsd: overrides.spendLimitUsd ?? null,
      state: "live",
      startedAt,
      endedAt: null,
      expiresAt: overrides.expiresAt ?? startedAt + 30 * 60_000,
      reason: null,
      turns: 0,
      asks: 0,
      audioSeconds: 0,
      costUsd: 0,
      speakers: {},
      metadata: {},
    },
    tenant: overrides.tenant ?? "tnt_dur",
    v2AgentId: overrides.v2AgentId ?? "agt_dur",
    options: {
      model: overrides.provider === "openai" ? "gpt-realtime-2.1" : "gemini-2.5-flash-lite",
      ...(overrides.spendLimitUsd != null ? { spendLimitUsd: overrides.spendLimitUsd } : {}),
    },
    providerCall: overrides.providerCall ?? `prov_${overrides.id}`,
    ...(overrides.provider === "elevenlabs" ? { providerAgent: "el_agt_dur" } : {}),
    platform: true,
    createdAt: startedAt,
    seq: 0,
    lines: [] as string[],
  };
}

describe("VoiceCallDO durability: immediate charge persistence and durable ask() reconciliation", () => {
  it("persists charge:<id> and arms alarm immediately on responseDone even while serial queue is blocked, then alarm() settles after eviction", async () => {
    const mem = makeMemoryStorage();
    const settledCharges: Array<{ refId: string; costUsd: number; inputTokens: number; outputTokens: number }> = [];
    const emittedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const waitUntils1: Promise<unknown>[] = [];

    const tenantStub = {
      async settleUsage(input: { refId: string; costUsd: number; inputTokens: number; outputTokens: number }) {
        settledCharges.push(input);
        return { settled: true };
      },
      async updateVoiceCallIndex() {},
      async listEnabledWebhookTargets() {
        return [];
      },
      async getProviderSecret() {
        return null;
      },
    };
    const agentStub = {
      async appendPassiveNote() {
        return { ok: true };
      },
    };
    const env = {
      OPENAI_API_KEY: "sk-test-openai-dur",
      EVENTS_QUEUE: {
        async send(msg: { eventType: string; payload: Record<string, unknown> }) {
          emittedEvents.push({ event: msg.eventType, data: msg.payload });
        },
      },
      TENANT_DO: mockDoNamespace(new Map([["tnt_dur", tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([["agt_dur", agentStub]])),
    } as unknown as Env;

    const ctx1 = {
      storage: mem.storage,
      waitUntil(p: Promise<unknown>) {
        waitUntils1.push(p);
      },
    } as unknown as DurableObjectState;

    const voiceDo1 = new VoiceCallDO(ctx1, env);
    const row = makeCallRow({ id: "vc_dur_charge_1", provider: "openai" });
    await mem.storage.put("call", row);

    const internal1 = voiceDo1 as unknown as {
      serial: <T>(fn: () => Promise<T>) => Promise<T>;
      sidebandEvents: () => {
        responseStarted: (id: string) => void;
        responseDone: (
          id: string,
          outcome: {
            status: "completed";
            usage: {
              inputText: number;
              inputAudio: number;
              cachedText: number;
              cachedAudio: number;
              outputText: number;
              outputAudio: number;
            };
          },
        ) => void;
      };
    };

    // Block this.serial with an in-flight slow operation (e.g. slow hangup or note flush)
    const blocker = Promise.withResolvers<void>();
    const serialStarted = Promise.withResolvers<void>();
    void internal1.serial(async () => {
      serialStarted.resolve();
      await blocker.promise;
    });
    await serialStarted.promise;

    const events = internal1.sidebandEvents();
    const beforeDone = Date.now();
    events.responseStarted("resp_dur_1");
    events.responseDone("resp_dur_1", {
      status: "completed",
      usage: {
        inputText: 100,
        inputAudio: 200,
        cachedText: 0,
        cachedAudio: 0,
        outputText: 50,
        outputAudio: 400,
      },
    });

    // Wait a few ticks for immediate storage.put + setAlarm while this.serial is STILL blocked
    for (let i = 0; i < 10 && !mem.map.has("charge:resp_dur_1"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const storedCharge = mem.map.get("charge:resp_dur_1") as
      | { key: string; startedAt: number; at: number; audioSeconds: number }
      | undefined;
    assert.ok(storedCharge, "charge:<id> must be persisted immediately even while this.serial is blocked");
    assert.equal(storedCharge.key, "voice_realtime:vc_dur_charge_1:resp_dur_1");
    assert.equal(storedCharge.audioSeconds, 20);
    assert.ok(storedCharge.startedAt >= beforeDone && storedCharge.startedAt <= storedCharge.at);

    const armedAt = mem.getAlarmValue();
    assert.ok(
      armedAt !== null && armedAt <= beforeDone + CHARGE_RETRY_MS + 1_000,
      `alarm must be armed within CHARGE_RETRY_MS before serial/settlement RPC, got ${armedAt}`,
    );
    assert.equal(settledCharges.length, 0, "settlement RPC must not have run while this.serial is blocked");

    // Simulate DO eviction: abandon voiceDo1 (leaving its blocked serial unfulfilled) and spin up a fresh instance
    const ctx2 = {
      storage: mem.storage,
      waitUntil() {},
    } as unknown as DurableObjectState;
    const voiceDo2 = new VoiceCallDO(ctx2, env);

    // Keep sideband attached on fresh instance so sweep() only settles the charge without triggering hangup
    (voiceDo2 as unknown as { sideband?: unknown }).sideband = { close() {} };
    await voiceDo2.alarm();

    assert.equal(settledCharges.length, 1, "alarm() -> sweepSettlements() must settle the persisted charge");
    assert.equal(settledCharges[0]!.refId, "voice_realtime:vc_dur_charge_1:resp_dur_1");
    assert.ok(settledCharges[0]!.costUsd > 0);
    assert.equal(mem.map.has("charge:resp_dur_1"), false, "settled charge key must be cleaned up");
    assert.equal(mem.map.has("response-start:resp_dur_1"), false, "response-start key must be cleaned up");
    assert.equal(mem.map.get("response:resp_dur_1"), true, "response idempotency marker must be written");

    const afterSettle = mem.map.get("call") as typeof row;
    assert.equal(afterSettle.call.turns, 1);
    assert.ok(afterSettle.call.costUsd > 0);
    const settledCost = afterSettle.call.costUsd;

    // Replay responseDone and alarm() -> must be completely idempotent (no double-charge, no recreated charge key)
    const waitUntils2: Promise<unknown>[] = [];
    const ctx3 = {
      storage: mem.storage,
      waitUntil(p: Promise<unknown>) {
        waitUntils2.push(p);
      },
    } as unknown as DurableObjectState;
    const voiceDo3 = new VoiceCallDO(ctx3, env);
    (voiceDo3 as unknown as { sideband?: unknown }).sideband = { close() {} };
    (voiceDo3 as unknown as { sidebandEvents: typeof internal1.sidebandEvents })
      .sidebandEvents()
      .responseDone("resp_dur_1", {
        status: "completed",
        usage: {
          inputText: 100,
          inputAudio: 200,
          cachedText: 0,
          cachedAudio: 0,
          outputText: 50,
          outputAudio: 400,
        },
      });
    await Promise.all(waitUntils2);
    await voiceDo3.alarm();

    assert.equal(settledCharges.length, 1, "replayed responseDone must not double-charge");
    assert.equal(mem.map.has("charge:resp_dur_1"), false);
    const afterReplay = mem.map.get("call") as typeof row;
    assert.equal(afterReplay.call.turns, 1);
    assert.equal(afterReplay.call.costUsd, settledCost);

    // Clean up blocker so Node's event loop doesn't retain any pending promise
    blocker.resolve();
  });

  it("eviction mid-ask reconciles completed AgentDO run via alarm(), adds agentCostUsd once, enforces spendLimitUsd, and delivers reply", async () => {
    const mem = makeMemoryStorage();
    const emittedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const waitUntils1: Promise<unknown>[] = [];

    let runState: {
      id: string;
      status: string;
      text: string;
      usage: { costUsd: number };
    } = {
      id: "run_ask_dur_1",
      status: "running",
      text: "",
      usage: { costUsd: 0.05 },
    };

    const tenantStub = {
      async updateVoiceCallIndex() {},
      async listEnabledWebhookTargets() {
        return [{ id: "wh_1", url: "https://example.test/hook", events: ["*"], enabled: true }];
      },
    };
    const agentStub = {
      async startRun() {
        return { ...runState };
      },
      async getRun(id: string) {
        assert.equal(id, "run_ask_dur_1");
        return { ...runState };
      },
      async appendPassiveNote() {
        return { ok: true };
      },
    };
    const env = {
      AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08",
      AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.001",
      EVENTS_QUEUE: {
        async send(msg: { eventType: string; payload: Record<string, unknown> }) {
          emittedEvents.push({ event: msg.eventType, data: msg.payload });
        },
      },
      TENANT_DO: mockDoNamespace(
        new Map<string, Record<string, unknown>>([
          ["tnt_dur", tenantStub],
          [
            "camelrun:voice-elevenlabs-index",
            {
              async upsertElevenLabsConversation() {},
            },
          ],
        ]),
      ),
      AGENT_DO: mockDoNamespace(new Map([["agt_dur", agentStub]])),
    } as unknown as Env;

    const ctx1 = {
      storage: mem.storage,
      waitUntil(p: Promise<unknown>) {
        waitUntils1.push(p);
      },
    } as unknown as DurableObjectState;

    const voiceDo1 = new VoiceCallDO(ctx1, env);
    const now = Date.now();
    const row = makeCallRow({
      id: "vc_dur_ask_1",
      provider: "elevenlabs",
      spendLimitUsd: 0.25,
      startedAt: now,
    });
    await mem.storage.put("call", row);

    await (voiceDo1 as unknown as { ask(r: typeof row, req: string): Promise<void> }).ask(row, "when is my flight?");

    // Wait for startRun to return and persist agentRunId + initial partial cost onto ask:1
    for (let i = 0; i < 20; i++) {
      const storedAsk = mem.map.get("ask:1") as { agentRunId?: string; accountedCostUsd?: number } | undefined;
      if (storedAsk?.agentRunId === "run_ask_dur_1") break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const askAfterStart = mem.map.get("ask:1") as { agentRunId?: string; accountedCostUsd?: number } | undefined;
    assert.ok(askAfterStart, "ask:1 must remain persisted while run is in progress");
    assert.equal(askAfterStart.agentRunId, "run_ask_dur_1");
    assert.equal(askAfterStart.accountedCostUsd, 0.05);

    const rowAfterStart = mem.map.get("call") as typeof row & { agentCostUsd?: number };
    assert.equal(rowAfterStart.agentCostUsd, 0.05);

    const alarmWhileRunning = mem.getAlarmValue();
    assert.ok(
      alarmWhileRunning !== null && alarmWhileRunning <= Date.now() + ASK_WATCHDOG_MS + 1_000,
      `open ask must arm watchdog alarm within ASK_WATCHDOG_MS, got ${alarmWhileRunning}`,
    );

    // Simulate DO eviction mid-poll: abort old in-memory poller so it stops touching storage, and construct a fresh DO
    const runningMap = (voiceDo1 as unknown as { running: Map<number, AbortController> }).running;
    for (const c of runningMap.values()) c.abort();

    // AgentDO finishes the run while VoiceCallDO was evicted
    runState = {
      id: "run_ask_dur_1",
      status: "completed",
      text: "Flight leaves at 5pm",
      usage: { costUsd: 0.3 },
    };

    const ctx2 = {
      storage: mem.storage,
      waitUntil() {},
    } as unknown as DurableObjectState;
    const voiceDo2 = new VoiceCallDO(ctx2, env);

    // Alarm fires well before PENDING_MS / LATE_MS
    await voiceDo2.alarm();

    assert.equal(mem.map.has("ask:1"), false, "reconciled ask:1 must be deleted after reply");
    const rowAfterAlarm = mem.map.get("call") as typeof row & { agentCostUsd?: number };
    assert.equal(rowAfterAlarm.agentCostUsd, 0.3, "agentCostUsd must equal exact final run cost (0.05 + 0.25, no double-count)");
    assert.equal(rowAfterAlarm.call.costUsd, 0.3);
    assert.equal(rowAfterAlarm.call.state, "ending", "endIfBudgetReached must end call once agentCostUsd >= spendLimitUsd");
    assert.equal(rowAfterAlarm.call.reason, "budget");

    const replied = emittedEvents.filter((e) => e.event === "voice.agent.replied");
    assert.equal(replied.length, 1, "reply event must be delivered instead of timing out");
    assert.equal(replied[0]!.data.outcome, "ok");
    assert.equal(replied[0]!.data.reply, "Flight leaves at 5pm");
    assert.equal(replied[0]!.data.replyChars, "Flight leaves at 5pm".length);

    // Running alarm() again must not double-count agentCostUsd or re-emit reply
    await voiceDo2.alarm();
    const rowAfterSecondAlarm = mem.map.get("call") as typeof row & { agentCostUsd?: number };
    assert.equal(rowAfterSecondAlarm.agentCostUsd, 0.3);
    assert.equal(emittedEvents.filter((e) => e.event === "voice.agent.replied").length, 1);
  });

  it("eviction before startRun returns recovers via deterministic idempotencyKey and arms ASK_RECOVERY_MS instead of waiting for LATE_MS", async () => {
    const mem = makeMemoryStorage();
    const emittedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const getRunCalls: Array<{ id: string; byIdem: boolean }> = [];

    const tenantStub = {
      async updateVoiceCallIndex() {},
      async listEnabledWebhookTargets() {
        return [{ id: "wh_1", url: "https://example.test/hook", events: ["*"], enabled: true }];
      },
    };
    const agentStub = {
      async getRun(id: string, byIdempotencyKey = false) {
        getRunCalls.push({ id, byIdem: byIdempotencyKey });
        if (byIdempotencyKey && id === "voice-ask:vc_dur_idem:1") {
          return {
            id: "run_idem_1",
            status: "completed",
            text: "Recovered via idempotency key",
            usage: { costUsd: 0.22 },
          };
        }
        throw new ApiError(404, "run_not_found", "Not found");
      },
      async appendPassiveNote() {
        return { ok: true };
      },
    };
    const env = {
      AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08",
      AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.001",
      EVENTS_QUEUE: {
        async send(msg: { eventType: string; payload: Record<string, unknown> }) {
          emittedEvents.push({ event: msg.eventType, data: msg.payload });
        },
      },
      TENANT_DO: mockDoNamespace(
        new Map<string, Record<string, unknown>>([
          ["tnt_dur", tenantStub],
          [
            "camelrun:voice-elevenlabs-index",
            {
              async upsertElevenLabsConversation() {},
            },
          ],
        ]),
      ),
      AGENT_DO: mockDoNamespace(new Map([["agt_dur", agentStub]])),
    } as unknown as Env;

    const ctx = {
      storage: mem.storage,
      waitUntil() {},
    } as unknown as DurableObjectState;

    const now = Date.now();
    const row = makeCallRow({
      id: "vc_dur_idem",
      provider: "elevenlabs",
      spendLimitUsd: 0.2,
      startedAt: now,
    });
    row.call.asks = 1;
    await mem.storage.put("call", row);
    // Simulate eviction after ask:1 was stored (and even already pending), BEFORE agentRunId was persisted
    await mem.storage.put("ask:1", {
      n: 1,
      started: now - 50_000,
      request: "check order status",
      pending: true,
    });

    const voiceDo = new VoiceCallDO(ctx, env);

    // Check arm() schedules recovery within ASK_RECOVERY_MS (10s), NOT LATE_MS (300s)
    await (voiceDo as unknown as { arm(r: typeof row): Promise<void> }).arm(row);
    const armedAt = mem.getAlarmValue();
    assert.ok(
      armedAt !== null && armedAt <= Date.now() + ASK_RECOVERY_MS + 1_000,
      `open ask without in-memory poller must arm within ASK_RECOVERY_MS, got ${armedAt ? armedAt - Date.now() : null}ms`,
    );

    await voiceDo.alarm();

    assert.deepEqual(getRunCalls, [{ id: "voice-ask:vc_dur_idem:1", byIdem: true }]);
    assert.equal(mem.map.has("ask:1"), false);

    const updated = mem.map.get("call") as typeof row & { agentCostUsd?: number };
    assert.equal(updated.agentCostUsd, 0.22);
    assert.equal(updated.call.costUsd, 0.22);
    assert.equal(updated.call.state, "ending");
    assert.equal(updated.call.reason, "budget");

    const replied = emittedEvents.filter((e) => e.event === "voice.agent.replied");
    assert.equal(replied.length, 1);
    assert.equal(replied[0]!.data.outcome, "ok");
    assert.equal(replied[0]!.data.reply, "Recovered via idempotency key");
  });

  it("eviction while run is still running resumes polling on alarm() and incrementally accounts cost without double-counting", async () => {
    const mem = makeMemoryStorage();
    const emittedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const waitUntils: Promise<unknown>[] = [];
    let pollCount = 0;

    const tenantStub = {
      async updateVoiceCallIndex() {},
      async listEnabledWebhookTargets() {
        return [{ id: "wh_1", url: "https://example.test/hook", events: ["*"], enabled: true }];
      },
    };
    const agentStub = {
      async getRun(id: string) {
        assert.equal(id, "run_resume_1");
        pollCount++;
        if (pollCount === 1) {
          return { id: "run_resume_1", status: "running", text: "", usage: { costUsd: 0.12 } };
        }
        return { id: "run_resume_1", status: "completed", text: "Resumed reply", usage: { costUsd: 0.4 } };
      },
      async appendPassiveNote() {
        return { ok: true };
      },
    };
    const env = {
      AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08",
      AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.001",
      EVENTS_QUEUE: {
        async send(msg: { eventType: string; payload: Record<string, unknown> }) {
          emittedEvents.push({ event: msg.eventType, data: msg.payload });
        },
      },
      TENANT_DO: mockDoNamespace(
        new Map<string, Record<string, unknown>>([
          ["tnt_dur", tenantStub],
          [
            "camelrun:voice-elevenlabs-index",
            {
              async upsertElevenLabsConversation() {},
            },
          ],
        ]),
      ),
      AGENT_DO: mockDoNamespace(new Map([["agt_dur", agentStub]])),
    } as unknown as Env;

    const ctx = {
      storage: mem.storage,
      waitUntil(p: Promise<unknown>) {
        waitUntils.push(p);
      },
    } as unknown as DurableObjectState;

    const now = Date.now();
    const row = makeCallRow({
      id: "vc_dur_resume",
      provider: "elevenlabs",
      spendLimitUsd: 1.0,
      startedAt: now,
    });
    row.call.asks = 1;
    await mem.storage.put("call", row);
    await mem.storage.put("ask:1", {
      n: 1,
      started: now - 2_000,
      request: "long task",
      pending: false,
      agentRunId: "run_resume_1",
    });

    const voiceDo = new VoiceCallDO(ctx, env);
    await voiceDo.alarm();

    assert.equal(waitUntils.length, 1, "alarm() must resume background poller for still-running ask");
    await Promise.all(waitUntils);

    assert.equal(mem.map.has("ask:1"), false);
    const updated = mem.map.get("call") as typeof row & { agentCostUsd?: number };
    assert.equal(updated.agentCostUsd, 0.4, "incremental cost accounting must sum to 0.40, never 0.52");
    assert.equal(updated.call.costUsd, 0.4);
    assert.equal(updated.call.state, "live");

    const replied = emittedEvents.filter((e) => e.event === "voice.agent.replied");
    assert.equal(replied.length, 1);
    assert.equal(replied[0]!.data.outcome, "ok");
    assert.equal(replied[0]!.data.reply, "Resumed reply");
  });

  it("evicted OpenAI call reconciles completed ask cost before sideband watchdog and ends with reason=budget when spendLimitUsd is hit", async (t) => {
    let hangupCalls = 0;
    const mockOpenAi = createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/v1/realtime/calls/rtc_oai_budget/hangup") {
          hangupCalls++;
          res.writeHead(200);
          res.end("");
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    });
    await new Promise<void>((resolve) => mockOpenAi.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      mockOpenAi.closeAllConnections();
      mockOpenAi.close();
    });
    const port = (mockOpenAi.address() as { port: number }).port;

    const mem = makeMemoryStorage();
    const emittedEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const tenantStub = {
      async updateVoiceCallIndex() {},
      async getProviderSecret() {
        return null;
      },
      async listEnabledWebhookTargets() {
        return [{ id: "wh_1", url: "https://example.test/hook", events: ["*"], enabled: true }];
      },
    };
    const agentStub = {
      async getRun(id: string) {
        assert.equal(id, "run_oai_budget");
        return { id: "run_oai_budget", status: "completed", text: "Done", usage: { costUsd: 0.25 } };
      },
      async appendPassiveNote() {
        return { ok: true };
      },
    };
    const env = {
      OPENAI_API_KEY: "sk-test-openai-budget",
      VOICE_OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
      EVENTS_QUEUE: {
        async send(msg: { eventType: string; payload: Record<string, unknown> }) {
          emittedEvents.push({ event: msg.eventType, data: msg.payload });
        },
      },
      TENANT_DO: mockDoNamespace(new Map([["tnt_dur", tenantStub]])),
      AGENT_DO: mockDoNamespace(new Map([["agt_dur", agentStub]])),
    } as unknown as Env;

    const ctx = {
      storage: mem.storage,
      waitUntil() {},
    } as unknown as DurableObjectState;

    const now = Date.now();
    const row = makeCallRow({
      id: "vc_dur_oai_budget",
      provider: "openai",
      spendLimitUsd: 0.2,
      startedAt: now,
      providerCall: "rtc_oai_budget",
    });
    row.call.asks = 1;
    await mem.storage.put("call", row);
    await mem.storage.put("ask:1", {
      n: 1,
      started: now - 3_000,
      request: "expensive task",
      tool: "fc_1",
      pending: false,
      agentRunId: "run_oai_budget",
    });

    // Fresh DO instance (no this.sideband, no this.running -> simulates eviction)
    const voiceDo = new VoiceCallDO(ctx, env);
    await voiceDo.alarm();

    const updated = mem.map.get("call") as typeof row & { agentCostUsd?: number };
    assert.equal(updated.agentCostUsd, 0.25);
    assert.equal(updated.call.costUsd, 0.25);
    assert.equal(updated.call.state, "ended");
    assert.equal(updated.call.reason, "budget", "budget exhaustion must take precedence over sideband-lost error");
    assert.equal(hangupCalls, 1);
    assert.equal(mem.map.has("ask:1"), false);

    const replied = emittedEvents.filter((e) => e.event === "voice.agent.replied");
    assert.equal(replied.length, 1);
    assert.equal(replied[0]!.data.outcome, "ok");
  });
});
