import { buildLocalContainers, startContainerWorker } from "./helpers/container-worker.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

/**
 * A just-used agent stays resident while its VM does (agent/maintenance.ts KEEP_RESIDENT_JOB): a settled pi run (the
 * normal path, which the unit tests do not reach) schedules the keep-resident alarm job for the VM's active idle window.
 * The rest of this header is camelfs-cold-boot's harness.
 *
 * Workspace cold boots on the Cloudflare camelFS backend (local daemon harness, one daemon per container key): every VM
 * boots its own container, named by its VM id, which serves that VM only and reads its own lineage's blobs only; a
 * running VM is reused only under the policy it booted under; an idle VM is stopped at its idle timeout and the next
 * command boots a new one from the committed files.
 */

const ADMIN_SECRET = "test-cf-cold-boot-admin";
const VAULT_SECRET = "test-cf-cold-boot-vault-32-bytes!!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a just-used agent stays resident", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  async function bashAgent(name: string, builtins = ["files", "bash"]) {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: `${name}-repo` });
    const agent = await camel.agents.upsert(name, { model: "mock/default", repoId: repo.repoId, builtins });
    return { apiKey, camel, repo, agent };
  }
  async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await sleep(100);
    }
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-cold-boot-"));
    chmodSync(tempDir, 0o711);
    containers = await buildLocalContainers(tempDir, DAEMON_TOKEN, () => workerUrl);
    worker = await startContainerWorker(tempDir, {
      config: "wrangler.keep-resident-test.json",
      name: "camelrun-v2-keep-resident-test",
      bucket: "camelrun-camelfs-v2-keep-test",
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_URL: "",
        CAMELFS_CONTAINER_URL: containers.controlUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        CAMELFS_VM_IDLE_TIMEOUT_S: "60",
        // Test tenants are operator-made (no VM quota counts them): their VMs would otherwise idle 300 s after a command.
        CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: "300",
        DEFAULT_MODEL: "mock/default",
      },
    });
    workerUrl = (await worker.url).origin;
    await waitFor("worker health", async () => (await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok);
  });

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => { try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* FUSE leftovers */ } }],
  ]));

  it("a settled pi run schedules camelrun:keep_resident for the VM's active idle window", { timeout: 60_000 }, async () => {
    const t = await bashAgent("keep-resident");
    const before = Date.now();
    assert.match((await t.agent.run(`[CALL:bash {"command":"echo resident"}]`)).text, /resident/);
    const agentId = ((await (await fetch(`${workerUrl}/v2/agents/keep-resident`, { headers: { authorization: `Bearer ${t.apiKey}` } })).json()) as { id: string }).id;
    const job = await waitFor("the keep-resident job", async () => {
      const jobs = (await (await fetch(`${workerUrl}/_test/agent-alarm-jobs/${agentId}`)).json()) as Array<{ id: string; fn: string; time: number; payload: string | null }>;
      return jobs.find((j) => j.id === "camelrun:keep_resident");
    }, 5_000);
    assert.equal(job.fn, "camelrun_keep_resident");
    const payload = JSON.parse(job.payload!) as { until: number; endedAt: number };
    assert.ok(payload.endedAt >= before, JSON.stringify(payload));
    assert.equal(payload.until - payload.endedAt, 300_000);
    assert.equal(job.time - payload.endedAt, 30_000);
    await t.camel.close();
  });
});
