import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { calculateAgentTimeCostUsd, calculateVmCostUsd } from "../worker/src/pi/models.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

/**
 * `sandbox.instanceType` on the native API (Cloudflare backend, local daemon): validated, stored apart from the
 * environment, reported as the effective size, applied when a VM boots (a VM at another size is replaced at the next
 * command), and each command's VM time billed at its size's Cloudflare cost (lib/vm-size.ts). The local daemon is one
 * machine: `CAMELFS_TEST_HOOKS=true` lets it bind and confirm a size (it does not resize), so everything but the
 * container's own CPU and memory runs as in production.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-sandbox-instance-type-admin";
const VAULT_SECRET = "test-sandbox-instance-type-vault-32b!";
const DAEMON_TOKEN = "test-instance-type-daemon-token-32-bytes";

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

async function waitForHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

interface VmRowView {
  vmId: string;
  state: string;
  sizeKey: string;
  billedMs: number;
}

describe("sandbox.instanceType: native API, VM boots and per-size VM billing", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-instance-type-"));
    chmodSync(tempDir, 0o711); // A root-run daemon starts tenant shells as UID 1000.
    const binPath = join(tempDir, "camelfs-cf-containerd");
    execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], { cwd: join(ROOT, "camelfsd"), stdio: "pipe" });
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (vmId, hash) => fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmId)}/${hash}`),
    });
    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    const testConfigPath = join(tempDir, "wrangler.instance-type-test.json");
    writeFileSync(testConfigPath, JSON.stringify({
      ...baseConfig,
      name: "camelrun-v2-sandbox-instance-type-test",
      compatibility_date: "2026-11-05",
      main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_URL: "",
        CAMELFS_CONTAINER_URL: containers.controlUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        CAMELFS_CONTAINER_INSTANCE: "standard-2",
        CAMELFS_VM_SIZES: "on",
        CAMELFS_TEST_HOOKS: "true",
        DEFAULT_MODEL: "mock/default",
      },
      r2_buckets: [...(baseConfig.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-instance-type-test" }],
      durable_objects: {
        bindings: [
          ...(baseConfig.durable_objects?.bindings ?? []).filter((b: { name?: string }) => b.name !== "CODEMODE_SANDBOX"),
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
        ],
      },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] }],
    }, null, 2));
    worker = await unstable_startWorker({
      config: testConfigPath,
      dev: { persist: join(tempDir, "wrangler-state"), server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    await waitForHealth(`${workerUrl}/healthz`);
  });

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
  ]));

  async function tenant(name: string) {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 50 });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${workerUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${apiKey}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    return { apiKey, call, camel: new CamelRun({ baseUrl: workerUrl, apiKey }) };
  }

  async function vms(lineage: string): Promise<VmRowView[]> {
    const res = await fetch(`${workerUrl}/v2/internal/camelfs/lineages/${encodeURIComponent(lineage)}/vms`, { headers: { "X-Admin-Key": ADMIN_SECRET } });
    assert.equal(res.status, 200);
    return ((await res.json()) as { vms: VmRowView[] }).vms;
  }

  it("validates, stores and reports sandbox.instanceType; sandbox replaces it as a whole", async () => {
    const { call } = await tenant("instance-type-native");
    const put = (body: unknown) => call("PUT", "/v2/agents/sized", { model: "mock/default", builtins: ["files", "bash"], ...(body as object) });
    const get = async () => (await call("GET", "/v2/agents/sized")).body.sandbox;

    // Unknown sizes are a 400 naming the field; nothing is created.
    for (const bad of ["standard-5", "small", "basic", 2]) {
      const res = await put({ sandbox: { instanceType: bad } });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.equal(res.body.error.code, "invalid_instance_type");
      assert.match(res.body.error.message, /sandbox\.instanceType/);
    }
    assert.equal((await call("GET", "/v2/agents/sized")).status, 404);

    // No sandbox: the default, reported.
    const created = await put({});
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.sandbox, { instanceType: "standard-2" });
    assert.deepEqual(await get(), { instanceType: "standard-2" });

    const sized = await put({ sandbox: { instanceType: "standard-3" } });
    assert.equal(sized.status, 200, JSON.stringify(sized.body));
    assert.deepEqual(sized.body.sandbox, { instanceType: "standard-3" });
    assert.deepEqual(await get(), { instanceType: "standard-3" });
    // An upsert that names no sandbox keeps it.
    assert.equal((await put({ instructions: "x" })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-3" });
    // A top-level instanceType is not the API: ignored, never applied.
    assert.equal((await put({ instanceType: "standard-4" })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-3" });
    // sandbox replaces both: no instanceType is the default again; null clears.
    assert.equal((await put({ sandbox: { instanceType: "standard-4" } })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-4" });
    assert.equal((await put({ sandbox: {} })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-2" });
    // standard-1, the cheaper option, is kept as asked.
    assert.equal((await put({ sandbox: { instanceType: "standard-1" } })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-1" });
    assert.equal((await put({ sandbox: null })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-2" });
    // Naming the default is the default.
    assert.equal((await put({ sandbox: { instanceType: "standard-2" } })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-2" });
  });

  it("boots the VM at its size, bills each command at that size's Cloudflare cost, and replaces the VM on a change", async () => {
    const { call, camel } = await tenant("instance-type-billing");
    const repo = await camel.repos.create({ name: "instance-type-repo" });
    const put = (instanceType: string | null) =>
      call("PUT", "/v2/agents/biller", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"], sandbox: instanceType ? { instanceType } : null });
    const run = async () => {
      const res = await call("POST", "/v2/agents/biller/runs", {
        prompt: `Go [CALL:bash ${JSON.stringify({ command: "sleep 0.3; echo done" })}]`,
        wait: true,
      });
      assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 500));
      assert.equal(res.body.status, "completed", JSON.stringify(res.body).slice(0, 500));
      return res.body.usage as { vmMs: number; vmUsd?: number; vmMsByInstanceType?: Record<string, number>; agentMs?: number; costUsd: number };
    };
    const expectCharge = (usage: Awaited<ReturnType<typeof run>>, size: string) => {
      assert.ok(usage.vmMs >= 300, `vmMs ${usage.vmMs}`);
      assert.deepEqual(usage.vmMsByInstanceType, { [size]: usage.vmMs });
      // One command: its VM time at its size's price, exactly (lib/vm-size.ts).
      assert.equal(usage.vmUsd, calculateVmCostUsd(usage.vmMs, size as "standard-1"));
      // mock/default costs nothing: the run is VM time plus agent time (each rounded as it accrues).
      assert.ok(Math.abs(usage.costUsd - (usage.vmUsd! + calculateAgentTimeCostUsd(usage.agentMs ?? 0))) < 2e-8, JSON.stringify(usage));
    };

    // The default first: the VM's row names standard-2 and VM time is billed at it.
    assert.ok((await put(null)).status < 300);
    expectCharge(await run(), "standard-2");
    assert.equal((await vms(repo.lineage)).find((v) => v.state === "running")?.sizeKey, "standard-2");

    assert.ok((await put("standard-3")).status < 300);
    const first = await run();
    expectCharge(first, "standard-3");
    const sizedVm = (await vms(repo.lineage)).find((v) => v.state === "running");
    assert.equal(sizedVm?.sizeKey, "standard-3", JSON.stringify(await vms(repo.lineage)));

    // The same size reuses the running VM.
    expectCharge(await run(), "standard-3");
    assert.equal((await vms(repo.lineage)).filter((v) => v.state === "running").length, 1);
    assert.equal((await vms(repo.lineage)).find((v) => v.state === "running")?.vmId, sizedVm!.vmId);

    // A change applies at the next command: the standard-3 VM is synced and replaced by one at the default size,
    // whose row names the size it runs at (standard-2), and which is billed at it.
    assert.ok((await put(null)).status < 300);
    const second = await run();
    expectCharge(second, "standard-2");
    const after = await vms(repo.lineage);
    const running = after.filter((v) => v.state === "running");
    assert.equal(running.length, 1, JSON.stringify(after));
    assert.notEqual(running[0]!.vmId, sizedVm!.vmId);
    assert.equal(running[0]!.sizeKey, "standard-2");
    assert.notEqual(after.find((v) => v.vmId === sizedVm!.vmId)?.state, "running");

    // The cheaper option: standard-1, billed at its own price.
    assert.ok((await put("standard-1")).status < 300);
    expectCharge(await run(), "standard-1");
    assert.equal((await vms(repo.lineage)).find((v) => v.state === "running")?.sizeKey, "standard-1");

    assert.equal(calculateVmCostUsd(1000, "standard-3"), 0.00006112);
    assert.equal(calculateVmCostUsd(1000, "standard-2"), 0.00003584);
    assert.equal(calculateVmCostUsd(1000, "standard-1"), 0.00002056);
    await camel.close();
  });
});
