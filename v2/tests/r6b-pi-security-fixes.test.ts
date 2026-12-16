import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { unstable_startWorker } from "wrangler";
import { BrowserBlockedUrlError } from "../worker/src/browser.ts";
import { EGRESS_DEADLINES, ResponseTooLargeError } from "../worker/src/lib/egress.ts";
import { McpRedirectError } from "../worker/src/lib/mcp-redirect.ts";
import { discoverMcpTools, invokeMcpTool } from "../worker/src/mcp.ts";
import {
  createCodemodeFsGlobals,
  executeWebFetch,
  executeWebhookTool,
} from "../worker/src/pi/tool-guards.ts";
import { createCamelFsExecutionEnv } from "../worker/src/pi/camelfs-env.ts";
import {
  createCamelRunDelegateExtension,
  createCamelRunMcpExtension,
  createSafeMcpFetch,
} from "../worker/src/pi/extensions.ts";
import { getSkillStore } from "../worker/src/skills.ts";
import { createFakeR2Bucket } from "./helpers/fake-r2.ts";
import { FakeToolRuntime, runOnce } from "./helpers/fake-tool-api.ts";

const fakeApi = () => new FakeToolRuntime().api();
import { ApiError, type AgentConfig, type Env } from "../worker/src/types.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ADMIN_SECRET = "fixture-r6b-admin-secret";
const VAULT_SECRET = "fixture-r6b-vault-secret-32-bytes!!";
const DAEMON_TOKEN = "fixture-r6b-camelfs-daemon-token-32b";

function makeBaseAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: "agt_r6b_test",
    tenantId: "tnt_r6b",
    key: "agent-r6b",
    model: "mock/default",
    instructions: "Test agent",
    builtins: ["files"],
    tools: [],
    mcpServers: [],
    queue: { mode: "each", windowMs: 0 },
    repoId: null,
    lineage: null,
    branch: "refs/heads/main",
    spendLimitUsd: 1,
    idleTtlSeconds: 300,
    dreaming: { enabled: false, idleSeconds: 3600 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

// ============================================================================
// Fix 1 (P1): Virtual /.skills/ path must not leak unattached tenant skills
// ============================================================================
test("Fix 1 (unit): resolveSkillFile denies unattached tenant skills when getResolvedSkills is provided", async () => {
  const env = { MEDIA_BUCKET: createFakeR2Bucket() } as unknown as Env;
  const store = getSkillStore(env);
  await store.upsertSkill("tnt_r6b", "internal/secret-runbook", {
    description: "Secret runbook",
    markdown: "# Top Secret\nAPI_KEY=super-secret-value\n",
    files: { "references/creds.txt": "password=do-not-leak" },
  });
  await store.upsertSkill("tnt_r6b", "public/attached-guide", {
    description: "Attached guide",
    markdown: "# Attached Guide\nSafe content.\n",
    files: { "references/api.md": "public docs" },
  });

  // Agent with builtins: ["files"] and skills: [] (empty resolved skills)
  const unattachedEnv = createCamelFsExecutionEnv({
    env,
    tenantId: "tnt_r6b",
    agentId: "agt_no_skills",
    ensureRepo: async () => {
      throw new Error("ensureRepo must not be called for virtual skills paths");
    },
    getResolvedSkills: async () => [],
  });

  for (const probePath of [
    "/.skills/internal/secret-runbook/SKILL.md",
    "/.skills/internal/secret-runbook/references/creds.txt",
    "/.skills/internal/secret-runbook",
    "/workspace/.skills/internal/secret-runbook/SKILL.md",
    "/bot/.skills/internal/secret-runbook/SKILL.md",
  ]) {
    const readRes = await unattachedEnv.readTextFile(probePath, BACKGROUND_CONTEXT);
    assert.equal(readRes.ok, false, `Expected readTextFile(${probePath}) to fail`);
    if (!readRes.ok) {
      assert.equal(readRes.error.code, "not_found", `Expected not_found for ${probePath}`);
    }
    const statRes = await unattachedEnv.fileInfo(probePath, BACKGROUND_CONTEXT);
    assert.equal(statRes.ok, false, `Expected fileInfo(${probePath}) to fail`);
    if (!statRes.ok) {
      assert.equal(statRes.error.code, "not_found", `Expected not_found on fileInfo(${probePath})`);
    }
  }

  // Agent with only "public/attached-guide" attached can read it, but NOT "internal/secret-runbook"
  const attachedRecord = (await store.getSkill("tnt_r6b", "public/attached-guide"))!;
  const scopedEnv = createCamelFsExecutionEnv({
    env,
    tenantId: "tnt_r6b",
    agentId: "agt_one_skill",
    ensureRepo: async () => {
      throw new Error("ensureRepo must not be called");
    },
    getResolvedSkills: async () => [attachedRecord],
  });

  const allowed = await scopedEnv.readTextFile("/.skills/public/attached-guide/SKILL.md", BACKGROUND_CONTEXT);
  assert.equal(allowed.ok, true);
  if (allowed.ok) assert.match(allowed.value, /Safe content/);

  const denied = await scopedEnv.readTextFile("/.skills/internal/secret-runbook/SKILL.md", BACKGROUND_CONTEXT);
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error.code, "not_found");
});

// ============================================================================
// Fix 2 (P1): codemode fs.* host globals require builtins: ["files"]
// ============================================================================
test("Fix 2 (unit): codemode fs.readFile, fs.writeFile, fs.readdir reject when 'files' builtin is not enabled", async () => {
  let repoCalls = 0;
  let currentCfg = makeBaseAgentConfig({ builtins: ["codemode"] });

  const globals = createCodemodeFsGlobals({
    env: {} as Env,
    getConfig: () => currentCfg,
    ensureAgentRepository: async () => {
      repoCalls++;
      return { repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" };
    },
    onFilesChanged: () => {},
    onRepoCommit: async () => {},
  });

  const byName = new Map(globals.map((g) => [g.name, g]));
  assert.ok(byName.has("fs.readFile"));
  assert.ok(byName.has("fs.writeFile"));
  assert.ok(byName.has("fs.readdir"));

  const isToolNotEnabled = (err: unknown): boolean =>
    err instanceof ApiError &&
    err.status === 403 &&
    err.code === "tool_not_enabled" &&
    /files/.test(err.message);

  // builtins: ["codemode"] (no "files") -> all 3 rejected before touching repo
  await assert.rejects(
    () => byName.get("fs.readFile")!.execute(["secret.txt"], {} as never, BACKGROUND_CONTEXT),
    isToolNotEnabled,
  );
  await assert.rejects(
    () => byName.get("fs.writeFile")!.execute(["pwn.txt", "data"], {} as never, BACKGROUND_CONTEXT),
    isToolNotEnabled,
  );
  await assert.rejects(
    () => byName.get("fs.readdir")!.execute([""], {} as never, BACKGROUND_CONTEXT),
    isToolNotEnabled,
  );
  assert.equal(repoCalls, 0, "ensureAgentRepository must not be called when 'files' builtin is disabled");

  // builtins: [] -> also rejected
  currentCfg = makeBaseAgentConfig({ builtins: [] });
  await assert.rejects(
    () => byName.get("fs.readFile")!.execute(["secret.txt"], {} as never, BACKGROUND_CONTEXT),
    isToolNotEnabled,
  );
  assert.equal(repoCalls, 0);

  // builtins: ["codemode", "files"] -> gate passes and reaches ensureAgentRepository
  currentCfg = makeBaseAgentConfig({ builtins: ["codemode", "files"] });
  await assert.rejects(
    () => byName.get("fs.readFile")!.execute(["ok.txt"], {} as never, BACKGROUND_CONTEXT),
    (err: unknown) => !(err instanceof ApiError && err.code === "tool_not_enabled"),
  );
  assert.equal(repoCalls, 1, "ensureAgentRepository should be invoked once 'files' builtin is enabled");
});

// ============================================================================
// Fix 3 (P1): SSRF, redirects, deadlines, and bounded reads
// ============================================================================
test("Fix 3 (unit): web_fetch blocks SSRF URLs, redirect-to-loopback, excess hops, and oversized bodies", async () => {
  let fetchCalls = 0;
  const neverCalledFetch = async () => {
    fetchCalls++;
    return new Response("should not be reached");
  };

  for (const blocked of [
    "http://127.0.0.1:8787/admin",
    "http://localhost/secret",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/internal",
    "http://192.168.1.1/",
    "http://[::1]:8080/",
    "http://[::ffff:127.0.0.1]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://redis:6379/",
    "file:///etc/passwd",
    "https://user:pass@example.com/",
  ]) {
    await assert.rejects(
      () => executeWebFetch({ url: blocked }, { fetcher: neverCalledFetch }),
      BrowserBlockedUrlError,
      `web_fetch should block ${blocked}`,
    );
  }
  assert.equal(fetchCalls, 0, "blocked URLs must fail before calling fetch");

  // Redirect from public URL to loopback/metadata is blocked before following hop
  const visited: string[] = [];
  await assert.rejects(
    () =>
      executeWebFetch(
        { url: "https://public.example.com/start" },
        {
          fetcher: async (input, init) => {
            assert.equal(init?.redirect, "manual");
            assert.ok(init?.signal instanceof AbortSignal, "must pass timeout/deadline AbortSignal");
            visited.push(String(input));
            return new Response(null, {
              status: 302,
              headers: { location: "http://127.0.0.1:8787/internal" },
            });
          },
        },
      ),
    BrowserBlockedUrlError,
  );
  assert.deepEqual(visited, ["https://public.example.com/start"]);

  // Valid public redirect succeeds and reports finalUrl
  visited.length = 0;
  const okRes = await executeWebFetch(
    { url: "https://public.example.com/old", maxChars: 50 },
    {
      fetcher: async (input) => {
        visited.push(String(input));
        if (String(input).endsWith("/old")) {
          return new Response(null, { status: 301, headers: { location: "/new" } });
        }
        return new Response("hello world", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    },
  );
  assert.deepEqual(visited, ["https://public.example.com/old", "https://public.example.com/new"]);
  assert.equal(okRes.url, "https://public.example.com/new");
  assert.equal(okRes.body, "hello world");
  assert.equal(okRes.truncated, false);

  // Excessive redirects (> 5 hops) rejected
  await assert.rejects(
    () =>
      executeWebFetch(
        { url: "https://public.example.com/loop" },
        {
          fetcher: async () =>
            new Response(null, { status: 302, headers: { location: "https://public.example.com/loop" } }),
        },
      ),
    (err: unknown) => err instanceof TypeError && String(err.cause).includes("exceeded maximum"),
  );

  // Oversized streaming body (5 MiB) truncates cleanly to maxChars and cancels stream early without throwing
  let pulls = 0;
  let cancelled = false;
  const bigChunk = new TextEncoder().encode("a".repeat(1024));
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      if (pulls > 5120) {
        controller.close();
        return;
      }
      controller.enqueue(bigChunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const truncRes = await executeWebFetch(
    { url: "https://public.example.com/big", maxChars: 100 }, // maxBytes = 400
    {
      fetcher: async () =>
        new Response(bigStream, {
          status: 200,
          headers: { "content-type": "text/html", "content-length": String(5 * 1024 * 1024) },
        }),
    },
  );
  assert.equal(truncRes.status, 200);
  assert.equal(truncRes.body.length, 100);
  assert.equal(truncRes.body, "a".repeat(100));
  assert.equal(truncRes.truncated, true);
  assert.equal(cancelled, true, "stream must be cancelled once maxBytes is reached");
  assert.ok(pulls <= 2, `Expected stream to cancel early, got ${pulls} pulls`);

  // Normal webpage > 64 KiB (100 KiB) truncates cleanly to default 16,000 chars without throwing
  const normalPage = "x".repeat(100 * 1024);
  const pageRes = await executeWebFetch(
    { url: "https://public.example.com/article" },
    { fetcher: async () => new Response(normalPage, { status: 200, headers: { "content-type": "text/html" } }) },
  );
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.body.length, 16_000);
  assert.equal(pageRes.truncated, true);
});

test("Fix 3 (unit): custom HTTP webhook tools block SSRF in prod, block redirects, and bound response bodies", async () => {
  const prodEnv = { CAMELFS_BACKEND: "cloudflare" } as const;
  let calls = 0;
  const neverFetch = async () => {
    calls++;
    return new Response("{}");
  };

  for (const blocked of [
    "http://127.0.0.1:8787/hook",
    "https://10.0.0.1/hook",
    "https://169.254.169.254/latest/meta-data/",
    "https://metadata.google.internal/hook",
    "http://hooks.example.com/plain-http",
  ]) {
    await assert.rejects(
      () =>
        executeWebhookTool(
          { name: "my_hook", description: "hook", url: blocked },
          { callId: "c1", agentId: "agt_1", runId: "run_1", name: "my_hook", args: {} },
          { env: prodEnv, agentId: "agt_1", runId: "run_1", fetcher: neverFetch },
        ),
      (err: unknown) => err instanceof ApiError && err.code === "invalid_webhook_url",
      `webhook tool should block ${blocked} in prod`,
    );
  }
  assert.equal(calls, 0);

  // Dev/test env allows 127.0.0.1 for local test servers
  const devResult = await executeWebhookTool(
    { name: "local_hook", description: "hook", url: "http://127.0.0.1:4321/hook" },
    { callId: "c1", agentId: "agt_1", runId: "run_1", name: "local_hook", args: { x: 1 } },
    {
      env: {},
      agentId: "agt_1",
      runId: "run_1",
      fetcher: async (_input, init) => {
        assert.equal(init?.redirect, "manual");
        assert.ok(init?.signal instanceof AbortSignal);
        return new Response(JSON.stringify({ ok: true }));
      },
    },
  );
  assert.deepEqual(devResult, { ok: true });

  // Redirects rejected even from public HTTPS URL
  await assert.rejects(
    () =>
      executeWebhookTool(
        { name: "redir_hook", description: "hook", url: "https://hooks.example.com/start" },
        { callId: "c1", agentId: "agt_1", runId: "run_1", name: "redir_hook", args: {} },
        {
          env: prodEnv,
          agentId: "agt_1",
          runId: "run_1",
          fetcher: async () =>
            new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8787/internal" } }),
        },
      ),
    (err: unknown) => err instanceof TypeError && String(err.cause).includes("unexpected redirect"),
  );

  // Oversized response rejected
  await assert.rejects(
    () =>
      executeWebhookTool(
        { name: "huge_hook", description: "hook", url: "https://hooks.example.com/big" },
        { callId: "c1", agentId: "agt_1", runId: "run_1", name: "huge_hook", args: {} },
        {
          env: prodEnv,
          agentId: "agt_1",
          runId: "run_1",
          fetcher: async () =>
            new Response("x".repeat(16), {
              status: 200,
              headers: { "content-length": String(EGRESS_DEADLINES.toolWebhookBytes + 1) },
            }),
        },
      ),
    ResponseTooLargeError,
  );
});

test("Fix 3 (unit): external MCP servers block SSRF in prod, block redirects, and bound response bodies", async (t) => {
  const prodEnv = {
    CAMELFS_BACKEND: "cloudflare",
    ALLOW_MOCK_MODELS: "1",
    VAULT_SECRET,
  } as unknown as Env;
  const baseAgent = makeBaseAgentConfig();

  // Both unsigned and signed MCP servers reject loopback/private/internal URLs in production
  for (const blockedUrl of [
    "http://127.0.0.1:8787/mcp",
    "https://10.0.0.1/mcp",
    "https://169.254.169.254/mcp",
    "https://mcp.internal/rpc",
  ]) {
    await assert.rejects(
      () =>
        discoverMcpTools(prodEnv, {
          ...baseAgent,
          mcpServers: [{ name: "bad_unsigned", url: blockedUrl }],
        }),
      (err: unknown) => err instanceof ApiError && err.code === "invalid_webhook_url",
      `discoverMcpTools (unsigned) should block ${blockedUrl}`,
    );

    await assert.rejects(
      () =>
        discoverMcpTools(prodEnv, {
          ...baseAgent,
          mcpServers: [{ name: "bad_signed", url: blockedUrl, auth: { type: "runtime" } }],
        }),
      (err: unknown) => err instanceof ApiError && err.code === "invalid_webhook_url",
      `discoverMcpTools (signed) should block ${blockedUrl}`,
    );

    await assert.rejects(
      () =>
        createCamelRunMcpExtension({
          env: prodEnv,
          agent: {
            ...baseAgent,
            mcpServers: [{ name: "bad_streamable", url: blockedUrl }],
          },
          fetch: async () => {
            throw new Error("fetch must never be invoked for blocked MCP URL");
          },
        }),
      (err: unknown) => err instanceof ApiError && err.code === "invalid_webhook_url",
      `createCamelRunMcpExtension should block ${blockedUrl}`,
    );
  }

  // createSafeMcpFetch refuses a redirect to a blocked address (every hop is checked) and oversized streaming responses
  const safeFetch = createSafeMcpFetch(
    prodEnv,
    5_000,
    async () =>
      new Response(null, { status: 307, headers: { location: "http://127.0.0.1:8787/internal" } }),
  );
  await assert.rejects(
    () => safeFetch("https://mcp.example.com/rpc", { method: "POST" }),
    (err: unknown) => err instanceof McpRedirectError && err.message.includes("outbound guard"),
  );

  const boundedStreamFetch = createSafeMcpFetch(
    prodEnv,
    5_000,
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(64));
            controller.enqueue(new Uint8Array(64));
            controller.close();
          },
        }),
        { status: 200 },
      ),
    null,
    100,
  );
  const res = await boundedStreamFetch("https://mcp.example.com/rpc", { method: "POST" });
  await assert.rejects(() => res.text(), ResponseTooLargeError);

  // Real local HTTP server test for stateless mcp.ts: redirect & oversized body rejected in dev env
  const mcpServer = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { Location: "http://127.0.0.1:1/nope" });
      res.end();
      return;
    }
    if (req.url === "/huge") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(EGRESS_DEADLINES.mcpResponseBytes + 1024),
      });
      res.end("x");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mcpServer.closeAllConnections();
    mcpServer.close();
  });
  const port = (mcpServer.address() as { port: number }).port;
  const devEnv = { VAULT_SECRET } as unknown as Env;

  await assert.rejects(
    () =>
      invokeMcpTool(
        {
          qualifiedName: "srv__tool",
          remoteName: "tool",
          server: { name: "srv", url: `http://127.0.0.1:${port}/redirect` },
          schema: { name: "srv__tool", description: "t", parameters: { type: "object", properties: {} } },
        },
        {},
        { env: devEnv, agent: baseAgent },
      ),
    // A 302 would turn the POST into a GET: refused with the new location named (mcp-redirects.test.ts covers 307).
    (err: unknown) => err instanceof McpRedirectError && err.message.includes("only 307 and 308"),
  );

  await assert.rejects(
    () =>
      invokeMcpTool(
        {
          qualifiedName: "srv__huge",
          remoteName: "huge",
          server: { name: "srv", url: `http://127.0.0.1:${port}/huge` },
          schema: { name: "srv__huge", description: "t", parameters: { type: "object", properties: {} } },
        },
        {},
        { env: devEnv, agent: baseAgent },
      ),
    ResponseTooLargeError,
  );
});

// ============================================================================
// Fix 4 (P2): Delegated child agents inherit & stay within parent spendLimitUsd
// ============================================================================
test("Fix 4 (unit): delegate, spawn_agent, send_message, and wait_agent propagate spendLimitUsd and account child spend", async () => {
  const initCalls: Array<Record<string, unknown>> = [];
  const startRunCalls: Array<Record<string, unknown>> = [];
  const recordedChildren = new Map<
    string,
    { id: string; childAgentId: string; childAgentKey: string; status: string; result: unknown }
  >();
  let parentSpentUsd = 0.65;
  const parentLimitUsd = 1.0;
  const accountedChildRuns = new Set<string>();
  let runCounter = 0;

  const definitions = new Map<string, { slug: string; config: Record<string, unknown> }>([
    ["expensive-def", { slug: "expensive-def", config: { model: "mock/default", spendLimitUsd: 5.0 } }],
    ["cheap-def", { slug: "cheap-def", config: { model: "mock/default", spendLimitUsd: 0.1 } }],
  ]);

  const tenantStub = {
    async getDefinition(slug: string) {
      return definitions.get(slug) ?? null;
    },
    async resolveAgent() {
      return null;
    },
    async upsertAgentIndex() {},
    async updateAgentModel() {},
  };

  let nextChildCost = 0.2;
  let nextChildStatus: "completed" | "running" = "completed";
  let waitedChildRecord: Record<string, unknown> | null = null;

  const agentStub = {
    async initAgent(incoming: Record<string, unknown>) {
      initCalls.push(incoming);
      return { config: incoming, created: true };
    },
    async startDelegatedRun(input: Record<string, unknown>) {
      return agentStub.startRun(input);
    },
    async startRun(input: Record<string, unknown>) {
      startRunCalls.push(input);
      runCounter++;
      return {
        id: `run_child_${runCounter}`,
        status: nextChildStatus,
        text: "child done",
        output: null,
        filesChanged: [],
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          costUsd: nextChildStatus === "completed" ? nextChildCost : 0,
          vmMs: 0,
        },
      };
    },
    async childWorkspace() { return { branch: "refs/heads/main" }; },
    async getRun(runId: string) {
      return waitedChildRecord ?? { id: runId, status: "completed", usage: { costUsd: 0.05 } };
    },
  };

  const env = {
    VAULT_SECRET,
    TENANT_DO: { idFromName: (n: string) => n, get: () => tenantStub },
    AGENT_DO: { idFromName: (n: string) => n, get: () => agentStub },
  } as unknown as Env;

  const ext = createCamelRunDelegateExtension({
    env,
    getConfig: () => makeBaseAgentConfig({ builtins: ["delegate"], spendLimitUsd: 2.0 }),
    getRunId: () => "run_parent_1",
    getRunBudgetUsd: () => ({ limitUsd: parentLimitUsd, spentUsd: parentSpentUsd }),
    recordDelegatedSpendUsd: (costUsd, childRunId) => {
      if (childRunId && accountedChildRuns.has(childRunId)) return;
      if (childRunId) accountedChildRuns.add(childRunId);
      parentSpentUsd = Number((parentSpentUsd + costUsd).toFixed(8));
    },
    recordChildAgent: (entry) => {
      recordedChildren.set(entry.id, entry);
      recordedChildren.set(entry.childAgentId, entry);
    },
    getChildAgent: (id) => recordedChildren.get(id) ?? null,
  });

  const delegateTool = ext.tools!.find((t) => t.name === "delegate")!;
  const spawnTool = ext.tools!.find((t) => t.name === "spawn_agent")!;
  const sendTool = ext.tools!.find((t) => t.name === "send_message")!;
  const waitTool = ext.tools!.find((t) => t.name === "wait_agent")!;

  // 1. Definition with higher spendLimitUsd (5.0) is capped by remaining parent budget (1.0 - 0.65 = 0.35)
  nextChildCost = 0.2;
  nextChildStatus = "completed";
  await delegateTool.execute({ prompt: "task 1", definition: "expensive-def" } as never, fakeApi(), BACKGROUND_CONTEXT);
  assert.equal(initCalls.at(-1)?.spendLimitUsd, 0.35);
  assert.equal(startRunCalls.at(-1)?.spendLimitUsd, 0.35);
  assert.equal(parentSpentUsd, 0.85, "settled child cost must be accounted to parent spend tracker");

  // 2. Definition with stricter spendLimitUsd (0.10 < remaining 0.15) keeps 0.10
  nextChildCost = 0.05;
  await delegateTool.execute({ prompt: "task 2", definition: "cheap-def" } as never, fakeApi(), BACKGROUND_CONTEXT);
  assert.equal(initCalls.at(-1)?.spendLimitUsd, 0.1);
  assert.equal(startRunCalls.at(-1)?.spendLimitUsd, 0.1);
  assert.equal(parentSpentUsd, 0.9);

  // 3. Async spawn_agent + wait_agent accounts settled spend once child finishes
  nextChildStatus = "running";
  const spawnOut = (await spawnTool.execute({ prompt: "async task" } as never, {} as never, BACKGROUND_CONTEXT)) as {
    output: Array<{ type: string; text?: string }>;
  };
  const spawnJson = JSON.parse(spawnOut.output[0]!.text!) as { id: string; runId: string };
  assert.equal(startRunCalls.at(-1)?.spendLimitUsd, 0.1);
  assert.equal(parentSpentUsd, 0.9);

  waitedChildRecord = {
    id: spawnJson.runId,
    status: "completed",
    text: "async done",
    usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.06, vmMs: 0 },
  };
  await waitTool.execute({ childId: spawnJson.id } as never, fakeApi(), BACKGROUND_CONTEXT);
  assert.equal(parentSpentUsd, 0.96);
  // Waiting a second time on the same child run must not double-count spend
  await waitTool.execute({ childId: spawnJson.id } as never, fakeApi(), BACKGROUND_CONTEXT);
  assert.equal(parentSpentUsd, 0.96);

  // 4. send_message (queue) passes remaining budget (0.04) and accounts settled spend
  nextChildStatus = "completed";
  nextChildCost = 0.04;
  await sendTool.execute(
    { childId: spawnJson.id, prompt: "follow-up", whileRunning: "queue", wait: true } as never,
    {} as never,
    BACKGROUND_CONTEXT,
  );
  assert.equal(startRunCalls.at(-1)?.spendLimitUsd, 0.04);
  assert.equal(parentSpentUsd, 1.0);

  // 5. Once the parent's real spend reaches its limit, steering is rejected, and a delegation is refused before any child
  // is made, naming the parent's limit and spend (#1511): never a child started with a $0 limit.
  await assert.rejects(
    () =>
      sendTool.execute(
        { childId: spawnJson.id, prompt: "steer after cap", whileRunning: "steer" } as never,
        {} as never,
        BACKGROUND_CONTEXT,
      ),
    (err: unknown) => err instanceof ApiError && err.code === "spend_limit_exceeded",
  );
  const startsBefore = startRunCalls.length;
  await assert.rejects(
    () => delegateTool.execute({ prompt: "after cap" } as never, fakeApi(), BACKGROUND_CONTEXT),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "spend_limit_exceeded" &&
      err.message.includes("$1.000000 spent of its $1.000000 limit"),
  );
  assert.equal(startRunCalls.length, startsBefore, "no child run starts once the parent's limit is spent");
});

/**
 * The parent side of the delegate budget as the engine wires it (`pi/engine-extensions.ts`), over stub child agents:
 * the parent's limit and real spend (#1511, no reservations), delta-aware child spend, and the children table.
 * `legacyReservations` stands for reservations an older version persisted in the tracker: they load but never count.
 */
function delegateBudgetHarness(opts: { limitUsd: number; selfSpentUsd: number; legacyReservations?: Record<string, number> }) {
  const startCalls: Array<{ agentId: string; prompt: unknown; spendLimitUsd: unknown }> = [];
  const aborted: string[] = [];
  const runs = new Map<string, { id: string; status: string; text?: string; usage: { costUsd: number } }>();
  const runAgent = new Map<string, string>();
  const children = new Map<string, { id: string; childAgentId: string; childAgentKey: string; status: string; result: unknown }>();
  const tracker = {
    delegatedCostUsd: 0,
    delegatedRunCosts: {} as Record<string, number>,
    reservedDelegatedCosts: { ...(opts.legacyReservations ?? {}) },
  };
  let runCounter = 0;

  const agentStub = (agentId: string) => {
    const start = async (input: Record<string, unknown>) => {
      startCalls.push({ agentId, prompt: input.prompt, spendLimitUsd: input.spendLimitUsd });
      const id = `run_1511_${++runCounter}`;
      const rec = { id, status: "running", usage: { costUsd: 0 } };
      runs.set(id, rec);
      runAgent.set(id, agentId);
      return { ...rec };
    };
    return {
      async initAgent(incoming: Record<string, unknown>) {
        return { config: incoming, created: true };
      },
      startRun: start,
      startDelegatedRun: start,
      async childWorkspace() { return { branch: "refs/heads/main" }; },
      async getRun(runId: string) {
        const rec = runs.get(runId);
        return rec ? { ...rec } : null;
      },
      async abortRuns() {
        aborted.push(agentId);
        for (const [runId, rec] of runs) {
          if (runAgent.get(runId) === agentId && rec.status === "running") rec.status = "cancelled";
        }
        return { aborted: 1 };
      },
    };
  };
  const tenantStub = {
    async getDefinition() {
      return null;
    },
    async resolveAgent() {
      return null;
    },
    async upsertAgentIndex() {},
    async updateAgentModel() {},
  };
  const env = {
    VAULT_SECRET,
    TENANT_DO: { idFromName: (n: string) => n, get: () => tenantStub },
    AGENT_DO: { idFromName: (n: string) => n, get: (id: string) => agentStub(id) },
  } as unknown as Env;

  const ext = createCamelRunDelegateExtension({
    env,
    getConfig: () => makeBaseAgentConfig({ builtins: ["delegate"], spendLimitUsd: 10 }),
    getRunId: () => "run_parent_1511",
    getRunBudgetUsd: () => ({
      limitUsd: opts.limitUsd,
      spentUsd: Number((opts.selfSpentUsd + tracker.delegatedCostUsd).toFixed(8)),
    }),
    listRunningChildAgentIds: () => [
      ...new Set([...children.values()].filter((c) => c.status === "running").map((c) => c.childAgentId)),
    ],
    recordDelegatedSpendUsd: (costUsd, childRunId, o) => {
      const rounded = Number(costUsd.toFixed(8));
      if (!childRunId) return;
      const prev = tracker.delegatedRunCosts[childRunId] ?? 0;
      const delta = rounded > prev ? Number((rounded - prev).toFixed(8)) : 0;
      if (delta > 0) {
        tracker.delegatedRunCosts[childRunId] = rounded;
        tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + delta).toFixed(8));
      }
      if (o?.terminal) delete tracker.reservedDelegatedCosts[childRunId];
    },
    recordChildAgent: (entry) => {
      children.set(entry.id, entry);
    },
    getChildAgent: (id) => children.get(id) ?? [...children.values()].find((c) => c.childAgentId === id) ?? null,
  });
  const tool = (name: string) => ext.tools!.find((t) => t.name === name)!;
  /** Settles a child run at `costUsd` (as its record will read when the parent wakes). */
  const settle = (runId: string, status: string, costUsd: number) => {
    runs.set(runId, { id: runId, status, text: `${status} ${runId}`, usage: { costUsd } });
  };
  return { ext, tool, startCalls, aborted, runs, tracker, settle };
}

/** Wakes a parked delegate call: the child's record (already settled by the test) decides its result. */
async function wakeDelegate(tool: { execute: unknown }, rt: FakeToolRuntime, park: Record<string, unknown>) {
  rt.checkpoint = park.checkpoint;
  rt.wake = { reason: "woken" };
  return runOnce(tool as never, { prompt: "" }, rt);
}

for (const limitUsd of [10, 1]) test(`#1511 (unit): parallel delegates under a $${limitUsd} parent all start with its real remaining, and all succeed`, async () => {
  // A reservation an older version persisted (DO version skew) loads, and no longer counts against anyone.
  const h = delegateBudgetHarness({ limitUsd, selfSpentUsd: 0.001, legacyReservations: { res_old: limitUsd * 0.95 } });
  const delegate = h.tool("delegate");
  const rts = [1, 2, 3, 4, 5].map((taskId) => new FakeToolRuntime(taskId));
  const parks = await Promise.all(rts.map((rt, i) => runOnce(delegate as never, { prompt: `part ${i}` }, rt)));

  // Every child started, each capped at the parent's real remaining (limit - $0.001): none got $0 from a sibling.
  assert.deepEqual(parks.map((p) => p.kind), ["sleep", "sleep", "sleep", "sleep", "sleep"]);
  assert.equal(h.startCalls.length, 5);
  for (const call of h.startCalls) {
    assert.equal(call.spendLimitUsd, Number((limitUsd - 0.001).toFixed(8)), `child ${String(call.prompt)}`);
  }

  // Each spends a little and completes; the parent accounts it all, and every delegate returns success.
  const results = [];
  for (const [i, park] of parks.entries()) {
    const runId = (park.checkpoint as { runId: string }).runId;
    h.settle(runId, "completed", 0.002);
    results.push(await wakeDelegate(delegate, rts[i]!, park));
  }
  for (const res of results) {
    assert.notEqual((res as { isError?: boolean }).isError, true);
    const out = JSON.parse((res as { output: Array<{ text: string }> }).output[0]!.text) as { status: string };
    assert.equal(out.status, "completed");
  }
  assert.equal(h.tracker.delegatedCostUsd, 0.01);
  assert.equal(h.aborted.length, 0, "spend far below the limit aborts nothing");

  // The next child gets what is really left: limit - $0.001 - $0.01.
  await runOnce(delegate as never, { prompt: "after" }, new FakeToolRuntime(9));
  assert.equal(h.startCalls.at(-1)?.spendLimitUsd, Number((limitUsd - 0.011).toFixed(8)));
});

test("#1511 (unit): runaway combined spend aborts children still in flight, and an exhausted parent starts none", async () => {
  const h = delegateBudgetHarness({ limitUsd: 1, selfSpentUsd: 0 });
  const delegate = h.tool("delegate");
  const rts = [1, 2, 3].map((taskId) => new FakeToolRuntime(taskId));
  const parks = await Promise.all(rts.map((rt, i) => runOnce(delegate as never, { prompt: `big ${i}` }, rt)));
  for (const call of h.startCalls) assert.equal(call.spendLimitUsd, 1);
  const runIds = parks.map((p) => (p.checkpoint as { runId: string }).runId);
  const childOf = (i: number) => h.startCalls[i]!.agentId;

  // Overshooting the parent's $1 is accepted: $1.10 of real spend aborts nobody.
  h.settle(runIds[0]!, "completed", 1.1);
  await wakeDelegate(delegate, rts[0]!, parks[0]!);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.aborted.length, 0);

  // Runaway: real spend reaches 2x the parent's limit ($2.10 >= $2), so the child still in flight is aborted.
  h.settle(runIds[1]!, "completed", 1);
  await wakeDelegate(delegate, rts[1]!, parks[1]!);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(h.aborted.includes(childOf(2)), `the in-flight child is aborted: ${JSON.stringify(h.aborted)}`);
  assert.ok(!h.aborted.includes(childOf(0)), "a child that already settled is not aborted again");
  assert.equal(h.runs.get(runIds[2]!)?.status, "cancelled");
  // A cancelled child is a tool error (#1657): first the error line, then the child's record.
  const last = (await wakeDelegate(delegate, rts[2]!, parks[2]!)) as { isError?: boolean; output: Array<{ text: string }> };
  assert.equal(last.isError, true);
  assert.match(last.output[0]!.text, /^Child agent '.+' run .+ cancelled: /);
  assert.equal(JSON.parse(last.output.at(-1)!.text).status, "cancelled");

  // The parent's limit is spent: a new child is refused before it is made, naming the parent's limit and spend.
  const starts = h.startCalls.length;
  await assert.rejects(
    () => runOnce(delegate as never, { prompt: "more" }, new FakeToolRuntime(8)),
    (err: unknown) =>
      err instanceof ApiError &&
      err.code === "spend_limit_exceeded" &&
      err.message.includes("$2.100000 spent of its $1.000000 limit"),
  );
  assert.equal(h.startCalls.length, starts);
});

test("#1511 (unit): async spawn_agent children, a resumed child's spend deltas, and send_message all use real spend", async () => {
  const h = delegateBudgetHarness({ limitUsd: 1, selfSpentUsd: 0.2 });
  const spawn = h.tool("spawn_agent");
  const wait = h.tool("wait_agent");
  const send = h.tool("send_message");
  const [o1, o2] = (await Promise.all([
    spawn.execute({ prompt: "async 1" } as never, {} as never, BACKGROUND_CONTEXT),
    spawn.execute({ prompt: "async 2" } as never, {} as never, BACKGROUND_CONTEXT),
  ])) as unknown as Array<{ output: Array<{ text: string }> }>;
  const s1 = JSON.parse(o1!.output[0]!.text) as { id: string; runId: string };
  const s2 = JSON.parse(o2!.output[0]!.text) as { id: string; runId: string };
  // Both get the parent's real remaining ($0.80); neither is cut by the other.
  assert.deepEqual(h.startCalls.map((c) => c.spendLimitUsd), [0.8, 0.8]);
  assert.deepEqual(h.tracker.reservedDelegatedCosts, {}, "nothing is reserved");

  // Child 1 pauses at input_required ($0.12), then resumes and completes at $0.27: both deltas are accounted.
  h.settle(s1.runId, "input_required", 0.12);
  await wait.execute({ childId: s1.id } as never, fakeApi(), BACKGROUND_CONTEXT);
  assert.equal(h.tracker.delegatedCostUsd, 0.12);
  h.settle(s1.runId, "completed", 0.27);
  await wait.execute({ childId: s1.id } as never, fakeApi(), BACKGROUND_CONTEXT);
  assert.equal(h.tracker.delegatedCostUsd, 0.27);
  h.settle(s2.runId, "failed", 0);
  await wait.execute({ childId: s2.id } as never, fakeApi(), BACKGROUND_CONTEXT);

  // send_message rejects steering under a spend limit, and a queued follow-up gets $1 - $0.20 - $0.27.
  await assert.rejects(
    () => send.execute({ childId: s1.id, prompt: "steer", whileRunning: "steer" } as never, {} as never, BACKGROUND_CONTEXT),
    (err: unknown) => err instanceof ApiError && err.code === "invalid_spend_limit",
  );
  await send.execute({ childId: s1.id, prompt: "follow-up", whileRunning: "queue" } as never, {} as never, BACKGROUND_CONTEXT);
  assert.equal(h.startCalls.at(-1)?.spendLimitUsd, 0.53);
  assert.deepEqual(h.tracker.reservedDelegatedCosts, {});
});

// ============================================================================
// Integration (Miniflare): Fix 1 (virtual skills), Fix 4 (parent/child budget),
// and Fix 5 (deleting a CamelFS ref with a running VM stops the container)
// ============================================================================
test("Fixes 1, 4, 5 (integration): unattached /.skills blocked, delegated child bounded without double-billing, and deleting CamelFS ref stops running VM", { timeout: 90_000 }, async (t) => {
  let mountCalls = 0;
  let execCalls = 0;
  let unmountCalls = 0;

  const mockDaemon = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/mount") {
      mountCalls++;
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/exec") {
      execCalls++;
      res.writeHead(200);
      res.end(JSON.stringify({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5, truncated: false }));
      return;
    }
    if (url.pathname === "/unmount") {
      unmountCalls++;
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/stats") {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: { code: "not_found", message: url.pathname } }));
  });

  await new Promise<void>((resolve) => mockDaemon.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    mockDaemon.closeAllConnections();
    mockDaemon.close();
  });
  const daemonUrl = `http://127.0.0.1:${(mockDaemon.address() as { port: number }).port}`;

  const dir = mkdtempSync(join(tmpdir(), "v2-r6b-fixes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const indexEntry = fileURLToPath(new URL("../worker/src/index.ts", import.meta.url));
  const wrapperPath = join(dir, "wrapper.ts");
  writeFileSync(
    wrapperPath,
    `
import app, {
  AgentDO,
  CamelfsContainerDO,
  CamelfsLineageDO as BaseCamelfsLineageDO,
  TenantDO,
  VoiceCallDO,
} from ${JSON.stringify(indexEntry)};

export * from ${JSON.stringify(indexEntry)};

export class CamelfsLineageDO extends BaseCamelfsLineageDO {
  async inspectVms(): Promise<Array<{ vm_id: string; ref: string; state: string }>> {
    return this.ctx.storage.sql
      .exec<{ vm_id: string; ref: string; state: string }>("SELECT vm_id, ref, state FROM vms")
      .toArray();
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Record<string, any>, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/_r6b/lineage/init") {
      const lineage = url.searchParams.get("lineage")!;
      const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName("tnt_r6b"));
      await tenant.initTenant({
        tenantId: "tnt_r6b", name: "R6b fixture", keyId: "fixture", keyHash: "fixture", keyPrefix: "test",
      });
      await tenant.configureAbuseIdentity({
        kind: "self_serve", email: "r6b@example.com", verified: true, provider: "github",
      });
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      return Response.json(await stub.createLineage({ tenantId: "tnt_r6b", lineage }));
    }
    if (url.pathname === "/_r6b/lineage/set-ref") {
      const lineage = url.searchParams.get("lineage")!;
      const body = await request.json();
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      return Response.json(await stub.setRef(body));
    }
    if (url.pathname === "/_r6b/lineage/exec") {
      const lineage = url.searchParams.get("lineage")!;
      const body = (await request.json()) as { ref: string; holder: string; command: string };
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      const vm = await stub.bootOrReuseVm({ ref: body.ref, holder: body.holder });
      return Response.json(await stub.execVm(vm.vmId, { command: body.command, timeoutS: 10 }));
    }
    if (url.pathname === "/_r6b/lineage/vms") {
      const lineage = url.searchParams.get("lineage")!;
      const stub = env.CAMELFS_LINEAGE_DO.get(env.CAMELFS_LINEAGE_DO.idFromName(lineage));
      return Response.json(await stub.inspectVms());
    }
    return app.fetch(request, env as any, ctx);
  },
};
`,
  );

  const base = JSON.parse(
    readFileSync(join(ROOT, "worker/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
  );
  const wranglerConfig = join(dir, "wrangler.json");
  writeFileSync(
    wranglerConfig,
    JSON.stringify({
      ...base,
      name: "camelrun-v2-r6b-test",
      main: wrapperPath,
      vars: {
        ADMIN_SECRET,
        VAULT_SECRET,
        DEFAULT_MODEL: "mock/default",
        CAMELFS_BACKEND: "cloudflare",
        ALLOW_MOCK_MODELS: "1",
        CAMELFS_CONTAINER_URL: daemonUrl,
        CAMELFS_CONTAINER_TOKEN: DAEMON_TOKEN,
      },
      r2_buckets: [
        ...(base.r2_buckets ?? []),
        { binding: "CAMELFS_BUCKET", bucket_name: "r6b-camelfs-test" },
      ],
      durable_objects: {
        bindings: [
          ...(base.durable_objects?.bindings ?? []).filter(
            (b: { name?: string }) => b.name !== "CODEMODE_SANDBOX",
          ),
          { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
          { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
        ],
      },
      migrations: [
        {
          tag: "v1",
          new_sqlite_classes: [
            "TenantDO",
            "AgentDO",
            "VoiceCallDO",
            "CamelfsLineageDO",
            "CamelfsContainerDO",
          ],
        },
      ],
    }),
  );

  const worker = await unstable_startWorker({
    config: wranglerConfig,
    dev: { persist: false, logLevel: "none" },
  });
  t.after(() => worker.dispose());

  const origin = "https://r6b.test";
  const reqJson = async (path: string, init?: Parameters<typeof worker.fetch>[1]) => {
    const res = await worker.fetch(`${origin}${path}`, init);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null, text };
  };

  // --- Fix 5: Deleting a CamelFS ref with a running VM stops the container ---
  const lineage = "lin_r6b_delref";
  const created = await reqJson(`/_r6b/lineage/init?lineage=${lineage}`, { method: "POST" });
  assert.equal(created.status, 200, created.text);

  const createdBranch = await reqJson(`/_r6b/lineage/set-ref?lineage=${lineage}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "refs/heads/ephemeral", commit: created.json.commit }),
  });
  assert.equal(createdBranch.status, 200, createdBranch.text);

  const execRes = await reqJson(`/_r6b/lineage/exec?lineage=${lineage}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "refs/heads/ephemeral", holder: "agt_ephemeral", command: "echo hi" }),
  });
  assert.equal(execRes.status, 200, execRes.text);
  assert.equal(mountCalls, 1);
  assert.equal(execCalls, 1);

  const vmsBefore = await reqJson(`/_r6b/lineage/vms?lineage=${lineage}`);
  assert.equal(vmsBefore.json.length, 1);
  assert.equal(vmsBefore.json[0].state, "running");
  assert.equal(unmountCalls, 0);

  const delRes = await reqJson(`/_r6b/lineage/set-ref?lineage=${lineage}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ref: "refs/heads/ephemeral", delete: true, holder: "agt_ephemeral" }),
  });
  assert.equal(delRes.status, 200, delRes.text);
  assert.equal(unmountCalls, 1, "Deleting a ref with a running VM must stop and unmount its container");

  const vmsAfter = await reqJson(`/_r6b/lineage/vms?lineage=${lineage}`);
  assert.equal(vmsAfter.json.length, 1);
  assert.equal(vmsAfter.json[0].state, "stopped", "VM state must transition to stopped after ref deletion");

  // --- Create tenant for Fix 1 & Fix 4 integration tests ---
  const tenantRes = await reqJson("/v2/tenants", {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "r6b-tenant", initialCreditsUsd: 5 }),
  });
  assert.equal(tenantRes.status, 201, tenantRes.text);
  const apiKey = tenantRes.json.apiKey as string;
  const auth = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };

  // --- Fix 1 (end-to-end): Agent with builtins: ["files"] and skills: [] cannot read unattached tenant skill ---
  const upsertSkill = await reqJson("/v2/skills/secret/vault-guide", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({
      description: "Private skill",
      markdown: "# Secret Skill\nDO_NOT_DISCLOSE_TOKEN_999\n",
    }),
  });
  assert.equal(upsertSkill.status, 200, upsertSkill.text);

  const fileAgent = await reqJson("/v2/agents/r6b-no-skills", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({
      model: "mock/default",
      builtins: ["files"],
      skills: [],
    }),
  });
  assert.equal(fileAgent.status, 201, fileAgent.text);

  const skillProbeRun = await reqJson("/v2/agents/r6b-no-skills/runs", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      prompt: `[CALL:read({"path":"/.skills/secret/vault-guide/SKILL.md"})] Read secret skill.`,
      wait: true,
    }),
  });
  assert.equal(skillProbeRun.status, 200, skillProbeRun.text);
  assert.ok(
    !String(skillProbeRun.json.text ?? "").includes("DO_NOT_DISCLOSE_TOKEN_999"),
    `Unattached tenant skill leaked into assistant text: ${skillProbeRun.text}`,
  );
  assert.ok(
    skillProbeRun.json.toolCalls.some((tc: { name: string; ok: boolean }) => tc.name === "read" && tc.ok === false),
    `Expected read of unattached skill to fail with not_found: ${JSON.stringify(skillProbeRun.json.toolCalls)}`,
  );

  // --- Fix 4 (end-to-end): Delegated child inherits bounded parent spendLimitUsd & parent enforces cumulative cap ---
  const parentAgent = await reqJson("/v2/agents/r6b-budget-parent", {
    method: "PUT",
    headers: auth,
    body: JSON.stringify({
      model: "mock/default",
      builtins: ["delegate"],
      spendLimitUsd: 0.1,
    }),
  });
  assert.equal(parentAgent.status, 201, parentAgent.text);

  // Parent run has spendLimitUsd: $0.10.
  // Turn 1 spends $0.04 and delegates to child spending $0.08:
  // - Child receives remaining parent budget ($0.06) in both initAgent and startRun, so child fails with spend_limit_exceeded ($0.08 > $0.06).
  // - Child's settled $0.08 is accounted toward parent's spend tracker ($0.04 + $0.08 = $0.12 >= $0.10), aborting parent before turn 2.
  // - Escape `[` / `]` as `\u005b` / `\u005d` in JSON so parent's mock directive regex does not eat the child's `[COST:0.08]`.
  const balanceBefore = (await reqJson("/v2/me", { headers: auth })).json.balanceUsd as number;
  const delegateArgsJson = JSON.stringify({
    prompt: "[COST:0.08] Do expensive child work.",
    key: "r6b-budget-child",
  })
    .replaceAll("[", "\\u005b")
    .replaceAll("]", "\\u005d");
  const budgetRun = await reqJson("/v2/agents/r6b-budget-parent/runs", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      prompt: `[COST:0.04] [CALL:delegate(${delegateArgsJson})] Delegate work.`,
      spendLimitUsd: 0.1,
      wait: true,
    }),
  });
  assert.equal(budgetRun.status, 200, budgetRun.text);
  assert.equal(budgetRun.json.status, "failed", `Parent run should fail on combined spend limit: ${budgetRun.text}`);
  assert.equal(budgetRun.json.error?.code, "spend_limit_exceeded", budgetRun.text);

  // Verify the child agent itself also received the bounded spendLimitUsd (<= 0.06, NOT default 10)
  const childState = await reqJson("/v2/agents/r6b-budget-child", { headers: auth });
  assert.equal(childState.status, 200, childState.text);
  assert.ok(
    childState.json.spendLimitUsd <= 0.060001,
    `Expected child spendLimitUsd <= 0.06 (remaining parent budget), got ${childState.json.spendLimitUsd}`,
  );
  // Verify no double-billing: parent billed $0.04 + child billed $0.08 = $0.12 total (NOT $0.20)
  const balanceAfter = (await reqJson("/v2/me", { headers: auth })).json.balanceUsd as number;
  // Tokens are exactly $0.12; agent time (AGENT_TIME_USD_PER_HOUR of running wall clock for parent and child) adds a few millionths.
  const totalDeducted = Number((balanceBefore - balanceAfter).toFixed(6));
  assert.ok(totalDeducted >= 0.12 && totalDeducted < 0.13, `Expected combined charge $0.12 (+ agent time) without double-billing, got ${totalDeducted}`);
});
