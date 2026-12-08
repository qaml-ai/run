import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
 * Workspace cold boots on the Cloudflare camelFS backend (local daemon harness, one daemon per container key): every VM
 * boots its own container, named by its VM id, which serves that VM only and reads its own lineage's blobs only; a
 * running VM is reused only under the policy it booted under; an idle VM is stopped at its idle timeout and the next
 * command boots a new one from the committed files.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-cf-cold-boot-admin";
const VAULT_SECRET = "test-cf-cold-boot-vault-32-bytes!!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";
const IDLE_TIMEOUT_S = 15;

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface VmRowView { vmId: string; state: string; createdAt: number }

const b64url = (s: string) => Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("camelRun v2 workspace cold boot", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  const admin = async <T>(path: string, method = "GET"): Promise<T> => {
    const res = await fetch(`${workerUrl}${path}`, { method, headers: { "X-Admin-Key": ADMIN_SECRET } });
    assert.equal(res.status, 200, `${path}: ${res.status}`);
    return (await res.json()) as T;
  };
  const vmsOf = async (lineage: string) =>
    (await admin<{ vms: VmRowView[] }>(`/v2/internal/camelfs/lineages/${encodeURIComponent(lineage)}/vms`)).vms;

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
  const postJson = async (path: string, body: unknown) => {
    const res = await fetch(`${workerUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } & Record<string, unknown> };
  };
  const LIMITED = { allowedHosts: ["example.com"] };
  // Every blob each VM's container asked the gateway for, in order.
  const blobFetches = new Map<string, string[]>();

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-cold-boot-"));
    chmodSync(tempDir, 0o711);
    const binPath = join(tempDir, "camelfs-cf-containerd");
    execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], { cwd: join(ROOT, "camelfsd"), stdio: "pipe" });
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (key, hash) => {
        const log = blobFetches.get(key) ?? [];
        log.push(hash);
        blobFetches.set(key, log);
        return fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(key)}/${hash}`);
      },
    });
    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    const testConfigPath = join(tempDir, "wrangler.cold-boot-test.json");
    writeFileSync(testConfigPath, JSON.stringify({
      ...baseConfig,
      name: "camelrun-v2-cold-boot-test",
      main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_URL: "",
        CAMELFS_CONTAINER_URL: containers.controlUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        CAMELFS_VM_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
        // Test tenants are operator-made (no VM quota counts them): their VMs would otherwise idle 300 s after a command.
        CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
        DEFAULT_MODEL: "mock/default",
      },
      r2_buckets: [...(baseConfig.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-cold-test" }],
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
    await waitFor("worker health", async () => (await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok);
  });

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => { try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* FUSE leftovers */ } }],
  ]));

  it("boots each VM on a container of its own: it serves that VM only and reads its own lineage's blobs only", async () => {
    const a = await bashAgent("cold-a");
    const t0 = Date.now();
    assert.match((await a.agent.run(`[CALL:bash {"command":"echo secret-of-a > a.txt && echo a-ok"}]`)).text, /a-ok/);
    console.log(`cold boot: first bash turn ${Date.now() - t0} ms`);
    const [vmA] = await vmsOf(a.repo.lineage);
    assert.match(vmA!.vmId, new RegExp(`^vm_${b64url(a.repo.lineage)}_[0-9a-f]{16}$`), "a VM id is its lineage and a random suffix");

    const b = await bashAgent("cold-b");
    const r = await b.agent.run(`[CALL:bash {"command":"ls; echo b-ok"}]`);
    assert.match(r.text, /b-ok/);
    assert.doesNotMatch(r.text, /a\.txt/, "a new container holds nothing of another tenant");
    const [vmB] = await vmsOf(b.repo.lineage);

    // A's container (named by A's VM id) refuses any other VM id, B's included.
    for (const other of [vmB!.vmId, `vm_${b64url(a.repo.lineage)}_0123456789abcdef`]) {
      const refused = await postJson(`/_test/container-init/${encodeURIComponent(vmA!.vmId)}`, { vmId: other });
      assert.notEqual(refused.status, 200, other);
    }

    // A's blob is served by A's container only.
    const aBlob = createHash("sha256").update("blob 12\0secret-of-a\n").digest("hex");
    assert.equal((await fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmB!.vmId)}/${aBlob}`)).status, 404);
    assert.equal((await fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmA!.vmId)}/${aBlob}`)).status, 200);

    // Stopping A's VM retires its container; A's next command boots a new VM on a new container.
    const stopped = await (await fetch(`${workerUrl}/_test/stop-vm/${encodeURIComponent(a.repo.lineage)}/${encodeURIComponent(vmA!.vmId)}`, { method: "POST" })).json() as { state: string };
    assert.equal(stopped.state, "stopped");
    assert.match((await a.agent.run(`[CALL:bash {"command":"cat a.txt"}]`)).text, /secret-of-a/);
    const running = (await vmsOf(a.repo.lineage)).filter((v) => v.state === "running");
    assert.equal(running.length, 1);
    assert.notEqual(running[0]!.vmId, vmA!.vmId);
  });

  it("prefetches the files the last boot on the ref read first, before the tree walk", { timeout: 90_000 }, async () => {
    const t = await bashAgent("cold-hint");
    const lineage = t.repo.lineage;
    // a/ comes first in the tree walk, z/ last.
    assert.match((await t.agent.run(
      `[CALL:bash {"command":"mkdir -p a z && for i in $(seq 10 39); do echo cold-$i > a/f$i.txt; done && echo hot-file > z/hot.txt && echo made"}]`,
    )).text, /made/);
    const stopRunning = async () => {
      for (const vm of (await vmsOf(lineage)).filter((v) => v.state === "running")) {
        const res = await fetch(`${workerUrl}/_test/stop-vm/${encodeURIComponent(lineage)}/${encodeURIComponent(vm.vmId)}`, { method: "POST" });
        assert.equal(res.status, 200);
        await res.body?.cancel();
      }
    };
    await stopRunning();
    // This boot reads z/hot.txt first: the ref's hint.
    assert.match((await t.agent.run(`[CALL:bash {"command":"cat z/hot.txt"}]`)).text, /hot-file/);
    await stopRunning();
    // The next boot reads nothing, so its prefetch alone asks for blobs: the hinted file comes first.
    assert.match((await t.agent.run(`[CALL:bash {"command":"echo booted"}]`)).text, /booted/);
    const running = (await vmsOf(lineage)).filter((v) => v.state === "running");
    assert.equal(running.length, 1);
    const hot = createHash("sha256").update("blob 9\0hot-file\n").digest("hex");
    const fetched = await waitFor("the new VM's prefetch", async () => {
      const log = blobFetches.get(running[0]!.vmId) ?? [];
      return log.length >= 31 ? log : null;
    });
    assert.equal(fetched[0], hot, "the hinted file is fetched first");
    assert.equal(fetched.filter((h) => h === hot).length, 1, "and only once");
  });

  it("boots a limited-network VM cold under its own policy (refused here: the local daemon cannot limit egress)", async () => {
    // No bash: its upsert prewarms no VM (held by the agent), so this test's boot is the only one on the ref.
    const t = await bashAgent("cold-limited", ["files"]);
    const booted = await postJson(`/_test/boot-vm/${encodeURIComponent(t.repo.lineage)}`, { holder: "limited-holder", ref: "refs/heads/main", network: LIMITED });
    assert.equal(booted.status, 501, JSON.stringify(booted.body));
    assert.equal(booted.body.error?.code, "network_policy_unsupported");
    assert.ok(!(await vmsOf(t.repo.lineage)).some((v) => v.state === "running"), "nothing runs open");
  });

  it("never reuses a running VM under a different network policy", { timeout: 60_000 }, async () => {
    const t = await bashAgent("cold-net");
    assert.match((await t.agent.run(`[CALL:bash {"command":"echo open-ok"}]`)).text, /open-ok/);
    const [vm] = await vmsOf(t.repo.lineage);

    // A command under a limited policy is refused on the unrestricted VM.
    const exec = await postJson(`/_test/exec-vm/${encodeURIComponent(t.repo.lineage)}/${encodeURIComponent(vm!.vmId)}`, {
      command: "echo should-not-run",
      networkKey: "limited:example.com",
    });
    assert.equal(exec.status, 410, JSON.stringify(exec.body));
    assert.match(exec.body.error?.message ?? "", /another network policy/);

    // A boot for the same holder under a limited policy stops the VM (its workspace committed) instead of reusing it,
    // then boots its own (refused here: the local daemon cannot limit egress).
    const booted = await postJson(`/_test/boot-vm/${encodeURIComponent(t.repo.lineage)}`, { holder: t.agent.id, ref: "refs/heads/main", network: LIMITED });
    assert.equal(booted.status, 501, JSON.stringify(booted.body));
    const after = await vmsOf(t.repo.lineage);
    assert.equal(after.find((v) => v.vmId === vm!.vmId)?.state, "stopped", "the unrestricted VM was stopped, not reused");
    assert.ok(!after.some((v) => v.state === "running"), "nothing runs under the wrong policy");
  });

  it("never swaps a running VM between read-only and writable", { timeout: 90_000 }, async () => {
    const t = await bashAgent("cold-readonly");
    const lineage = encodeURIComponent(t.repo.lineage);
    assert.match((await t.agent.run(`[CALL:bash {"command":"echo writable > w.txt && echo w-ok"}]`)).text, /w-ok/);
    const [writable] = await vmsOf(t.repo.lineage);

    // A command under a read-only policy is refused on the writable VM.
    const exec = await postJson(`/_test/exec-vm/${lineage}/${encodeURIComponent(writable!.vmId)}`, { command: "echo nope", networkKey: "", accessKey: "ro" });
    assert.equal(exec.status, 410, JSON.stringify(exec.body));
    assert.match(exec.body.error?.message ?? "", /another workspace policy/);

    // A read-only boot stops it and boots its own; the lineage confirms the policy it applied.
    const ro = await postJson(`/_test/boot-vm/${lineage}`, { holder: t.agent.id, ref: "refs/heads/main", access: { readOnly: true } });
    assert.equal(ro.status, 200, JSON.stringify(ro.body));
    assert.equal(ro.body.accessKey, "ro");
    assert.equal(ro.body.networkKey, "");
    const roVm = ro.body.vmId as string;
    assert.notEqual(roVm, writable!.vmId);
    assert.equal((await vmsOf(t.repo.lineage)).find((v) => v.vmId === writable!.vmId)?.state, "stopped");
    const write = await postJson(`/_test/exec-vm/${lineage}/${encodeURIComponent(roVm)}`, { command: "cat w.txt; touch x 2>&1; echo rc=$?", networkKey: "", accessKey: "ro" });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    assert.match(String(write.body.stdout), /writable/, "the committed workspace is there");
    assert.match(String(write.body.stdout), /Read-only file system/);
    assert.doesNotMatch(String(write.body.stdout), /rc=0/);

    // And the reverse: a writable boot stops the read-only VM rather than reusing it.
    const rw = await postJson(`/_test/boot-vm/${lineage}`, { holder: t.agent.id, ref: "refs/heads/main" });
    assert.equal(rw.status, 200, JSON.stringify(rw.body));
    assert.equal(rw.body.accessKey, "");
    assert.notEqual(rw.body.vmId, roVm);
    assert.equal((await vmsOf(t.repo.lineage)).find((v) => v.vmId === roVm)?.state, "stopped");
  });

  it("records each run's speed: boot source, VM boot, time to first tool and first token", { timeout: 120_000 }, async () => {
    type Speed = { vmBootMs?: number; firstToolMs?: number; firstTokenMs?: number; vmBootSource?: string };
    const t = await bashAgent("cold-speed");
    const first = await t.agent.run(`[CALL:bash {"command":"echo speed-ok"}]`);
    assert.match(first.text, /speed-ok/);
    const u1 = first.usage as typeof first.usage & Speed;
    // Its VM booted from the image, by the upsert's prewarm or by the command; the command counts only what it waited.
    assert.equal(u1.vmBootSource, "image", "a fresh agent's first command boots from the image");
    assert.ok((u1.vmBootMs ?? 0) >= 0, `vmBootMs ${u1.vmBootMs}`);
    assert.ok(typeof u1.firstTokenMs === "number" && u1.firstTokenMs >= 0, `firstTokenMs ${u1.firstTokenMs}`);
    assert.ok(typeof u1.firstToolMs === "number" && u1.firstToolMs >= u1.firstTokenMs!, `firstToolMs ${u1.firstToolMs} after firstTokenMs ${u1.firstTokenMs}`);

    const second = await t.agent.run(`[CALL:bash {"command":"echo again-ok"}]`);
    assert.match(second.text, /again-ok/);
    const u2 = second.usage as typeof second.usage & Speed;
    assert.equal(u2.vmBootSource, "warm", "the next run's command finds the VM running");
    assert.equal(u2.vmBootMs ?? 0, 0);

    const chat = await t.agent.run("Just say hello.");
    const u3 = chat.usage as typeof chat.usage & Speed;
    assert.equal(u3.vmBootSource, undefined, "a run with no command has no boot source");
    assert.equal(u3.firstToolMs, undefined);
    assert.ok(typeof u3.firstTokenMs === "number" && u3.firstTokenMs >= 0, `firstTokenMs ${u3.firstTokenMs}`);
  });

  it("stops an idle VM at its idle timeout, and the next command boots a new one from the committed files", { timeout: 120_000 }, async () => {
    const t = await bashAgent("cold-idle");
    assert.match((await t.agent.run(`[CALL:bash {"command":"export KEEP=same-shell && echo kept > k.txt && echo first-ok"}]`)).text, /first-ok/);
    const [vm] = await vmsOf(t.repo.lineage);

    // Stopped (not paused): the reaper commits and stops it after the idle timeout.
    await waitFor("the idle VM stopped", async () => (await vmsOf(t.repo.lineage)).find((v) => v.vmId === vm!.vmId)?.state === "stopped", (IDLE_TIMEOUT_S + 30) * 1000);

    const t2 = Date.now();
    const r2 = await t.agent.run(`[CALL:bash {"command":"cat k.txt; echo keep=$KEEP"}]`);
    console.log(`cold boot after idle stop: bash turn ${Date.now() - t2} ms`);
    assert.match(r2.text, /kept/, "the committed files are there");
    assert.match(r2.text, /keep=(\s|$)/, "a new shell, not the old one");
    assert.ok(r2.usage.vmMs < 10_000, `vmMs ${r2.usage.vmMs}`);
    const running = (await vmsOf(t.repo.lineage)).filter((v) => v.state === "running");
    assert.equal(running.length, 1);
    assert.notEqual(running[0]!.vmId, vm!.vmId);
  });
});
