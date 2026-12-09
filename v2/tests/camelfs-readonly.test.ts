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

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-cf-camelfs-admin";
const VAULT_SECRET = "test-cf-camelfs-vault-secret-32b!!";
const DAEMON_TOKEN = "test-camelfs-daemon-token-32-bytes-long";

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


describe("camelRun v2 read-only workspaces (SDK <-> workerd <-> CamelfsLineageDO <-> live FUSE containerd)", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let containerUrl: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-readonly-"));
    chmodSync(tempDir, 0o711); // A root-run daemon starts tenant shells as UID 1000.

    // 1. Build and start the Cloudflare Container FUSE daemon locally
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
    containerUrl = containers.controlUrl;

    // 2. Start real Cloudflare workerd with CAMELFS_BACKEND=cloudflare (NO external camelfsd!)
    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(
      readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );
    const testConfigPath = join(tempDir, "wrangler.readonly-test.json");
    writeFileSync(
      testConfigPath,
      JSON.stringify(
        {
          ...baseConfig,
          name: "camelrun-v2-readonly-test",
          main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
          vars: {
            ADMIN_SECRET,
            VAULT_SECRET,
            CAMELFS_BACKEND: "cloudflare",
            CAMELFS_URL: "",
            // Tiny storage budgets so the maintenance pass actually prunes in test 1.
            CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES: "1",
            CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES: "1",
            CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES: "0",
            CAMELFS_CONTAINER_URL: containerUrl,
            CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
            DEFAULT_MODEL: "mock/default",
          },
          r2_buckets: [
            ...(baseConfig.r2_buckets ?? []),
            { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-test" },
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

  // Every step runs, each bounded, even when one fails or stalls (helpers/local-camelfs.ts).
  after(() => teardownAll([
    ["dispose the Worker", () => worker?.dispose()],
    ["stop the camelfs daemons", () => containers?.close()],
    ["remove the temp dir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
  ]));


  async function setup(name: string) {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 25 });
    const camel = new CamelRun({ baseUrl: workerUrl, apiKey });
    const repo = await camel.repos.create({ name: `${name}-repo` });
    await camel.repos.write(repo.repoId, {
      message: "seed",
      puts: [
        { path: "README.md", content: "seed readme\n" },
        { path: "ref/a.txt", content: "reference\n" },
        { path: "scratch/s.txt", content: "scratch\n" },
      ],
    });
    const commits = async () => (await camel.repos.history(repo.repoId, { limit: 50 })).commits.length;
    const read = async (path: string) => (await camel.repos.read(repo.repoId, { path })).content;
    return { apiKey, camel, repo, commits, read };
  }

  it("a read-only workspace: bash, git and the file tools cannot change it, /tmp works, and nothing is committed", async () => {
    const { camel, repo, commits, read } = await setup("ro-whole");
    let agent = await camel.agents.upsert("ro-reader", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
      workspace: { readOnly: true },
    });
    agent = await camel.agents.get("ro-reader");
    assert.deepEqual(agent.summary.workspace, { readOnly: true });
    const before = await commits();

    const r1 = await agent.run(`Try [CALL:bash ${JSON.stringify({
      command: "cat README.md; echo x > README.md; echo rc1=$?; echo y > new.txt; echo rc2=$?; rm README.md; echo rc3=$?; " +
        "mount -o remount,rw . ; echo rc4=$?; echo t > /tmp/t && cat /tmp/t; echo h > \"$HOME/h\" && echo home-ok",
    })}]`);
    assert.equal(r1.status, "completed");
    assert.match(r1.text, /seed readme/);
    for (const rc of ["rc1", "rc2", "rc3", "rc4"]) assert.doesNotMatch(r1.text, new RegExp(`${rc}=0\\b`), rc);
    assert.match(r1.text, /Read-only file system/);
    assert.match(r1.text, /\bt\b/);
    assert.match(r1.text, /home-ok/);

    for (const call of [
      `[CALL:write {"path":"README.md","content":"pwned"}]`,
      `[CALL:write {"path":"new.txt","content":"pwned"}]`,
      `[CALL:edit {"path":"README.md","oldText":"seed","newText":"pwned"}]`,
      `[CALL:delete_file {"path":"README.md"}]`,
      `[CALL:repo_checkpoint {"name":"x"}]`,
    ]) {
      const r = await agent.run(`Try ${call}`);
      assert.match(r.text, /workspace_read_only/, call);
    }
    const r2 = await agent.run(`Write scratch [CALL:write {"path":"/tmp/notes.txt","content":"scratch ok"}]`);
    assert.doesNotMatch(r2.text, /workspace_read_only/);

    assert.equal(await commits(), before, "a read-only workspace produced a commit");
    assert.equal(await read("README.md"), "seed readme\n");

    // Writable again: the next command runs in a freshly mounted writable VM, never the read-only one.
    await camel.agents.upsert("ro-reader", { workspace: null });
    agent = await camel.agents.get("ro-reader");
    assert.equal(agent.summary.workspace, undefined);
    const r3 = await agent.run(`Write [CALL:bash {"command":"echo z > README.md && cat README.md"}]`);
    assert.match(r3.text, /\bz\b/);
    assert.equal(await read("README.md"), "z\n");
    assert.equal(await commits(), before + 1);
  });

  it("a read-only path next to a writable scratch dir: only the writable part is committed", async () => {
    const { camel, repo, commits, read } = await setup("ro-paths");
    let agent = await camel.agents.upsert("ro-paths", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
      workspace: { readOnlyPaths: ["/workspace/ref"] },
    });
    agent = await camel.agents.get("ro-paths");
    assert.deepEqual(agent.summary.workspace, { readOnlyPaths: ["ref"] });
    const before = await commits();
    const r1 = await agent.run(`Try [CALL:bash ${JSON.stringify({
      command: "echo out > scratch/out.txt; echo rc1=$?; echo x > ref/a.txt; echo rc2=$?; mv ref elsewhere; echo rc3=$?; rm -rf ref; echo rc4=$?",
    })}]`);
    assert.match(r1.text, /rc1=0\b/);
    for (const rc of ["rc2", "rc3", "rc4"]) assert.doesNotMatch(r1.text, new RegExp(`${rc}=0\\b`), rc);
    assert.equal(await read("scratch/out.txt"), "out\n");
    assert.equal(await read("ref/a.txt"), "reference\n");
    assert.equal(await commits(), before + 1);

    const r2 = await agent.run(`Try [CALL:write {"path":"ref/a.txt","content":"pwned"}]`);
    assert.match(r2.text, /workspace_read_only/);
    const r3 = await agent.run(`Try [CALL:write {"path":"scratch/w.txt","content":"ok"}]`);
    assert.doesNotMatch(r3.text, /workspace_read_only/);
    assert.equal(await read("scratch/w.txt"), "ok");
    assert.equal(await read("ref/a.txt"), "reference\n");
  });

  it("a sandbox file whose name the repo cannot hold exactly is not committed under another path", async () => {
    const { camel, repo, commits, read } = await setup("ro-exact-names");
    const agent = await camel.agents.upsert("ro-exact-names", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
      workspace: { readOnlyPaths: ["ref"] },
    });
    const before = await commits();
    // " ref" is a different directory from "ref" in the sandbox; the repo would have trimmed it to "ref".
    const r1 = await agent.run(`Try [CALL:bash ${JSON.stringify({
      command: "mkdir -p ' ref' && echo changed > ' ref/a.txt'; echo rc1=$?; echo kept > scratch/kept.txt",
    })}]`);
    assert.match(r1.text, /rc1=0\b/);
    assert.equal(await read("ref/a.txt"), "reference\n");
    assert.match(r1.text, /workspace_path_unrepresentable/);
    assert.equal(await commits(), before, "a checkpoint with an unrepresentable name was committed");
    // Once the name is gone, the rest of the workspace commits as usual.
    const r2 = await agent.run(`Clean up [CALL:bash ${JSON.stringify({ command: "rm -rf ' ref'; echo rc2=$?" })}]`);
    assert.match(r2.text, /rc2=0\b/);
    assert.doesNotMatch(r2.text, /workspace_path_unrepresentable/);
    assert.equal(await read("scratch/kept.txt"), "kept\n");
    assert.equal(await read("ref/a.txt"), "reference\n");
    assert.equal(await commits(), before + 1);
  });

  /** A codemode script's `fs.writeFile` as the agent (tests/fixtures/camelfs-container-worker.ts). */
  async function codemodeWrite(agentId: string, path: string, content = "pwned") {
    const res = await fetch(`${workerUrl}/_test/codemode-write/${encodeURIComponent(agentId)}`, {
      method: "POST",
      body: JSON.stringify({ path, content }),
    });
    return { status: res.status, body: (await res.json()) as { error?: { code?: string; message?: string } } };
  }

  it("writes that skip the sandbox's mounts are refused by the lineage too, with no VM and with one", async () => {
    const { camel, repo, commits, read } = await setup("ro-outside");
    let agent = await camel.agents.upsert("ro-outside", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash", "delegate"],
      workspace: { readOnly: true },
    });
    agent = await camel.agents.get("ro-outside");
    const agentId = agent.summary.id;
    const head = (await camel.repos.history(repo.repoId, { limit: 1 })).commits[0]!.commit;
    const before = await commits();

    const assertRefused = async (when: string) => {
      const cm = await codemodeWrite(agentId, "README.md");
      assert.equal(cm.status, 403, `${when}: codemode fs.writeFile ${JSON.stringify(cm.body)}`);
      assert.equal(cm.body.error?.code, "workspace_read_only");
      // The lineage itself, for anything that writes as the agent (codemode, dreaming, the facades' uploads).
      await assert.rejects(
        camel.repos.write(repo.repoId, { holder: agentId, message: "as the agent", puts: [{ path: "README.md", content: "pwned" }] }),
        /workspace_read_only/,
        `${when}: a write as the agent`,
      );
      await assert.rejects(
        camel.repos.write(repo.repoId, { holder: agentId, message: "as the agent", puts: [{ path: "new.txt", content: "pwned" }] }),
        /workspace_read_only/,
        `${when}: a new file as the agent`,
      );
      await assert.rejects(camel.repos.restore(repo.repoId, { targetCommit: head, holder: agentId }), /workspace_read_only/, `${when}: restore`);
      await assert.rejects(
        camel.repos.updateRef(repo.repoId, { ref: "refs/checkpoints/x", commit: head, holder: agentId }),
        /workspace_read_only/,
        `${when}: a ref move as the agent`,
      );
      for (const call of [
        `[CALL:write {"path":"README.md","content":"pwned"}]`,
        `[CALL:edit {"path":"README.md","oldText":"seed","newText":"pwned"}]`,
      ]) {
        assert.match((await agent.run(`Try ${call}`)).text, /workspace_read_only/, `${when}: ${call}`);
      }
      // A delegated child shares the workspace and its policy: its writes are refused the same way.
      const child = await agent.run(`Delegate [CALL:delegate(${JSON.stringify({
        key: "ro-outside-child",
        prompt: `Try [CALL:write ${JSON.stringify({ path: "README.md", content: "pwned" })}]`,
      })})]`);
      assert.match(child.text, /workspace_read_only/, `${when}: the delegated child's write: ${child.text}`);
      const childAgent = await camel.agents.get("ro-outside-child");
      assert.deepEqual(childAgent.summary.workspace, { readOnly: true });
      assert.equal((await codemodeWrite(childAgent.summary.id, "README.md")).status, 403, `${when}: the child's codemode write`);
    };

    await assertRefused("no VM");
    const booted = await agent.run(`Read [CALL:bash {"command":"cat README.md"}]`);
    assert.match(booted.text, /seed readme/);
    await assertRefused("VM running");

    assert.equal(await commits(), before, "a read-only workspace produced a commit");
    assert.equal(await read("README.md"), "seed readme\n");
    // Other holders (the tenant itself) are not the agent: the policy is the agent's.
    await camel.agents.upsert("ro-outside", { workspace: null });
    await camel.agents.upsert("ro-outside-child", { workspace: null });
    // Writable again: the lineage forgets the policy, and the next command replaces the read-only VM.
    assert.match((await agent.run(`Write [CALL:bash {"command":"echo z > README.md && cat README.md"}]`)).text, /\bz\b/);
    const ok = await codemodeWrite(agentId, "codemode.txt", "ok");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(await read("codemode.txt"), "ok");
  });

  it("read-only paths outside the sandbox: codemode and writes as the agent keep to the writable part", async () => {
    const { camel, repo, read } = await setup("ro-outside-paths");
    let agent = await camel.agents.upsert("ro-outside-paths", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files"],
      workspace: { readOnlyPaths: ["ref"] },
    });
    agent = await camel.agents.get("ro-outside-paths");
    const agentId = agent.summary.id;
    assert.equal((await codemodeWrite(agentId, "ref/a.txt")).status, 403);
    assert.equal((await codemodeWrite(agentId, "/workspace/./ref/new.txt")).status, 403, "a respelled path is the same path");
    const ok = await codemodeWrite(agentId, "scratch/c.txt", "ok");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const asAgent = (req: { deletes?: string[]; moves?: Array<{ from: string; to: string }> }) =>
      camel.repos.write(repo.repoId, { holder: agentId, message: "as the agent", ...req });
    await assert.rejects(asAgent({ deletes: ["ref"] }), /workspace_read_only/, "removing an ancestor of a read-only path");
    await assert.rejects(asAgent({ moves: [{ from: "ref/a.txt", to: "scratch/a.txt" }] }), /workspace_read_only/);
    await assert.rejects(asAgent({ moves: [{ from: "scratch/s.txt", to: "ref/s.txt" }] }), /workspace_read_only/);
    await asAgent({ moves: [{ from: "scratch/s.txt", to: "scratch/t.txt" }] });
    assert.equal(await read("ref/a.txt"), "reference\n");
    assert.equal(await read("scratch/c.txt"), "ok");
    assert.equal(await read("scratch/t.txt"), "scratch\n");
  });

  it("rejects an invalid workspace policy", async () => {
    const { camel, repo } = await setup("ro-invalid");
    await assert.rejects(
      camel.agents.upsert("ro-bad", { model: "mock/default", repoId: repo.repoId, workspace: { readOnlyPaths: ["../etc"] } }),
      /invalid path/,
    );
  });

  it("accepts deprecated workspace.rootUsers on agent and definition upserts without any gate", async () => {
    const { apiKey, camel, repo } = await setup("ro-root-users-compat");
    const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
    const agentRes = await fetch(`${workerUrl}/v2/agents/ru-compat`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ model: "mock/default", repoId: repo.repoId, workspace: { rootUsers: true } }),
    });
    const agentBody = (await agentRes.json()) as { error?: { code?: string } };
    assert.equal(agentRes.status, 201, JSON.stringify(agentBody));
    const agent = await camel.agents.get("ru-compat");
    assert.equal(agent.summary.workspace, undefined, "deprecated rootUsers is accepted and ignored");

    const defRes = await fetch(`${workerUrl}/v2/definitions/ru-def-compat`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ model: "mock/default", workspace: { rootUsers: true } }),
    });
    const defBody = (await defRes.json()) as { error?: { code?: string } };
    assert.equal(defRes.status, 200, JSON.stringify(defBody));

    const badRes = await fetch(`${workerUrl}/v2/agents/ru-bad-type`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ model: "mock/default", repoId: repo.repoId, workspace: { rootUsers: "yes" } }),
    });
    assert.equal(badRes.status, 400);
  });
});
