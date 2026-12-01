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
import { startLocalCamelfsHarness } from "./helpers/local-camelfs.ts";

/**
 * camelFS workspace VM recovery on the Cloudflare backend:
 *   - a command longer than the idle timeout is not killed by the lineage reaper;
 *   - an idle VM is reaped, its late (post-command) changes are committed by the final sync, and
 *     the next command gets a fresh shell;
 *   - a container restart (the daemon loses its in-memory sessions and answers 410 vm_lost)
 *     marks the VM lost; reads fall back to the committed tree and the next command boots fresh;
 *   - the Worker acks collected deltas only after committing (two-phase collect), and a change set
 *     larger than one chunk commits whole.
 *
 * Each simulated VM has its own daemon and fixed-identity HTTP proxy. Restart kills and respawns its daemon.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-cf-camelfs-vm-admin";
const VAULT_SECRET = "test-cf-camelfs-vm-vault-secret-32b!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";
const IDLE_TIMEOUT_S = 3;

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
      const res = await fetch(url, { headers: { "X-Camelfs-Daemon-Token": DAEMON_TOKEN } });
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface VmRowView {
  vmId: string;
  state: string;
  headCommit: string;
  createdAt: number;
  execInFlight: boolean;
  busyUntil: number;
  idleTimeoutS: number;
}

describe("camelRun v2 camelFS VM recovery (reaper vs running command, lost container, two-phase commit)", () => {
  let tempDir: string;
  let binPath: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let containerUrl: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  async function adminVms(lineage: string): Promise<VmRowView[]> {
    const res = await fetch(`${workerUrl}/v2/internal/camelfs/lineages/${encodeURIComponent(lineage)}/vms`, {
      headers: { "X-Admin-Key": ADMIN_SECRET },
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { vms: VmRowView[] }).vms;
  }

  async function daemonCollect(vmId: string): Promise<{ puts: unknown[]; deletes: string[]; deltaId?: string }> {
    const res = await fetch(`${containerUrl}/collect_delta`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Camelfs-Daemon-Token": DAEMON_TOKEN, "X-Camel-Vm-Id": vmId },
      body: JSON.stringify({ vmId, twoPhase: true }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { puts: unknown[]; deletes: string[]; deltaId?: string };
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-cf-vm-recovery-"));
    chmodSync(tempDir, 0o711); // A root-run daemon starts tenant shells as UID 1000.

    binPath = join(tempDir, "camelfs-cf-containerd");
    execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], {
      cwd: join(ROOT, "camelfsd"),
      stdio: "pipe",
    });
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (vmId, hash) => fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmId)}/${hash}`),
    });
    containerUrl = containers.controlUrl;

    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(
      readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );
    const testConfigPath = join(tempDir, "wrangler.cf-vm-test.json");
    writeFileSync(
      testConfigPath,
      JSON.stringify(
        {
          ...baseConfig,
          name: "camelrun-v2-cf-camelfs-vm-test",
          main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
          vars: {
            ADMIN_SECRET,
            VAULT_SECRET,
            CAMELFS_BACKEND: "cloudflare",
            ALLOW_MOCK_MODELS: "1",
            CAMELFS_URL: "",
            WARM_POOL_SIZE: "0", CAMELFS_CONTAINER_URL: containerUrl,
            CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
            CAMELFS_VM_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
            DEFAULT_MODEL: "mock/default",
          },
          r2_buckets: [
            ...(baseConfig.r2_buckets ?? []),
            { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-vm-test" },
          ],
          durable_objects: {
            bindings: [
              ...(baseConfig.durable_objects?.bindings ?? []).filter(
                (b: { name?: string }) => b.name !== "CODEMODE_SANDBOX",
              ),
              { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
              { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
            ],
          },
          migrations: [
            {
              tag: "v1",
              new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"],
            },
          ],
        },
        null,
        2,
      ),
    );

    worker = await unstable_startWorker({
      config: testConfigPath,
      dev: {
        persist: join(tempDir, "wrangler-state"),
        server: { hostname: "127.0.0.1", port: workerPort },
        logLevel: "none",
      },
    });
    await waitForHealth(`${workerUrl}/healthz`);
  });

  after(async () => {
    await worker?.dispose().catch(() => {});
    await containers?.close();
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch (err) {
      console.warn("camelfs-vm-recovery: temp dir not fully removed:", err instanceof Error ? err.message : err);
    }
  });

  it("keeps a running command alive past the idle timeout, reaps the idle VM with its late changes, and boots a fresh shell next", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-vm-reaper-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "reaper-repo" });
    const coder = await camel.agents.upsert("cf-reaper", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });

    // A command that outlives the idle timeout. Before the fix the lineage reaper fired at
    // last_active_at + idle and SIGKILLed the shell under it (exec_failed -> spawn_error).
    // It also leaves a background writer whose file lands AFTER the command's own commit.
    const longRun = coder.run(
      `Long [CALL:bash {"command":"mkdir -p src; cd src; export MARK=kept; (sleep 1; echo late > ../late.txt) >/dev/null 2>&1 & sleep ${IDLE_TIMEOUT_S + 2}; echo done-$MARK"}]`,
    );
    // While the command runs the row is busy in SQLite, not just in the isolate's memory, and its
    // busy_until covers the command's own deadline past the idle timeout: a reaper on a fresh
    // isolate after an eviction sees the same thing and leaves the shell alone.
    {
      const busyDeadline = Date.now() + 10_000;
      for (;;) {
        const rows = await adminVms(repo.lineage);
        const row = rows.find((v) => v.state === "running");
        if (row?.execInFlight) {
          assert.ok(
            row.busyUntil > Date.now() + row.idleTimeoutS * 1000,
            `busy_until ${row.busyUntil} does not outlast the idle timeout (now ${Date.now()})`,
          );
          break;
        }
        assert.ok(Date.now() < busyDeadline, `vm never reported a command in flight: ${JSON.stringify(rows)}`);
        await sleep(100);
      }
    }
    const long = await longRun;
    assert.equal(long.status, "completed");
    assert.match(long.text, /done-kept/);
    assert.doesNotMatch(long.text, /spawn_error|exec_failed|vm session not found/);

    let vms = await adminVms(repo.lineage);
    assert.equal(vms.length, 1);
    assert.equal(vms[0].state, "running");
    assert.equal(vms[0].execInFlight, false);
    assert.equal(vms[0].busyUntil, 0, "busy marker cleared when the command finished");
    const firstVmId = vms[0].vmId;

    // Idle now: the reaper stops the VM, and its final sync commits late.txt.
    const deadline = Date.now() + 20_000;
    for (;;) {
      vms = await adminVms(repo.lineage);
      if (vms.find((v) => v.vmId === firstVmId)?.state === "stopped") break;
      assert.ok(Date.now() < deadline, `vm ${firstVmId} not reaped: ${JSON.stringify(vms)}`);
      await sleep(250);
    }
    assert.equal((await camel.repos.read(repo.repoId, { path: "late.txt" })).content, "late\n");

    // The next command boots a fresh VM: new cwd, no exported MARK, committed files visible.
    const fresh = await coder.run(`Fresh [CALL:bash {"command":"pwd && echo MARK=[$MARK] && cat late.txt"}]`);
    assert.equal(fresh.status, "completed");
    assert.match(fresh.text, /\/workspace\n/);
    assert.match(fresh.text, /MARK=\[\]/);
    assert.match(fresh.text, /late/);
    vms = await adminVms(repo.lineage);
    assert.equal(vms.filter((v) => v.state === "running").length, 1);
    assert.notEqual(vms.find((v) => v.state === "running")?.vmId, firstVmId);

    await camel.close();
  });

  it("marks the VM lost after a container restart: reads fall back to the committed tree and bash boots fresh instead of staying dead", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-vm-lost-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "lost-repo" });
    const coder = await camel.agents.upsert("cf-lost", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });

    const r1 = await coder.run(
      `Before [CALL:bash {"command":"mkdir -p src && cd src && export MARK=before && echo x > before.txt && echo ok"}]`,
    );
    assert.equal(r1.status, "completed");
    assert.match(r1.text, /ok/);
    let vms = await adminVms(repo.lineage);
    const deadVmId = vms.find((v) => v.state === "running")?.vmId;
    assert.ok(deadVmId, `expected a running vm: ${JSON.stringify(vms)}`);

    // The container restarts: the new daemon has no sessions, so this vmId now answers 410 vm_lost.
    await containers.restartAll();

    // A repo read while the row still says "running" takes the live path, gets vm_lost, marks the
    // VM lost and serves the committed tree. Before the fix this threw 410.
    assert.equal((await camel.repos.read(repo.repoId, { path: "src/before.txt" })).content, "x\n");
    vms = await adminVms(repo.lineage);
    assert.equal(vms.find((v) => v.vmId === deadVmId)?.state, "lost");

    // bash: the agent still holds the dead vmId in its session; exec gets 410 vm_lost, the lineage
    // boots a fresh VM from the committed head, and the command runs there. Before the fix
    // bootOrReuseVm handed the dead vmId back forever and every bash call failed.
    const r2 = await coder.run(`After [CALL:bash {"command":"pwd && echo MARK=[$MARK] && cat src/before.txt"}]`);
    assert.equal(r2.status, "completed");
    assert.doesNotMatch(r2.text, /vm session not found|spawn_error/);
    assert.match(r2.text, /\/workspace\n/);
    assert.match(r2.text, /MARK=\[\]/);
    assert.match(r2.text, /x\n/);

    vms = await adminVms(repo.lineage);
    const running = vms.filter((v) => v.state === "running");
    assert.equal(running.length, 1);
    assert.notEqual(running[0].vmId, deadVmId);
    assert.equal(vms.filter((v) => v.state === "lost").length, 1);

    // And the new VM keeps working as a warm shell.
    const r3 = await coder.run(`Warm [CALL:bash {"command":"cd src && export Z=1 && echo z=$Z"}]`);
    assert.match(r3.text, /z=1/);

    await camel.close();
  });

  it("prewarms the workspace VM when a bash agent's run starts, boots it once, and never for an agent without bash", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-vm-prewarm-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "prewarm-repo" });
    const coder = await camel.agents.upsert("cf-prewarm", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    const plainRepo = await camel.repos.create({ name: "prewarm-plain-repo" });
    const plain = await camel.agents.upsert("cf-prewarm-plain", { model: "mock/default", repoId: plainRepo.repoId, builtins: ["files"] });

    // A turn that never calls bash still boots the VM, in parallel with the model call.
    const t0 = Date.now();
    const r1 = await coder.run("Just say hello");
    assert.equal(r1.status, "completed");
    assert.equal(r1.usage.vmMs, 0, "a prewarm is not billed as VM time");
    let vms: VmRowView[] = [];
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      vms = await adminVms(repo.lineage);
      if (vms.some((v) => v.state === "running")) break;
      await sleep(50);
    }
    const warm = vms.find((v) => v.state === "running");
    assert.ok(warm, `prewarm booted no VM: ${JSON.stringify(vms)}`);
    console.log(`prewarm: VM running ${Date.now() - t0} ms after the run started`);

    // The first bash command uses that VM: no second boot.
    const t1 = Date.now();
    const r2 = await coder.run(`Now [CALL:bash {"command":"echo warm-shell"}]`);
    console.log(`prewarm: first bash turn took ${Date.now() - t1} ms`);
    assert.equal(r2.status, "completed");
    assert.match(r2.text, /warm-shell/);
    vms = await adminVms(repo.lineage);
    assert.deepEqual(vms.map((v) => v.vmId), [warm.vmId], `one VM booted: ${JSON.stringify(vms)}`);

    // No bash, no VM.
    const r3 = await plain.run("Just say hello");
    assert.equal(r3.status, "completed");
    await sleep(1_000);
    assert.deepEqual(await adminVms(plainRepo.lineage), []);

    await camel.close();
  });

  it("boots a Managed Agents session's VM when the session is created, only for bash and a funded tenant", async () => {
    const cma = async (apiKey: string, path: string, body?: unknown) => {
      const res = await fetch(`${workerUrl}/anthropic/v1${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { "x-api-key": apiKey, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(res.status, 200, `${path}: ${res.status}`);
      return { json: (await res.json()) as Record<string, unknown>, headers: res.headers };
    };
    /** The session agent's repo is provisioned by the prewarm itself; null when nothing booted. */
    const sessionLineage = async (apiKey: string, sessionId: string): Promise<string | null> => {
      const agent = (await (await fetch(`${workerUrl}/v2/agents/cma_${sessionId}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })).json()) as { repoId?: string | null };
      if (!agent.repoId) return null;
      const repo = (await (await fetch(`${workerUrl}/v2/repos/${agent.repoId}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })).json()) as { lineage: string };
      return repo.lineage;
    };
    const bash = { type: "agent_toolset_20260401" };
    const readOnly = { type: "agent_toolset_20260401", default_config: { enabled: false }, configs: [{ name: "read", enabled: true }] };

    const funded = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-cma-prewarm", initialCreditsUsd: 50 });
    const env = (await cma(funded.apiKey, "/environments", { name: "e", config: { type: "cloud" } })).json;
    const coder = (await cma(funded.apiKey, "/agents", { name: "coder", model: "mock/echo", tools: [bash] })).json;
    const t0 = Date.now();
    const created = await cma(funded.apiKey, "/sessions", { agent: coder.id, environment_id: env.id });
    const session = created.json;
    assert.equal(session.status, "idle");
    assert.match(created.headers.get("server-timing") ?? "", /^authorize;dur=\d+, prepare;dur=\d+, init;dur=\d+$/);

    // No event was sent: the VM boots from the session's creation alone.
    let vms: VmRowView[] = [];
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const lineage = await sessionLineage(funded.apiKey, session.id as string);
      vms = lineage ? await adminVms(lineage) : [];
      if (vms.some((v) => v.state === "running")) break;
      await sleep(50);
    }
    const warm = vms.find((v) => v.state === "running");
    assert.ok(warm, `session prewarm booted no VM: ${JSON.stringify(vms)}`);
    console.log(`cma prewarm: VM running ${Date.now() - t0} ms after the session request`);
    assert.equal(vms.length, 1);

    // A session whose toolset has no bash boots nothing (and provisions no repo).
    const reader = (await cma(funded.apiKey, "/agents", { name: "reader", model: "mock/echo", tools: [readOnly] })).json;
    const plain = (await cma(funded.apiKey, "/sessions", { agent: reader.id, environment_id: env.id })).json;
    await sleep(1_000);
    assert.equal(await sessionLineage(funded.apiKey, plain.id as string), null);

    // A tenant with no balance and no BYOK key gets the session but no VM.
    const broke = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-cma-prewarm-broke", initialCreditsUsd: 0 });
    const brokeEnv = (await cma(broke.apiKey, "/environments", { name: "e", config: { type: "cloud" } })).json;
    const brokeAgent = (await cma(broke.apiKey, "/agents", { name: "coder", model: "mock/echo", tools: [bash] })).json;
    const brokeSession = (await cma(broke.apiKey, "/sessions", { agent: brokeAgent.id, environment_id: brokeEnv.id })).json;
    await sleep(1_000);
    assert.equal(await sessionLineage(broke.apiKey, brokeSession.id as string), null);
  });

  it("acks collected deltas only after committing, and commits a change set wider than one chunk", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-vm-two-phase-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "two-phase-repo" });
    const coder = await camel.agents.upsert("cf-two-phase", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });

    // 1,100 files in one command: more than the per-invocation R2 subrequest limit would allow as
    // one put per blob, and more than DELTA_CHUNK_MAX_PUTS, so the Worker streams several chunks.
    const r1 = await coder.run(
      `Many [CALL:bash {"command":"mkdir -p many && for i in $(seq 1 1100); do echo file-$i > many/f$i.txt; done && echo made"}]`,
    );
    assert.equal(r1.status, "completed");
    assert.match(r1.text, /made/);
    assert.doesNotMatch(r1.text, /NOT committed/);

    // The daemon's baseline was acked: a direct two-phase collect against the live session reports
    // nothing left to commit (an un-acked collect would re-report all 1,100 files).
    const vms = await adminVms(repo.lineage);
    const live = vms.find((v) => v.state === "running");
    assert.ok(live, `expected a running vm: ${JSON.stringify(vms)}`);
    const pending = await daemonCollect(live.vmId);
    assert.equal(pending.puts.length, 0, `baseline not acked: ${pending.puts.length} puts pending; run output: ${r1.text}`);
    assert.equal(pending.deletes.length, 0);
    assert.ok(pending.deltaId, "daemon speaks the two-phase protocol");

    const ls = await camel.repos.ls(repo.repoId, { path: "many", recursive: true });
    assert.equal(ls.entries.filter((e) => e.type === "file").length, 1100);
    assert.equal((await camel.repos.read(repo.repoId, { path: "many/f1100.txt" })).content, "file-1100\n");

    // A later command sees the committed state and its own small change commits on top.
    const r2 = await coder.run(`Count [CALL:bash {"command":"ls many | wc -l && rm many/f1.txt && echo removed"}]`);
    assert.match(r2.text, /1100/);
    assert.match(r2.text, /removed/);
    const ls2 = await camel.repos.ls(repo.repoId, { path: "many", recursive: true });
    assert.equal(ls2.entries.filter((e) => e.type === "file").length, 1099);

    await camel.close();
  });
});
