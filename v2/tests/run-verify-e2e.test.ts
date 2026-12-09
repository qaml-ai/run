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
      verify: { command: 'test "$(cat answer.txt)" = 42 && test "${MODE#str}" = ict && echo "ok $MODE $(pwd)" && echo note >&2', timeoutSeconds: 60, env: { MODE: "strict" } },
      wait: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 800));
    const run = res.body;
    assert.equal(run.status, "completed");
    assert.deepEqual(run.verify, { command: 'test "$(cat answer.txt)" = 42 && test "${MODE#str}" = ict && echo "ok $MODE $(pwd)" && echo note >&2', timeoutSeconds: 60, env: { MODE: "***" } });
    const v = run.verification;
    assert.equal(v.status, "passed", JSON.stringify(v));
    assert.equal(v.exitCode, 0);
    // In the workspace (the local daemon mounts it outside /workspace), not where the agent's shell was (/tmp);
    // MODE ("strict", 6 chars) is verified inside the subshell and scrubbed from recorded output.
    assert.match(v.stdout, /^ok \*\*\* \/\S+\n$/);
    assert.equal(v.stdout.includes("strict"), false);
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

  it("redacts verify.env on every run, agent and event read while passing the real value to the verify step", async () => {
    const { call, camel } = await tenant("verify-redact-run");
    const repo = await camel.repos.create({ name: "verify-redact-repo" });
    const put = await call("PUT", "/v2/agents/secret-verifier", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    assert.equal(put.status, 201, JSON.stringify(put.body));

    const marker = "cr-test-marker-bundle-unlock-9f2a";
    const extraMarker = "cr-test-marker-extra-4c1b";
    const cmd = `test "$CR_BUNDLE_KEY" = "${marker}" && test "$EXTRA_FLAG" = "${extraMarker}" && echo verified`;
    const res = await call("POST", "/v2/agents/secret-verifier/runs", {
      prompt: "Just finish",
      verify: { command: cmd, timeoutSeconds: 60, env: { CR_BUNDLE_KEY: marker, EXTRA_FLAG: extraMarker } },
      wait: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 800));
    const run = res.body;
    assert.equal(run.status, "completed");
    assert.equal(run.verification.status, "passed", JSON.stringify(run.verification));
    assert.equal(run.verification.stdout, "verified\n");

    const expectedEnv = { CR_BUNDLE_KEY: "***", EXTRA_FLAG: "***" };
    assert.deepEqual(run.verify.env, expectedEnv);

    // GET run by id, GET runs list, GET agent (lastRun), and GET events must all redact verify.env.
    const gotRun = await call("GET", `/v2/agents/secret-verifier/runs/${run.id}`);
    assert.equal(gotRun.status, 200);
    assert.deepEqual(gotRun.body.verify.env, expectedEnv);

    const gotRuns = await call("GET", "/v2/agents/secret-verifier/runs");
    assert.equal(gotRuns.status, 200);
    const listed = (gotRuns.body.runs as Array<Record<string, any>>).find((r) => r.id === run.id);
    assert.ok(listed, "run must appear in GET /runs");
    assert.deepEqual(listed.verify.env, expectedEnv);

    const gotAgent = await call("GET", "/v2/agents/secret-verifier");
    assert.equal(gotAgent.status, 200);
    assert.deepEqual(gotAgent.body.lastRun.verify.env, expectedEnv);

    const gotEvents = await call("GET", `/v2/agents/secret-verifier/events?runId=${run.id}`);
    assert.equal(gotEvents.status, 200);
    // Events carry verification (with command scrubbed of verify.env values), never verify.env.
    for (const ev of gotEvents.body.events as Array<Record<string, any>>) {
      assert.equal(ev.data?.env, undefined);
      assert.equal(ev.data?.verify, undefined);
    }
    // Even though marker/extraMarker appeared in cmd, execution still passed (stored spec untouched),
    // while run reads and run_verification events scrub them out of command.
    const expectedScrubbedCmd = 'test "$CR_BUNDLE_KEY" = "***" && test "$EXTRA_FLAG" = "***" && echo verified';
    assert.equal(run.verify.command, expectedScrubbedCmd);
    assert.equal(run.verification.command, expectedScrubbedCmd);
    assert.equal(gotRun.body.verify.command, expectedScrubbedCmd);
    assert.equal(gotRun.body.verification.command, expectedScrubbedCmd);
    for (const [label, payload] of [
      ["POST run (cmd)", run],
      ["GET run (cmd)", gotRun.body],
      ["GET runs (cmd)", gotRuns.body],
      ["GET agent (cmd)", gotAgent.body],
      ["GET events (cmd)", gotEvents.body],
    ] as const) {
      const json = JSON.stringify(payload);
      assert.equal(json.includes(marker), false, `${label} must not leak marker via command`);
      assert.equal(json.includes(extraMarker), false, `${label} must not leak extraMarker via command`);
    }

    // Use a marker checked via sha256 so the marker does not appear in verify.command either, proving zero leak
    // across the entire JSON body of POST run, GET run, GET runs, GET agent, and GET events.
    const hiddenMarker = "cr-test-marker-zero-echo-7e8d";
    const digestBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hiddenMarker));
    const expectedHash = [...new Uint8Array(digestBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const cleanCmd = `test "$(printf '%s' "$CR_BUNDLE_KEY" | sha256sum | cut -d' ' -f1)" = "${expectedHash}" && echo ok`;
    assert.ok(!cleanCmd.includes(hiddenMarker));

    const cleanPost = await call("POST", "/v2/agents/secret-verifier/runs", {
      prompt: "Check hidden",
      verify: { command: cleanCmd, timeoutSeconds: 60, env: { CR_BUNDLE_KEY: hiddenMarker } },
      wait: true,
    });
    assert.equal(cleanPost.status, 200, JSON.stringify(cleanPost.body).slice(0, 800));
    assert.equal(cleanPost.body.verification.status, "passed", JSON.stringify(cleanPost.body.verification));
    assert.deepEqual(cleanPost.body.verify.env, { CR_BUNDLE_KEY: "***" });

    const cleanGet = await call("GET", `/v2/agents/secret-verifier/runs/${cleanPost.body.id}`);
    const cleanList = await call("GET", "/v2/agents/secret-verifier/runs");
    const cleanAgent = await call("GET", "/v2/agents/secret-verifier");
    const cleanEvents = await call("GET", `/v2/agents/secret-verifier/events?runId=${cleanPost.body.id}`);
    for (const [label, payload] of [
      ["POST run", cleanPost.body],
      ["GET run", cleanGet.body],
      ["GET runs", cleanList.body],
      ["GET agent", cleanAgent.body],
      ["GET events", cleanEvents.body],
    ] as const) {
      assert.equal(JSON.stringify(payload).includes(hiddenMarker), false, `${label} must not contain verify.env value`);
    }
    assert.deepEqual(cleanGet.body.verify.env, { CR_BUNDLE_KEY: "***" });
    assert.deepEqual(cleanAgent.body.lastRun.verify.env, { CR_BUNDLE_KEY: "***" });
  });

  it("redacts agent default and definition verify.env and supports round-trip restore", async () => {
    const { call, camel } = await tenant("verify-redact-roundtrip");
    const repoDef = await camel.repos.create({ name: "verify-rt-def-repo" });
    const repoAgent = await camel.repos.create({ name: "verify-rt-agent-repo" });
    const sha256 = async (s: string) => {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };

    const defMarker = "cr-test-marker-def-11a2";
    const defHash = await sha256(defMarker);
    const defCmd = `test "$(printf '%s' "$DEF_KEY" | sha256sum | cut -d' ' -f1)" = "${defHash}" && echo def-ok`;

    // 1. Definition PUT/GET redaction + round-trip restore + unmatched rejection.
    const putDef = await call("PUT", "/v2/definitions/vdef", {
      model: "mock/default",
      builtins: ["files", "bash"],
      verify: { command: defCmd, timeoutSeconds: 60, env: { DEF_KEY: defMarker } },
    });
    assert.equal(putDef.status, 200, JSON.stringify(putDef.body));
    assert.deepEqual(putDef.body.config.verify.env, { DEF_KEY: "***" });
    assert.equal(JSON.stringify(putDef.body).includes(defMarker), false);

    const getDef = await call("GET", "/v2/definitions/vdef");
    assert.equal(getDef.status, 200);
    assert.deepEqual(getDef.body.config.verify.env, { DEF_KEY: "***" });
    assert.equal(JSON.stringify(getDef.body).includes(defMarker), false);

    const listDefs = await call("GET", "/v2/definitions");
    assert.equal(listDefs.status, 200);
    assert.equal(JSON.stringify(listDefs.body).includes(defMarker), false);

    // Round-trip definition update keeping "***" preserves the saved secret.
    const rtDef = await call("PUT", "/v2/definitions/vdef", {
      ...getDef.body.config,
      verify: { ...getDef.body.config.verify, timeoutSeconds: 90 },
    });
    assert.equal(rtDef.status, 200, JSON.stringify(rtDef.body));
    assert.equal(rtDef.body.config.verify.timeoutSeconds, 90);
    assert.deepEqual(rtDef.body.config.verify.env, { DEF_KEY: "***" });

    // Unmatched "***" on definition is 400 and does not overwrite the saved definition.
    const badDef = await call("PUT", "/v2/definitions/vdef", {
      ...getDef.body.config,
      verify: { command: defCmd, env: { DEF_KEY: "***", NO_SUCH: "***" } },
    });
    assert.equal(badDef.status, 400, JSON.stringify(badDef.body));
    assert.equal(badDef.body.error.code, "redacted_value_unmatched");

    // Agent inheriting definition gets the real secret when running, while GET shows "***".
    const fromDef = await call("PUT", "/v2/agents/from-vdef", { definition: "vdef", repoId: repoDef.repoId });
    assert.equal(fromDef.status, 201, JSON.stringify(fromDef.body));
    const fromDefState = await call("GET", "/v2/agents/from-vdef");
    assert.deepEqual(fromDefState.body.verify.env, { DEF_KEY: "***" });
    assert.equal(JSON.stringify(fromDefState.body).includes(defMarker), false);

    const defRun = await call("POST", "/v2/agents/from-vdef/runs", { prompt: "Check def", wait: true });
    assert.equal(defRun.status, 200, JSON.stringify(defRun.body));
    assert.equal(defRun.body.verification.status, "passed", JSON.stringify(defRun.body.verification));
    assert.deepEqual(defRun.body.verify.env, { DEF_KEY: "***" });
    assert.equal(JSON.stringify(defRun.body).includes(defMarker), false);

    // 2. Agent default PUT/GET redaction + read-modify-write restore + unmatched rejection.
    const markerA = "cr-test-marker-agent-a-33c4";
    const markerB1 = "cr-test-marker-agent-b1-55e6";
    const markerB2 = "cr-test-marker-agent-b2-77f8";
    const [hashA, hashB2] = await Promise.all([sha256(markerA), sha256(markerB2)]);
    const agentCmd1 = `test "$(printf '%s' "$KEY_A" | sha256sum | cut -d' ' -f1)" = "${hashA}" && echo a-ok`;
    const agentCmd2 = `test "$(printf '%s' "$KEY_A" | sha256sum | cut -d' ' -f1)" = "${hashA}" && test "$(printf '%s' "$KEY_B" | sha256sum | cut -d' ' -f1)" = "${hashB2}" && echo ab-ok`;

    const putAgent = await call("PUT", "/v2/agents/rt-agent", {
      model: "mock/default",
      repoId: repoAgent.repoId,
      builtins: ["files", "bash"],
      verify: { command: agentCmd1, timeoutSeconds: 60, env: { KEY_A: markerA, KEY_B: markerB1 } },
    });
    assert.equal(putAgent.status, 201, JSON.stringify(putAgent.body));
    const gotAgent1 = await call("GET", "/v2/agents/rt-agent");
    assert.deepEqual(gotAgent1.body.verify.env, { KEY_A: "***", KEY_B: "***" });
    assert.equal(JSON.stringify(gotAgent1.body).includes(markerA), false);
    assert.equal(JSON.stringify(gotAgent1.body).includes(markerB1), false);

    // Read-modify-write: keep KEY_A as "***", update command, timeoutSeconds, and KEY_B.
    const updateAgent = await call("PUT", "/v2/agents/rt-agent", {
      verify: { command: agentCmd2, timeoutSeconds: 120, env: { KEY_A: "***", KEY_B: markerB2 } },
    });
    assert.equal(updateAgent.status, 200, JSON.stringify(updateAgent.body));
    const gotAgent2 = await call("GET", "/v2/agents/rt-agent");
    assert.equal(gotAgent2.body.verify.timeoutSeconds, 120);
    assert.deepEqual(gotAgent2.body.verify.env, { KEY_A: "***", KEY_B: "***" });

    // Unmatched "***" on existing agent returns 400 and keeps previous saved verify intact.
    const badUpdate = await call("PUT", "/v2/agents/rt-agent", {
      verify: { command: agentCmd2, env: { KEY_A: "***", UNKNOWN_KEY: "***" } },
    });
    assert.equal(badUpdate.status, 400, JSON.stringify(badUpdate.body));
    assert.equal(badUpdate.body.error.code, "redacted_value_unmatched");

    // Brand-new agent with unmatched "***" returns 400 and saves nothing.
    const badNew = await call("PUT", "/v2/agents/rt-never-created", {
      model: "mock/default",
      verify: { command: "true", env: { NO_SAVED: "***" } },
    });
    assert.equal(badNew.status, 400, JSON.stringify(badNew.body));
    assert.equal(badNew.body.error.code, "redacted_value_unmatched");
    assert.equal((await call("GET", "/v2/agents/rt-never-created")).status, 404);

    // Run using agent default proves KEY_A (restored) and KEY_B (updated) both have their real values.
    const rtRun = await call("POST", "/v2/agents/rt-agent/runs", { prompt: "Run default", wait: true });
    assert.equal(rtRun.status, 200, JSON.stringify(rtRun.body));
    assert.equal(rtRun.body.verification.status, "passed", JSON.stringify(rtRun.body.verification));
    assert.equal(rtRun.body.verification.stdout, "ab-ok\n");
    assert.deepEqual(rtRun.body.verify.env, { KEY_A: "***", KEY_B: "***" });
    assert.equal(JSON.stringify(rtRun.body).includes(markerA), false);
    assert.equal(JSON.stringify(rtRun.body).includes(markerB2), false);

    // 3. Run-level verify with "***" restores from agent default only when command and cwd match.
    const sameCmdRun = await call("POST", "/v2/agents/rt-agent/runs", {
      prompt: "Same cmd shorter timeout",
      verify: { ...gotAgent2.body.verify, timeoutSeconds: 45 },
      wait: true,
    });
    assert.equal(sameCmdRun.status, 200, JSON.stringify(sameCmdRun.body));
    assert.equal(sameCmdRun.body.verification.status, "passed", JSON.stringify(sameCmdRun.body.verification));
    assert.equal(sameCmdRun.body.verify.timeoutSeconds, 45);
    assert.deepEqual(sameCmdRun.body.verify.env, { KEY_A: "***", KEY_B: "***" });

    const diffCmdRun = await call("POST", "/v2/agents/rt-agent/runs", {
      prompt: "Changed cmd",
      verify: { command: "echo $KEY_A", env: { KEY_A: "***" } },
      wait: false,
    });
    assert.equal(diffCmdRun.status, 400, JSON.stringify(diffCmdRun.body));
    assert.equal(diffCmdRun.body.error.code, "redacted_value_unmatched");

    const diffCwdRun = await call("POST", "/v2/agents/rt-agent/runs", {
      prompt: "Changed cwd",
      verify: { command: agentCmd2, cwd: "/tmp", env: { KEY_A: "***", KEY_B: "***" } },
      wait: false,
    });
    assert.equal(diffCwdRun.status, 400, JSON.stringify(diffCwdRun.body));
    assert.equal(diffCwdRun.body.error.code, "redacted_value_unmatched");
  });

  it("scrubs echoed, set -x traced, and encoded verify.env values out of verification stdout, stderr, and events", async () => {
    const { call, camel } = await tenant("verify-output-scrub");
    const repo = await camel.repos.create({ name: "verify-output-scrub-repo" });
    const put = await call("PUT", "/v2/agents/scrub-verifier", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    assert.equal(put.status, 201, JSON.stringify(put.body));

    const sha256 = async (s: string) => {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };

    const marker = "cr-test-marker-output-scrub-8a4f";
    const quotedMarker = "cr-it's-quoted-marker-3d9b";
    const markerB64 = Buffer.from(marker, "utf8").toString("base64");
    const quotedShEscaped = quotedMarker.replace(/'/g, "'\\''");
    const [markerHash, quotedHash] = await Promise.all([sha256(marker), sha256(quotedMarker)]);

    // Command checks sha256 (so markers are not in command), enables set -x, echoes to stdout & stderr,
    // prints base64, and echoes a 1-char env var that must not be mangled.
    const cmd = [
      "set -x",
      `test "$(printf '%s' "$CR_BUNDLE_KEY" | sha256sum | cut -d' ' -f1)" = "${markerHash}"`,
      `test "$(printf '%s' "$QUOTED_KEY" | sha256sum | cut -d' ' -f1)" = "${quotedHash}"`,
      'echo "key=$CR_BUNDLE_KEY"',
      'echo "$CR_BUNDLE_KEY" >&2',
      'echo "quoted=$QUOTED_KEY"',
      'printf \'b64=%s\\n\' "$(printf \'%s\' "$CR_BUNDLE_KEY" | base64 | tr -d \'\\n\')"',
      'echo "debug=$DEBUG"',
    ].join(" && ");
    assert.equal(cmd.includes(marker), false);
    assert.equal(cmd.includes(quotedMarker), false);

    const res = await call("POST", "/v2/agents/scrub-verifier/runs", {
      prompt: "Just finish",
      verify: {
        command: cmd,
        timeoutSeconds: 60,
        env: { CR_BUNDLE_KEY: marker, QUOTED_KEY: quotedMarker, DEBUG: "1" },
      },
      wait: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 800));
    const run = res.body;
    assert.equal(run.status, "completed");
    assert.equal(run.verification.status, "passed", JSON.stringify(run.verification));
    assert.equal(run.verification.exitCode, 0);
    assert.match(run.verification.stdout, /key=\*\*\*/);
    assert.match(run.verification.stdout, /quoted=\*\*\*/);
    assert.match(run.verification.stdout, /b64=\*\*\*/);
    assert.match(run.verification.stdout, /debug=1/);
    assert.match(run.verification.stderr, /\*\*\*/);

    const gotRun = await call("GET", `/v2/agents/scrub-verifier/runs/${run.id}`);
    const gotRuns = await call("GET", "/v2/agents/scrub-verifier/runs");
    const gotAgent = await call("GET", "/v2/agents/scrub-verifier");
    const gotEvents = await call("GET", `/v2/agents/scrub-verifier/events?runId=${run.id}`);
    assert.equal(gotRun.status, 200);
    assert.equal(gotRuns.status, 200);
    assert.equal(gotAgent.status, 200);
    assert.equal(gotEvents.status, 200);

    assert.deepEqual(gotRun.body.verification, run.verification);
    const verifyEvents = (gotEvents.body.events as Array<{ type: string; data?: Record<string, any> }>).filter(
      (e) => e.type === "run_verification",
    );
    assert.ok(verifyEvents.some((e) => e.data?.status === "running"), "expected running run_verification event");
    const endEvent = verifyEvents.find((e) => e.data?.status === "passed");
    assert.ok(endEvent, "expected passed run_verification event");
    assert.match(endEvent.data?.stdout ?? "", /key=\*\*\*/);
    assert.match(endEvent.data?.stderr ?? "", /\*\*\*/);

    const forbidden = [marker, quotedMarker, quotedShEscaped, markerB64];
    for (const [label, payload] of [
      ["POST run", run],
      ["GET run", gotRun.body],
      ["GET runs", gotRuns.body],
      ["GET agent", gotAgent.body],
      ["GET events", gotEvents.body],
    ] as const) {
      const json = JSON.stringify(payload);
      for (const secret of forbidden) {
        assert.equal(json.includes(secret), false, `${label} must not contain scrubbed value (${secret.slice(0, 8)}...)`);
      }
    }

    // Failing verifier: exit code and failed status are preserved, and echoed values are still scrubbed.
    const failRes = await call("POST", "/v2/agents/scrub-verifier/runs", {
      prompt: "Fail check",
      verify: {
        command: 'set -x; echo "out=$CR_BUNDLE_KEY"; echo "err=$CR_BUNDLE_KEY" >&2; exit 2',
        timeoutSeconds: 60,
        env: { CR_BUNDLE_KEY: marker },
      },
      wait: true,
    });
    assert.equal(failRes.status, 200, JSON.stringify(failRes.body).slice(0, 800));
    assert.equal(failRes.body.status, "completed");
    assert.equal(failRes.body.verification.status, "failed");
    assert.equal(failRes.body.verification.exitCode, 2);
    assert.match(failRes.body.verification.stdout, /out=\*\*\*/);
    assert.match(failRes.body.verification.stderr, /err=\*\*\*/);
    const failEvents = await call("GET", `/v2/agents/scrub-verifier/events?runId=${failRes.body.id}`);
    assert.equal(JSON.stringify(failRes.body).includes(marker), false);
    assert.equal(JSON.stringify(failEvents.body).includes(marker), false);
  });

  it("reports real exit code and scrubbed output instead of verify_exec_failed: EOF when shell options or signals end the shell", async () => {
    const { call, camel } = await tenant("verify-no-eof");
    const repo = await camel.repos.create({ name: "verify-no-eof-repo" });
    const put = await call("PUT", "/v2/agents/eof-verifier", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    assert.equal(put.status, 201, JSON.stringify(put.body));

    const marker = "cr-eof-secret-marker-991a";

    // Case 1: Agent leaves `set -euo pipefail` enabled in the persistent shell; verifier checks a missing file and exits 7.
    const r1 = await call("POST", "/v2/agents/eof-verifier/runs", {
      prompt: `Enable strict shell ${bashCall("set -euo pipefail && echo armed")}`,
      verify: {
        command: 'cat /nonexistent-reward-file 2>/dev/null; echo "graded-out=$CR_BUNDLE_KEY"; echo "graded-err=$CR_BUNDLE_KEY" >&2; exit 7',
        timeoutSeconds: 60,
        env: { CR_BUNDLE_KEY: marker },
      },
      wait: true,
    });
    assert.equal(r1.status, 200, JSON.stringify(r1.body).slice(0, 800));
    assert.equal(r1.body.status, "completed");
    assert.equal(r1.body.verification.status, "failed", JSON.stringify(r1.body.verification));
    assert.equal(r1.body.verification.exitCode, 7, JSON.stringify(r1.body.verification));
    assert.equal(r1.body.verification.error, undefined);
    assert.match(r1.body.verification.stdout, /graded-out=\*\*\*/);
    assert.match(r1.body.verification.stderr, /graded-err=\*\*\*/);
    assert.equal(JSON.stringify(r1.body).includes(marker), false);

    // Case 2: Verifier kills the persistent shell process group (SIGTERM -> 143) after printing output containing a secret.
    const r2 = await call("POST", "/v2/agents/eof-verifier/runs", {
      prompt: "Just finish",
      verify: {
        command: 'echo "before-sig=$CR_BUNDLE_KEY"; echo "err-sig=$CR_BUNDLE_KEY" >&2; kill -TERM 0',
        timeoutSeconds: 60,
        env: { CR_BUNDLE_KEY: marker },
      },
      wait: true,
    });
    assert.equal(r2.status, 200, JSON.stringify(r2.body).slice(0, 800));
    assert.equal(r2.body.status, "completed");
    assert.equal(r2.body.verification.status, "failed", JSON.stringify(r2.body.verification));
    assert.equal(r2.body.verification.exitCode, 143, JSON.stringify(r2.body.verification));
    assert.equal(r2.body.verification.error, undefined);
    assert.match(r2.body.verification.stdout, /before-sig=\*\*\*/);
    assert.match(r2.body.verification.stderr, /err-sig=\*\*\*/);
    assert.equal(JSON.stringify(r2.body).includes(marker), false);

    // Follow-up run on the same agent/VM still succeeds cleanly after shell respawn.
    const r3 = await call("POST", "/v2/agents/eof-verifier/runs", {
      prompt: "Check recovery",
      verify: { command: "echo recovered", timeoutSeconds: 60 },
      wait: true,
    });
    assert.equal(r3.status, 200, JSON.stringify(r3.body).slice(0, 800));
    assert.equal(r3.body.verification.status, "passed", JSON.stringify(r3.body.verification));
    assert.equal(r3.body.verification.exitCode, 0);
    assert.equal(r3.body.verification.stdout, "recovered\n");
  });

  it("scrubs od hex/octal dumps, xxd groups, reversed values, base64url, and wrapped base64 across runs and JSON/SSE events", async () => {
    const { apiKey, call, camel } = await tenant("verify-encoded-scrub");
    const repo = await camel.repos.create({ name: "verify-encoded-scrub-repo" });
    const put = await call("PUT", "/v2/agents/encoded-verifier", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
    assert.equal(put.status, 201, JSON.stringify(put.body));

    const canary = "cr>cr?e2e-canary-9f2a-bundle-unlock-77b1";
    const bytes = [...new TextEncoder().encode(canary)];
    const hexLower = bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
    const hexUpper = hexLower.toUpperCase();
    const hexFirstLine = bytes.slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const hexSecondLine = bytes.slice(16, 32).map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const octFirstLine = bytes.slice(0, 16).map((b) => b.toString(8).padStart(3, "0")).join(" ");
    const reversed = [...canary].reverse().join("");
    const b64 = Buffer.from(canary, "utf8").toString("base64");
    const b64UrlNoPad = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const xxdGroupPrefix = `${hexLower.slice(0, 4)} ${hexLower.slice(4, 8)} ${hexLower.slice(8, 12)}`;

    const digestBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canary));
    const canaryHash = [...new Uint8Array(digestBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

    const cmd = [
      `test "$(printf '%s' "$CR_BUNDLE_KEY" | sha256sum | cut -d' ' -f1)" = "${canaryHash}"`,
      'echo "od_an_tx1:"',
      'printf %s "$CR_BUNDLE_KEY" | od -An -tx1',
      'echo "od_tx1:"',
      'printf %s "$CR_BUNDLE_KEY" | od -tx1',
      'echo "hex_lower=$(printf %s "$CR_BUNDLE_KEY" | od -An -tx1 | tr -d " \\n")"',
      'echo "hex_upper=$(printf %s "$CR_BUNDLE_KEY" | od -An -tx1 | tr -d " \\n" | tr a-f A-F)"',
      'echo "xxd_groups=$(printf %s "$CR_BUNDLE_KEY" | od -An -tx1 | tr -d " \\n" | sed "s/..../& /g")"',
      'echo "od_b:"',
      'printf %s "$CR_BUNDLE_KEY" | od -b',
      'echo "od_an_to1:"',
      'printf %s "$CR_BUNDLE_KEY" | od -An -to1',
      'echo "rev=$(printf %s "$CR_BUNDLE_KEY" | rev)"',
      'echo "b64url=$(printf %s "$CR_BUNDLE_KEY" | base64 | tr -d "\\n" | tr "+/" "-_" | tr -d "=")"',
      'echo "b64wrap:"',
      'printf %s "$CR_BUNDLE_KEY" | base64 -w 20',
      'echo "short=$FLAG ordinary=passed-200"',
    ].join(" && ");

    const res = await call("POST", "/v2/agents/encoded-verifier/runs", {
      prompt: "Just finish",
      verify: { command: cmd, timeoutSeconds: 60, env: { CR_BUNDLE_KEY: canary, FLAG: "yes" } },
      wait: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 800));
    const run = res.body;
    assert.equal(run.status, "completed");
    assert.equal(run.verification.status, "passed", JSON.stringify(run.verification));
    assert.equal(run.verification.exitCode, 0);
    assert.deepEqual(run.verify.env, { CR_BUNDLE_KEY: "***", FLAG: "***" });
    assert.match(run.verification.stdout, /short=yes ordinary=passed-200/);

    const gotRun = await call("GET", `/v2/agents/encoded-verifier/runs/${run.id}`);
    const gotRuns = await call("GET", "/v2/agents/encoded-verifier/runs");
    const gotAgent = await call("GET", "/v2/agents/encoded-verifier");
    const gotEvents = await call("GET", `/v2/agents/encoded-verifier/events?runId=${run.id}`);
    const sseRes = await fetch(`${workerUrl}/v2/agents/encoded-verifier/events?runId=${encodeURIComponent(run.id)}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "text/event-stream" },
    });
    assert.equal(sseRes.status, 200);
    const sseBody = await sseRes.text();
    assert.match(sseBody, /event: run_verification/);

    const forbidden = [
      canary,
      hexLower,
      hexUpper,
      hexFirstLine,
      hexSecondLine,
      octFirstLine,
      xxdGroupPrefix,
      reversed,
      b64,
      b64UrlNoPad,
      b64.slice(0, 20),
    ];
    for (const [label, text] of [
      ["POST run", JSON.stringify(run)],
      ["GET run", JSON.stringify(gotRun.body)],
      ["GET runs", JSON.stringify(gotRuns.body)],
      ["GET agent", JSON.stringify(gotAgent.body)],
      ["GET events JSON", JSON.stringify(gotEvents.body)],
      ["GET events SSE", sseBody],
    ] as const) {
      for (const secret of forbidden) {
        assert.equal(text.includes(secret), false, `${label} must not leak encoded canary (${secret.slice(0, 12)}...)`);
      }
    }
  });

  async function eventually<T>(fn: () => Promise<T | false | null | undefined>, label: string, timeoutMs = 30_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val) return val;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.fail(`Timed out waiting for: ${label}`);
  }

  it("survives an AgentDO restart mid-verify, recording the verify result exactly once without verify_interrupted", async () => {
    const { call, camel } = await tenant("verify-restart-agent");
    const repo = await camel.repos.create({ name: "verify-restart-agent-repo" });
    const put = await call("PUT", "/v2/agents/restart-verifier", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    const agentId = put.body.id as string;

    const counterFile = `/tmp/verify-restart-agent-${Date.now()}.count`;
    const verifyCmd = `sleep 2 && n=$(cat ${counterFile} 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > ${counterFile}; test "$(cat answer.txt)" = 42 && echo "verified-42 count=$n"`;
    const submitted = await call("POST", "/v2/agents/restart-verifier/runs", {
      prompt: `Write answer ${bashCall("echo 42 > answer.txt")}`,
      verify: { command: verifyCmd, timeoutSeconds: 60 },
      wait: false,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const runId = submitted.body.id as string;

    // Wait until the agent turns finished and the verify step is actively running.
    await eventually(async () => {
      const r = await call("GET", `/v2/agents/restart-verifier/runs/${runId}`);
      return r.body.status === "running" && r.body.verification?.status === "running" ? r.body : false;
    }, "verify step to enter running state");

    // Verify recovery alarm must be armed while the verify step is in flight.
    const jobsMid = (await (await fetch(`${workerUrl}/_test/agent-alarm-jobs/${encodeURIComponent(agentId)}`)).json()) as Array<{ id: string }>;
    assert.ok(jobsMid.some((j) => j.id === "camelrun:verify_active"), `expected camelrun:verify_active alarm job, got: ${JSON.stringify(jobsMid)}`);

    // Simulate a DO restart mid-verify, then wake the fresh isolate via alarm.
    const resetRes = await fetch(`${workerUrl}/_test/agent-reset/${encodeURIComponent(agentId)}`, { method: "POST" });
    assert.equal(resetRes.status, 200);
    const wakeRes = await fetch(`${workerUrl}/_test/agent-wake/${encodeURIComponent(agentId)}`, { method: "POST" });
    assert.equal(wakeRes.status, 200);

    // Wait for the run to complete after recovery.
    const done = await eventually(async () => {
      const r = await call("GET", `/v2/agents/restart-verifier/runs/${runId}`);
      return ["completed", "failed", "cancelled"].includes(r.body.status) ? r.body : false;
    }, "run to complete after AgentDO restart mid-verify");

    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.verification?.status, "passed", `expected passed verification, got: ${JSON.stringify(done.verification)}`);
    assert.equal(done.verification?.exitCode, 0);
    assert.equal(done.verification?.stdout, "verified-42 count=1\n");
    assert.equal(done.verification?.attempts, 2);

    // Events: exactly one running event and one terminal event, before run_completed.
    const events = (await call("GET", `/v2/agents/restart-verifier/events?runId=${runId}`)).body.events as Array<{
      type: string;
      data?: Record<string, any>;
    }>;
    const verifyEvents = events.filter((e) => e.type === "run_verification");
    assert.equal(verifyEvents.filter((e) => e.data?.status === "running").length, 1, JSON.stringify(verifyEvents));
    assert.equal(verifyEvents.filter((e) => e.data?.status !== "running").length, 1, JSON.stringify(verifyEvents));
    assert.equal(verifyEvents.find((e) => e.data?.status !== "running")?.data?.status, "passed");
    assert.equal(events.filter((e) => e.type === "run_completed").length, 1);

    // Recovery alarm is cancelled once verification finishes; billing records the run exactly once (no double-bill).
    const jobsAfter = (await (await fetch(`${workerUrl}/_test/agent-alarm-jobs/${encodeURIComponent(agentId)}`)).json()) as Array<{ id: string }>;
    assert.equal(jobsAfter.some((j) => j.id === "camelrun:verify_active"), false, JSON.stringify(jobsAfter));
    const billing = await call("GET", "/v2/billing");
    assert.equal(billing.status, 200);
    const recent = (billing.body.recent ?? []) as Array<{ refId: string; amountUsd: number }>;
    assert.equal(recent.filter((tx) => tx.refId === `run:${runId}`).length, 1, JSON.stringify(recent));
    assert.equal(recent.filter((tx) => tx.refId.startsWith("vm:")).length, 0, JSON.stringify(recent));
  });

  it("survives a full deploy (both AgentDO and CamelfsLineageDO restart mid-verify) by safely retrying once", async () => {
    const { call, camel } = await tenant("verify-restart-full-deploy");
    const repo = await camel.repos.create({ name: "verify-restart-full-repo" });
    const put = await call("PUT", "/v2/agents/full-deploy-verifier", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    const agentId = put.body.id as string;

    const verifyCmd = 'sleep 2 && test "$(cat answer.txt)" = 99 && echo "full-deploy-ok"';
    const submitted = await call("POST", "/v2/agents/full-deploy-verifier/runs", {
      prompt: `Write answer ${bashCall("echo 99 > answer.txt")}`,
      verify: { command: verifyCmd, timeoutSeconds: 60 },
      wait: false,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const runId = submitted.body.id as string;

    await eventually(async () => {
      const r = await call("GET", `/v2/agents/full-deploy-verifier/runs/${runId}`);
      return r.body.status === "running" && r.body.verification?.status === "running" ? r.body : false;
    }, "verify step to enter running state before full deploy restart");

    // Reset BOTH AgentDO and CamelfsLineageDO simultaneously (simulates a full Worker deploy).
    const [agentReset, lineageReset] = await Promise.all([
      fetch(`${workerUrl}/_test/agent-reset/${encodeURIComponent(agentId)}`, { method: "POST" }),
      fetch(`${workerUrl}/_test/lineage-reset/${encodeURIComponent(repo.lineage)}`, { method: "POST" }),
    ]);
    assert.equal(agentReset.status, 200);
    assert.equal(lineageReset.status, 200);
    assert.equal((await fetch(`${workerUrl}/_test/agent-wake/${encodeURIComponent(agentId)}`, { method: "POST" })).status, 200);

    const done = await eventually(async () => {
      const r = await call("GET", `/v2/agents/full-deploy-verifier/runs/${runId}`);
      return ["completed", "failed", "cancelled"].includes(r.body.status) ? r.body : false;
    }, "run to complete after full deploy restart mid-verify");

    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.verification?.status, "passed", JSON.stringify(done.verification));
    assert.equal(done.verification?.exitCode, 0);
    assert.equal(done.verification?.stdout, "full-deploy-ok\n");
    assert.equal(done.verification?.attempts, 2);

    const events = (await call("GET", `/v2/agents/full-deploy-verifier/events?runId=${runId}`)).body.events as Array<{
      type: string;
      data?: Record<string, any>;
    }>;
    const verifyEvents = events.filter((e) => e.type === "run_verification");
    assert.equal(verifyEvents.filter((e) => e.data?.status === "running").length, 1, JSON.stringify(verifyEvents));
    assert.equal(verifyEvents.filter((e) => e.data?.status !== "running").length, 1, JSON.stringify(verifyEvents));
    assert.equal(events.filter((e) => e.type === "run_completed").length, 1);

    const billing = await call("GET", "/v2/billing");
    const recent = (billing.body.recent ?? []) as Array<{ refId: string }>;
    assert.equal(recent.filter((tx) => tx.refId === `run:${runId}`).length, 1, JSON.stringify(recent));
    assert.equal(recent.filter((tx) => tx.refId.startsWith("vm:")).length, 0, JSON.stringify(recent));
  });

  it("caps automatic verify retries at 3 attempts across repeated restarts and ends with verify_interrupted", async () => {
    const { call, camel } = await tenant("verify-restart-cap");
    const repo = await camel.repos.create({ name: "verify-restart-cap-repo" });
    const put = await call("PUT", "/v2/agents/cap-verifier", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    const agentId = put.body.id as string;

    const submitted = await call("POST", "/v2/agents/cap-verifier/runs", {
      prompt: `Prep ${bashCall("echo ready > flag.txt")}`,
      verify: { command: "sleep 10 && echo done", timeoutSeconds: 60 },
      wait: false,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const runId = submitted.body.id as string;

    // Interrupt attempts 1, 2, and 3 mid-verify by resetting both AgentDO and CamelfsLineageDO.
    for (const expectedAttempt of [1, 2, 3]) {
      await eventually(async () => {
        const r = await call("GET", `/v2/agents/cap-verifier/runs/${runId}`);
        return r.body.status === "running" &&
          r.body.verification?.status === "running" &&
          r.body.verification?.attempts === expectedAttempt
          ? r.body
          : false;
      }, `verify step to reach running attempt ${expectedAttempt}`);

      await Promise.all([
        fetch(`${workerUrl}/_test/agent-reset/${encodeURIComponent(agentId)}`, { method: "POST" }),
        fetch(`${workerUrl}/_test/lineage-reset/${encodeURIComponent(repo.lineage)}`, { method: "POST" }),
      ]);
      await fetch(`${workerUrl}/_test/agent-wake/${encodeURIComponent(agentId)}`, { method: "POST" });
    }

    // After 3 interrupted attempts, the 4th wake must stop retrying and record verify_interrupted.
    const done = await eventually(async () => {
      const r = await call("GET", `/v2/agents/cap-verifier/runs/${runId}`);
      return ["completed", "failed", "cancelled"].includes(r.body.status) ? r.body : false;
    }, "run to complete with verify_interrupted after 3 interrupted attempts");

    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.verification?.status, "error", JSON.stringify(done.verification));
    assert.equal(done.verification?.error?.code, "verify_interrupted");
    assert.equal(done.verification?.attempts, 3);

    const events = (await call("GET", `/v2/agents/cap-verifier/events?runId=${runId}`)).body.events as Array<{
      type: string;
      data?: Record<string, any>;
    }>;
    const verifyEvents = events.filter((e) => e.type === "run_verification");
    assert.equal(verifyEvents.filter((e) => e.data?.status === "running").length, 1, JSON.stringify(verifyEvents));
    assert.equal(verifyEvents.filter((e) => e.data?.status !== "running").length, 1, JSON.stringify(verifyEvents));
    assert.equal(events.filter((e) => e.type === "run_completed").length, 1);

    const jobsAfter = (await (await fetch(`${workerUrl}/_test/agent-alarm-jobs/${encodeURIComponent(agentId)}`)).json()) as Array<{ id: string }>;
    assert.equal(jobsAfter.some((j) => j.id === "camelrun:verify_active"), false, JSON.stringify(jobsAfter));
  });

  it("does not re-run, double-report, or double-bill verify on restart when a terminal result was already recorded", async () => {
    const { call, camel } = await tenant("verify-restart-already-recorded");
    const repo = await camel.repos.create({ name: "verify-restart-recorded-repo" });
    const put = await call("PUT", "/v2/agents/recorded-verifier", {
      model: "mock/default",
      repoId: repo.repoId,
      builtins: ["files", "bash"],
    });
    assert.equal(put.status, 201, JSON.stringify(put.body));
    const agentId = put.body.id as string;

    const markerFile = `/tmp/verify-should-not-rerun-${Date.now()}.txt`;
    const submitted = await call("POST", "/v2/agents/recorded-verifier/runs", {
      prompt: `Prep ${bashCall("echo 1 > x.txt")}`,
      verify: { command: `sleep 5 && echo RERAN >> ${markerFile} && echo from-exec`, timeoutSeconds: 60 },
      wait: false,
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const runId = submitted.body.id as string;

    await eventually(async () => {
      const r = await call("GET", `/v2/agents/recorded-verifier/runs/${runId}`);
      return r.body.status === "running" && r.body.verification?.status === "running" ? r.body : false;
    }, "verify step to enter running state");

    // Reset both DOs to abort the in-flight exec, then persist a terminal verification result on the still-running
    // run row (simulating a crash right after verify committed and before finishTrackedRun ran).
    await Promise.all([
      fetch(`${workerUrl}/_test/agent-reset/${encodeURIComponent(agentId)}`, { method: "POST" }),
      fetch(`${workerUrl}/_test/lineage-reset/${encodeURIComponent(repo.lineage)}`, { method: "POST" }),
    ]);
    const preRecorded = {
      status: "passed",
      command: `sleep 5 && echo RERAN >> ${markerFile} && echo from-exec`,
      startedAt: Date.now() - 100,
      durationMs: 100,
      exitCode: 0,
      stdout: "already-recorded\n",
      stderr: "",
      stdoutBytes: 17,
      stderrBytes: 0,
      attempts: 1,
    };
    const setRes = await fetch(`${workerUrl}/_test/agent-set-verification/${encodeURIComponent(agentId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId, verification: preRecorded }),
    });
    assert.equal(setRes.status, 200);
    await fetch(`${workerUrl}/_test/agent-wake/${encodeURIComponent(agentId)}`, { method: "POST" });

    const done = await eventually(async () => {
      const r = await call("GET", `/v2/agents/recorded-verifier/runs/${runId}`);
      return ["completed", "failed", "cancelled"].includes(r.body.status) ? r.body : false;
    }, "run to settle with pre-recorded verification");

    assert.equal(done.status, "completed", JSON.stringify(done));
    assert.equal(done.verification?.status, "passed");
    assert.equal(done.verification?.stdout, "already-recorded\n");
    assert.equal(done.verification?.attempts, 1);

    // Must not have emitted any extra terminal run_verification event.
    const events = (await call("GET", `/v2/agents/recorded-verifier/events?runId=${runId}`)).body.events as Array<{
      type: string;
      data?: Record<string, any>;
    }>;
    const verifyEvents = events.filter((e) => e.type === "run_verification");
    assert.equal(verifyEvents.filter((e) => e.data?.status !== "running").length, 0, JSON.stringify(verifyEvents));
    assert.equal(events.filter((e) => e.type === "run_completed").length, 1);

    // Confirm the verifier command did not execute on recovery.
    const probe = await call("POST", "/v2/agents/recorded-verifier/runs", {
      prompt: "Check marker",
      verify: { command: `test ! -e ${markerFile} && echo clean`, timeoutSeconds: 30 },
      wait: true,
    });
    assert.equal(probe.body.verification?.status, "passed", JSON.stringify(probe.body.verification));
    assert.equal(probe.body.verification?.stdout, "clean\n");
  });
});
