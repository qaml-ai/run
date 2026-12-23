import { buildLocalContainers, startContainerWorker } from "./helpers/container-worker.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { vmSizeKey, type VmSize } from "../worker/src/lib/vm-size.ts";
import { calculateAgentTimeCostUsd, calculateVmCostUsd } from "../worker/src/pi/models.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { waitForWorkerHealth } from "./helpers/test-worker.ts";

/**
 * `sandbox.instanceType` on the native API (Cloudflare backend, local daemon): validated, stored apart from the
 * environment, reported as the effective size, applied when a VM boots (a VM at another size is replaced at the next
 * command), and each command's VM time billed at its size's Cloudflare cost (lib/vm-size.ts). The local daemon is one
 * machine: `CAMELFS_TEST_HOOKS=true` lets it bind and confirm a size (it does not resize), so everything but the
 * container's own CPU and memory runs as in production.
 */

const ADMIN_SECRET = "test-sandbox-instance-type-admin";
const VAULT_SECRET = "test-sandbox-instance-type-vault-32b!";
const DAEMON_TOKEN = "test-instance-type-daemon-token-32-bytes";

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
    containers = await buildLocalContainers(tempDir, DAEMON_TOKEN, () => workerUrl);
    worker = await startContainerWorker(tempDir, {
      config: "wrangler.instance-type-test.json",
      name: "camelrun-v2-sandbox-instance-type-test",
      bucket: "camelrun-camelfs-v2-instance-type-test",
      codemode: true,
      compatibility_date: "2026-11-05",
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
    });
    workerUrl = (await worker.url).origin;
    await waitForWorkerHealth(workerUrl);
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

    const max = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };
    for (const bad of [{ ...max, vcpu: 9 }, { ...max, memoryMib: 24577 }, { ...max, diskMb: 40001 }]) {
      const res = await put({ sandbox: { instanceType: bad } });
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, "invalid_instance_type");
    }
    assert.equal((await put({ sandbox: { instanceType: max, idleTimeoutSeconds: 160 } })).status, 400);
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

  it("round-trips custom sizes through v2 and v3 hosted MCP and REST without mutating existing sessions", async () => {
    const { apiKey, call } = await tenant("instance-type-mcp");
    const mcp = (version: string) => createMcpClient({
      send: init => fetch(`${workerUrl}/${version}/mcp`, { method: "POST", ...init }),
      defaultBearer: apiKey,
    }).call;
    const v2 = mcp("v2"), v3 = mcp("v3");
    const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 }, prewarm: "never" };
    const oversized = { instanceType: { ...sandbox.instanceType, diskMb: 40001 } };
    assert.deepEqual((await v2("create_agent", { key: "large", sandbox })).json.sandbox, sandbox);
    assert.equal((await v2("configure_agent", { agent: "large", sandbox: oversized })).isError, true);
    assert.deepEqual((await call("GET", "/v2/agents/large")).body.sandbox, sandbox);
    assert.equal((await v2("upsert_definition", { slug: "bad", sandbox: oversized })).isError, true);
    assert.equal((await call("GET", "/v2/definitions/bad")).status, 404);

    const agent = await v3("create_agent", { slug: "custom", sandbox });
    assert.deepEqual(agent.json.config?.sandbox, sandbox);
    const session = await v3("create_session", { agent: "custom", key: "snapshot" });
    assert.deepEqual(session.json.sandbox, sandbox);
    assert.equal((await v3("create_session", { key: "bad", sandbox: oversized })).isError, true);
    assert.equal((await call("GET", "/v3/sessions/bad")).status, 404);
    assert.equal((await call("PATCH", "/v3/agents/custom", { sandbox: oversized })).status, 400);
    assert.deepEqual((await call("GET", "/v3/agents/custom")).body.config.sandbox, sandbox);
    assert.equal((await v3("update_agent", { agent: "custom", sandbox: null })).isError, false);
    const path = "/v3/sessions/snapshot";
    assert.deepEqual((await call("GET", path)).body.sandbox, sandbox);
    assert.equal((await call("PATCH", path + "/config", { sandbox: oversized })).status, 400);
    assert.deepEqual((await call("GET", path)).body.sandbox, sandbox);
    const smaller = { instanceType: { vcpu: 0.25, memoryMib: 1024, diskMb: 4000 } };
    assert.deepEqual((await v3("update_session_config", { session: "snapshot", sandbox: smaller })).json.sandbox, smaller);
    assert.deepEqual((await call("PATCH", path + "/config", { instructions: "keep size" })).body.sandbox, smaller);
    const reset = await call("PATCH", path + "/config", { sandbox: null });
    assert.deepEqual(reset.body.sandbox, { instanceType: "standard-2" });
    assert.equal(reset.body.instructions, "keep size");
  });

  it("preserves a smaller custom size alongside the environment on a workflow model switch", async () => {
    const { call, camel } = await tenant("instance-type-workflow");
    const repo = await camel.repos.create({ name: "workflow-repo" });
    const instanceType = { vcpu: 0.0625, memoryMib: 256, diskMb: 2000 };
    const created = await call("PUT", "/v2/agents/host", {
      model: "mock/default", repoId: repo.repoId, builtins: ["workflows", "bash"],
      sandbox: { services: [{ name: "custom-size", command: "sleep 60" }], instanceType, prewarm: "never" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const step = await call("POST", "/v2/agents/host/workflows", {
      code: `return await wf.agent('[CALL:bash {"command":"cat $CAMELRUN_SERVICES_DIR/status.json"}]', { model: "mock/strong" });`,
      wait: true,
    });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    assert.match(step.body.result.text, /custom-size/);
    assert.deepEqual((await vms(repo.lineage)).map(vm => vm.sizeKey), [vmSizeKey(instanceType)]);
    await camel.close();
  });

  it("preserves an agent's custom size and environment when preparing eval workers", async () => {
    const { call } = await tenant("instance-type-evals");
    const instanceType = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };
    const services = [{ name: "custom-size", command: "sleep 60" }];
    const created = await call("PUT", "/v2/agents/tested", {
      model: "mock/echo", builtins: [], sandbox: { services, instanceType },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const set = await call("PUT", "/v2/evals/sets/sizes", {
      cases: [{ id: "one", input: { prompt: "hi" }, graders: [{ type: "exact", value: "hi" }] }],
    });
    assert.equal(set.status, 201, JSON.stringify(set.body));
    const run = await call("POST", "/v2/evals/runs", {
      evalSet: "sizes", budget: { maxSpendUsd: 1 },
      variants: [
        { name: "original", agent: "tested" },
        { name: "override", agent: "tested", overrides: { instanceType: "standard-1" } },
        { name: "reset", agent: "tested", overrides: { sandbox: null } },
      ],
    });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const sandbox = async (index: number) => (await call("GET", `/v2/swarms/${run.body.variants[index].swarmId}`)).body.target.config.sandbox;
    assert.deepEqual(await sandbox(0), { services, instanceType });
    assert.deepEqual(await sandbox(1), { services, instanceType: "standard-1" });
    assert.equal(await sandbox(2), null);
  });

  it("boots the VM at its size, bills each command at that size's Cloudflare cost, and replaces the VM on a change", async () => {
    const { call, camel } = await tenant("instance-type-billing");
    const repo = await camel.repos.create({ name: "instance-type-repo" });
    const put = (instanceType: VmSize | null) =>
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
    const expectCharge = (usage: Awaited<ReturnType<typeof run>>, size: VmSize) => {
      assert.ok(usage.vmMs >= 300, `vmMs ${usage.vmMs}`);
      assert.deepEqual(usage.vmMsByInstanceType, { [vmSizeKey(size)]: usage.vmMs });
      // One command: its VM time at its size's price, exactly (lib/vm-size.ts).
      assert.equal(usage.vmUsd, calculateVmCostUsd(usage.vmMs, size));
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

    const custom = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };
    assert.equal((await put(custom)).status, 200);
    assert.deepEqual((await call("GET", "/v2/agents/biller")).body.sandbox, { instanceType: custom });
    expectCharge(await run(), custom);
    const currentVm = async () => (await vms(repo.lineage)).find((v) => v.state === "running")!;
    const largest = await currentVm();
    assert.equal(largest.sizeKey, "custom:8:24576:40000");
    assert.equal((await put({ diskMb: 40000, vcpu: 8, memoryMib: 24576 })).status, 200);
    expectCharge(await run(), custom);
    assert.equal((await currentVm()).vmId, largest.vmId);
    // Verification has its own settlement path. Its VM time must keep the same key and price.
    const verified = await call("POST", "/v2/agents/biller/runs", {
      prompt: "Respond without tools", verify: { command: "sleep 0.3" }, wait: true,
    });
    assert.equal(verified.body.verification.status, "passed");
    expectCharge(verified.body.usage, custom);
    const changed = { ...custom, diskMb: 30000 };
    assert.equal((await put(changed)).status, 200);
    expectCharge(await run(), changed);
    assert.notEqual((await currentVm()).vmId, largest.vmId);
    assert.equal((await currentVm()).sizeKey, "custom:8:24576:30000");
    assert.equal((await put(null)).status, 200);
    expectCharge(await run(), "standard-2");

    assert.equal(calculateVmCostUsd(1000, "standard-3"), 0.00006112);
    assert.equal(calculateVmCostUsd(1000, "standard-2"), 0.00003584);
    assert.equal(calculateVmCostUsd(1000, "standard-1"), 0.00002056);
    await camel.close();
  });
});
