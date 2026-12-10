import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type ToolCall } from "@earendil-works/pi-ai";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { normalizeVmPrewarm, VM_PREWARM_MODES } from "../worker/src/lib/vm-prewarm.ts";
import { startLocalCamelfsHarness, teardownAll } from "./helpers/local-camelfs.ts";

const cfHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
          export const env = {};
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => cfHooks.deregister());

const {
  bashToolEnabled,
  PREWARM_MAX_CONCURRENT_AGENTS,
  PREWARM_MAX_UNUSED,
  vmPrewarmAllowed,
} = await import("../worker/src/pi/engine-extensions.ts");
const { wrapStreamsWithOverrides } = await import("../worker/src/pi/models.ts");

/**
 * Lazy VM boot, `sandbox.prewarm: "auto" | "always" | "never"`, streamed `bash` tool-call boot overlap,
 * and zero-VM guarantees for VM-less workers and features.
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "test-sandbox-prewarm-admin";
const VAULT_SECRET = "test-sandbox-prewarm-vault-32b!!";
const DAEMON_TOKEN = "test-sandbox-prewarm-daemon-32b!";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

/**
 * A fake OpenAI-compatible provider that answers no model request until `parties` have arrived, so every run of a burst
 * is provably in flight (holding its tenant slot) at once. A run decides on its prewarm when it takes its slot, before its
 * first model call, so once all `parties` requests are here every decision has been made against a burst that really
 * overlaps. If fewer arrive within `holdMs` it answers anyway and reports how many it saw, so the test fails on that
 * count instead of hanging.
 */
async function startBarrierProvider(parties: number, holdMs = 30_000) {
  let arrived = 0;
  let releasedWith: number | undefined;
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const timer = setTimeout(() => {
    releasedWith ??= arrived;
    release();
  }, holdMs);
  const server: Server = createHttpServer(async (req, res) => {
    for await (const _ of req) {
      // drain the request body
    }
    arrived++;
    if (arrived >= parties && releasedWith === undefined) {
      releasedWith = arrived;
      clearTimeout(timer);
      release();
    }
    await released;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({
        id: "chatcmpl-burst",
        choices: [{ index: 0, delta: { role: "assistant", content: "no bash" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    stats: () => ({ arrived, releasedWith }),
    close: () => {
      clearTimeout(timer);
      release();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startCountingProxy(upstreamUrl: string) {
  const uniqueVms = new Set<string>();
  let mounts = 0;
  let execs = 0;
  const server: Server = createHttpServer(async (req, res) => {
    try {
      const vmId = typeof req.headers["x-camel-vm-id"] === "string" ? req.headers["x-camel-vm-id"] : "";
      const path = req.url ?? "/";
      if (path === "/mount" && req.method === "POST") {
        mounts++;
        if (vmId) uniqueVms.add(vmId);
      } else if (path === "/exec" && req.method === "POST") {
        execs++;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined && !["host", "connection", "content-length"].includes(k)) {
          headers.set(k, Array.isArray(v) ? v.join(", ") : v);
        }
      }
      const up = await fetch(`${upstreamUrl}${path}`, {
        method: req.method,
        headers,
        body: body.length ? new Uint8Array(body) : undefined,
      });
      const buf = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, Object.fromEntries(up.headers));
      res.end(buf);
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502);
        res.end("counting proxy error");
      }
    }
  });
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    stats: () => ({ uniqueVms: uniqueVms.size, mounts, execs }),
    reset: () => {
      uniqueVms.clear();
      mounts = 0;
      execs = 0;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("sandbox.prewarm policy (unit)", () => {
  it("validates sandbox.prewarm values and rejects invalid input with 400 invalid_prewarm_mode", () => {
    assert.deepEqual([...VM_PREWARM_MODES], ["auto", "always", "never"]);
    assert.equal(normalizeVmPrewarm(undefined), null);
    assert.equal(normalizeVmPrewarm(null), null);
    assert.equal(normalizeVmPrewarm("auto"), "auto");
    assert.equal(normalizeVmPrewarm("always"), "always");
    assert.equal(normalizeVmPrewarm("never"), "never");
    for (const bad of ["eager", "off", "on", "", true, false, 1, {}, []]) {
      assert.throws(
        () => normalizeVmPrewarm(bad),
        (err: unknown) =>
          (err as { status?: number; code?: string }).status === 400 &&
          (err as { code?: string }).code === "invalid_prewarm_mode",
      );
    }
  });

  it("bashToolEnabled checks both builtins and builtinTools filtering", () => {
    assert.equal(bashToolEnabled({ builtins: [] }), false);
    assert.equal(bashToolEnabled({ builtins: ["files"] }), false);
    assert.equal(bashToolEnabled({ builtins: ["bash"] }), true);
    assert.equal(bashToolEnabled({ builtins: ["files", "bash"], builtinTools: ["read", "write"] }), false);
    assert.equal(bashToolEnabled({ builtins: ["files", "bash"], builtinTools: ["read", "bash"] }), true);
  });

  it("vmPrewarmAllowed enforces mode, trigger, child, burst, unused, and kill-switch rules", () => {
    const makeEngine = (opts?: { envOff?: boolean; unused?: number; inFlight?: boolean; warmUntil?: number }) => {
      const kv = new Map<string, unknown>();
      if (opts?.unused !== undefined) kv.set("camelfs:prewarm_unused", opts.unused);
      if (opts?.warmUntil !== undefined) kv.set("camelfs:vm_warm_until", opts.warmUntil);
      return {
        vmPrewarm: opts?.inFlight ? Promise.resolve() : null,
        vmWarmUntil: opts?.warmUntil ?? 0,
        host: {
          env: opts?.envOff ? { CAMELFS_PREWARM: "off" } : {},
          ctx: { storage: { kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => kv.set(k, v) } } },
        },
      };
    };

    const baseCfg = { id: "agt_1", builtins: ["files", "bash"] } as never;

    // Default "auto": skips upsert, allows run for single interactive agent, always allows toolcall.
    assert.equal(vmPrewarmAllowed(makeEngine() as never, baseCfg, "upsert"), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, baseCfg, "run", { activeBusyAgents: 1 }), true);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, baseCfg, "run", { activeBusyAgents: PREWARM_MAX_CONCURRENT_AGENTS }), true);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, baseCfg, "run", { activeBusyAgents: PREWARM_MAX_CONCURRENT_AGENTS + 1 }), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, baseCfg, "toolcall", { activeBusyAgents: 50 }), true);

    // Delegated child in "auto": skips upsert and run, still allows streamed toolcall.
    const childCfg = { id: "agt_child", builtins: ["files", "bash"], parentAgentId: "agt_parent" } as never;
    assert.equal(vmPrewarmAllowed(makeEngine() as never, childCfg, "upsert"), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, childCfg, "run", { activeBusyAgents: 1 }), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, childCfg, "toolcall"), true);

    // Exhausted PREWARM_MAX_UNUSED: skips run, still allows streamed toolcall.
    assert.equal(vmPrewarmAllowed(makeEngine({ unused: PREWARM_MAX_UNUSED }) as never, baseCfg, "run"), false);
    assert.equal(vmPrewarmAllowed(makeEngine({ unused: PREWARM_MAX_UNUSED }) as never, baseCfg, "toolcall"), true);

    // "never": blocks all triggers including toolcall.
    const neverCfg = { id: "agt_never", builtins: ["bash"], vmPrewarm: "never" } as never;
    assert.equal(vmPrewarmAllowed(makeEngine() as never, neverCfg, "upsert"), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, neverCfg, "run"), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, neverCfg, "toolcall"), false);

    // "always": allows all triggers even for children, high concurrency, and exhausted unused counter.
    const alwaysChild = { id: "agt_always", builtins: ["bash"], parentAgentId: "agt_p", vmPrewarm: "always" } as never;
    assert.equal(vmPrewarmAllowed(makeEngine({ unused: 10 }) as never, alwaysChild, "upsert"), true);
    assert.equal(vmPrewarmAllowed(makeEngine({ unused: 10 }) as never, alwaysChild, "run", { activeBusyAgents: 50 }), true);
    assert.equal(vmPrewarmAllowed(makeEngine({ unused: 10 }) as never, alwaysChild, "toolcall"), true);

    // Kill-switch CAMELFS_PREWARM=off, builtinTools filtering, in-flight, and warm VM always block.
    assert.equal(vmPrewarmAllowed(makeEngine({ envOff: true }) as never, alwaysChild, "run"), false);
    assert.equal(vmPrewarmAllowed(makeEngine() as never, { id: "agt_f", builtins: ["bash"], builtinTools: ["read"], vmPrewarm: "always" } as never, "run"), false);
    assert.equal(vmPrewarmAllowed(makeEngine({ inFlight: true }) as never, alwaysChild, "toolcall"), false);
    assert.equal(vmPrewarmAllowed(makeEngine({ warmUntil: Date.now() + 60_000 }) as never, alwaysChild, "toolcall"), false);
  });

  it("wrapStreamsWithOverrides fires onToolCallStart on toolcall_start before toolcall_delta/end and deduplicates", async () => {
    const events: Array<{ at: number; kind: string; name?: string }> = [];
    const model: Model<"openai-responses"> = {
      id: "gpt-test",
      name: "Test",
      api: "openai-responses",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4096,
    };

    const innerStream = () => {
      const s = createAssistantMessageEventStream();
      void (async () => {
        const callBlock: ToolCall = { type: "toolCall", id: "call_1", name: "bash", arguments: {} };
        const finalMsg: AssistantMessage = {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo hi" } }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse",
          timestamp: Date.now(),
        };
        const partial: AssistantMessage = { ...finalMsg, content: [callBlock] };
        s.push({ type: "start", partial: { ...partial, content: [] } });
        s.push({ type: "toolcall_start", contentIndex: 0, partial });
        // Simulate model streaming command arguments over 120 ms while VM boots in parallel.
        await sleep(120);
        s.push({ type: "toolcall_delta", contentIndex: 0, delta: '{"command":"echo hi"}', partial });
        s.push({ type: "toolcall_end", contentIndex: 0, toolCall: finalMsg.content[0] as ToolCall, partial: finalMsg });
        s.push({ type: "done", reason: "toolUse", message: finalMsg });
        s.end(finalMsg);
      })();
      return s;
    };

    const wrapped = wrapStreamsWithOverrides(
      { stream: innerStream, streamSimple: innerStream },
      () => ({ apiKey: "test-key" }),
      {
        tenantId: "tnt_1",
        mediaBucket: undefined,
        onToolCallStart: (name) => {
          events.push({ at: Date.now(), kind: "observer", name });
        },
      },
    );

    const out = wrapped.streamSimple(model, { messages: [] } as never);
    for await (const ev of out) {
      if (ev.type === "toolcall_start" || ev.type === "toolcall_end") {
        events.push({ at: Date.now(), kind: ev.type });
      }
    }

    const observerEvents = events.filter((e) => e.kind === "observer");
    assert.equal(observerEvents.length, 1, "deduplicated across start/delta/end");
    assert.equal(observerEvents[0]!.name, "bash");
    const endEvent = events.find((e) => e.kind === "toolcall_end")!;
    assert.ok(
      endEvent.at - observerEvents[0]!.at >= 90,
      `onToolCallStart should fire at toolcall_start before toolcall_end (gap=${endEvent.at - observerEvents[0]!.at}ms)`,
    );
  });
});

describe("sandbox.prewarm & zero-VM workers (E2E with local camelfsd)", () => {
  let tempDir: string;
  let containers: Awaited<ReturnType<typeof startLocalCamelfsHarness>>;
  let proxy: Awaited<ReturnType<typeof startCountingProxy>>;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-v2-prewarm-"));
    chmodSync(tempDir, 0o711);
    const binPath = join(tempDir, "camelfs-cf-containerd");
    execFileSync("go", ["build", "-o", binPath, "./cmd/camelfs-cf-containerd"], { cwd: join(ROOT, "camelfsd"), stdio: "pipe" });
    containers = await startLocalCamelfsHarness({
      binaryPath: binPath,
      dataDir: tempDir,
      controlToken: DAEMON_TOKEN,
      readBlob: (vmId, hash) => fetch(`${workerUrl}/_test/container-blobs/${encodeURIComponent(vmId)}/${hash}`),
    });
    proxy = await startCountingProxy(containers.controlUrl);
    const workerPort = await getFreePort();
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const baseConfig = JSON.parse(readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    const testConfigPath = join(tempDir, "wrangler.prewarm-test.json");
    writeFileSync(
      testConfigPath,
      JSON.stringify(
        {
          ...baseConfig,
          name: "camelrun-v2-sandbox-prewarm-test",
          compatibility_date: "2026-11-05",
          main: join(ROOT, "tests/fixtures/camelfs-container-worker.ts"),
          vars: {
            ADMIN_SECRET,
            VAULT_SECRET,
            CAMELFS_BACKEND: "cloudflare",
            ALLOW_MOCK_MODELS: "1",
            CAMELFS_URL: "",
            CAMELFS_CONTAINER_URL: proxy.url,
            CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
            CAMELFS_CONTAINER_INSTANCE: "standard-2",
            CAMELFS_PREWARM: "on",
            CAMELFS_VM_IDLE_TIMEOUT_S: "15",
            CAMELFS_TEST_HOOKS: "true",
            DEFAULT_MODEL: "mock/default",
          },
          r2_buckets: [...(baseConfig.r2_buckets ?? []), { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-prewarm-test" }],
          durable_objects: {
            bindings: [
              ...(baseConfig.durable_objects?.bindings ?? []).map((b: { name?: string }) =>
                b.name === "CODEMODE_SANDBOX" ? { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" } : b,
              ),
              { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
              { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
            ],
          },
          migrations: [
            { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO"] },
            { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
          ],
        },
        null,
        2,
      ),
    );
    worker = await unstable_startWorker({
      config: testConfigPath,
      dev: { persist: join(tempDir, "wrangler-state"), server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    await waitForHealth(`${workerUrl}/healthz`);
  });

  after(() =>
    teardownAll([
      ["dispose worker", () => worker?.dispose()],
      ["close proxy", () => proxy?.close()],
      ["stop containers", () => containers?.close()],
      ["remove tempDir", () => tempDir && rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 })],
    ]),
  );

  async function tenant(name: string) {
    const { apiKey } = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 50 });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${workerUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    return { apiKey, call };
  }

  it("validates, stores, inherits from definitions, and clears sandbox.prewarm via API", async () => {
    const { call } = await tenant("prewarm-api");
    const badDef = await call("PUT", "/v2/definitions/bad-pw", { model: "mock/default", sandbox: { prewarm: "eager" } });
    assert.equal(badDef.status, 400);
    assert.equal(badDef.body.error.code, "invalid_prewarm_mode");

    const badAgt = await call("PUT", "/v2/agents/bad-pw", { model: "mock/default", sandbox: { prewarm: 123 } });
    assert.equal(badAgt.status, 400);
    assert.equal(badAgt.body.error.code, "invalid_prewarm_mode");
    assert.equal((await call("GET", "/v2/agents/bad-pw")).status, 404);

    // Definition inheritance and override.
    assert.equal((await call("PUT", "/v2/definitions/worker-never", { model: "mock/default", builtins: ["files", "bash"], sandbox: { prewarm: "never" } })).status, 200);
    const created = await call("PUT", "/v2/agents/from-def-never", { definition: "worker-never" });
    assert.equal(created.status, 201);
    assert.equal(created.body.sandbox.prewarm, "never");
    assert.equal((await call("GET", "/v2/agents/from-def-never")).body.sandbox.prewarm, "never");

    // Replacing sandbox without prewarm clears it back to absent (effective default "auto").
    const cleared = await call("PUT", "/v2/agents/from-def-never", { sandbox: null });
    assert.equal(cleared.status, 200);
    assert.equal("prewarm" in cleared.body.sandbox, false);
    assert.equal("prewarm" in (await call("GET", "/v2/agents/from-def-never")).body.sandbox, false);
  });

  it("VM-less workers and non-exec features boot zero VMs (pure model, files, codemode, builtinTools, services, run_files)", async () => {
    const { call } = await tenant("zero-vm-audit");
    proxy.reset();

    // 1. Pure model
    assert.equal((await call("PUT", "/v2/agents/vmless-pure", { model: "mock/default", builtins: [] })).status, 201);
    assert.equal((await call("POST", "/v2/agents/vmless-pure/runs", { prompt: "hello", wait: true })).body.status, "completed");

    // 2. File tools + repo ops (write, read, list_files, grep_files, repo_history, repo_checkpoint)
    assert.equal((await call("PUT", "/v2/agents/vmless-files", { model: "mock/default", builtins: ["files"] })).status, 201);
    const fileRun = await call("POST", "/v2/agents/vmless-files/runs", {
      prompt: `[CALL:write({"path":"notes.txt","content":"hello zero vm"})] [CALL:read({"path":"notes.txt"})] [CALL:list_files({})] [CALL:grep_files({"pattern":"zero"})] [CALL:repo_history({})]`,
      wait: true,
    });
    assert.equal(fileRun.body.status, "completed");

    // 3. Codemode + fs.*
    assert.equal((await call("PUT", "/v2/agents/vmless-cm", { model: "mock/default", builtins: ["codemode", "files"] })).status, 201);
    const cmCode = `await fs.writeFile("cm.txt", "from codemode"); return await fs.readFile("cm.txt");`;
    const cmRun = await call("POST", "/v2/agents/vmless-cm/runs", {
      prompt: `[CALL:codemode(${JSON.stringify({ code: cmCode })})]`,
      wait: true,
    });
    assert.equal(cmRun.body.status, "completed");

    // 4. bash in builtins but filtered out via builtinTools -> no prewarm VM
    assert.equal(
      (await call("PUT", "/v2/agents/vmless-filtered", { model: "mock/default", builtins: ["files", "bash"], builtinTools: ["read"], sandbox: { prewarm: "always" } })).status,
      201,
    );
    assert.equal((await call("POST", "/v2/agents/vmless-filtered/runs", { prompt: "hi", wait: true })).body.status, "completed");

    // 5. sandbox.services without bash/exec -> no VM booted
    assert.equal(
      (await call("PUT", "/v2/agents/vmless-svc", {
        model: "mock/default",
        builtins: ["files"],
        sandbox: { services: [{ name: "bg", command: "sleep 60" }] },
      })).status,
      201,
    );
    assert.equal((await call("POST", "/v2/agents/vmless-svc/runs", { prompt: "hi", wait: true })).body.status, "completed");

    // 6. run_files attachment on a files-only agent -> reads directly from CamelfsLineageDO, 0 VMs
    const agtState = await call("GET", "/v2/agents/vmless-files");
    const repoId = agtState.body.repoId;
    const writeRes = await call("POST", `/v2/repos/${repoId}/write`, {
      puts: [{ path: "attach.txt", content: "attachment body" }],
      message: "seed attachment",
    });
    assert.equal(writeRes.status, 200);
    const attachRun = await call("POST", "/v2/agents/vmless-files/runs", {
      prompt: "read attachment",
      files: [{ path: "attach.txt", commit: writeRes.body.commit, contentType: "text/plain" }],
      wait: true,
    });
    assert.equal(attachRun.body.status, "completed");

    await sleep(800);
    assert.deepEqual(proxy.stats(), { uniqueVms: 0, mounts: 0, execs: 0 }, "no VM-less feature should boot a VM");
  });

  it("delegated children boot zero VMs when not exec'ing and exact VMs for children that exec", async () => {
    const { call } = await tenant("delegate-lazy");
    assert.equal((await call("PUT", "/v2/definitions/bash-child", { model: "mock/default", builtins: ["files", "bash"] })).status, 200);
    assert.equal((await call("PUT", "/v2/agents/leader", { model: "mock/default", builtins: ["codemode", "delegate"], delegate: { maxParallel: 8 } })).status, 201);

    // 4 delegated children with bash builtin, 0 exec -> 0 VMs
    proxy.reset();
    const noExecCode = `
      const out = await Promise.all([0, 1, 2, 3].map(i =>
        tools.delegate({ key: "child-noexec-" + i, definition: "bash-child", prompt: "just answer " + i })
      ));
      return out.map(r => r.status);
    `;
    const r0 = await call("POST", "/v2/agents/leader/runs", {
      prompt: `[CALL:codemode(${JSON.stringify({ code: noExecCode })})]`,
      wait: true,
    });
    assert.equal(r0.body.status, "completed");
    await sleep(800);
    assert.deepEqual(proxy.stats(), { uniqueVms: 0, mounts: 0, execs: 0 }, "0 exec delegated children must boot 0 VMs");

    // 4 delegated children where only 1 calls bash -> exact 1 VM
    proxy.reset();
    const oneExecCode = `
      const tag = "[CA" + "LL:bash";
      const out = await Promise.all([0, 1, 2, 3].map(i =>
        tools.delegate({
          key: "child-mix-" + i,
          definition: "bash-child",
          prompt: i === 0 ? tag + ' {"command":"echo only-one"}]' : "no bash " + i,
        })
      ));
      return out.map(r => r.status);
    `;
    const r1 = await call("POST", "/v2/agents/leader/runs", {
      prompt: `[CALL:codemode(${JSON.stringify({ code: oneExecCode })})]`,
      wait: true,
    });
    assert.equal(r1.body.status, "completed");
    await sleep(800);
    assert.deepEqual(proxy.stats(), { uniqueVms: 1, mounts: 1, execs: 1 }, "only the single child that exec'd should boot a VM");

    // A definition that explicitly opts into sandbox.prewarm: "always" overrides child suppression.
    proxy.reset();
    assert.equal((await call("PUT", "/v2/definitions/bash-always", { model: "mock/default", builtins: ["files", "bash"], sandbox: { prewarm: "always" } })).status, 200);
    const alwaysCode = `return await tools.delegate({ key: "child-always-0", definition: "bash-always", prompt: "no bash" });`;
    const r2 = await call("POST", "/v2/agents/leader/runs", {
      prompt: `[CALL:codemode(${JSON.stringify({ code: alwaysCode })})]`,
      wait: true,
    });
    assert.equal(r2.body.status, "completed");
    await sleep(800);
    assert.equal(proxy.stats().uniqueVms, 1, 'definition sandbox.prewarm: "always" should prewarm even for a child');
  });

  it("standalone modes: never (0 VMs until exec), always (upsert prewarm), auto (no upsert, fast interactive run prewarm, burst suppression)", async () => {
    const { call } = await tenant("standalone-modes");

    // 1. "never": 0 VMs on upsert and non-bash run; boots lazily on bash.
    proxy.reset();
    assert.equal((await call("PUT", "/v2/agents/mode-never", { model: "mock/default", builtins: ["files", "bash"], sandbox: { prewarm: "never" } })).status, 201);
    await sleep(400);
    assert.equal(proxy.stats().uniqueVms, 0, "never: 0 VMs on upsert");
    assert.equal((await call("POST", "/v2/agents/mode-never/runs", { prompt: "hello", wait: true })).body.status, "completed");
    await sleep(400);
    assert.equal(proxy.stats().uniqueVms, 0, "never: 0 VMs on non-bash run");
    const lazyBash = await call("POST", "/v2/agents/mode-never/runs", { prompt: `[CALL:bash({"command":"echo lazy"})]`, wait: true });
    assert.equal(lazyBash.body.status, "completed");
    assert.equal(proxy.stats().uniqueVms, 1, "never: boots lazily on first bash");
    assert.equal(proxy.stats().execs, 1);

    // 2. "always": boots immediately on upsert before any run.
    proxy.reset();
    assert.equal((await call("PUT", "/v2/agents/mode-always", { model: "mock/default", builtins: ["files", "bash"], sandbox: { prewarm: "always" } })).status, 201);
    const deadline = Date.now() + 5_000;
    while (proxy.stats().uniqueVms < 1 && Date.now() < deadline) await sleep(50);
    assert.equal(proxy.stats().uniqueVms, 1, "always: boots VM eagerly on upsert");

    // 3. Default "auto": 0 VMs on upsert; prewarms on single interactive run so [DELAY:500] first bash has vmBootMs === 0.
    proxy.reset();
    assert.equal((await call("PUT", "/v2/agents/mode-auto", { model: "mock/default", builtins: ["files", "bash"] })).status, 201);
    await sleep(400);
    assert.equal(proxy.stats().uniqueVms, 0, "auto: 0 VMs on upsert");
    const fastBash = await call("POST", "/v2/agents/mode-auto/runs", {
      prompt: `[DELAY:500] [CALL:bash({"command":"echo fast"})]`,
      wait: true,
    });
    assert.equal(fastBash.body.status, "completed");
    assert.equal(fastBash.body.usage.vmBootMs ?? 0, 0, "auto: interactive run prewarm hides boot behind 500 ms model call");
    assert.equal(proxy.stats().uniqueVms, 1);

    // 4. Concurrent burst in default "auto": 8 simultaneous non-bash workers suppress speculative prewarm once active > 3.
    // Each run's model call is held until all 8 are in flight, so the 8 runs really overlap however slowly a loaded runner
    // admits them: the k-th run to take a slot sees k busy agents, so exactly the first PREWARM_MAX_CONCURRENT_AGENTS
    // prewarm. (With a fixed [DELAY:400] model, an early run could finish before a late one was admitted; that late
    // run then rightly prewarmed, and CI saw 4 VMs.)
    const barrier = await startBarrierProvider(8);
    try {
      assert.equal(
        (await call("PUT", "/v2/providers/openrouter", { apiKey: "fake-openrouter-key", baseUrl: `${barrier.url}/v1` })).status,
        200,
      );
      proxy.reset();
      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          call("PUT", `/v2/agents/burst-${i}`, { model: "openrouter/deepseek/deepseek-v4.1-flash", builtins: ["files", "bash"] }),
        ),
      );
      assert.equal(proxy.stats().uniqueVms, 0, "auto: 0 VMs on bulk upsert");
      const burstRuns = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          call("POST", `/v2/agents/burst-${i}/runs`, { prompt: `no bash ${i}`, wait: true }),
        ),
      );
      assert.deepEqual(barrier.stats(), { arrived: 8, releasedWith: 8 }, "all 8 burst runs were in flight at once");
      assert.ok(burstRuns.every((r) => r.body.status === "completed"), JSON.stringify(burstRuns.map((r) => r.body.status)));
      // Every prewarm decision was made before the barrier released; wait only for the allowed prewarms' boots to land.
      const deadline = Date.now() + 10_000;
      while (proxy.stats().uniqueVms < PREWARM_MAX_CONCURRENT_AGENTS && Date.now() < deadline) await sleep(50);
      assert.equal(
        proxy.stats().uniqueVms,
        PREWARM_MAX_CONCURRENT_AGENTS,
        `burst of 8 overlapping non-bash runs should prewarm exactly the first ${PREWARM_MAX_CONCURRENT_AGENTS} admitted, got ${proxy.stats().uniqueVms}`,
      );
    } finally {
      await barrier.close();
    }
  });

  it("wf.map over 20 ephemeral workers with bash builtin and 0 exec boots 0 VMs; exec and prewarm:'always' behave as configured", async () => {
    const { call } = await tenant("wf-map-lazy");
    assert.equal(
      (await call("PUT", "/v2/definitions/wf-bash-worker", { model: "mock/default", builtins: ["files", "bash"] })).status,
      200,
    );
    assert.equal(
      (await call("PUT", "/v2/agents/wf-orchestrator", { model: "mock/default", builtins: ["workflows"] })).status,
      201,
    );

    // 1. 20 ephemeral workers with bash builtin, 0 exec -> 0 VMs
    proxy.reset();
    const wfZero = await call("POST", "/v2/agents/wf-orchestrator/workflows", {
      code: `
        const items = Array.from({ length: 20 }, (_, i) => i);
        const results = await wf.map(
          items,
          (i) => wf.run({ definition: "wf-bash-worker" }, "classify item " + i),
          { concurrency: 10 },
        );
        return { count: results.length, ok: results.filter(r => r.status === "completed").length };
      `,
    });
    assert.equal(wfZero.status, 200, JSON.stringify(wfZero.body));
    assert.equal(wfZero.body.status, "completed");
    assert.deepEqual(wfZero.body.result, { count: 20, ok: 20 });
    await sleep(1_000);
    assert.deepEqual(
      proxy.stats(),
      { uniqueVms: 0, mounts: 0, execs: 0 },
      "20 wf.map ephemeral bash workers with 0 exec must boot 0 VMs",
    );

    // 2. 4 ephemeral workers where only 1 calls bash -> exact 1 VM
    proxy.reset();
    const wfOneExec = await call("POST", "/v2/agents/wf-orchestrator/workflows", {
      code: `
        const tag = "[CA" + "LL:bash";
        const results = await wf.map(
          [0, 1, 2, 3],
          (i) => wf.run(
            { config: { model: "mock/default", builtins: ["files", "bash"] } },
            i === 0 ? tag + ' {"command":"echo wf-exec-0"}]' : "no bash " + i,
          ),
          { concurrency: 4 },
        );
        return { count: results.length, ok: results.filter(r => r.status === "completed").length };
      `,
    });
    assert.equal(wfOneExec.status, 200, JSON.stringify(wfOneExec.body));
    assert.equal(wfOneExec.body.status, "completed");
    assert.deepEqual(wfOneExec.body.result, { count: 4, ok: 4 });
    await sleep(800);
    assert.deepEqual(
      proxy.stats(),
      { uniqueVms: 1, mounts: 1, execs: 1 },
      "only the single wf.map ephemeral worker that exec'd should boot a VM",
    );

    // 3. Explicit sandbox.prewarm: "always" on an ephemeral worker overrides swarm child suppression.
    proxy.reset();
    const wfAlways = await call("POST", "/v2/agents/wf-orchestrator/workflows", {
      code: `
        const r = await wf.run(
          { config: { model: "mock/default", builtins: ["files", "bash"], sandbox: { prewarm: "always" } } },
          "no bash",
          { keepAgent: true },
        );
        return { status: r.status };
      `,
    });
    assert.equal(wfAlways.status, 200, JSON.stringify(wfAlways.body));
    assert.equal(wfAlways.body.status, "completed");
    const deadline = Date.now() + 5_000;
    while (proxy.stats().uniqueVms < 1 && Date.now() < deadline) await sleep(50);
    assert.equal(proxy.stats().uniqueVms, 1, 'explicit sandbox.prewarm: "always" on wf.run worker should prewarm');
  });
});
