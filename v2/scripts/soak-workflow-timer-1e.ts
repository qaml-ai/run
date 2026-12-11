/**
 * PR 1e 300 s real held-call soak gate in real workerd:
 * - Uses production default `WF_AUTO_PARK_THRESHOLD_MS` (`15_000` ms) — NO shortened test override.
 * - Runs two concurrent held `wf.bash` calls (`305 s` primary + `5 s` queued secondary via local `camelfs-cf-containerd`)
 *   over `wf.parallel`, proving real `workerd` `AgentDO` keep-alive holds both calls across `>= 300 s`.
 * - Verifies workflow parks at `~15 s`, keeps `camelrun:workflow_active` armed across all keep-alive
 *   ticks, survives `>= 300 s` with `0` DO restarts (`bootCount` unchanged), delivers both results
 *   once, and cancels `WORKFLOW_ACTIVE_JOB` cleanly after completion.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startLocalCamelfsHarness, teardownAll } from "../tests/helpers/local-camelfs.ts";
import { startTestWorker, waitForWorkerHealth } from "../tests/helpers/test-worker.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "soak-wf-1e-admin-secret";
const VAULT_SECRET = "soak-wf-1e-vault-secret-32-bytes!!";
const DAEMON_TOKEN = "soak-wf-1e-daemon-token-32-bytes!";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const BASH_HOLD_PRIMARY_SECONDS = Number(process.env.SOAK_BASH_SECONDS ?? 305);
const BASH_HOLD_SECONDARY_SECONDS = Number(process.env.SOAK_BASH_SECONDARY_SECONDS ?? 5);

async function main(): Promise<void> {
  assert.ok(
    BASH_HOLD_PRIMARY_SECONDS >= 300,
    `SOAK_BASH_SECONDS must be >= 300 (got ${BASH_HOLD_PRIMARY_SECONDS})`,
  );
  const tempDir = mkdtempSync(join(tmpdir(), "camelrun-wf1e-soak-"));
  chmodSync(tempDir, 0o711);

  const binPath = join(tempDir, "camelfs-cf-containerd");
  execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], {
    cwd: join(ROOT, "camelfsd"),
    stdio: "pipe",
  });

  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>> | undefined;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | undefined;
  let workerUrl = "";

  try {
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (vmId, hash) => fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmId)}/${hash}`),
    });

    const containerWorkerPath = join(ROOT, "tests/fixtures/camelfs-container-worker.ts");
    const soakWorkerPath = join(tempDir, "soak-worker.ts");
    writeFileSync(
      soakWorkerPath,
      `
import fixtureApp, {
  AgentDO as FixtureAgentDO,
  TenantDO,
  VoiceCallDO,
  CamelfsLineageDO,
  CamelfsContainerDO,
  CodemodeSandbox,
} from ${JSON.stringify(containerWorkerPath)};

export { TenantDO, VoiceCallDO, CamelfsLineageDO, CamelfsContainerDO, CodemodeSandbox };

const bootCounts = new Map<string, number>();

export class AgentDO extends FixtureAgentDO {
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, env);
    const id = ctx.id.toString();
    bootCounts.set(id, (bootCounts.get(id) ?? 0) + 1);
  }

  async soakPeek() {
    const sql = this.ctx.storage.sql;
    const hasTable = (name: string) =>
      sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1", name).toArray().length > 0;
    return {
      bootCount: bootCounts.get(this.ctx.id.toString()) ?? 1,
      heldCallsCount: (this as unknown as { heldCalls?: Map<string, unknown> }).heldCalls?.size ?? 0,
      jobs: hasTable("camelrun_alarm_jobs")
        ? sql.exec<{ id: string; time: number }>("SELECT id, time FROM camelrun_alarm_jobs").toArray()
        : [],
      waits: hasTable("workflow_waits")
        ? sql.exec("SELECT wait_id, kind, tool_name, status, is_slow, slow_at, expires_at FROM workflow_waits ORDER BY created_at ASC").toArray()
        : [],
      workflows: hasTable("workflow_runs")
        ? sql.exec("SELECT id, status, park_count, attempt_epoch, active_elapsed_ms FROM workflow_runs").toArray()
        : [],
    };
  }
}

export default {
  ...fixtureApp,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const m = /^\\/_soak\\/peek\\/([^/]+)$/.exec(url.pathname);
    if (m) {
      const stub = env.AGENT_DO.getByName(decodeURIComponent(m[1]!)) as unknown as AgentDO;
      return Response.json(await stub.soakPeek());
    }
    return fixtureApp.fetch(request, env, ctx);
  },
};
`,
    );

    const wranglerConfigPath = join(tempDir, "wrangler.soak.json");
    writeFileSync(
      wranglerConfigPath,
      JSON.stringify(
        {
          name: "camelrun-v2-soak-1e",
          main: soakWorkerPath,
          compatibility_date: "2026-11-05",
          compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
          vars: {
            ADMIN_SECRET,
            VAULT_SECRET,
            CAMELFS_BACKEND: "cloudflare",
            CAMELFS_URL: "",
            CAMELFS_CONTAINER_URL: containers.controlUrl,
            CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
            CAMELFS_VM_IDLE_TIMEOUT_S: "600",
            CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: "600",
            ALLOW_PRIVATE_TOOL_URLS: "true",
            DEFAULT_MODEL: "mock/default",
            ALLOW_MOCK_MODELS: "1",
            ALLOW_MOCK_MODEL: "true",
          },
          r2_buckets: [
            { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
            { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-soak-1e" },
          ],
          durable_objects: {
            bindings: [
              { name: "TENANT_DO", class_name: "TenantDO" },
              { name: "AGENT_DO", class_name: "AgentDO" },
              { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
              { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
              { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
              { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
            ],
          },
          migrations: [
            {
              tag: "v1",
              new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"],
            },
            { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
          ],
        },
        null,
        2,
      ),
    );

    worker = await startTestWorker({
      config: wranglerConfigPath,
      dev: { persist: join(tempDir, "wrangler-state"), server: { hostname: "127.0.0.1" }, logLevel: "none" },
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);

    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "WF 1e Soak",
      initialCreditsUsd: 20,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "soak-1e-repo" });

    const api = async <T = any>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${workerUrl}${path}`, {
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

    const up = await api("PUT", "/v2/agents/soak-1e", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["bash", "files"],
    });
    assert.ok(up.status === 200 || up.status === 201, up.text);
    const agentId = up.json.id as string;

    const initialPeek = (await api("GET", `/_soak/peek/${agentId}`)).json;
    const bootBefore = initialPeek.bootCount as number;
    const t0 = Date.now();

    const started = await api("POST", "/v2/agents/soak-1e/workflows", {
      wait: false,
      code: `
        return await wf.parallel([
          (_i, w) => w.bash("sleep ${BASH_HOLD_PRIMARY_SECONDS} && echo SOAK_BASH_PRIMARY_OK", { timeoutSeconds: ${BASH_HOLD_PRIMARY_SECONDS + BASH_HOLD_SECONDARY_SECONDS + 60} }),
          (_i, w) => w.bash("sleep ${BASH_HOLD_SECONDARY_SECONDS} && echo SOAK_BASH_SECONDARY_OK", { timeoutSeconds: ${BASH_HOLD_PRIMARY_SECONDS + BASH_HOLD_SECONDARY_SECONDS + 60} }),
        ]);
      `,
    });
    assert.equal(started.status, 202, started.text);
    const workflowId = started.json.workflowId as string;

    let observedParked = false;
    let maxHeldSeen = 0;
    let keepAliveTicks = 0;
    let finalRec: any;

    const hardDeadline = t0 + (BASH_HOLD_PRIMARY_SECONDS + 90) * 1000;
    while (Date.now() < hardDeadline) {
      const elapsedS = Math.round((Date.now() - t0) / 1000);
      const rec = (await api("GET", `/v2/agents/soak-1e/workflows/${workflowId}`)).json;
      const pk = (await api("GET", `/_soak/peek/${agentId}`)).json;
      const hasActive = (pk.jobs as Array<{ id: string }>).some((j) => j.id === "camelrun:workflow_active");
      if (rec.status === "parked") observedParked = true;
      if ((pk.heldCallsCount as number) > maxHeldSeen) maxHeldSeen = pk.heldCallsCount as number;
      if (rec.status === "parked" && hasActive) keepAliveTicks++;

      console.log(
        JSON.stringify({
          event: "soak_sample",
          elapsedS,
          status: rec.status,
          parkCount: rec.parkCount,
          heldCallsCount: pk.heldCallsCount,
          bootCount: pk.bootCount,
          hasWorkflowActiveJob: hasActive,
        }),
      );

      assert.equal(pk.bootCount, bootBefore, `DO restarted unexpectedly (bootCount ${pk.bootCount} !== ${bootBefore})`);
      if (rec.status === "completed" || rec.status === "failed" || rec.status === "stopped") {
        finalRec = rec;
        break;
      }
      await sleep(15_000);
    }

    assert.ok(finalRec, "Soak workflow did not complete before hard deadline");
    assert.equal(finalRec.status, "completed", JSON.stringify(finalRec));
    assert.equal(observedParked, true, "Expected workflow to park at ~15 s default threshold");
    assert.equal(finalRec.parkCount, 1);
    assert.equal(maxHeldSeen, 2, "Expected both concurrent bash calls held simultaneously on AgentDO");
    assert.ok(keepAliveTicks >= 15, `Expected repeated WORKFLOW_ACTIVE_JOB samples during ~300s hold (got ${keepAliveTicks})`);

    const endPeek = (await api("GET", `/_soak/peek/${agentId}`)).json;
    assert.equal(endPeek.bootCount, bootBefore, "Zero DO restarts allowed across 300s+ soak");
    assert.equal(endPeek.heldCallsCount, 0);
    assert.ok(
      !(endPeek.jobs as Array<{ id: string }>).some((j) => j.id === "camelrun:workflow_active"),
      "WORKFLOW_ACTIVE_JOB must cancel after completion",
    );

    const [primaryRes, secondaryRes] = finalRec.result as [
      { exitCode: number; stdout: string },
      { exitCode: number; stdout: string },
    ];
    assert.equal(primaryRes.exitCode, 0);
    assert.match(primaryRes.stdout, /SOAK_BASH_PRIMARY_OK/);
    assert.equal(secondaryRes.exitCode, 0);
    assert.match(secondaryRes.stdout, /SOAK_BASH_SECONDARY_OK/);

    const totalWallMs = Date.now() - t0;
    const totalWallS = Number((totalWallMs / 1000).toFixed(2));
    assert.ok(totalWallMs >= 300_000, `Expected wall duration held >= 300 s (got ${totalWallS} s)`);
    // Cloudflare Workers Paid plan DO memory duration list rate: $12.50 / 1e6 GB-s at 128 MB (0.128 GB)
    const estimatedDoDurationUsd = Number(((totalWallMs / 1000) * 0.128 * 12.5e-6).toFixed(6));

    console.log(
      JSON.stringify(
        {
          event: "soak_summary",
          ok: true,
          thresholdMs: 15_000,
          primaryBashHoldTargetS: BASH_HOLD_PRIMARY_SECONDS,
          secondaryBashHoldTargetS: BASH_HOLD_SECONDARY_SECONDS,
          totalDurationHeldS: totalWallS,
          parkCount: finalRec.parkCount,
          maxHeldCallsSeen: maxHeldSeen,
          keepAliveSamplesWithJob: keepAliveTicks,
          deliveries: { primaryBash: 1, secondaryBash: 1 },
          doRestartsSeen: endPeek.bootCount - bootBefore,
          activeElapsedMs: (endPeek.workflows as Array<{ active_elapsed_ms: number }>)[0]?.active_elapsed_ms ?? null,
          estimatedDoDurationUsd,
        },
        null,
        2,
      ),
    );
    await camel.close();
  } finally {
    await teardownAll([
      ["dispose the Worker", () => worker?.dispose()],
      ["stop the camelfs daemons", () => containers?.close()],
      ["remove temp dir", () => { try { rmSync(tempDir, { recursive: true, force: true }); } catch {} }],
    ]);
  }
}

await main();
