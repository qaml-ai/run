/**
 * PR 1e workerd `2N + 1` replay benchmark (`B-H4` gate) at N = 100, 1,000, and 2,000 steps.
 * Runs against real `workerd` (`tests/fixtures/workflow-resume-worker.ts`) and real `CodemodeSandbox`.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CamelRun } from "../sdk/src/index.ts";
import { startTestWorker, waitForWorkerHealth } from "../tests/helpers/test-worker.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "bench-wf-1e-admin";
const VAULT_SECRET = "bench-wf-1e-vault-secret-32bytes!";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => Promise<T>, pred: (v: T) => boolean, label: string, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (pred(last)) return last;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-wf1e-bench-"));
  const configPath = join(dir, "wrangler.bench.json");
  const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

  writeFileSync(
    configPath,
    JSON.stringify({
      name: "camelrun-wf-1e-bench",
      main: join(ROOT, "tests/fixtures/workflow-resume-worker.ts"),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        TOOL_IDENTITY_ISSUER: "https://camelrun.test",
        TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolIdentityKey, kid: "k1" }),
        DEFAULT_MODEL: "mock/default",
        ALLOW_MOCK_MODEL: "true",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }),
  );

  const worker = await startTestWorker({
    config: configPath,
    dev: { persist: false, logLevel: "none" },
  });
  try {
    const baseUrl = (await worker.url).origin;
    await waitForWorkerHealth(baseUrl);

    const { apiKey } = await CamelRun.createTenant({
      baseUrl,
      adminKey: ADMIN_SECRET,
      name: "WF 1e Replay Bench",
      initialCreditsUsd: 5,
    });
    const api = async <T = any>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, text, json: (text ? JSON.parse(text) : undefined) as T };
    };

    const counts = [100, 1_000, 2_000];
    const results: Array<Record<string, unknown>> = [];

    for (const n of counts) {
      const key = `bench-${n}`;
      const up = await api("PUT", `/v2/agents/${key}`, { model: "mock/default" });
      assert.ok(up.status === 200 || up.status === 201, up.text);
      const agentId = up.json.id as string;

      const coldStart = Date.now();
      const start = await api("POST", `/v2/agents/${key}/workflows`, {
        wait: false,
        code: `
          for (let i = 0; i < ${n}; i++) {
            await wf.sleep(0);
          }
          await wf.sleep(2100);
          return ${n};
        `,
      });
      assert.equal(start.status, 202, start.text);
      const wfId = start.json.workflowId as string;

      const parked = await until(
        async () => (await api("GET", `/v2/agents/${key}/workflows/${wfId}`)).json,
        (r) => Boolean(r && ["parked", "completed", "failed"].includes(r.status)),
        `bench ${n} parked`,
        180_000,
      );
      const coldRunMs = Date.now() - coldStart;

      if (parked.status !== "parked") {
        results.push({
          steps: n,
          statusBeforeWake: parked.status,
          error: parked.error ?? null,
          coldRunMs,
        });
        continue;
      }

      const waitId = parked.waiting?.[0]?.waitId as string;
      assert.ok(waitId, `Missing timer waitId for N=${n}`);
      await api("POST", `/test-wf/${agentId}/set-wait-expiry`, { waitId, expiresAt: Date.now() - 10 });

      const wakeStart = Date.now();
      await api("GET", `/test-wf/${agentId}/wake`);
      const done = await until(
        async () => (await api("GET", `/v2/agents/${key}/workflows/${wfId}`)).json,
        (r) => Boolean(r && (r.status === "completed" || r.status === "failed")),
        `bench ${n} done`,
        180_000,
      );
      const wakeReplayMs = Date.now() - wakeStart;

      results.push({
        steps: n,
        status: done.status,
        error: done.error ?? null,
        coldRunMs,
        wakeReplayMs,
        msPerStep: Number((wakeReplayMs / n).toFixed(3)),
        rpcCount: 2 * n + 1,
        cachedSteps: done.cachedSteps,
        stepsExecuted: done.stepsExecuted,
      });
    }

    console.log(JSON.stringify({ event: "bench_2n_plus_1_summary", results }, null, 2));
  } finally {
    await worker.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
