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
import {
  DELEGATE_MAX_PARALLEL_DEFAULT,
  DELEGATE_MAX_PARALLEL_MAX,
  DELEGATE_MAX_PARALLEL_MIN,
  normalizeDelegateConfig,
  resolveDelegateMaxParallel,
} from "../worker/src/lib/agent-policy.ts";
import { normalizeChildBranchRef, provisionChildWorkspace } from "../worker/src/lib/child-branch.ts";
import type { Env } from "../worker/src/types.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-swarm-fixes-admin";
const VAULT_SECRET = "test-swarm-fixes-vault-secret-32b!";
const DAEMON_TOKEN = "test-swarm-fixes-daemon-token-32b!";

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

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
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

/** Sweep-line peak concurrency over [startedAt, endedAt] intervals (end events precede start events at equal timestamps). */
function peakConcurrency(intervals: ReadonlyArray<{ startedAt: number; endedAt: number }>): number {
  const events: Array<{ t: number; delta: number }> = [];
  for (const iv of intervals) {
    events.push({ t: iv.startedAt, delta: 1 });
    events.push({ t: iv.endedAt, delta: -1 });
  }
  events.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.delta - b.delta));
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

describe("delegate.maxParallel validation (unit)", () => {
  it("validates bounds, null clear, and default resolution", () => {
    assert.equal(DELEGATE_MAX_PARALLEL_DEFAULT, 16);
    assert.equal(DELEGATE_MAX_PARALLEL_MIN, 1);
    assert.equal(DELEGATE_MAX_PARALLEL_MAX, 100);
    assert.equal(normalizeDelegateConfig(null), null);
    assert.equal(normalizeDelegateConfig({}), null);
    assert.equal(normalizeDelegateConfig({ maxParallel: null }), null);
    assert.deepEqual(normalizeDelegateConfig({ maxParallel: 1 }), { maxParallel: 1 });
    assert.deepEqual(normalizeDelegateConfig({ maxParallel: 16 }), { maxParallel: 16 });
    assert.deepEqual(normalizeDelegateConfig({ maxParallel: 100 }), { maxParallel: 100 });
    assert.deepEqual(normalizeDelegateConfig({ defaultBranch: "shared" }), { defaultBranch: "shared" });
    assert.deepEqual(normalizeDelegateConfig({ maxParallel: 8, defaultBranch: "new" }), {
      maxParallel: 8,
      defaultBranch: "new",
    });
    assert.equal(resolveDelegateMaxParallel(undefined), 16);
    assert.equal(resolveDelegateMaxParallel({}), 16);
    assert.equal(resolveDelegateMaxParallel({ delegate: { maxParallel: 7 } }), 7);

    for (const bad of [
      0,
      "16",
      [],
      { maxParallel: 0 },
      { maxParallel: -3 },
      { maxParallel: 101 },
      { maxParallel: 2.5 },
      { maxParallel: "4" },
      { defaultBranch: "other" },
      { maxParallel: 8, extra: true },
    ]) {
      assert.throws(() => normalizeDelegateConfig(bad), /invalid_request|must be|Unknown field/);
    }
  });

  it("namespaces explicit child branches under refs/heads/sub/ and preserves uniqueness on long keys", () => {
    assert.equal(normalizeChildBranchRef(undefined, "worker-1", "sub_a"), "refs/heads/sub/worker-1");
    assert.equal(normalizeChildBranchRef("new", "worker-2", "sub_b"), "refs/heads/sub/worker-2");
    assert.equal(normalizeChildBranchRef("feature/fix-1", "worker-3", "sub_c"), "refs/heads/sub/feature/fix-1");
    assert.equal(normalizeChildBranchRef("refs/heads/sub/custom", "worker-3", "sub_c"), "refs/heads/sub/custom");
    const longKey = `${"a".repeat(100)}__sub_1234`;
    const b1 = normalizeChildBranchRef(undefined, longKey, "sub_1111");
    const b2 = normalizeChildBranchRef(undefined, longKey, "sub_2222");
    assert.notEqual(b1, b2, "long keys keep handleId suffix so parallel children never collide");
    assert.ok(b1.endsWith("-sub_1111"));
    for (const bad of [
      "../escape",
      "refs/heads/main",
      "refs/heads/other",
      "refs/tags/v1",
      "refs",
      "a//b",
      "a/./b",
      ".hidden",
      "has space",
    ]) {
      assert.throws(() => normalizeChildBranchRef(bad, "w", "sub_x"), /Invalid child branch/);
    }
  });

  it("provisionChildWorkspace: requires exact parent ref, honors read-only workspace, preserves existing fork, and respects defaultBranch:'shared'", async () => {
    const calls: string[] = [];
    const lineageStub = {
      async listRefs(prefix?: string) {
        calls.push(`listRefs:${prefix ?? ""}`);
        if (prefix === "refs/heads/main") {
          // Only a prefix sibling exists — exact refs/heads/main is missing (Finding 4).
          return { refs: [{ name: "refs/heads/main-other", commit: "c_wrong", tree: "t", updatedAt: 1 }] };
        }
        return { refs: [] };
      },
      async setRef(req: Record<string, unknown>) {
        calls.push(`setRef:${String(req.ref)}:${String(req.holder ?? "")}`);
        return { ref: String(req.ref), commit: String(req.commit), tree: "t" };
      },
      async forkLineage() {
        calls.push("forkLineage");
        return { lineage: "lin_fork_new", ref: "refs/heads/main", commit: "c1", tree: "t1" };
      },
    };
    const env = {
      CAMELFS_BACKEND: "cloudflare",
      CAMELFS_LINEAGE_DO: { idFromName: (n: string) => n, get: () => lineageStub },
    } as unknown as Env;
    const tenantStub = {
      async getRepo() {
        throw new Error("unexpected getRepo");
      },
      async createRepo() {
        calls.push("createRepo");
        return { repoId: "repo_new_fork", lineage: "lin_fork_new", defaultRef: "refs/heads/main", commit: "c1" };
      },
    } as unknown as Parameters<typeof provisionChildWorkspace>[0]["tenantStub"];

    // Finding 4: must NOT fall back to refs/heads/main-other when exact refs/heads/main is absent.
    await assert.rejects(
      provisionChildWorkspace({
        env,
        tenantId: "tnt_1",
        tenantStub,
        parent: { agentId: "agt_p", repoId: "repo_p", lineage: "lin_p", branch: "refs/heads/main" },
        childKey: "c1",
        handleId: "sub_1",
      }),
      /Parent branch 'refs\/heads\/main' not found/,
    );

    // Finding 2: read-only parent skips ref creation on default delegation and reuses parent.branch.
    calls.length = 0;
    const roRes = await provisionChildWorkspace({
      env,
      tenantId: "tnt_1",
      tenantStub,
      parent: {
        agentId: "agt_p",
        repoId: "repo_p",
        lineage: "lin_p",
        branch: "refs/heads/main",
        workspace: { readOnly: true },
      },
      childKey: "c_ro",
      handleId: "sub_ro",
    });
    assert.deepEqual(roRes, { repoId: "repo_p", lineage: "lin_p", branch: "refs/heads/main" });
    assert.deepEqual(calls, [], "read-only parent must not touch lineage refs on default delegation");

    // Finding 1: defaultBranch:'shared' (CMA/OpenAI facades) reuses parent.branch without creating refs.
    const sharedRes = await provisionChildWorkspace({
      env,
      tenantId: "tnt_1",
      tenantStub,
      parent: {
        agentId: "agt_p",
        repoId: "repo_p",
        lineage: "lin_p",
        branch: "refs/heads/main",
        defaultBranch: "shared",
      },
      childKey: "c_facade",
      handleId: "sub_facade",
    });
    assert.deepEqual(sharedRes, { repoId: "repo_p", lineage: "lin_p", branch: "refs/heads/main" });
    assert.deepEqual(calls, []);

    // Finding 6: re-delegating with forkRepo:true to an existing child that already owns a forked repo does NOT re-fork.
    const resumeForkRes = await provisionChildWorkspace({
      env,
      tenantId: "tnt_1",
      tenantStub,
      parent: { agentId: "agt_p", repoId: "repo_p", lineage: "lin_p", branch: "refs/heads/main" },
      childKey: "c_fork",
      handleId: "sub_fork",
      existingChild: { repoId: "repo_existing_fork", branch: "refs/heads/main" },
      forkRepo: true,
    });
    assert.deepEqual(resumeForkRes, {
      repoId: "repo_existing_fork",
      lineage: undefined,
      branch: "refs/heads/main",
    });
    assert.deepEqual(calls, [], "must not call forkLineage/createRepo when existing child already has a forked repo");
  });
});

describe("swarm primitive fixes E2E (workflow delegate/wait_agent, child branches, maxParallel)", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-swarm-fixes-"));
    chmodSync(tempDir, 0o711);

    const binPath = join(tempDir, "camelfs-cf-containerd");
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

    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(
      readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );
    const testConfigPath = join(tempDir, "wrangler.swarm-fixes.json");
    writeFileSync(
      testConfigPath,
      JSON.stringify(
        {
          ...baseConfig,
          name: "camelrun-v2-swarm-fixes-test",
          main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
          vars: {
            ADMIN_SECRET,
            VAULT_SECRET,
            CAMELFS_BACKEND: "cloudflare",
            CAMELFS_URL: "",
            CAMELFS_CONTAINER_URL: containers.controlUrl,
            CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
            DEFAULT_MODEL: "mock/default",
            ALLOW_MOCK_MODELS: "1",
          },
          r2_buckets: [
            ...(baseConfig.r2_buckets ?? []),
            { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-swarm-fixes" },
          ],
          durable_objects: {
            bindings: [
              ...(baseConfig.durable_objects?.bindings ?? []).map(
                (b: { name?: string }) =>
                  b.name === "CODEMODE_SANDBOX" ? { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" } : b,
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
            { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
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

  after(() =>
    teardownAll([
      ["dispose the Worker", () => worker?.dispose()],
      ["stop the camelfs daemons", () => containers?.close()],
      ["remove the temp dir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
    ]),
  );

  async function createTenant(name: string) {
    const { apiKey } = await CamelRun.createTenant({
      baseUrl: workerUrl,
      adminKey: ADMIN_SECRET,
      name,
      initialCreditsUsd: 50,
    });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    return { apiKey, camel };
  }

  it("1. workflow fan-out of 24 parallel wf.tool('delegate') calls completes with all results and replays from cache", { timeout: 120_000 }, async () => {
    const { camel } = await createTenant("wf-delegate-fanout");
    try {
      const parent = await camel.agents.upsert("wf-del-parent", {
        model: "mock/default",
        builtins: ["delegate", "workflows"],
        delegate: { maxParallel: 24 },
      });

      const code = `
        const items = Array.from({ length: 24 }, (_, i) => i);
        const results = await wf.parallel(
          items.map((i) => async (_idx, branchWf) => {
            const res = await branchWf.tool("delegate", {
              prompt: "[DELAY:80] fanout-item-" + i,
              key: "fanout-child-" + i,
            });
            return { i, status: res.status, text: res.text, childKey: res.childKey };
          })
        );
        return results;
      `;

      const first = await parent.runWorkflow<Array<{ i: number; status: string; text: string; childKey: string }>>(
        code,
        { idempotencyKey: "wf-del-fanout-24" },
      );
      assert.equal(first.status, "completed", JSON.stringify(first.error));
      assert.equal(first.output?.length, 24);
      for (let i = 0; i < 24; i++) {
        assert.equal(first.output![i]!.i, i);
        assert.equal(first.output![i]!.status, "completed");
        assert.match(first.output![i]!.text, new RegExp(`fanout-item-${i}\\b`));
        assert.equal(first.output![i]!.childKey, `fanout-child-${i}`);
      }
      assert.ok((first.stepsExecuted ?? 0) >= 24, `expected >= 24 stepsExecuted, got ${first.stepsExecuted}`);
      assert.equal(first.cachedSteps, 0);

      // Replaying under the same idempotencyKey serves all 24 delegate steps from step_cache.
      const replay = await parent.runWorkflow<typeof first.output>(code, { idempotencyKey: "wf-del-fanout-24" });
      assert.equal(replay.status, "completed", JSON.stringify(replay.error));
      assert.deepEqual(replay.output, first.output);
      assert.equal(replay.stepsExecuted, 0);
      assert.ok((replay.cachedSteps ?? 0) >= 24, `expected >= 24 cachedSteps on replay, got ${replay.cachedSteps}`);
    } finally {
      await camel.close();
    }
  });

  it("2. interactive and approval-gated tools remain refused in workflows with tool_requires_input", { timeout: 60_000 }, async () => {
    const { camel, apiKey } = await createTenant("wf-interactive-refused");
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    try {
      const putRes = await fetch(`${workerUrl}/v2/agents/wf-interactive-parent`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          model: "mock/default",
          builtins: ["workflows", "human", "delegate"],
          tools: [
            {
              name: "needs_approval",
              description: "gated",
              parameters: { type: "object", properties: {} },
              requiresApproval: true,
              url: "https://example.invalid/hook",
            },
            {
              name: "client_only",
              description: "client executed",
              parameters: { type: "object", properties: {} },
              client: true,
            },
          ],
        }),
      });
      assert.equal(putRes.status, 201, await putRes.text());

      const runWf = async (code: string) => {
        const res = await fetch(`${workerUrl}/v2/agents/wf-interactive-parent/workflows`, {
          method: "POST",
          headers,
          body: JSON.stringify({ code }),
        });
        return { status: res.status, body: (await res.json()) as { status: string; error?: { code: string; message: string } } };
      };

      const ask = await runWf(`return await wf.tool("ask_human", { question: "Approve?" });`);
      assert.equal(ask.status, 422);
      assert.equal(ask.body.status, "failed");
      assert.match(ask.body.error?.message ?? "", /requires interactive input/i);

      const approval = await runWf(`return await wf.tool("needs_approval", {});`);
      assert.equal(approval.status, 422);
      assert.match(approval.body.error?.message ?? "", /requires interactive approval/i);

      const client = await runWf(`return await wf.tool("client_only", {});`);
      assert.equal(client.status, 422);
      assert.match(client.body.error?.message ?? "", /executed by the client/i);
    } finally {
      await camel.close();
    }
  });

  it("3. spawn_agent + wait_agent works in a workflow AND via run_workflow inside an active run (no $y error)", { timeout: 120_000 }, async () => {
    const { camel } = await createTenant("wf-spawn-wait");
    try {
      const parent = await camel.agents.upsert("wf-spawn-parent", {
        model: "mock/default",
        builtins: ["delegate", "workflows"],
      });

      // Direct workflow endpoint: spawn 3 async children, then await all 3 via wait_agent.
      const wfCode = `
        const handles = await wf.parallel([
          (_, b) => b.tool("spawn_agent", { prompt: "[DELAY:120] alpha-work", key: "sp-alpha" }),
          (_, b) => b.tool("spawn_agent", { prompt: "[DELAY:120] beta-work", key: "sp-beta" }),
          (_, b) => b.tool("spawn_agent", { prompt: "[DELAY:120] gamma-work", key: "sp-gamma" }),
        ]);
        const results = await wf.parallel(
          handles.map((h) => (_, b) => b.tool("wait_agent", { childId: h.id, runId: h.runId }))
        );
        return results.map((r) => ({ id: r.id, status: r.status, text: r.text }));
      `;
      const wfRes = await parent.runWorkflow<Array<{ id: string; status: string; text: string }>>(wfCode, {
        idempotencyKey: "wf-spawn-wait-1",
      });
      assert.equal(wfRes.status, "completed", JSON.stringify(wfRes.error));
      assert.equal(wfRes.output?.length, 3);
      assert.match(wfRes.output![0]!.text, /alpha-work/);
      assert.match(wfRes.output![1]!.text, /beta-work/);
      assert.match(wfRes.output![2]!.text, /gamma-work/);

      // Inside an active model run via `run_workflow` tool: both spawn_agent+wait_agent and delegate work.
      const innerCode = `
        const h = await wf.tool("spawn_agent", { prompt: "[DELAY:80] nested-spawned", key: "sp-nested" });
        const waited = await wf.tool("wait_agent", { childId: h.id, runId: h.runId });
        const del = await wf.tool("delegate", { prompt: "[DELAY:80] nested-delegated", key: "del-nested" });
        return { waited: waited.text, delegated: del.text };
      `;
      const callArgs = JSON.stringify({ code: innerCode, idempotencyKey: "nested-wf-1" })
        .replaceAll("[", "\\u005b")
        .replaceAll("]", "\\u005d");
      const run = await parent.run(`Run workflow [CALL:run_workflow(${callArgs})]`);
      assert.equal(run.status, "completed", JSON.stringify(run.error));
      assert.match(run.text, /nested-spawned/);
      assert.match(run.text, /nested-delegated/);
    } finally {
      await camel.close();
    }
  });

  it("4. 10 parallel delegate children running bash on a parent repo all succeed with zero ref_leased, plus forkRepo and branch:'shared'", { timeout: 180_000 }, async () => {
    const { camel } = await createTenant("wf-parallel-bash-branches");
    try {
      const repo = await camel.repos.create({ name: "shared-workspace" });
      await camel.repos.write(repo.repoId, {
        message: "seed workspace",
        puts: [{ path: "seed.txt", content: "from-parent-seed\n" }],
      });

      const parent = await camel.agents.upsert("bash-parent", {
        model: "mock/default",
        repoId: repo.repoId,
        builtins: ["files", "bash", "delegate", "workflows"],
        delegate: { maxParallel: 10 },
      });

      // Boot the parent's own VM on refs/heads/main so refs/heads/main holds a live ref lease!
      const parentBash = await parent.run(`Prepare [CALL:bash {"command":"echo parent-live > live.txt && cat live.txt"}]`);
      assert.equal(parentBash.status, "completed", JSON.stringify(parentBash.error));
      assert.match(parentBash.text, /parent-live/);

      // Fan out 10 parallel delegate children that each run bash (reading parent files + writing their own file).
      const fanoutCode = `
        const indices = Array.from({ length: 10 }, (_, i) => i);
        return await wf.parallel(
          indices.map((i) => async (_idx, b) => {
            const cmd = "cat seed.txt && cat live.txt && echo child-out-" + i + " > child-" + i + ".txt && cat child-" + i + ".txt";
            const bashDirective = "[CALL:bash " + JSON.stringify({ command: cmd }) + "]";
            const res = await b.tool("delegate", {
              prompt: "Run bash " + bashDirective,
              key: "bash-child-" + i,
            });
            return { i, status: res.status, branch: res.branch, repoId: res.repoId, text: res.text };
          })
        );
      `;
      type BashChildResult = { i: number; status: string; branch: string; repoId?: string; text: string };
      const wfRes = await parent.runWorkflow<BashChildResult[]>(fanoutCode, { idempotencyKey: "bash-fanout-10" });
      assert.equal(wfRes.status, "completed", JSON.stringify(wfRes.error));
      const items: BashChildResult[] = wfRes.output ?? [];
      assert.equal(items.length, 10);

      const branches = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const item = items[i]!;
        assert.equal(item.status, "completed", `child ${i} failed: ${JSON.stringify(item)}`);
        assert.doesNotMatch(item.text, /ref_leased/i, `child ${i} hit ref_leased: ${item.text}`);
        assert.match(item.text, /from-parent-seed/);
        assert.match(item.text, /parent-live/);
        assert.match(item.text, new RegExp(`child-out-${i}`));
        assert.match(item.branch, /^refs\/heads\/sub\//);
        assert.equal(item.repoId, repo.repoId, "child shares parent repo on its own branch (no full fork DO)");
        branches.add(item.branch);

        // Parent (or caller) reads the child's file directly from the parent repo at the child's branch.
        const file = await camel.repos.read(repo.repoId, { path: `child-${i}.txt`, at: item.branch });
        assert.equal(file.content?.trim(), `child-out-${i}`);
      }
      assert.equal(branches.size, 10, "each child received a distinct branch");

      // Parent's own main branch stays untouched by children's branch writes.
      await assert.rejects(camel.repos.read(repo.repoId, { path: "child-0.txt", at: "refs/heads/main" }));

      // forkRepo: true still creates an isolated forked repo with a different repoId.
      const forkWf = await parent.runWorkflow<{ status: string; branch: string; repoId: string; text: string }>(`
        const cmd = "cat seed.txt && echo forked-val > fork.txt && cat fork.txt";
        return await wf.tool("delegate", {
          prompt: "Forked " + "[CALL:bash " + JSON.stringify({ command: cmd }) + "]",
          key: "bash-forked-child",
          forkRepo: true,
        });
      `);
      assert.equal(forkWf.status, "completed", JSON.stringify(forkWf.error));
      assert.notEqual(forkWf.output?.repoId, repo.repoId);
      assert.match(forkWf.output?.text ?? "", /from-parent-seed/);
      assert.match(forkWf.output?.text ?? "", /forked-val/);

      // Explicit opt-out branch: "shared" puts the child on the parent's branch (hits ref_leased while parent VM is live).
      const sharedWf = await parent.runWorkflow<{ status: string; branch: string; repoId: string; text: string }>(`
        return await wf.tool("delegate", {
          prompt: "Shared " + "[CALL:bash " + JSON.stringify({ command: "echo shared-try" }) + "]",
          key: "bash-shared-child",
          branch: "shared",
        });
      `);
      assert.equal(sharedWf.status, "completed", JSON.stringify(sharedWf.error));
      assert.equal(sharedWf.output?.branch, "refs/heads/main");
      assert.equal(sharedWf.output?.repoId, repo.repoId);
      assert.match(sharedWf.output?.text ?? "", /ref_leased|leased by/i);

      // Finding 2: explicit branch outside refs/heads/sub/ is rejected (cannot hijack another agent's branch).
      await assert.rejects(
        parent.runWorkflow(`
          return await wf.tool("delegate", {
            prompt: "hijack",
            key: "hijack-child",
            branch: "refs/heads/other-agent",
          });
        `),
        /Invalid child branch.*refs\/heads\/sub\//i,
      );

      // Finding 1: bash-only parent (no `files` builtin) receives branchNote pointing to changed files / files builtin / API,
      // and delegate with `files` builtin receives branchNote pointing to `at: <branch>` / `repo_diff`.
      const filesNoteWf = await parent.runWorkflow<{ branch: string; branchNote?: string }>(`
        return await wf.tool("delegate", { prompt: "quick check", key: "note-files-child" });
      `);
      assert.equal(filesNoteWf.status, "completed", JSON.stringify(filesNoteWf.error));
      assert.match(filesNoteWf.output?.branchNote ?? "", /at:.*refs\/heads\/sub\/note-files-child/);
      assert.match(filesNoteWf.output?.branchNote ?? "", /repo_diff/);

      const bashOnlyParent = await camel.agents.upsert("bash-only-parent", {
        model: "mock/default",
        repoId: repo.repoId,
        builtins: ["bash", "delegate", "workflows"],
      });
      const bashOnlyWf = await bashOnlyParent.runWorkflow<{ branch: string; branchNote?: string }>(`
        const cmd = "echo bo > bo.txt";
        return await wf.tool("delegate", {
          prompt: "Write " + "[CALL:bash " + JSON.stringify({ command: cmd }) + "]",
          key: "note-bashonly-child",
        });
      `);
      assert.equal(bashOnlyWf.status, "completed", JSON.stringify(bashOnlyWf.error));
      assert.match(bashOnlyWf.output?.branchNote ?? "", /Enable the 'files' builtin/i);
      assert.match(bashOnlyWf.output?.branchNote ?? "", /\/v2\/repos\//);

      // Finding 1: delegate.defaultBranch: "shared" keeps children on the parent's branch by default (as CMA/OpenAI facades do).
      const sharedDefaultParent = await camel.agents.upsert("shared-default-parent", {
        model: "mock/default",
        repoId: repo.repoId,
        builtins: ["files", "delegate", "workflows"],
        delegate: { defaultBranch: "shared" },
      });
      const sharedDefWf = await sharedDefaultParent.runWorkflow<{ branch: string; branchNote?: string }>(`
        return await wf.tool("delegate", { prompt: "stay on main", key: "shared-default-child" });
      `);
      assert.equal(sharedDefWf.status, "completed", JSON.stringify(sharedDefWf.error));
      assert.equal(sharedDefWf.output?.branch, "refs/heads/main");
      assert.equal(sharedDefWf.output?.branchNote, undefined);
    } finally {
      await camel.close();
    }
  });

  it("5. delegate.maxParallel is honored across workflow and direct parallel calls (measured peak concurrency) and validated on API/definitions", { timeout: 120_000 }, async () => {
    const { camel, apiKey } = await createTenant("wf-max-parallel");
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    try {
      // API validation: 0 and 101 rejected with 400 invalid_request.
      for (const badMax of [0, 101]) {
        const badRes = await fetch(`${workerUrl}/v2/agents/bad-maxp`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ model: "mock/default", builtins: ["delegate"], delegate: { maxParallel: badMax } }),
        });
        assert.equal(badRes.status, 400, `expected 400 for maxParallel=${badMax}`);
      }

      // Definition inheritance of delegate.maxParallel.
      const defRes = await fetch(`${workerUrl}/v2/definitions/limited-coord`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ model: "mock/default", builtins: ["delegate", "workflows"], delegate: { maxParallel: 3 } }),
      });
      assert.equal(defRes.status, 200, await defRes.text());

      const inherited = await camel.agents.upsert("maxp-wf-parent", { definition: "limited-coord" });
      const fetched = await camel.agents.get("maxp-wf-parent");
      assert.deepEqual(fetched.summary.delegate, { maxParallel: 3 });

      // Part A: 9 parallel wf.tool("delegate") calls with maxParallel: 3 and [DELAY:350].
      const wfCode = `
        const items = Array.from({ length: 9 }, (_, i) => i);
        return await wf.parallel(
          items.map((i) => (_, b) =>
            b.tool("delegate", { prompt: "[DELAY:350] maxp-wf-" + i, key: "maxp-wf-c-" + i })
          )
        );
      `;
      const wfStart = Date.now();
      const wfRes = await inherited.runWorkflow<Array<{ childAgentId: string; runId: string; status: string }>>(wfCode);
      const wfElapsed = Date.now() - wfStart;
      assert.equal(wfRes.status, "completed", JSON.stringify(wfRes.error));
      assert.equal(wfRes.output?.length, 9);

      const wfIntervals: Array<{ startedAt: number; endedAt: number }> = [];
      for (const item of wfRes.output!) {
        const r = await fetch(`${workerUrl}/v2/agents/${item.childAgentId}/runs/${item.runId}`, { headers });
        assert.equal(r.status, 200);
        const rec = (await r.json()) as { startedAt: number; endedAt: number };
        assert.equal(typeof rec.startedAt, "number");
        assert.equal(typeof rec.endedAt, "number");
        wfIntervals.push({ startedAt: rec.startedAt, endedAt: rec.endedAt });
      }
      const wfPeak = peakConcurrency(wfIntervals);
      assert.ok(wfPeak <= 3, `expected workflow delegate peak concurrency <= 3, got ${wfPeak} (elapsed ${wfElapsed}ms)`);
      assert.ok(wfPeak >= 2, `expected parallel execution >= 2, got ${wfPeak}`);
      assert.ok(wfElapsed >= 900, `expected 3 waves of >=350ms (~1050ms), got ${wfElapsed}ms`);

      // Part B: 6 direct parallel model delegate calls ([PARALLEL_CALL:delegate(...)]) with maxParallel: 2 (pi durable park path).
      const directParent = await camel.agents.upsert("maxp-direct-parent", {
        model: "mock/default",
        builtins: ["delegate"],
        delegate: { maxParallel: 2 },
      });
      const directives = Array.from({ length: 6 }, (_, i) => {
        const argJson = JSON.stringify({ prompt: `[DELAY:350] maxp-dir-${i}`, key: `maxp-dir-c-${i}` })
          .replaceAll("[", "\\u005b")
          .replaceAll("]", "\\u005d");
        return `[PARALLEL_CALL:delegate(${argJson})]`;
      }).join(" ");

      const dirStart = Date.now();
      const dirRun = await directParent.run(`Fan out ${directives}`);
      const dirElapsed = Date.now() - dirStart;
      assert.equal(dirRun.status, "completed", JSON.stringify(dirRun.error));

      const dirIntervals: Array<{ startedAt: number; endedAt: number }> = [];
      for (let i = 0; i < 6; i++) {
        const runsRes = await fetch(`${workerUrl}/v2/agents/maxp-dir-c-${i}/runs`, { headers });
        assert.equal(runsRes.status, 200);
        const list = (await runsRes.json()) as { runs: Array<{ status: string; startedAt: number; endedAt: number }> };
        assert.equal(list.runs.length, 1);
        assert.equal(list.runs[0]!.status, "completed");
        dirIntervals.push({ startedAt: list.runs[0]!.startedAt, endedAt: list.runs[0]!.endedAt });
      }
      const dirPeak = peakConcurrency(dirIntervals);
      assert.ok(dirPeak <= 2, `expected direct delegate peak concurrency <= 2, got ${dirPeak} (elapsed ${dirElapsed}ms)`);
      assert.ok(dirPeak >= 2, `expected direct delegate peak concurrency >= 2, got ${dirPeak}`);
      assert.ok(dirElapsed >= 900, `expected 3 waves of >=350ms (~1050ms), got ${dirElapsed}ms`);
    } finally {
      await camel.close();
    }
  });
});
