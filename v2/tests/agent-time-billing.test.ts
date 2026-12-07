import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, defineTool } from "../sdk/src/index.ts";
import {
  accrueAgentTime,
  AGENT_TIME_USD_PER_HOUR,
  AGENT_TIME_USD_PER_SECOND,
  calculateAgentTimeCostUsd,
} from "../worker/src/pi/models.ts";

const ADMIN_SECRET = "test-admin-secret-agent-time";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const PROVIDER_DELAY_MS = 1_200;

test("agent time is AGENT_TIME_USD_PER_HOUR; only running segments accrue; repeated accrual never drifts", () => {
  assert.ok(AGENT_TIME_USD_PER_HOUR > 0);
  assert.ok(Math.abs(AGENT_TIME_USD_PER_SECOND * 3600 - AGENT_TIME_USD_PER_HOUR) < 1e-12);
  assert.equal(calculateAgentTimeCostUsd(3_600_000), AGENT_TIME_USD_PER_HOUR);
  assert.equal(calculateAgentTimeCostUsd(0), 0);
  assert.equal(calculateAgentTimeCostUsd(-5), 0);

  // running 10s -> paused (marker null: nothing accrues) -> running 20s -> terminal
  const usage: { agentMs?: number; costUsd: number } = { costUsd: 0.5 };
  let seg: number | null = 1_000;
  seg = accrueAgentTime(usage, seg, 11_000);
  assert.equal(seg, 11_000);
  seg = null; // input_required
  assert.equal(accrueAgentTime(usage, seg, 3_600_000), null, "a closed segment accrues nothing, however long the wait");
  assert.equal(usage.agentMs, 10_000);
  seg = 3_600_000; // run_resumed
  seg = accrueAgentTime(usage, seg, 3_620_000);
  assert.equal(usage.agentMs, 30_000, "only the two running segments are summed");
  assert.equal(usage.costUsd, Number((0.5 + calculateAgentTimeCostUsd(30_000)).toFixed(8)));

  // 10k tiny accruals (as persistTrackerProgress would do) equal one big one
  const many: { agentMs?: number; costUsd: number } = { costUsd: 0 };
  let s: number | null = 0;
  for (let t = 7; t <= 70_000; t += 7) s = accrueAgentTime(many, s, t);
  assert.equal(many.costUsd, calculateAgentTimeCostUsd(many.agentMs!));
  // a clock that stands still or steps back never subtracts
  assert.equal(accrueAgentTime(many, 100, 50), 100);
  assert.equal(many.agentMs, 70_000);
});

test("docs/pricing.md states the rate from AGENT_TIME_USD_PER_HOUR", () => {
  const doc = readFileSync(fileURLToPath(new URL("../../docs/pricing.md", import.meta.url)), "utf8");
  const row = doc.split("\n").find((line) => line.startsWith("| Agent time |"));
  assert.ok(row, "pricing.md has an Agent time row");
  assert.ok(row.includes(`$${AGENT_TIME_USD_PER_HOUR} per hour`), `row must state $${AGENT_TIME_USD_PER_HOUR} per hour: ${row}`);
  assert.ok(row.includes(`$${AGENT_TIME_USD_PER_SECOND.toFixed(7)} per second`), "row states the per-second rate");
});

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe("agent time billing through TenantDO", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let providerServer: Server;
  let providerUrl: string;

  before(async () => {
    providerServer = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain */ }
      await new Promise((r) => setTimeout(r, PROVIDER_DELAY_MS));
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = {
        id: "chatcmpl-reply",
        choices: [{ index: 0, delta: { role: "assistant", content: "byok done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 100 },
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => providerServer.listen(0, "127.0.0.1", resolve));
    providerUrl = `http://127.0.0.1:${(providerServer.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-agent-time-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-agent-time-test",
      main: fileURLToPath(new URL("./fixtures/alarm-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));
    const port = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { if ((await fetch(`${workerUrl}/healthz`)).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  after(async () => {
    await worker?.dispose();
    providerServer?.closeAllConnections();
    providerServer?.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const newTenant = async (name: string, initialCreditsUsd = 10) => {
    const { apiKey, tenantId } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    return Object.assign(camel, { tenantId });
  };
  const grantInfraCredit = async (tenantId: string, amountUsd: number) => {
    const res = await fetch(`${workerUrl}/v2/admin/ops/account/credits`, {
      method: "POST",
      headers: { "X-Admin-Key": ADMIN_SECRET, "X-Ops-Viewer": "ops@test", "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId, amountUsd, creditType: "infra", refId: `grant:${tenantId}`, note: "test" }),
    });
    assert.equal(res.status, 200, await res.text());
  };
  /** The error code of a run the platform refused to admit (as a failed run or a thrown API error). */
  const refusalCode = async (start: () => Promise<{ status: string; error?: unknown }>): Promise<string | undefined> => {
    try {
      const run = await start();
      const error = run.error as { code?: string } | string | null | undefined;
      return run.status === "completed" ? undefined : typeof error === "object" && error ? error.code : undefined;
    } catch (err) {
      return (err as { code?: string }).code;
    }
  };
  type Billing = Awaited<ReturnType<CamelRun["billing"]["get"]>> & { infraCreditUsd?: number };
  const funds = (b: Billing) => b.balanceUsd + (b.infraCreditUsd ?? 0);
  /** Waits until the tenant's platform balance plus infra credit dropped by exactly `expectedSpend` since `before`. */
  const eventuallySpent = async (camel: CamelRun, before: Billing, expectedSpend: number) => {
    const deadline = Date.now() + 10_000;
    let spent = 0;
    while (Date.now() < deadline) {
      const b = (await camel.billing.get()) as Billing;
      spent = Number((funds(before) - funds(b)).toFixed(8));
      if (Math.abs(spent - expectedSpend) < 1e-9) return b;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`tenant was charged ${spent}, expected ${expectedSpend}`);
  };

  it("a run is charged its running time x rate as usage.agentMs inside costUsd, settled once; a client tool's wait is parked and free", async () => {
    const camel = await newTenant("agent-time-running");
    try {
      const slow = defineTool({
        name: "slowTool",
        description: "sleeps",
        parameters: { type: "object", properties: {} },
        execute: async () => { await new Promise((r) => setTimeout(r, 1_500)); return { ok: true }; },
      });
      const agent = await camel.agents.upsert("agent-time-slow", { model: "mock/default", tools: [slow], builtins: [] });
      const before = (await camel.billing.get()) as Billing;
      const run = await agent.run(`go [CALL:slowTool {}]`);
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      const agentMs = run.usage.agentMs ?? 0;
      // The tool runs in the client over the WebSocket: the call parks on a signal for its 1.5s, which is not metered.
      assert.ok(agentMs > 0 && agentMs < 1_000, `agentMs ${agentMs} must exclude the parked 1.5s client tool`);
      assert.equal(run.usage.vmMs, 0);
      assert.equal(run.usage.costUsd, calculateAgentTimeCostUsd(agentMs), "mock model: the whole cost is agent time");

      const billing = await eventuallySpent(camel, before, run.usage.costUsd);
      const row = billing.usage.find((u) => u.model === "mock/default") as { agentMs?: number } | undefined;
      assert.equal(row?.agentMs, agentMs, "usage itemization carries agentMs");
    } finally {
      await camel.close();
    }
  });

  it("input_required time is not billed across pause and resume", async () => {
    const camel = await newTenant("agent-time-pause");
    try {
      const agent = await camel.agents.upsert("agent-time-pause", { model: "mock/default", builtins: ["human"] });
      const before = (await camel.billing.get()) as Billing;
      const t0 = Date.now();
      const paused = await agent.run(`Hold [CALL:ask_human {"question":"Proceed?"}]`);
      const observedPaused = Date.now();
      assert.equal(paused.status, "input_required");
      await new Promise((r) => setTimeout(r, 3_000));
      const resumedAt = Date.now();
      const done = await agent.answerInput(paused.inputs[0]!.id, { answer: "yes" });
      const t1 = Date.now();
      assert.equal(done.status, "completed", JSON.stringify(done.error));
      const agentMs = done.usage.agentMs ?? 0;
      // The DO paused no later than the moment the test observed it, so >= 3s of the wall time was not running.
      const bound = (t1 - t0) - (resumedAt - observedPaused);
      assert.ok(agentMs > 0, "the running segments before the pause and after the resume are billed");
      assert.ok(agentMs <= bound, `agentMs ${agentMs} must exclude the ${resumedAt - observedPaused}ms pause (bound ${bound})`);
      assert.ok(agentMs < 3_000, `agentMs ${agentMs} must not include the 3s wait`);
      assert.equal(done.usage.costUsd, calculateAgentTimeCostUsd(agentMs));
      await eventuallySpent(camel, before, done.usage.costUsd);
    } finally {
      await camel.close();
    }
  });

  it("a BYOK run pays agent time (and nothing for tokens)", async () => {
    const camel = await newTenant("agent-time-byok");
    try {
      await camel.providers.set("openrouter", { apiKey: "fake-key", baseUrl: `${providerUrl}/v1` });
      const agent = await camel.agents.upsert("agent-time-byok", { model: "openrouter/openai/gpt-4o-mini", builtins: [] });
      const before = (await camel.billing.get()) as Billing;
      const run = await agent.run("hello");
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(run.usage.byok, true);
      assert.equal(run.usage.inputTokens, 1000, "tokens are metered but not charged");
      const agentMs = run.usage.agentMs ?? 0;
      assert.ok(agentMs >= PROVIDER_DELAY_MS - 100, `agentMs ${agentMs} covers the provider call`);
      assert.ok(run.usage.costUsd >= calculateAgentTimeCostUsd(agentMs), "run costUsd (catalog tokens + agent time) includes agent time");
      // Settlement recomputes a BYOK run's charge as infra cost (vm + agent time) and draws infra credit first:
      // the tenant pays exactly the agent time, never the tokens, and never zero.
      assert.ok(calculateAgentTimeCostUsd(agentMs) > 0);
      await eventuallySpent(camel, before, calculateAgentTimeCostUsd(agentMs));
    } finally {
      await camel.close();
    }
  });
  it("grader retries are extra generations inside the running segment, and are billed as normal", async () => {
    const camel = await newTenant("agent-time-grader");
    try {
      await camel.providers.set("openrouter", { apiKey: "fake-key", baseUrl: `${providerUrl}/v1` });
      const agent = await camel.agents.upsert("agent-time-grader", { model: "openrouter/openai/gpt-4o-mini", builtins: [] });
      // The provider answers "byok done", which can never match this pattern: 1 answer + 2 retried generations.
      const schema = { type: "object", properties: { code: { type: "string", pattern: "^zzz-never$" } }, required: ["code"] };
      const before = (await camel.billing.get()) as Billing;
      const run = await agent.run("Give me a code", { outputSchema: schema, outputSchemaRetries: 2 });
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.equal(run.outputGrade?.attempts, 3, "two corrections were sent back");
      const agentMs = run.usage.agentMs ?? 0;
      assert.ok(agentMs >= 3 * (PROVIDER_DELAY_MS - 100), `agentMs ${agentMs} covers all three generations`);
      assert.equal(run.usage.inputTokens, 3 * 1000, "each retry is a metered generation");
      await eventuallySpent(camel, before, calculateAgentTimeCostUsd(agentMs));
    } finally {
      await camel.close();
    }
  });

  describe("BYOK admission: a run on your own key still needs platform funds for agent time and VM", () => {
    const run = (camel: CamelRun, name: string) =>
      camel.providers
        .set("openrouter", { apiKey: "fake-key", baseUrl: `${providerUrl}/v1` })
        .then(() => camel.agents.upsert(name, { model: "openrouter/openai/gpt-4o-mini", builtins: [] }))
        .then((agent) => agent.run("hello"));

    it("is refused with insufficient_credits at zero balance and zero infra credit", async () => {
      const camel = await newTenant("agent-time-byok-broke", 0);
      try {
        assert.equal(await refusalCode(() => run(camel, "broke")), "insufficient_credits");
      } finally {
        await camel.close();
      }
    });

    it("is admitted with infra credit and no balance, and the credit pays the agent time", async () => {
      const camel = await newTenant("agent-time-byok-infra", 0);
      try {
        await grantInfraCredit(camel.tenantId, 1);
        const done = await run(camel, "infra");
        assert.equal(done.status, "completed", JSON.stringify(done.error));
        const deadline = Date.now() + 10_000;
        let billing = (await camel.billing.get()) as Billing;
        while (Date.now() < deadline && (billing.infraCreditUsd ?? 1) >= 1) {
          await new Promise((r) => setTimeout(r, 100));
          billing = (await camel.billing.get()) as Billing;
        }
        assert.equal(billing.balanceUsd, 0, "infra credit covers it; the balance is untouched");
        assert.equal(Number((1 - (billing.infraCreditUsd ?? 1)).toFixed(8)), calculateAgentTimeCostUsd(done.usage.agentMs ?? 0));
      } finally {
        await camel.close();
      }
    });

    it("is admitted with balance and no infra credit", async () => {
      const camel = await newTenant("agent-time-byok-balance", 1);
      try {
        const done = await run(camel, "balance");
        assert.equal(done.status, "completed", JSON.stringify(done.error));
        assert.equal(done.usage.byok, true);
      } finally {
        await camel.close();
      }
    });
  });
});
