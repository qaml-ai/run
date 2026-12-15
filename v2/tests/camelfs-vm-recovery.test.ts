import { buildLocalContainers, startContainerWorker } from "./helpers/container-worker.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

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
  billedMs: number;
}

describe("camelRun v2 camelFS VM recovery (reaper vs running command, lost container, two-phase commit)", () => {
  let tempDir: string;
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

    containers = await buildLocalContainers(tempDir, DAEMON_TOKEN, () => workerUrl);
    containerUrl = containers.controlUrl;

    worker = await startContainerWorker(tempDir, {
      config: "wrangler.cf-vm-test.json",
      name: "camelrun-v2-cf-camelfs-vm-test",
      bucket: "camelrun-camelfs-v2-vm-test",
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_URL: "",
        CAMELFS_CONTAINER_URL: containerUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
        CAMELFS_VM_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
        // Test tenants are operator-made (no VM quota counts them): their VMs would otherwise idle 300 s after a command.
        CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: String(IDLE_TIMEOUT_S),
        DEFAULT_MODEL: "mock/default",
      },
    });
    workerUrl = (await worker.url).origin;
    await waitForHealth(`${workerUrl}/healthz`);
  });

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch (err) {
          console.warn("camelfs-vm-recovery: temp dir not fully removed:", err instanceof Error ? err.message : err);
        }
      }],
  ]));


  async function testPost<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${workerUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as T & { error?: { code?: string; message?: string } };
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(json.error ?? json).slice(0, 400)}`);
    return json;
  }


  describe("independent lineage recovery cases", { concurrency: 4 }, () => {
  it("suggests a venv only for failed bash commands with pip's PEP 668 diagnostic on stderr", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-pip-tenant", initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "pip-repo" });
    const agent = await camel.agents.upsert("cf-pip", {
      model: "mock/default", repoId: repo.repoId, builtins: ["bash"],
    });
    const run = (command: string) => agent.run(`Run [CALL:bash ${JSON.stringify({ command })}]`);
    const diagnostic = "echo 'error: externally-managed-environment'";
    const failed = await run(`echo started; ${diagnostic} >&2; echo details >&2; exit 7`);
    assert.match(failed.text, /started[\s\S]*error: externally-managed-environment[\s\S]*details/);
    assert.match(failed.text, /Command exited with code 7/);
    assert.match(failed.text, /details[\s\S]*python3 -m venv \.venv && \.venv\/bin\/python -m pip install/);

    for (const command of [`${diagnostic} >&2`, `${diagnostic}; exit 1`, "echo 'ERROR: No matching distribution' >&2; exit 1"]) {
      assert.doesNotMatch((await run(command)).text, /python3 -m venv/);
    }
  });

  it("explains a malformed heredoc on timeout and leaves ordinary timeouts alone", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-heredoc-tenant", initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "heredoc-repo" });
    const agent = await camel.agents.upsert("cf-heredoc", {
      model: "mock/default", repoId: repo.repoId, builtins: ["bash"],
    });
    const run = (command: string) => agent.run(`Run [CALL:bash ${JSON.stringify({ command, timeout: 1 })}]`);
    const broken = await run("cat <<'PY'\nbody\nPY > /dev/null");
    assert.match(broken.text, /Command timed out after 1 seconds/);
    assert.match(broken.text, /heredoc opened with <<'PY'/);
    assert.match(broken.text, /PY > \/dev\/null/);
    assert.match(broken.text, /must be alone on its line/);

    const slow = await run("cat <<'PY'\nPY data\nPY\nsleep 30");
    assert.match(slow.text, /Command timed out after 1 seconds/);
    assert.doesNotMatch(slow.text, /heredoc|stdin/);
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

  it("starts the agent's services with every VM: they outlive a command's timeout, stop with the reaped VM and start again on the next boot", async () => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-vm-services-tenant", initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "services-repo" });
    const port = await getFreePort();
    const deadPort = await getFreePort();
    const agent = await camel.agents.upsert("cf-services", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
      sandbox: {
        services: [
          // State outside /workspace: a service's files in the workspace would be committed after every command.
          { name: "web", command: `mkdir -p /tmp/web-${port} && cd /tmp/web-${port} && echo served > index.html && exec python3 -m http.server ${port} --bind 127.0.0.1`, ready: { port } },
          { name: "broken", command: "echo oops; exit 1", ready: { port: deadPort, timeoutS: 2 } },
        ],
      },
    });
    const got = await camel.agents.get("cf-services");
    assert.equal(got.summary.sandbox?.services?.length, 2);
    assert.equal(got.summary.sandboxStatus, undefined, "services alone build no environment");

    const probe = `curl -s http://127.0.0.1:${port}/index.html; python3 -c 'import json,os; print(*[s["name"]+"="+s["state"] for s in json.load(open(os.environ["CAMELRUN_SERVICES_DIR"]+"/status.json"))["services"]])'`;
    const r1 = await agent.run(`Query [CALL:bash ${JSON.stringify({ command: probe })}]`);
    assert.equal(r1.status, "completed");
    assert.match(r1.text, /served/);
    assert.match(r1.text, /web=ready/);
    // The broken one never wedges a command: it waited at most its 2 s ready timeout, then ran, and says why.
    assert.match(r1.text, /service \\?"broken\\?" is not ready/);
    assert.match(r1.text, /broken\.log/);

    // A command that times out kills its own processes, never a service.
    const r2 = await agent.run(`Slow [CALL:bash {"command":"sleep 30","timeout":1}]`);
    assert.equal(r2.status, "completed");
    const r3 = await agent.run(`Again [CALL:bash ${JSON.stringify({ command: `curl -s http://127.0.0.1:${port}/index.html` })}]`);
    assert.match(r3.text, /served/);
    const first = (await adminVms(repo.lineage)).filter((v) => v.state === "running");
    assert.equal(first.length, 1);

    // Idle: the reaper stops the VM, services and all (they never count as activity).
    const deadline = Date.now() + (IDLE_TIMEOUT_S + 10) * 1000;
    while ((await adminVms(repo.lineage)).some((v) => v.state === "running")) {
      assert.ok(Date.now() < deadline, "the idle VM with services was not reaped");
      await sleep(250);
    }
    await assert.rejects(fetch(`http://127.0.0.1:${port}/index.html`), "the service stopped with its VM");

    // The next command boots a new VM, which starts the services again.
    const r4 = await agent.run(`After idle [CALL:bash ${JSON.stringify({ command: `curl -s http://127.0.0.1:${port}/index.html` })}]`);
    assert.match(r4.text, /served/);
    const running = (await adminVms(repo.lineage)).filter((v) => v.state === "running");
    assert.equal(running.length, 1);
    assert.notEqual(running[0]!.vmId, first[0]!.vmId);

    // Without services the next command runs on a VM without them (the one with services is replaced).
    await camel.agents.upsert("cf-services", { sandbox: null });
    const r5 = await agent.run(`Plain [CALL:bash ${JSON.stringify({ command: `curl -s -m 2 http://127.0.0.1:${port}/index.html; echo rc=$?; echo dir=[$CAMELRUN_SERVICES_DIR]` })}]`);
    assert.match(r5.text, /rc=7/);
    assert.match(r5.text, /dir=\[\]/);
    await camel.close();
  });

  it("prewarms a bash agent's VM at upsert and run start, while its prewarms get used, and never without bash", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-vm-prewarm-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const waitForVms = async (lineage: string, n: number) => {
      const deadline = Date.now() + 10_000;
      let vms: VmRowView[] = [];
      while (Date.now() < deadline) {
        vms = await adminVms(lineage);
        if (vms.length >= n) return vms;
        await sleep(50);
      }
      assert.fail(`expected ${n} VMs on ${lineage}: ${JSON.stringify(vms)}`);
    };

    // The upsert boots the VM; the first bash command runs on it without a boot of its own.
    const repo = await camel.repos.create({ name: "prewarm-repo" });
    const coder = await camel.agents.upsert("cf-prewarm", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    const t1 = Date.now();
    const r1 = await coder.run(`Now [CALL:bash {"command":"echo warm-shell"}]`);
    console.log(`prewarm: first bash turn took ${Date.now() - t1} ms (vmBootMs ${r1.usage.vmBootMs ?? 0})`);
    assert.equal(r1.status, "completed");
    assert.match(r1.text, /warm-shell/);
    // vmBootMs counts any wait for the prewarm too; locally the boot is far shorter than this bound.
    assert.ok((r1.usage.vmBootMs ?? 0) < 2_000, `the command waited ${r1.usage.vmBootMs} ms for a VM`);
    assert.equal(r1.usage.vmMs > 0, true, "the command is billed VM time; the prewarm is not");
    const vms = await adminVms(repo.lineage);
    assert.equal(vms.length, 1, `one VM booted: ${JSON.stringify(vms)}`);
    assert.equal(vms[0]!.idleTimeoutS, IDLE_TIMEOUT_S, "the command raised the prewarmed VM to the active idle timeout");

    // In default "auto" mode, upsert does not speculatively boot a VM; the first two non-bash runs prewarm and
    // then a third unused prewarm is skipped until the agent runs a command.
    const idleRepo = await camel.repos.create({ name: "prewarm-idle-repo" });
    const idle = await camel.agents.upsert("cf-prewarm-idle", { model: "mock/default", repoId: idleRepo.repoId, builtins: ["files", "bash"] });
    await sleep(600);
    assert.deepEqual(await adminVms(idleRepo.lineage), [], "default auto mode does not boot a VM on upsert alone");
    assert.equal((await idle.run("Just say hello")).status, "completed");
    await waitForVms(idleRepo.lineage, 1);
    await sleep((IDLE_TIMEOUT_S + 2) * 1000); // reaped
    assert.equal((await idle.run("Just say hello")).status, "completed");
    await waitForVms(idleRepo.lineage, 2);
    await sleep((IDLE_TIMEOUT_S + 2) * 1000);
    assert.equal((await idle.run("Just say hello")).status, "completed");
    await sleep(1_500);
    assert.equal((await adminVms(idleRepo.lineage)).length, 2, "a third unused prewarm was skipped");

    // No bash, no VM.
    const plainRepo = await camel.repos.create({ name: "prewarm-plain-repo" });
    const plain = await camel.agents.upsert("cf-prewarm-plain", { model: "mock/default", repoId: plainRepo.repoId, builtins: ["files"] });
    assert.equal((await plain.run("Just say hello")).status, "completed");
    await sleep(1_000);
    assert.deepEqual(await adminVms(plainRepo.lineage), []);

    await camel.close();
  });

  it("checkpoints a 7 MiB artifact with full output on both streams: one charge, a receipt that replays, and the bytes survive the reaper", async () => {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "cf-vm-artifact-tenant", initialCreditsUsd: 50 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: "artifact-repo" });
    const lineage = encodeURIComponent(repo.lineage);
    type Exec = {
      exitCode: number; stdout: string; stderr: string; truncated?: { stdout: boolean; stderr: boolean };
      commit: { changed: boolean; commit: string; filesChanged: string[]; error?: { code: string; message: string } };
    };
    const boot = () => testPost<{ vmId: string }>(`/_test/boot-vm/${lineage}`, { holder: "artifact-holder", ref: "refs/heads/main" });
    const { vmId } = await boot();
    const execId = "exec_large_artifact_1";
    // 7 MiB is 9.3 MiB as base64: over the 8 MiB the Worker reads of one daemon response, before any output.
    const command =
      "head -c 7340032 /dev/urandom > artifact.bin && sha256sum artifact.bin > artifact.sha && echo run >> dispatches.log && " +
      "yes stdout-line | head -c 1100000 && yes stderr-line | head -c 1100000 >&2";
    const first = await testPost<Exec>(`/_test/exec-vm/${lineage}/${encodeURIComponent(vmId)}`, { command, execId });
    assert.equal(first.exitCode, 0);
    assert.equal(first.commit.error, undefined, JSON.stringify(first.commit.error));
    assert.equal(first.commit.changed, true);
    assert.deepEqual([...first.commit.filesChanged].sort(), ["artifact.bin", "artifact.sha", "dispatches.log"]);
    assert.ok(first.truncated?.stdout && first.truncated?.stderr, "both streams were bounded");
    assert.ok(first.stdout.length > 1_000_000 && first.stderr.length > 1_000_000);
    const billed = (await adminVms(repo.lineage)).find((v) => v.vmId === vmId)!.billedMs;
    assert.ok(billed > 0, "the command's VM time was charged");
    const commitsAfterFirst = (await camel.repos.history(repo.repoId, { limit: 50 })).commits.length;

    // The same execId again: the receipt answers, with both streams, and nothing runs or is charged twice.
    const again = await testPost<Exec>(`/_test/exec-vm/${lineage}/${encodeURIComponent(vmId)}`, { command, execId });
    assert.equal(again.stdout, first.stdout);
    assert.equal(again.stderr, first.stderr);
    // `timing` is a diagnostic of the live answer only; the replayed receipt has the rest of the commit.
    const { timing: _timing, ...firstCommit } = first.commit as typeof first.commit & { timing?: unknown };
    assert.deepEqual(again.commit, firstCommit);
    assert.equal((await adminVms(repo.lineage)).find((v) => v.vmId === vmId)!.billedMs, billed);
    assert.equal((await camel.repos.history(repo.repoId, { limit: 50 })).commits.length, commitsAfterFirst);

    // What the idle reaper does, then a fresh VM from the committed head: the artifact is byte for byte there.
    const stopped = await testPost<{ state: string }>(`/_test/stop-vm/${lineage}/${encodeURIComponent(vmId)}`, {});
    assert.equal(stopped.state, "stopped");
    const next = await boot();
    assert.notEqual(next.vmId, vmId);
    const check = await testPost<Exec>(`/_test/exec-vm/${lineage}/${encodeURIComponent(next.vmId)}`, {
      command: "sha256sum -c artifact.sha && wc -l < dispatches.log",
    });
    assert.equal(check.exitCode, 0, check.stdout + check.stderr);
    assert.match(check.stdout, /artifact\.bin: OK/);
    assert.match(check.stdout, /^1$/m, "the command ran once");
    await camel.close();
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

  it("re-boots on the new lineage instead of failing with 404 when an agent switches repoId/lineage", async () => {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name: "cf-vm-lineage-switch-tenant",
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo1 = await camel.repos.create({ name: "lineage-one" });
    const repo2 = await camel.repos.create({ name: "lineage-two" });

    const agent = await camel.agents.upsert("cf-lineage-switch", {
      model: "mock/default",
      repoId: repo1.repoId,
      builtins: ["files", "bash"],
    });

    const r1 = await agent.run(`One [CALL:bash {"command":"echo repo1 > marker.txt && cat marker.txt"}]`);
    assert.equal(r1.status, "completed");
    assert.match(r1.text, /repo1/);
    const vms1 = await adminVms(repo1.lineage);
    assert.equal(vms1.filter((v) => v.state === "running").length, 1);

    // Point the same agent at repo2 (new lineage) while its vm_session previously cached repo1's VM.
    await camel.agents.upsert("cf-lineage-switch", {
      model: "mock/default",
      repoId: repo2.repoId,
      builtins: ["files", "bash"],
    });

    const r2 = await agent.run(
      `Two [CALL:bash {"command":"test ! -f marker.txt && echo repo2 > marker2.txt && cat marker2.txt"}]`,
    );
    assert.equal(r2.status, "completed");
    assert.doesNotMatch(r2.text, /not found|spawn_error/i);
    assert.match(r2.text, /repo2/);

    const vms2 = await adminVms(repo2.lineage);
    assert.equal(vms2.filter((v) => v.state === "running").length, 1);
    assert.equal((await camel.repos.read(repo2.repoId, { path: "marker2.txt" })).content, "repo2\n");

    await camel.close();
  });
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
});
