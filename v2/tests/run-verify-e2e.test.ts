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
 * A run's `verify` step (lib/run-verify.ts, pi/engine-verify.ts) against the real Worker and a local camelfsd: after
 * the agent's turns, the command runs in the same sandbox and workspace, is recorded on the run (`verification`) and
 * sent as a `run_verification` event before `run_completed`; it is no tool call, and its result never changes the run's
 * status. Also `POST /v2/sandbox/dockerfile` and the strict `sandbox.dockerfile` check (environments themselves need
 * Cloudflare snapshots, which the local daemon does not take: lib/sandbox-env.ts unit tests cover them).
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-run-verify-admin";
const VAULT_SECRET = "test-run-verify-vault-secret-32b!!";
const DAEMON_TOKEN = "test-run-verify-daemon-token-32-bytes!";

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

describe("run verify step and Dockerfile translation (native API, local camelfsd)", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-run-verify-"));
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
    const testConfigPath = join(tempDir, "wrangler.run-verify-test.json");
    writeFileSync(testConfigPath, JSON.stringify({
      ...baseConfig,
      name: "camelrun-v2-run-verify-test",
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
      r2_buckets: [...(baseConfig.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2-run-verify-test" }],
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

  const bashCall = (command: string) => `[CALL:bash ${JSON.stringify({ command })}]`;

  it("runs the verify command after the agent, in its workspace, and records it without touching the run's outcome", async () => {
    const { call, camel } = await tenant("verify-basic");
    const repo = await camel.repos.create({ name: "verify-repo" });
    const put = await call("PUT", "/v2/agents/verifier", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    assert.equal(put.status, 201, JSON.stringify(put.body));

    const res = await call("POST", "/v2/agents/verifier/runs", {
      prompt: `Write it ${bashCall("echo 42 > answer.txt && export AGENT_VAR=kept && cd /tmp")}`,
      verify: { command: 'test "$(cat answer.txt)" = 42 && echo "ok $MODE $(pwd)" && echo note >&2', timeoutSeconds: 60, env: { MODE: "strict" } },
      wait: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 800));
    const run = res.body;
    assert.equal(run.status, "completed");
    assert.deepEqual(run.verify, { command: 'test "$(cat answer.txt)" = 42 && echo "ok $MODE $(pwd)" && echo note >&2', timeoutSeconds: 60, env: { MODE: "strict" } });
    const v = run.verification;
    assert.equal(v.status, "passed", JSON.stringify(v));
    assert.equal(v.exitCode, 0);
    // In the workspace (the local daemon mounts it outside /workspace), not where the agent's shell was (/tmp).
    assert.match(v.stdout, /^ok strict \/\S+\n$/);
    assert.doesNotMatch(v.stdout, /\/tmp\n/);
    assert.equal(v.stderr, "note\n");
    assert.equal(v.stdoutBytes, new TextEncoder().encode(v.stdout).length);
    assert.ok(v.durationMs >= 0 && v.startedAt > 0);
    // Not a tool call of the agent.
    assert.equal(run.toolCalls.length, 1, JSON.stringify(run.toolCalls));
    // GET run shows the same record; the event comes before run_completed.
    const got = await call("GET", `/v2/agents/verifier/runs/${run.id}`);
    assert.deepEqual(got.body.verification, v);
    const events = (await call("GET", `/v2/agents/verifier/events?runId=${run.id}`)).body.events as Array<{ type: string; payload?: Record<string, unknown>; data?: Record<string, unknown> }>;
    const types = events.map((e) => e.type);
    const vi = types.indexOf("run_verification");
    assert.ok(vi >= 0 && vi < types.indexOf("run_completed"), types.join(","));

    // The verifier ran in a subshell: the agent's next command keeps its own directory and variables, not MODE.
    const next = await call("POST", "/v2/agents/verifier/runs", {
      prompt: `Where ${bashCall('echo "dir=$(pwd) agent=$AGENT_VAR mode=${MODE:-unset}" > /tmp/verify-probe.txt')}`,
      verify: "cat /tmp/verify-probe.txt",
      wait: true,
    });
    assert.equal(next.body.status, "completed", JSON.stringify(next.body).slice(0, 500));
    assert.equal(next.body.verification.stdout, "dir=/tmp agent=kept mode=unset\n", JSON.stringify(next.body.verification));
  });

  it("records a failing, timing-out verifier and keeps the run completed; agent default and per-run null", async () => {
    const { call, camel } = await tenant("verify-fail");
    const repo = await camel.repos.create({ name: "verify-fail-repo" });
    const put = await call("PUT", "/v2/agents/v2", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"], verify: "echo checked; exit 3" });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    assert.deepEqual((await call("GET", "/v2/agents/v2")).body.verify, { command: "echo checked; exit 3" });

    const failed = await call("POST", "/v2/agents/v2/runs", { prompt: "Just answer", wait: true });
    assert.equal(failed.body.status, "completed", JSON.stringify(failed.body).slice(0, 500));
    assert.equal(failed.body.verification.status, "failed");
    assert.equal(failed.body.verification.exitCode, 3);
    assert.equal(failed.body.verification.stdout, "checked\n");

    const off = await call("POST", "/v2/agents/v2/runs", { prompt: "No check", verify: null, wait: true });
    assert.equal(off.body.status, "completed");
    assert.equal(off.body.verify, undefined);
    assert.equal(off.body.verification, undefined);

    const slow = await call("POST", "/v2/agents/v2/runs", { prompt: "Slow check", verify: { command: "echo start; sleep 20", timeoutSeconds: 2 }, wait: true });
    assert.equal(slow.body.status, "completed");
    assert.equal(slow.body.verification.status, "timed_out", JSON.stringify(slow.body.verification));
    assert.equal(slow.body.verification.exitCode, undefined);
    assert.ok(slow.body.verification.durationMs >= 2000 && slow.body.verification.durationMs < 15_000, String(slow.body.verification.durationMs));

    // Clearing the default.
    assert.equal((await call("PUT", "/v2/agents/v2", { verify: null })).status, 200);
    assert.equal((await call("GET", "/v2/agents/v2")).body.verify, undefined);

    // Invalid specs are a 400 before anything runs; steer cannot carry one.
    for (const bad of [{ command: "" }, { command: "x", timeoutSeconds: 5000 }, { command: "x", env: { PATH: "/x" } }, { command: "x", bogus: 1 }]) {
      const r = await call("POST", "/v2/agents/v2/runs", { prompt: "x", verify: bad, wait: false });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.error.code, "invalid_verify");
    }
    const steer = await call("POST", "/v2/agents/v2/runs", { prompt: "x", verify: "true", whileRunning: "steer", wait: false });
    assert.equal(steer.status, 400);
  });

  it("translates a Dockerfile without side effects, and refuses unmapped lines on an agent unless dockerfileStrict is false", async () => {
    const { call } = await tenant("dockerfile");
    const dockerfile = ["FROM python:3.12-slim", "RUN apt-get update && apt-get install -y graphviz", "RUN pip install requests==2.32.3", "WORKDIR /app", "COPY main.py /app/", "RUN python main.py", "CMD [\"python\"]"].join("\n");
    const res = await call("POST", "/v2/sandbox/dockerfile", { dockerfile, buildContext: { "main.py": "print('hi')\n" }, layout: { paths: { "/app": { source: "workspace" } }, workdir: "/app" } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.unmapped, []);
    assert.deepEqual(res.body.sandbox.packages, { system: ["graphviz"], pip: ["requests==2.32.3"] });
    assert.deepEqual(res.body.sandbox.layout, { paths: { "/app": { source: "workspace" } }, workdir: "/app" });
    assert.deepEqual(res.body.sandbox.setup.map((s: { cwd?: string }) => s.cwd), [undefined, "/app"]);
    assert.deepEqual(res.body.suggestedLayout, { paths: { "/app": { source: "workspace" } }, workdir: "/app" });
    assert.equal(res.body.ignored[0].instruction, "CMD");

    // Without the layout and the context, the WORKDIR steps and the COPY are unmapped, with their lines.
    const bare = await call("POST", "/v2/sandbox/dockerfile", { dockerfile });
    assert.deepEqual(bare.body.unmapped.map((u: { line: number }) => u.line), [5, 6]);

    const strict = await call("PUT", "/v2/agents/docker", { model: "mock/default", sandbox: { dockerfile } });
    assert.equal(strict.status, 400, JSON.stringify(strict.body));
    assert.equal(strict.body.error.code, "dockerfile_unmapped");
    assert.match(strict.body.error.message, /line 5 COPY/);
    assert.match(strict.body.error.message, /line 6 RUN/);
    assert.equal((await call("GET", "/v2/agents/docker")).status, 404);
  });
});
