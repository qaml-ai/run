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
import { startLocalCamelfsHarness } from "./helpers/local-camelfs.ts";

/**
 * Warm sandboxes on the Cloudflare camelFS backend (local daemon harness, one daemon per container key):
 *   - the warm container pool: a miss boots cold as before, the pool fills by alarm, a hit boots on a pooled
 *     container (its VM id names the slot); a pooled container serves one VM only and never returns to the pool;
 *     a tenant never gets a container another tenant used, and a container's blob gateway serves its own lineage only;
 *   - keep-warm: an idle VM is paused (not stopped) at its idle timeout and the next command, two minutes later,
 *     resumes the same shell, billed only for its commands.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-cf-warm-sandboxes-admin";
const VAULT_SECRET = "test-cf-warm-sandboxes-vault-32b!!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";
const IDLE_TIMEOUT_S = 3;
const KEEPWARM_S = 150;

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

interface VmRowView { vmId: string; state: string; pausedAt: number; createdAt: number }
interface PoolStats { target: number; ready: number; starting: number; hits: number; misses: number; hitRate: number | null }

/** The pool slot in a VM id (`vm_<lineage>_p<16 hex>`), or null for a cold-booted VM. */
const slotOf = (vmId: string) => /_p([0-9a-f]{16})$/.exec(vmId)?.[1] ?? null;
const b64url = (s: string) => Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("camelRun v2 warm sandboxes (warm container pool, keep-warm pause and resume)", () => {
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
  const poolStats = () => admin<PoolStats>("/v2/internal/camelfs/warm-pool");

  async function bashAgent(name: string) {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: `${name}-repo` });
    const agent = await camel.agents.upsert(name, { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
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
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-warm-sandboxes-"));
    chmodSync(tempDir, 0o711);
    const binPath = join(tempDir, "camelfs-cf-containerd");
    execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], { cwd: join(ROOT, "camelfsd"), stdio: "pipe" });
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (key, hash) => fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(key)}/${hash}`),
    });
    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    const testConfigPath = join(tempDir, "wrangler.warm-sandboxes-test.json");
    writeFileSync(testConfigPath, JSON.stringify({
      ...baseConfig,
      name: "camelrun-v2-warm-sandboxes-test",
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
        CAMELFS_VM_KEEPWARM_S: String(KEEPWARM_S),
        WARM_POOL_SIZE: "2",
        // Prewarm off: each first command boots its own VM straight from the pool, so a boot's time is the command's.
        CAMELFS_PREWARM: "off",
        DEFAULT_MODEL: "mock/default",
      },
      r2_buckets: [...(baseConfig.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-warm-test" }],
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

  after(async () => {
    await worker?.dispose().catch(() => {});
    await containers?.close();
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* FUSE leftovers */ }
  });

  let usedSlot = "";
  let tenantA: Awaited<ReturnType<typeof bashAgent>>;
  let tenantB: Awaited<ReturnType<typeof bashAgent>>;
  let vmB = "";

  it("boots cold on a pool miss, fills the pool by alarm, and boots on a pooled container on a hit", async () => {
    const before = await poolStats();
    assert.equal(before.target, 2);
    assert.equal(before.hits + before.misses, 0);

    tenantA = await bashAgent("warm-a");
    const t0 = Date.now();
    const r1 = await tenantA.agent.run(`[CALL:bash {"command":"echo secret-of-a > a.txt && echo miss-ok"}]`);
    const missMs = Date.now() - t0;
    assert.match(r1.text, /miss-ok/);
    const [vmA] = await vmsOf(tenantA.repo.lineage);
    assert.equal(slotOf(vmA!.vmId), null, "an empty pool boots cold, under the VM's own id");
    let stats = await poolStats();
    assert.equal(stats.misses, 1);
    assert.equal(stats.hits, 0);

    // The miss scheduled a refill: two containers started and healthy, bound to no VM.
    stats = await waitFor("a full pool", async () => { const s = await poolStats(); return s.ready === 2 ? s : null; });

    tenantB = await bashAgent("warm-b");
    const t1 = Date.now();
    const r2 = await tenantB.agent.run(`[CALL:bash {"command":"ls; echo hit-ok"}]`);
    const hitMs = Date.now() - t1;
    assert.match(r2.text, /hit-ok/);
    assert.doesNotMatch(r2.text, /a\.txt/, "a pooled container holds nothing of another tenant");
    const [vm] = await vmsOf(tenantB.repo.lineage);
    vmB = vm!.vmId;
    usedSlot = slotOf(vmB) ?? "";
    assert.ok(usedSlot, `a hit boots on a pool slot: ${vmB}`);
    stats = await poolStats();
    assert.equal(stats.hits, 1);
    assert.equal(stats.hitRate, 0.5);
    console.log(`warm pool: first bash turn ${missMs} ms on a miss (cold boot), ${hitMs} ms on a hit`);
  });

  it("uses a pooled container once: it refuses a second VM, its blobs are its own lineage's, and it never returns", async () => {
    const key = `pool-${usedSlot}`;
    // Another tenant's VM id on the same container is refused.
    const otherVm = `vm_${b64url(tenantA.repo.lineage)}_p${usedSlot}`;
    const refused = await fetch(`${workerUrl}/_test/container-init/${key}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ vmId: otherVm }),
    });
    assert.notEqual(refused.status, 200);
    assert.match(JSON.stringify(await refused.json()), /serves one VM only/);

    // B's container cannot read A's file blob; A's own container can. A container's gateway reads R2, and a boot
    // flushes its lineage's outbox there: stop A's VM and boot A again so a.txt's blob is in R2.
    const [vmA0] = await vmsOf(tenantA.repo.lineage);
    await fetch(`${workerUrl}/_test/stop-vm/${encodeURIComponent(tenantA.repo.lineage)}/${encodeURIComponent(vmA0!.vmId)}`, { method: "POST" });
    await waitFor("a ready slot", async () => (await poolStats()).ready > 0);
    assert.match((await tenantA.agent.run(`[CALL:bash {"command":"cat a.txt"}]`)).text, /secret-of-a/);
    const aBlob = createHash("sha256").update("blob 12\0secret-of-a\n").digest("hex");
    assert.equal((await fetch(`${workerUrl}/_test/container-blobs/${key}/${aBlob}`)).status, 404);
    const [vmA] = await vmsOf(tenantA.repo.lineage);
    assert.notEqual(vmA!.vmId, vmA0!.vmId);
    const slotA = slotOf(vmA!.vmId);
    assert.ok(slotA && slotA !== usedSlot, "A's new VM got a fresh slot, never B's");
    assert.equal((await fetch(`${workerUrl}/_test/container-blobs/pool-${slotA}/${aBlob}`)).status, 200);

    // Stopping B's VM retires its container; later boots never get that slot again.
    const stopped = await (await fetch(`${workerUrl}/_test/stop-vm/${encodeURIComponent(tenantB.repo.lineage)}/${encodeURIComponent(vmB)}`, { method: "POST" })).json() as { state: string };
    assert.equal(stopped.state, "stopped");
    const slots = new Set<string>([usedSlot, slotA]);
    for (const name of ["warm-c", "warm-d"]) {
      await waitFor("a ready slot", async () => (await poolStats()).ready > 0);
      const t = await bashAgent(name);
      const r = await t.agent.run(`[CALL:bash {"command":"ls; echo fresh-ok"}]`);
      assert.match(r.text, /fresh-ok/);
      assert.doesNotMatch(r.text, /a\.txt/);
      const [v] = await vmsOf(t.repo.lineage);
      const slot = slotOf(v!.vmId);
      assert.ok(slot, `${name} booted on the pool`);
      assert.ok(!slots.has(slot), `slot ${slot} was handed out twice`);
      slots.add(slot);
    }
  });

  it("with CAMELFS_PREWARM=off, creating a Managed Agents session boots nothing", async () => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "warm-cma", initialCreditsUsd: 50 });
    const cma = async (path: string, body: unknown) => {
      const res = await fetch(`${workerUrl}/anthropic/v1${path}`, {
        method: "POST", headers: { "x-api-key": apiKey, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, path);
      return (await res.json()) as { id: string };
    };
    const env = await cma("/environments", { name: "e", config: { type: "cloud" } });
    const agent = await cma("/agents", { name: "coder", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] });
    const session = await cma("/sessions", { agent: agent.id, environment_id: env.id });
    await sleep(1_000);
    const camelAgent = (await (await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, {
      headers: { authorization: `Bearer ${apiKey}` },
    })).json()) as { repoId?: string | null };
    assert.ok(!camelAgent.repoId, "no repo was provisioned, so no VM booted");
  });

  const LIMITED = { allowedHosts: ["example.com"] };
  const postJson = async (path: string, body: unknown) => {
    const res = await fetch(`${workerUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } & Record<string, unknown> };
  };

  it("never boots a limited-network VM on a pooled container: it boots cold, and a pool slot refuses it", async () => {
    await waitFor("a ready slot", async () => (await poolStats()).ready > 0);
    const t = await bashAgent("warm-limited");
    const before = await poolStats();
    // Straight to the lineage DO: the claim is decided there. The local daemon cannot limit egress, so the cold boot's
    // mount is refused (never booted open), but only after the lineage decided not to claim a slot.
    const booted = await postJson(`/_test/boot-vm/${encodeURIComponent(t.repo.lineage)}`, { holder: "limited-holder", ref: "refs/heads/main", network: LIMITED });
    assert.equal(booted.status, 501, JSON.stringify(booted.body));
    assert.equal(booted.body.error?.code, "network_policy_unsupported");
    const after = await poolStats();
    assert.equal(after.hits, before.hits, "a limited boot claims no slot");
    assert.equal(after.misses, before.misses, "a limited boot does not even ask the pool");
    assert.ok((await vmsOf(t.repo.lineage)).every((v) => slotOf(v.vmId) === null), "no VM on a pool slot");

    // A pooled container, whose container started with open egress, refuses a limited VM outright.
    const slot = "0123456789abcdef";
    const refused = await postJson(`/_test/container-init/pool-${slot}`, { vmId: `vm_${b64url(t.repo.lineage)}_p${slot}`, network: LIMITED });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error?.code, "pool_slot_network");
  });

  it("keep-warm never hands a paused VM to a different network policy", { timeout: 60_000 }, async () => {
    const t = await bashAgent("warm-keep-net");
    assert.match((await t.agent.run(`[CALL:bash {"command":"echo open-ok"}]`)).text, /open-ok/);
    const [vm] = await vmsOf(t.repo.lineage);
    const paused = await waitFor("a paused VM", async () => {
      const [v] = await vmsOf(t.repo.lineage);
      return v && v.pausedAt > 0 ? v : null;
    }, 30_000);
    assert.equal(paused.vmId, vm!.vmId);

    // A command under a limited policy is refused before the resume: the VM stays paused, untouched.
    const exec = await postJson(`/_test/exec-vm/${encodeURIComponent(t.repo.lineage)}/${encodeURIComponent(vm!.vmId)}`, {
      command: "echo should-not-run",
      networkKey: "limited:example.com",
    });
    assert.equal(exec.status, 410, JSON.stringify(exec.body));
    assert.match(exec.body.error?.message ?? "", /another network policy/);
    const [stillPaused] = await vmsOf(t.repo.lineage);
    assert.ok(stillPaused!.pausedAt > 0 && stillPaused!.state === "running", "not resumed for another policy");

    // A boot for the same holder under a limited policy stops the paused VM (its workspace committed) instead of
    // resuming it, then boots its own (refused here: the local daemon cannot limit egress).
    const booted = await postJson(`/_test/boot-vm/${encodeURIComponent(t.repo.lineage)}`, { holder: t.agent.id, ref: "refs/heads/main", network: LIMITED });
    assert.equal(booted.status, 501, JSON.stringify(booted.body));
    const after = await vmsOf(t.repo.lineage);
    assert.equal(after.find((v) => v.vmId === vm!.vmId)?.state, "stopped", "the paused unrestricted VM was stopped, not reused");
    assert.ok(!after.some((v) => v.state === "running"), "nothing runs under the wrong policy");
  });

  it("a read-only VM boots on the pool (the mount applies it) and keep-warm never swaps read-only and writable", { timeout: 90_000 }, async () => {
    const t = await bashAgent("warm-readonly");
    const lineage = encodeURIComponent(t.repo.lineage);
    assert.match((await t.agent.run(`[CALL:bash {"command":"echo writable > w.txt && echo w-ok"}]`)).text, /w-ok/);
    const [writable] = await vmsOf(t.repo.lineage);
    await waitFor("the writable VM paused", async () => ((await vmsOf(t.repo.lineage))[0]?.pausedAt ?? 0) > 0, 30_000);

    // A command under a read-only policy is refused before the resume: the writable VM stays paused, untouched.
    const exec = await postJson(`/_test/exec-vm/${lineage}/${encodeURIComponent(writable!.vmId)}`, { command: "echo nope", networkKey: "", accessKey: "ro" });
    assert.equal(exec.status, 410, JSON.stringify(exec.body));
    assert.match(exec.body.error?.message ?? "", /another workspace policy/);
    assert.ok(((await vmsOf(t.repo.lineage)).find((v) => v.vmId === writable!.vmId)?.pausedAt ?? 0) > 0);

    // A read-only boot stops it and boots its own: on a pooled container when one is ready (read-only is a mount
    // option, applied by the daemon there), and the lineage confirms the policy it applied.
    await waitFor("a ready slot", async () => (await poolStats()).ready > 0);
    const ro = await postJson(`/_test/boot-vm/${lineage}`, { holder: t.agent.id, ref: "refs/heads/main", idleTimeoutS: IDLE_TIMEOUT_S, access: { readOnly: true } });
    assert.equal(ro.status, 200, JSON.stringify(ro.body));
    assert.equal(ro.body.accessKey, "ro");
    assert.equal(ro.body.networkKey, "");
    const roVm = ro.body.vmId as string;
    assert.ok(slotOf(roVm), `read-only boots may use the pool: ${roVm}`);
    assert.equal((await vmsOf(t.repo.lineage)).find((v) => v.vmId === writable!.vmId)?.state, "stopped");
    const write = await postJson(`/_test/exec-vm/${lineage}/${encodeURIComponent(roVm)}`, { command: "cat w.txt; touch x 2>&1; echo rc=$?", networkKey: "", accessKey: "ro" });
    assert.equal(write.status, 200, JSON.stringify(write.body));
    assert.match(String(write.body.stdout), /writable/, "the committed workspace is there");
    assert.match(String(write.body.stdout), /Read-only file system/);
    assert.doesNotMatch(String(write.body.stdout), /rc=0/);

    // And the reverse: once the read-only VM is paused, a writable boot stops it rather than resuming it.
    await waitFor("the read-only VM paused", async () => ((await vmsOf(t.repo.lineage)).find((v) => v.vmId === roVm)?.pausedAt ?? 0) > 0, 30_000);
    const rw = await postJson(`/_test/boot-vm/${lineage}`, { holder: t.agent.id, ref: "refs/heads/main" });
    assert.equal(rw.status, 200, JSON.stringify(rw.body));
    assert.equal(rw.body.accessKey, "");
    assert.notEqual(rw.body.vmId, roVm);
    assert.equal((await vmsOf(t.repo.lineage)).find((v) => v.vmId === roVm)?.state, "stopped");
  });

  it("pauses an idle VM instead of stopping it, and resumes the same shell after a two-minute gap", { timeout: 240_000 }, async () => {
    const t = await bashAgent("warm-keep");
    const r1 = await t.agent.run(`[CALL:bash {"command":"export KEEP=same-shell && echo first-ok"}]`);
    assert.match(r1.text, /first-ok/);
    const [vm] = await vmsOf(t.repo.lineage);
    const firstAt = Date.now();

    // After the idle timeout the reaper pauses it (keep-warm) rather than stopping it.
    const paused = await waitFor("a paused VM", async () => {
      const [v] = await vmsOf(t.repo.lineage);
      return v && v.pausedAt > 0 ? v : null;
    }, 30_000);
    assert.equal(paused.vmId, vm!.vmId);
    assert.equal(paused.state, "running");

    await sleep(Math.max(0, 120_000 - (Date.now() - firstAt)));
    const [still] = await vmsOf(t.repo.lineage);
    assert.equal(still!.state, "running", "kept warm through the gap");

    const t2 = Date.now();
    const r2 = await t.agent.run(`[CALL:bash {"command":"echo keep=$KEEP"}]`);
    console.log(`keep-warm: command after a ${Math.round((t2 - firstAt) / 1000)} s gap took ${Date.now() - t2} ms`);
    assert.match(r2.text, /keep=same-shell/, "the same shell, not a fresh boot");
    // Billed for its command only: the paused time is not VM time.
    assert.ok(r2.usage.vmMs < 10_000, `vmMs ${r2.usage.vmMs}`);
    const vms = await vmsOf(t.repo.lineage);
    assert.deepEqual(vms.map((v) => v.vmId), [vm!.vmId], "no second VM");
    assert.equal(vms[0]!.pausedAt, 0, "resumed");
  });
});
