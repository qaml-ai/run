import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, defineTool } from "../sdk/src/index.ts";

/**
 * Correctness fixes in the pi-durable integration: gate deadlines are memoized, pi owns human-input expiry,
 * and a recovery crash loop is cut off. The fixture (`pi-gate-fixes-worker.ts`) can move the clock pi reads.
 */

const ADMIN_SECRET = "test-admin-secret-pi-gate-fixes";
const HOUR = 3_600_000;

async function eventually(check: () => boolean | Promise<boolean>, description: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < deadline);
  assert.fail(description);
}

interface GateState {
  inputs: Array<{ id: string; status: string; expires_at: number }>;
  run: { status: string; error_json: string | null } | null;
  events: string[];
  kv: Array<{ k: string; v: string }>;
}

test("pi gate fixes", { timeout: 240_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-pi-gate-fixes-"));
  const config = join(directory, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "camelrun-pi-gate-fixes-test",
    main: fileURLToPath(new URL("./fixtures/pi-gate-fixes-worker.ts", import.meta.url)),
    compatibility_date: "2026-03-24",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "mock/default", CAMELFS_URL: "http://127.0.0.1:9" },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "JOBS_DO", class_name: "JobsDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "JobsDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(async () => {
    await worker.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  const baseUrl = (await worker.url).origin;
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "gate-fixes", initialCreditsUsd: 10 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());

  const gate = async <T>(agentId: string, method: string, ...args: unknown[]): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-gate/${agentId}/${method}`, { method: "POST", body: JSON.stringify({ args }) });
    const text = await res.text();
    assert.ok(res.ok, `${method}: ${text}`);
    return JSON.parse(text) as T;
  };
  const wakeAt = async (agentId: string) =>
    ((await (await fetch(`${baseUrl}/test-wake/${agentId}/pi-wake`)).json()) as { wake: { at?: number } }).wake.at;
  const control = async (agentId: string, action: string) => {
    const res = await fetch(`${baseUrl}/test-wake/${agentId}/${action}`, { method: "POST", body: "{}" });
    assert.ok(res.status === 204 || res.status === 200, `${action}: ${res.status}`);
  };

  await t.test("an approval gate's deadline is fixed at the first gate, across a reopen", async () => {
    const refund = defineTool({
      name: "issueRefund",
      description: "Issue refund",
      parameters: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] },
      requiresApproval: true,
      execute: async ({ amount }: { amount: number }) => ({ refunded: amount }),
    });
    const agent = await camel.agents.upsert("gate-deadline", { model: "mock/default", tools: [refund], builtins: ["human"] });
    const paused = await agent.run(`Refund [CALL:issueRefund {"amount":5}]`);
    assert.equal(paused.status, "input_required");
    const first = (await gate<GateState>(agent.id, "gateState", paused.id)).inputs[0]!;
    await eventually(async () => (await wakeAt(agent.id)) !== undefined, "pi never parked on the gate");
    assert.equal(await wakeAt(agent.id), first.expires_at, "pi sleeps until the inputs row's deadline");

    // Reopen an hour later: pi runs the gate again on open, and a gate that recomputed `until` would slide.
    await gate(agent.id, "advanceClock", HOUR);
    await control(agent.id, "crash");
    await control(agent.id, "fire");
    await control(agent.id, "touch");
    assert.equal(await wakeAt(agent.id), first.expires_at, "the deadline did not move on reopen");
    const after = (await gate<GateState>(agent.id, "gateState", paused.id)).inputs;
    assert.equal(after.length, 1);
    assert.equal(after[0]!.expires_at, first.expires_at);
    await gate(agent.id, "advanceClock", -HOUR);
  });
});
