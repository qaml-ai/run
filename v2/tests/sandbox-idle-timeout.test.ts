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
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

/**
 * `sandbox.idleTimeoutSeconds` on the native API (Cloudflare backend, local daemon): validated against the bounds for
 * the agent's size (lib/vm-idle.ts), stored apart from the environment, reported only when set, and applied to the
 * agent's VMs (`vms.active_idle_timeout_s`, which the reaper stops an idle VM at). The bounds and the lineage's choice
 * between the agent's window and the account's default are unit-tested in camelfs-active-idle.test.ts.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-sandbox-idle-timeout-admin";
const VAULT_SECRET = "test-sandbox-idle-timeout-vault-32b!!";
const DAEMON_TOKEN = "test-idle-timeout-daemon-token-32-bytes!";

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
  idleTimeoutS: number;
  activeIdleTimeoutS: number;
  lastActiveAt: number;
  leaseExpiresAt: number;
}

describe("sandbox.idleTimeoutSeconds: native API and the VM's idle window", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-idle-timeout-"));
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
    const testConfigPath = join(tempDir, "wrangler.idle-timeout-test.json");
    writeFileSync(testConfigPath, JSON.stringify({
      ...baseConfig,
      name: "camelrun-v2-sandbox-idle-timeout-test",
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
      r2_buckets: [...(baseConfig.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-idle-timeout-test" }],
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

  it("validates against the size's bounds, stores and reports sandbox.idleTimeoutSeconds; sandbox replaces it", async () => {
    const { call } = await tenant("idle-timeout-native");
    const put = (body: unknown) => call("PUT", "/v2/agents/idler", { model: "mock/default", builtins: ["files", "bash"], ...(body as object) });
    const get = async () => (await call("GET", "/v2/agents/idler")).body.sandbox;

    // Out of bounds, fractional or not a number: a 400 naming the field and the range; nothing is created.
    for (const bad of [59, 541, 3600, 0, -1, 120.5, "300", true]) {
      const res = await put({ sandbox: { idleTimeoutSeconds: bad } });
      assert.equal(res.status, 400, `${bad}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, "invalid_idle_timeout");
      assert.match(res.body.error.message, /sandbox\.idleTimeoutSeconds.*60 to 540 at standard-2/);
    }
    // A bigger size costs more per idle second, so its bound is lower: standard-4 idles at most 318 s.
    const big = await put({ sandbox: { instanceType: "standard-4", idleTimeoutSeconds: 319 } });
    assert.equal(big.status, 400, JSON.stringify(big.body));
    assert.match(big.body.error.message, /60 to 318 at standard-4/);
    assert.equal((await call("GET", "/v2/agents/idler")).status, 404);

    // No setting: nothing reported (the account's default applies).
    const created = await put({});
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.sandbox, { instanceType: "standard-2" });

    const set = await put({ sandbox: { idleTimeoutSeconds: 540 } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.deepEqual(set.body.sandbox, { instanceType: "standard-2", idleTimeoutSeconds: 540 });
    assert.deepEqual(await get(), { instanceType: "standard-2", idleTimeoutSeconds: 540 });
    // An upsert that names no sandbox keeps it.
    assert.equal((await put({ instructions: "x" })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-2", idleTimeoutSeconds: 540 });
    // Beside a size and an environment's variables.
    assert.equal((await put({ sandbox: { instanceType: "standard-4", idleTimeoutSeconds: 318 } })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-4", idleTimeoutSeconds: 318 });
    // sandbox replaces it as a whole: none named is the default again; null clears.
    assert.equal((await put({ sandbox: { instanceType: "standard-3" } })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-3" });
    assert.equal((await put({ sandbox: { idleTimeoutSeconds: 60 } })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-2", idleTimeoutSeconds: 60 });
    assert.equal((await put({ sandbox: null })).status, 200);
    assert.deepEqual(await get(), { instanceType: "standard-2" });
  });

  it("gives the agent's VM its idle window, raises a running VM's on reuse, and keeps the account default without one", async () => {
    const { call, camel } = await tenant("idle-timeout-vm");
    const agent = async (key: string, idle: number | null) => {
      const repo = await camel.repos.create({ name: `${key}-repo` });
      const res = await call("PUT", `/v2/agents/${key}`, {
        model: "mock/default",
        repoId: repo.repoId,
        builtins: ["files", "bash"],
        sandbox: idle ? { idleTimeoutSeconds: idle } : null,
      });
      assert.ok(res.status < 300, JSON.stringify(res.body));
      return repo;
    };
    const run = async (key: string) => {
      const res = await call("POST", `/v2/agents/${key}/runs`, { prompt: `Go [CALL:bash ${JSON.stringify({ command: "echo ok" })}]`, wait: true });
      assert.equal(res.body.status, "completed", JSON.stringify(res.body).slice(0, 500));
    };
    const runningVm = async (lineage: string) => {
      const running = (await vms(lineage)).filter((v) => v.state === "running");
      assert.equal(running.length, 1, JSON.stringify(running));
      return running[0]!;
    };

    // Test tenants are operator-made (no VM quota counts them): without a setting, the funded default (300 s).
    const plain = await agent("plain", null);
    await run("plain");
    let vm = await runningVm(plain.lineage);
    assert.equal(vm.activeIdleTimeoutS, 300);
    assert.equal(vm.idleTimeoutS, 300, "the reaper's timeout after a command is the active one");

    // The agent's own window replaces the account's default, longer or shorter.
    const long = await agent("long", 540);
    await run("long");
    vm = await runningVm(long.lineage);
    assert.equal(vm.activeIdleTimeoutS, 540);
    assert.equal(vm.idleTimeoutS, 540);
    // The VM's lease outlives a command by its timeout, the grace and the idle window, so the reaper stops it at its
    // idle timeout and never earlier at its lease (a lease from the boot alone would end at boot + 600 s).
    const slow = await call("POST", "/v2/agents/long/runs", { prompt: `Go [CALL:bash ${JSON.stringify({ command: "echo ok", timeout: 600 })}]`, wait: true });
    assert.equal(slow.body.status, "completed", JSON.stringify(slow.body).slice(0, 500));
    vm = await runningVm(long.lineage);
    assert.ok(vm.leaseExpiresAt >= vm.lastActiveAt + (600 + 120 + 540) * 1000 - 5_000, `lease ${vm.leaseExpiresAt - vm.lastActiveAt} ms after the command`);
    const short = await agent("short", 90);
    await run("short");
    vm = await runningVm(short.lineage);
    assert.equal(vm.activeIdleTimeoutS, 90);
    assert.equal(vm.idleTimeoutS, 90);

    // A longer window applies to the running VM at its next command (reused, not replaced).
    const before = vm.vmId;
    assert.ok((await call("PUT", "/v2/agents/short", { sandbox: { idleTimeoutSeconds: 480 } })).status < 300);
    await run("short");
    vm = await runningVm(short.lineage);
    assert.equal(vm.vmId, before, "the idle window is not part of the VM's policy: the VM is reused");
    assert.equal(vm.activeIdleTimeoutS, 480);
    assert.equal(vm.idleTimeoutS, 480);
    await camel.close();
  });
});
