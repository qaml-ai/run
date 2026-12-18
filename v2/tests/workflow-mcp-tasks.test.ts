/**
 * PR 2: MCP Tasks (`io.modelcontextprotocol/tasks`, spec 2026-07-28) unit + workerd E2E suite.
 *
 * Covers:
 * - Pre-send capability negotiation (`decideMcpTaskAugmentation`, no mid-flight upgrade B-M3),
 * - `parseMcpTaskResult` & `validateMcpTaskInputRequests`,
 * - OAuth proactive refresh, 401 retry, `mcp_oauth_reauth_required` -> `mcp_auth_expired`,
 * - Workerd E2E with fake Tasks Streamable HTTP server, stateless `server/discover`-only server,
 *   and legacy non-Tasks server:
 *   * Non-Tasks fallback & rogue `resultType: "task"` rejection (`mcp_task_protocol_error`),
 *   * `taskSupport: "forbidden"` / `"required"` foreground & sync gating (`mcp_task_unsupported`),
 *   * `$0` park (`workflow_active` cancelled, `workflow_mcp_task_poll` armed), DO eviction (`reset`),
 *     alarm polling with `Mcp-Name`, `Mcp-Method`, `MCP-Protocol-Version`, `Mcp-Session-Id`, sealed headers,
 *   * Immediate terminal `CreateTaskResult` (inlined result, deferred `tasks/get`, immediate failed),
 *   * Structured errors: `mcp_tool_error` (`isError: true`), `mcp_task_failed`, `mcp_task_cancelled`,
 *     `-32602` -> `mcp_task_expired`, TTL expiry -> `mcp_task_expired` + `tasks/cancel`,
 *     HTTP 401 -> `mcp_auth_expired`, repeated poll failures -> `mcp_task_poll_failed`,
 *   * Batched parallel `Promise.all` wake & 32 concurrent polled tasks limit (`mcp_task_limit_exceeded`),
 *   * Workflow cancel (`/cancel` & Hosted MCP `task_cancel`) -> cooperative `tasks/cancel`,
 *   * `task.input_required` (`elicitation/create` & `agent-runtime/approval`), webhook outbox,
 *     `GET /inputs`, `POST /inputs/:waitId`, `409 task_running` while `working`, `tasks/update`,
 *     unsupported input method (`mcp_task_input_unsupported`), and Hosted MCP parity (`list_inputs`,
 *     `answer_input`, `task_cancel`),
 *   * Blocker 1 (Window A fail-closed vs idempotentTools retry; Window B eager persist + reattach),
 *   * High 1 (sync vs task `structuredContent`/image precedence),
 *   * Medium 1-3 (no unneeded probe + non-fatal probe errors; backoff past 10 errors until TTL; 1 MB result & error bounds).
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { pollDueMcpTasks, type WorkflowMcpTaskMeta } from "../worker/src/agent/workflow-mcp-tasks.ts";
import { discoverMcpTools, invokeMcpTool } from "../worker/src/mcp.ts";
import { MAX_PARKED_RESULT_BYTES } from "../worker/src/pi/custom-tool-parks.ts";
import { createCamelRunMcpExtension } from "../worker/src/pi/extensions.ts";
import { sealConfigHeaders } from "../worker/src/lib/tool-header-seal.ts";
import {
  decideMcpTaskAugmentation,
  WF_MCP_TASK_MAX_ERROR_BACKOFF_MS,
  type McpToolTaskSupport,
} from "../worker/src/lib/codemode-park-policy.ts";
import {
  extractMcpCallToolOutput,
  getMcpTask,
  McpAuthExpiredError,
  McpHttpStatusError,
  mcpJsonRpcPost,
  parseMcpTaskResult,
  validateMcpTaskInputRequests,
} from "../worker/src/lib/mcp-tasks.ts";
import { buildTaskTerminalOutcome } from "../worker/src/agent/workflow-mcp-tasks.ts";
import type { Agent } from "../worker/src/agent/context.ts";
import type { AgentConfig, Env, McpServerSpec } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-secret-mcp-tasks";
const VAULT_SECRET = "test-vault-secret-mcp-tasks-32bytes-min";
const TOOL_IDENTITY_ISSUER = "https://camelrun.test";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(
  read: () => Promise<T>,
  pred: (value: T) => boolean,
  label: string,
  timeoutMs = 25_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (pred(last)) return last;
    await sleep(120);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

// ---- Unit Tests ----

describe("MCP Tasks pre-send negotiation, schema validation, and OAuth refresh", () => {
  test("decideMcpTaskAugmentation covers every combination deterministically (B-M3)", () => {
    const supports: Array<McpToolTaskSupport | undefined> = [undefined, "forbidden", "optional", "required"];
    for (const serverSupportsTasks of [false, true]) {
      for (const toolTaskSupport of supports) {
        for (const callerCanPark of [false, true]) {
          const got = decideMcpTaskAugmentation({ serverSupportsTasks, toolTaskSupport, callerCanPark });
          if (!serverSupportsTasks || toolTaskSupport === "forbidden") {
            assert.deepEqual(got, { mode: "standard" });
          } else if (!callerCanPark && toolTaskSupport === "required") {
            assert.equal(got.mode, "reject_unsupported");
            if (got.mode === "reject_unsupported") {
              assert.equal(got.code, "mcp_task_unsupported");
            }
          } else if (!callerCanPark) {
            assert.deepEqual(got, { mode: "standard" });
          } else {
            assert.deepEqual(got, { mode: "task_augmented" });
          }
        }
      }
    }
  });

  test("parseMcpTaskResult enforces CreateTaskResult vs GetTaskResult and safe headers", () => {
    const createdImmediate = parseMcpTaskResult(
      { resultType: "task", taskId: "tsk_1", status: "completed", ttlMs: 10_000 },
      { requireTaskResultType: true },
    );
    assert.equal(createdImmediate.status, "completed");
    assert.equal(createdImmediate.result, undefined);

    assert.throws(
      () => parseMcpTaskResult({ taskId: "tsk_1", status: "working", ttlMs: 1000 }, { requireTaskResultType: true }),
      (e: Error & { code?: string }) => e.code === "mcp_task_protocol_error",
    );
    assert.throws(
      () =>
        parseMcpTaskResult(
          { resultType: "task", taskId: "tsk_1\r\nX-Injected: 1", status: "working", ttlMs: 1000 },
          { requireTaskResultType: true },
        ),
      (e: Error & { code?: string }) => e.code === "mcp_task_protocol_error",
    );
    assert.throws(
      () =>
        parseMcpTaskResult(
          { resultType: "task", taskId: "tsk_1", status: "working", ttlMs: 1000 },
          { requireTaskResultType: false, expectedTaskId: "tsk_1" },
        ),
      (e: Error & { code?: string }) => e.code === "mcp_task_protocol_error",
    );
    assert.throws(
      () =>
        parseMcpTaskResult(
          { resultType: "complete", taskId: "tsk_2", status: "working", ttlMs: 1000 },
          { requireTaskResultType: false, expectedTaskId: "tsk_1" },
        ),
      (e: Error & { code?: string }) => e.code === "mcp_task_protocol_error",
    );
    assert.throws(
      () =>
        parseMcpTaskResult(
          { resultType: "complete", taskId: "tsk_1", status: "completed", ttlMs: 1000 },
          { requireTaskResultType: false, expectedTaskId: "tsk_1" },
        ),
      (e: Error & { code?: string }) => e.code === "mcp_task_protocol_error",
    );
  });

  test("validateMcpTaskInputRequests accepts elicitation & approval and rejects unsupported methods", () => {
    const good = validateMcpTaskInputRequests({
      f: {
        method: "elicitation/create",
        params: { mode: "form", message: "Pick one", requestedSchema: { type: "object", properties: {} } },
      },
      u: {
        method: "elicitation/create",
        params: { mode: "url", message: "Authorize", url: "https://example.com/auth", elicitationId: "el_1" },
      },
      a: { method: "agent-runtime/approval" },
    });
    assert.equal(good.ok, true);
    if (good.ok) assert.equal(good.entries.length, 3);

    for (const summary of [false, "x".repeat(501), "\x1b[31m", "x\x00y", "$\u202e240", "x\u2066y"]) {
      assert.equal(validateMcpTaskInputRequests({ a: { method: "agent-runtime/approval", summary } }).ok, false);
    }
    assert.equal(validateMcpTaskInputRequests({}).ok, false);
    const bad = validateMcpTaskInputRequests({
      s: { method: "sampling/createMessage", params: {} },
    });
    assert.equal(bad.ok, false);
  });

  test("High 1: sync extractMcpCallToolOutput & invokeMcpTool preserve text/image over structuredContent, while task path prefers structuredContent (non-image)", async () => {
    const textAndStructured = {
      structuredContent: { fromStructured: true },
      content: [{ type: "text", text: JSON.stringify({ fromText: true }) }],
    };
    assert.deepEqual(extractMcpCallToolOutput(textAndStructured), { fromText: true });
    assert.deepEqual(
      extractMcpCallToolOutput(textAndStructured, {
        structuredTaskError: { toolName: "tasks__t", taskId: "tsk_1" },
      }),
      { fromStructured: true },
    );

    const imageAndStructured = {
      structuredContent: { summary: "chart" },
      content: [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { type: "text", text: "chart caption" },
      ],
    };
    assert.deepEqual(extractMcpCallToolOutput(imageAndStructured), imageAndStructured);
    assert.deepEqual(
      extractMcpCallToolOutput(imageAndStructured, {
        structuredTaskError: { toolName: "tasks__t", taskId: "tsk_1" },
      }),
      imageAndStructured,
    );

    // Full sync invokeMcpTool returns parsed text, not structuredContent.
    const fakeFetch: typeof globalThis.fetch = async () =>
      Response.json({ jsonrpc: "2.0", id: 1, result: textAndStructured });
    const out = await invokeMcpTool(
      {
        qualifiedName: "srv__op",
        remoteName: "op",
        server: { name: "srv", url: "https://mcp.example.com/mcp" },
        schema: { name: "srv__op", description: "op", parameters: {} },
      },
      {},
      { env: {} as Env, agent: { id: "a", tenantId: "t" } as AgentConfig, fetch: fakeFetch },
    );
    assert.deepEqual(out, { fromText: true });
  });

  test("Medium 1: stateless fallback skips unneeded probe and treats failing probe as no-Tasks without dropping tools", async () => {
    // 1. Stateless server whose tool lacks execution.taskSupport must get 0 server/discover calls.
    const methodsNoTasks: string[] = [];
    const extNoTasks = await createCamelRunMcpExtension({
      env: {} as Env,
      agent: {
        id: "agt_m1a",
        tenantId: "tnt_m1a",
        mcpServers: [{ name: "stateless_plain", url: "https://m1a.example.com/mcp" }],
      } as AgentConfig,
      fetch: async (_input, init) => {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
        if (rpc.method) methodsNoTasks.push(rpc.method);
        if (rpc.method === "initialize") return new Response("no sessions", { status: 404 });
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: { tools: [{ name: "plain_op", description: "plain", inputSchema: { type: "object", properties: {} } }] },
          });
        }
        if (rpc.method === "server/discover") {
          return new Response("should not be called", { status: 500 });
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id ?? 1, result: {} });
      },
    });
    assert.equal(extNoTasks.tools?.some((t) => t.name === "stateless_plain__plain_op"), true);
    assert.equal(methodsNoTasks.includes("server/discover"), false);
    assert.equal(methodsNoTasks.filter((m) => m === "initialize").length, 1);

    // 2. Stateless server WITH taskSupport:"optional" whose server/discover fails still keeps its tools.
    const discoveredWithFailingProbe = await discoverMcpTools(
      {} as Env,
      {
        id: "agt_m1b",
        tenantId: "tnt_m1b",
        mcpServers: [{ name: "stateless_err_probe", url: "https://m1b.example.com/mcp" }],
      } as AgentConfig,
      undefined,
      {
        fetch: async (_input, init) => {
          const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
          if (rpc.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id ?? 1,
              result: {
                tools: [
                  {
                    name: "opt_op",
                    description: "opt",
                    execution: { taskSupport: "optional" },
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            });
          }
          if (rpc.method === "server/discover" || rpc.method === "initialize") {
            return new Response("transient probe outage", { status: 500 });
          }
          return Response.json({ jsonrpc: "2.0", id: rpc.id ?? 1, result: {} });
        },
      },
    );
    assert.equal(discoveredWithFailingProbe.length, 1);
    assert.equal(discoveredWithFailingProbe[0]!.qualifiedName, "stateless_err_probe__opt_op");
    assert.equal(discoveredWithFailingProbe[0]!.serverSupportsTasks, false);
  });

  test("Medium 2: poll errors continue backing off past 10 errors until task TTL (cap 5 min)", async (t) => {
    assert.equal(WF_MCP_TASK_MAX_ERROR_BACKOFF_MS, 5 * 60 * 1000);
    const sql = nodeSqlStorage();
    t.after(() => sql.db.close());
    sql.exec(`
      CREATE TABLE workflow_waits (
        wait_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        step_key TEXT NOT NULL,
        call_id INTEGER,
        kind TEXT NOT NULL,
        tool_name TEXT,
        status TEXT NOT NULL DEFAULT 'waiting',
        is_slow INTEGER NOT NULL DEFAULT 0,
        actor TEXT,
        key_id TEXT,
        prompt_json TEXT,
        meta_json TEXT,
        answer_json TEXT,
        created_at INTEGER NOT NULL,
        slow_at INTEGER,
        next_poll_at INTEGER,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER
      )
    `);
    const now = Date.now();
    const meta: WorkflowMcpTaskMeta = {
      serverName: "srv",
      serverUrl: "https://poll-errors.example.com/mcp",
      remoteName: "op",
      taskId: "tsk_err_1",
      protocolVersion: "2026-07-28",
      status: "working",
      pollIntervalMs: 5_000,
      ttlMs: 3_600_000,
      answeredInputKeys: [],
      consecutivePollErrors: 0,
    };
    sql.exec(
      `INSERT INTO workflow_waits (
        wait_id, workflow_id, scope, step_key, kind, tool_name, status, meta_json, created_at, next_poll_at, expires_at
      ) VALUES ('inp_m2', 'wf_m2', 'wf:m2', 's0:tool:srv__op', 'mcp_task', 'srv__op', 'waiting', ?1, ?2, ?3, ?4)`,
      JSON.stringify({ source: "mcp_task", mcpTask: meta }),
      now,
      now - 1,
      now + 3_600_000,
    );

    const origFetch = globalThis.fetch;
    let slow500 = false;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith("https://poll-errors.example.com/")) {
        return origFetch(input, init);
      }
      if (slow500) {
        await sleep(35);
        return new Response("still 500", { status: 500 });
      }
      return new Response("upstream 500 " + "x".repeat(5000), { status: 500 });
    }) as typeof globalThis.fetch;
    t.after(() => {
      globalThis.fetch = origFetch;
    });

    let settledOutcome: unknown = null;
    const fakeAgent = {
      destroying: false,
      sqlReady: true,
      env: { ALLOW_PRIVATE_TOOL_URLS: "true" },
      readConfigOrNull: () => ({
        id: "agt_m2",
        tenantId: "tnt_m2",
        mcpServers: [{ name: "srv", url: "https://poll-errors.example.com/mcp" }],
      }),
      ctx: { storage: { sql }, waitUntil: () => {} },
      alarmJobs: {
        cancelSync() {},
        get() {
          return undefined;
        },
        pushSync() {},
        rearm: async () => {},
      },
    } as unknown as Agent;

    const deps = {
      wakeWorkflow: async () => {},
      readWorkflowWait: (_t: Agent, waitId: string) =>
        sql.exec<any>(`SELECT * FROM workflow_waits WHERE wait_id = ?1 LIMIT 1`, waitId).toArray()[0] ?? null,
      resolveWorkflowWait: async (_t: Agent, waitId: string, outcome: unknown) => {
        settledOutcome = outcome;
        sql.exec(`UPDATE workflow_waits SET status = 'resolved' WHERE wait_id = ?1`, waitId);
        return { status: "delivered" as const, workflowId: "wf_m2" };
      },
      scheduleExpiryAlarmSync: () => {},
      expireDueWaits: async () => 0,
    };

    for (let i = 1; i <= 12; i++) {
      sql.exec(`UPDATE workflow_waits SET next_poll_at = ?1 WHERE wait_id = 'inp_m2'`, Date.now() - 1);
      await pollDueMcpTasks(fakeAgent, deps);
      assert.equal(settledOutcome, null, `must NOT give up on poll error #${i} while TTL remains`);
      const row = sql.exec<{ meta_json: string; next_poll_at: number }>(
        `SELECT meta_json, next_poll_at FROM workflow_waits WHERE wait_id = 'inp_m2'`,
      ).one();
      const parsedMeta = JSON.parse(row.meta_json).mcpTask as WorkflowMcpTaskMeta;
      assert.equal(parsedMeta.consecutivePollErrors, i);
      assert.ok(row.next_poll_at - Date.now() <= WF_MCP_TASK_MAX_ERROR_BACKOFF_MS + 100);
      assert.ok((parsedMeta.lastPollError ?? "").includes("HTTP 500"));
    }

    // Also verify expires_at exceeded while poll returns 500 settles cleanly via pollDueMcpTasks -> mcp_task_poll_failed.
    sql.exec(`UPDATE workflow_waits SET expires_at = ?1, next_poll_at = ?2 WHERE wait_id = 'inp_m2'`, Date.now() + 20, Date.now() - 1);
    slow500 = true;
    await pollDueMcpTasks(fakeAgent, deps);
    assert.deepEqual(
      settledOutcome && typeof settledOutcome === "object"
        ? {
            kind: (settledOutcome as { kind?: string }).kind,
            code: (settledOutcome as { code?: string }).code,
            attempts: (settledOutcome as { properties?: { attempts?: number } }).properties?.attempts,
          }
        : settledOutcome,
      { kind: "error", code: "mcp_task_poll_failed", attempts: 13 },
    );
  });

  test("Medium 3: HTTP error body, task error.data/message, and >1 MB results are bounded", async () => {
    const bigBodyFetch: typeof globalThis.fetch = async () =>
      new Response("E".repeat(12_000), { status: 500, headers: { "content-type": "text/plain" } });
    await assert.rejects(
      mcpJsonRpcPost(
        { name: "s", url: "https://err.example.com/mcp" },
        "tasks/get",
        { taskId: "tsk_b" },
        { env: {} as Env, agent: { id: "a", tenantId: "t" } as AgentConfig, fetch: bigBodyFetch },
      ),
      (err: unknown) => err instanceof McpHttpStatusError && err.body.length <= 2_048 && err.message.length <= 2_200,
    );

    const parsedErrTask = parseMcpTaskResult(
      {
        resultType: "complete",
        taskId: "tsk_err",
        status: "failed",
        ttlMs: 10_000,
        error: {
          code: -32000,
          message: "M".repeat(9_000),
          data: { blob: "D".repeat(32_000) },
        },
      },
      { requireTaskResultType: false },
    );
    assert.ok((parsedErrTask.error?.message?.length ?? 0) <= 4_000);
    assert.deepEqual((parsedErrTask.error?.data as { truncated?: boolean }).truncated, true);

    const hugeOutcome = buildTaskTerminalOutcome(
      {
        taskId: "tsk_huge",
        status: "completed",
        ttlMs: 10_000,
        result: { content: [{ type: "text", text: "Z".repeat(MAX_PARKED_RESULT_BYTES + 10_000) }] },
      },
      "tasks__huge",
    );
    assert.equal(hugeOutcome.kind, "error");
    if (hugeOutcome.kind === "error") {
      assert.equal(hugeOutcome.code, "mcp_task_result_too_large");
    }
  });

  test("getMcpTask handles proactive OAuth refresh, 401 retry, reauth -> mcp_auth_expired, and transient 502", async () => {
    const seenReasons: string[] = [];
    const seenAuthHeaders: string[] = [];
    let oauthMode: "proactive_ok" | "retry_401" | "reauth_required" | "transient_fail" = "proactive_ok";

    const fakeEnv = {
      ALLOW_PRIVATE_TOOL_URLS: "true",
      TENANT_DO: {
        idFromName: (id: string) => id as unknown as DurableObjectId,
        get: () => ({
          vaultOAuthToken: async (req: { reason: string }) => {
            seenReasons.push(req.reason);
            if (oauthMode === "proactive_ok") {
              return { ok: true, authorization: "Bearer fresh_tok_1", expiresAt: Date.now() + 60_000, refreshed: true };
            }
            if (oauthMode === "retry_401") {
              return req.reason === "expiring"
                ? { ok: true, authorization: "Bearer stale_tok", expiresAt: Date.now() + 60_000, refreshed: false }
                : { ok: true, authorization: "Bearer rotated_tok_2", expiresAt: Date.now() + 60_000, refreshed: true };
            }
            if (oauthMode === "reauth_required") {
              return { ok: false, code: "mcp_oauth_reauth_required", message: "refresh token revoked" };
            }
            return { ok: false, code: "mcp_oauth_refresh_failed", message: "upstream token endpoint timeout" };
          },
        }),
      },
    } as unknown as Env;

    const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
      const hdrs = new Headers(init?.headers);
      const auth = hdrs.get("Authorization") ?? "";
      seenAuthHeaders.push(auth);
      assert.equal(hdrs.get("Mcp-Name"), "tsk_oauth");
      assert.equal(hdrs.get("Mcp-Method"), "tasks/get");
      if (auth === "Bearer stale_tok") {
        return new Response("unauthorized", { status: 401 });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { resultType: "complete", taskId: "tsk_oauth", status: "working", ttlMs: 30_000, pollIntervalMs: 1_000 },
      });
    };

    const server: McpServerSpec = {
      name: "oauth_srv",
      url: "https://oauth.example.com/mcp",
      vaultOAuth: { facade: "cma", credentialId: "cred_1" },
    };
    const agent = { id: "agt_oauth", tenantId: "tnt_oauth" } as AgentConfig;

    // 1. Proactive refresh
    oauthMode = "proactive_ok";
    const r1 = await getMcpTask(
      server,
      { taskId: "tsk_oauth", protocolVersion: "2026-07-28" },
      { env: fakeEnv, agent, fetch: fakeFetch },
    );
    assert.equal(r1.task.status, "working");
    assert.equal(seenReasons.at(-1), "expiring");
    assert.equal(seenAuthHeaders.at(-1), "Bearer fresh_tok_1");

    // 2. 401 retry
    oauthMode = "retry_401";
    await getMcpTask(
      server,
      { taskId: "tsk_oauth", protocolVersion: "2026-07-28" },
      { env: fakeEnv, agent, fetch: fakeFetch },
    );
    assert.deepEqual(seenReasons.slice(-2), ["expiring", "unauthorized"]);
    assert.deepEqual(seenAuthHeaders.slice(-2), ["Bearer stale_tok", "Bearer rotated_tok_2"]);

    // 3. Reauth required -> 403 mcp_auth_expired
    oauthMode = "reauth_required";
    await assert.rejects(
      getMcpTask(
        server,
        { taskId: "tsk_oauth", protocolVersion: "2026-07-28" },
        { env: fakeEnv, agent, fetch: fakeFetch },
      ),
      (err: unknown) => err instanceof McpAuthExpiredError && err.status === 403 && err.code === "mcp_auth_expired",
    );

    // 4. Transient refresh failure -> 502 mcp_oauth_refresh_failed (retryable)
    oauthMode = "transient_fail";
    await assert.rejects(
      getMcpTask(
        server,
        { taskId: "tsk_oauth", protocolVersion: "2026-07-28" },
        { env: fakeEnv, agent, fetch: fakeFetch },
      ),
      (err: { status?: number; code?: string }) => err.status === 502 && err.code === "mcp_oauth_refresh_failed",
    );
  });
});

// ---- Workerd E2E Tests ----

interface FakeTaskState {
  taskId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  polls: number;
  pollsUntilDone: number;
  pollsUntilInput: number;
  keepInputPollsAfterUpdate: number;
  failAtPoll?: number;
  errorAtPoll500?: number;
  error401OnPoll?: boolean;
  missingOnPoll?: boolean;
  isErrorResult?: boolean;
  badInputMethod?: boolean;
  approvalInput?: boolean;
  ttlMs: number | null;
  pollIntervalMs: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
  inputRequests?: Record<string, unknown>;
  lastInputResponses?: unknown;
}

describe("MCP Tasks (2026-07-28) workerd E2E", { timeout: 240_000 }, () => {
  test("full lifecycle across Tasks Streamable HTTP, stateless server/discover, legacy fallback, cancellation, limits, Blocker 1/Medium 3, and Hosted MCP parity", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "camelrun-mcp-tasks-test-"));
    const config = join(dir, "wrangler.jsonc");
    const toolIdentityKey = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });

    const tasks = new Map<string, FakeTaskState>();
    let nextTaskSeq = 1;
    const cancelCalls: Array<{ path: string; taskId: string; headers: IncomingHttpHeaders }> = [];
    const updateCalls: Array<{ taskId: string; inputResponses: unknown; headers: IncomingHttpHeaders }> = [];
    const pollHeadersSeen: Array<{ taskId: string; headers: IncomingHttpHeaders }> = [];
    const callHeadersSeen: Array<{ path: string; method: string; meta: unknown; headers: IncomingHttpHeaders }> = [];
    const deleteSessionCalls: string[] = [];
    const webhookDeliveries: Array<{ path: string; body: string }> = [];
    const createCountsByTool = new Map<string, number>();

    let heldNonIdemStarted: (() => void) | null = null;
    let releaseNonIdem: (() => void) | null = null;
    let heldIdemStarted: (() => void) | null = null;
    let releaseIdem: (() => void) | null = null;
    let slowGateStarted: (() => void) | null = null;
    let releaseSlowGate: (() => void) | null = null;
    let slowGateHoldActive = true;

    const mcpServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");

      if (req.url === "/tool/slow_gate" && req.method === "POST") {
        slowGateStarted?.();
        slowGateStarted = null;
        if (slowGateHoldActive) {
          await new Promise<void>((resolve) => {
            const prev = releaseSlowGate;
            releaseSlowGate = () => {
              slowGateHoldActive = false;
              prev?.();
              resolve();
            };
            req.on("close", resolve);
          });
        }
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ gateReleased: true }));
        }
        return;
      }

      if (req.url?.startsWith("/webhook/") && req.method === "POST") {
        webhookDeliveries.push({ path: req.url, body: raw });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === "DELETE" && req.url === "/mcp-tasks") {
        const sid = String(req.headers["mcp-session-id"] ?? "");
        if (sid) deleteSessionCalls.push(sid);
        res.writeHead(200).end();
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }

      const rpc = (raw ? JSON.parse(raw) : {}) as {
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      };

      const replyJson = (
        result: unknown,
        extraHeaders: Record<string, string> = {},
      ) => {
        res.writeHead(200, { "content-type": "application/json", ...extraHeaders });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
      };
      const replyRpcError = (code: number, message: string, data?: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, error: { code, message, ...(data !== undefined ? { data } : {}) } }));
      };

      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }

      // ---- 1. Legacy non-Tasks MCP server (/mcp-legacy) ----
      if (req.url === "/mcp-legacy") {
        if (rpc.method === "initialize") {
          return replyJson({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } });
        }
        if (rpc.method === "tools/list") {
          return replyJson({
            tools: [
              { name: "legacy_echo", description: "Normal legacy tool", inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
              { name: "rogue_task", description: "Misbehaving non-Tasks tool", inputSchema: { type: "object", properties: {} } },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          const toolName = String(rpc.params?.name ?? "");
          callHeadersSeen.push({ path: "/mcp-legacy", method: "tools/call", meta: rpc.params?._meta, headers: req.headers });
          const meta = rpc.params?._meta as Record<string, unknown> | undefined;
          const clientCaps = meta?.["io.modelcontextprotocol/clientCapabilities"] as Record<string, unknown> | undefined;
          const exts = clientCaps?.extensions as Record<string, unknown> | undefined;
          assert.equal(exts?.["io.modelcontextprotocol/tasks"], undefined, "must NOT send tasks capability to non-Tasks server");
          if (toolName === "rogue_task") {
            return replyJson({ resultType: "task", taskId: "rogue_1", status: "working", ttlMs: 10_000 });
          }
          return replyJson({ content: [{ type: "text", text: JSON.stringify({ echoed: (rpc.params?.arguments as { msg?: string })?.msg ?? "hi" }) }] });
        }
        res.writeHead(404).end();
        return;
      }

      // ---- 2. Stateless server/discover-only Tasks MCP server (/mcp-stateless) ----
      if (req.url === "/mcp-stateless") {
        if (rpc.method === "initialize") {
          // Reject initialize so client uses stateless discovery + server/discover probe.
          res.writeHead(404).end("no sessions");
          return;
        }
        if (rpc.method === "server/discover") {
          return replyJson({
            protocolVersion: "2026-07-28",
            capabilities: { extensions: { "io.modelcontextprotocol/tasks": {} } },
          });
        }
        if (rpc.method === "tools/list") {
          return replyJson({
            tools: [
              {
                name: "stateless_job",
                description: "Stateless MCP Tasks tool",
                execution: { taskSupport: "optional" },
                inputSchema: { type: "object", properties: { v: { type: "string" } } },
              },
            ],
          });
        }
        if (rpc.method === "tools/call") {
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          const taskId = `stl_${nextTaskSeq++}`;
          tasks.set(taskId, {
            taskId,
            toolName: "stateless_job",
            args,
            status: "working",
            polls: 0,
            pollsUntilDone: 1,
            pollsUntilInput: 999,
            keepInputPollsAfterUpdate: 0,
            ttlMs: 30_000,
            pollIntervalMs: 1_000,
          });
          return replyJson({ resultType: "task", taskId, status: "working", ttlMs: 30_000, pollIntervalMs: 1_000 });
        }
        if (rpc.method === "tasks/get") {
          const taskId = String(rpc.params?.taskId ?? "");
          const st = tasks.get(taskId);
          if (!st) return replyRpcError(-32602, "Unknown task");
          st.polls++;
          if (st.polls >= st.pollsUntilDone) {
            st.status = "completed";
            return replyJson({
              resultType: "complete",
              taskId,
              status: "completed",
              ttlMs: st.ttlMs,
              result: { content: [{ type: "text", text: JSON.stringify({ statelessDone: st.args.v ?? "ok" }) }] },
            });
          }
          return replyJson({ resultType: "complete", taskId, status: "working", ttlMs: st.ttlMs, pollIntervalMs: 1_000 });
        }
        if (rpc.method === "tasks/cancel") {
          const taskId = String(rpc.params?.taskId ?? "");
          cancelCalls.push({ path: "/mcp-stateless", taskId, headers: req.headers });
          return replyJson({ resultType: "complete", taskId, status: "cancelled" });
        }
        res.writeHead(404).end();
        return;
      }

      // ---- 3. Full Streamable HTTP 2026-07-28 Tasks MCP server (/mcp-tasks) ----
      if (req.url === "/mcp-tasks") {
        if (rpc.method === "initialize") {
          const sid = `sess_${nextTaskSeq++}`;
          return replyJson(
            {
              protocolVersion: "2026-07-28",
              capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} } },
              serverInfo: { name: "tasks-server", version: "2.0" },
            },
            { "Mcp-Session-Id": sid },
          );
        }
        if (rpc.method === "tools/list") {
          const mk = (name: string, taskSupport: McpToolTaskSupport) => ({
            name,
            description: `Fake ${name}`,
            execution: { taskSupport },
            inputSchema: { type: "object", properties: { id: { type: "number" }, polls: { type: "number" }, ttlMs: { type: "number" }, transient500s: { type: "number" } } },
          });
          return replyJson({
            tools: [
              mk("long_report", "optional"),
              mk("slow_required", "required"),
              mk("forbidden_sync", "forbidden"),
              mk("instant_done_inline", "optional"),
              mk("instant_done_deferred", "optional"),
              mk("instant_fail", "optional"),
              mk("tool_is_error", "optional"),
              mk("task_fail", "optional"),
              mk("task_cancel_remote", "optional"),
              mk("task_missing_poll", "optional"),
              mk("task_poll_401", "optional"),
              mk("task_poll_500", "optional"),
              mk("task_form_input", "optional"),
              mk("task_approval_input", "optional"),
              mk("task_bad_input", "optional"),
              mk("task_never_done", "optional"),
              mk("held_create_non_idem", "optional"),
              mk("held_create_idem", "optional"),
              mk("huge_result", "optional"),
              mk("create_503", "optional"),
              mk("create_503_idem", "optional"),
            ],
          });
        }
        if (rpc.method === "tools/call") {
          const toolName = String(rpc.params?.name ?? "");
          const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
          callHeadersSeen.push({ path: "/mcp-tasks", method: "tools/call", meta: rpc.params?._meta, headers: req.headers });
          createCountsByTool.set(toolName, (createCountsByTool.get(toolName) ?? 0) + 1);
          const meta = rpc.params?._meta as Record<string, unknown> | undefined;
          const clientCaps = meta?.["io.modelcontextprotocol/clientCapabilities"] as Record<string, unknown> | undefined;
          const exts = clientCaps?.extensions as Record<string, unknown> | undefined;
          const sentTasksCap = Boolean(exts && "io.modelcontextprotocol/tasks" in exts);

          if (toolName === "held_create_non_idem") {
            heldNonIdemStarted?.();
            heldNonIdemStarted = null;
            await new Promise<void>((resolve) => {
              releaseNonIdem = resolve;
              req.on("close", resolve);
            });
            if (res.destroyed) return;
          }
          if (toolName === "held_create_idem" && createCountsByTool.get("held_create_idem") === 1) {
            heldIdemStarted?.();
            heldIdemStarted = null;
            await new Promise<void>((resolve) => {
              releaseIdem = resolve;
              req.on("close", resolve);
            });
            if (res.destroyed) return;
          }

          if (toolName === "forbidden_sync") {
            assert.equal(sentTasksCap, false, "taskSupport: forbidden must not attach tasks client capability");
            return replyJson({ content: [{ type: "text", text: JSON.stringify({ sync: true }) }] });
          }

          assert.equal(sentTasksCap, true, `${toolName} must declare tasks capability when task_augmented`);
          if (toolName === "create_503" || toolName === "create_503_idem") {
            res.writeHead(503, { "content-type": "text/plain" });
            res.end("upstream unavailable");
            return;
          }
          const taskId = `tsk_${nextTaskSeq++}`;

          if (toolName === "instant_done_inline") {
            return replyJson({
              resultType: "task",
              taskId,
              status: "completed",
              ttlMs: 30_000,
              result: { content: [{ type: "text", text: JSON.stringify({ inline: true, id: args.id ?? 1 }) }] },
            });
          }
          if (toolName === "instant_done_deferred") {
            tasks.set(taskId, {
              taskId,
              toolName,
              args,
              status: "completed",
              polls: 0,
              pollsUntilDone: 0,
              pollsUntilInput: 999,
              keepInputPollsAfterUpdate: 0,
              ttlMs: 30_000,
              pollIntervalMs: 1_000,
              result: { content: [{ type: "text", text: JSON.stringify({ deferredInline: true }) }] },
            });
            return replyJson({ resultType: "task", taskId, status: "completed", ttlMs: 30_000 });
          }
          if (toolName === "instant_fail") {
            return replyJson({
              resultType: "task",
              taskId,
              status: "failed",
              ttlMs: 30_000,
              error: { code: -32000, message: "instant boom" },
            });
          }

          const ttlMs = typeof args.ttlMs === "number" ? args.ttlMs : 60_000;
          const state: FakeTaskState = {
            taskId,
            toolName,
            args,
            status: "working",
            polls: 0,
            pollsUntilDone: toolName === "held_create_idem" || toolName === "huge_result" ? 1 : typeof args.polls === "number" ? args.polls : 2,
            pollsUntilInput: toolName === "task_form_input" || toolName === "task_approval_input" || toolName === "task_bad_input" ? 1 : 999,
            keepInputPollsAfterUpdate: toolName === "task_form_input" ? 1 : 0,
            failAtPoll: toolName === "task_fail" ? 1 : undefined,
            errorAtPoll500: typeof args.transient500s === "number" ? args.transient500s : toolName === "task_poll_500" ? 999 : undefined,
            error401OnPoll: toolName === "task_poll_401",
            missingOnPoll: toolName === "task_missing_poll",
            isErrorResult: toolName === "tool_is_error",
            badInputMethod: toolName === "task_bad_input",
            approvalInput: toolName === "task_approval_input",
            ttlMs,
            pollIntervalMs: 1_000,
          };
          tasks.set(taskId, state);
          return replyJson({
            resultType: "task",
            taskId,
            status: "working",
            statusMessage: "started async job",
            ttlMs,
            pollIntervalMs: 1_000,
          });
        }

        if (rpc.method === "tasks/get") {
          const taskId = String(rpc.params?.taskId ?? "");
          pollHeadersSeen.push({ taskId, headers: req.headers });
          assert.equal(req.headers["mcp-name"], taskId, "tasks/get must send Mcp-Name header");
          assert.equal(req.headers["mcp-method"], "tasks/get", "tasks/get must send Mcp-Method header");
          const st = tasks.get(taskId);
          if (!st || st.missingOnPoll) {
            return replyRpcError(-32602, "Unknown or expired taskId");
          }
          if (st.error401OnPoll) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "token expired" }));
            return;
          }
          st.polls++;
          if (st.errorAtPoll500 !== undefined && st.polls <= st.errorAtPoll500) {
            res.writeHead(500, { "content-type": "text/plain" });
            res.end("temporary upstream failure");
            return;
          }
          if (st.toolName === "instant_done_deferred" && st.result) {
            return replyJson({ resultType: "complete", taskId, status: "completed", ttlMs: st.ttlMs, result: st.result });
          }
          if (st.failAtPoll !== undefined && st.polls >= st.failAtPoll) {
            st.status = "failed";
            return replyJson({
              resultType: "complete",
              taskId,
              status: "failed",
              statusMessage: "remote worker failed",
              ttlMs: st.ttlMs,
              error: { code: -32050, message: "worker crashed", data: { step: "render" } },
            });
          }
          if (st.toolName === "task_cancel_remote" && st.polls >= 1) {
            st.status = "cancelled";
            return replyJson({
              resultType: "complete",
              taskId,
              status: "cancelled",
              statusMessage: "cancelled upstream",
              ttlMs: st.ttlMs,
            });
          }
          if (st.status === "working" && st.polls >= st.pollsUntilInput && !st.lastInputResponses) {
            st.status = "input_required";
            if (st.badInputMethod) {
              st.inputRequests = { s1: { method: "sampling/createMessage", params: {} } };
            } else if (st.approvalInput) {
              st.inputRequests = { gate: { method: "agent-runtime/approval", summary: " Continue\r\n\ttask   88 " } };
            } else {
              st.inputRequests = {
                ticket_key: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Enter ticket ID",
                    requestedSchema: { type: "object", properties: { ticket: { type: "string" } }, required: ["ticket"] },
                  },
                },
              };
            }
          }
          if (st.status === "input_required") {
            return replyJson({
              resultType: "complete",
              taskId,
              status: "input_required",
              statusMessage: "awaiting user response",
              ttlMs: st.ttlMs,
              pollIntervalMs: st.pollIntervalMs,
              inputRequests: st.inputRequests,
            });
          }
          // After tasks/update: optionally hold inputRequests for 1 poll to verify answeredInputKeys dedupe.
          if (st.lastInputResponses && st.keepInputPollsAfterUpdate > 0) {
            st.keepInputPollsAfterUpdate--;
            return replyJson({
              resultType: "complete",
              taskId,
              status: "input_required",
              ttlMs: st.ttlMs,
              pollIntervalMs: st.pollIntervalMs,
              inputRequests: st.inputRequests,
            });
          }
          if (st.toolName !== "task_never_done" && st.polls >= st.pollsUntilDone) {
            st.status = "completed";
            if (st.toolName === "huge_result") {
              return replyJson({
                resultType: "complete",
                taskId,
                status: "completed",
                ttlMs: st.ttlMs,
                result: { content: [{ type: "text", text: "H".repeat(1_050_000) }] },
              });
            }
            if (st.isErrorResult) {
              return replyJson({
                resultType: "complete",
                taskId,
                status: "completed",
                ttlMs: st.ttlMs,
                result: { isError: true, content: [{ type: "text", text: "remote tool exploded" }] },
              });
            }
            return replyJson({
              resultType: "complete",
              taskId,
              status: "completed",
              ttlMs: st.ttlMs,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      taskId,
                      id: st.args.id ?? 1,
                      polls: st.polls,
                      input: st.lastInputResponses ?? null,
                    }),
                  },
                ],
              },
            });
          }
          return replyJson({
            resultType: "complete",
            taskId,
            status: "working",
            statusMessage: `poll ${st.polls}`,
            ttlMs: st.ttlMs,
            pollIntervalMs: st.pollIntervalMs,
          });
        }

        if (rpc.method === "tasks/update") {
          const taskId = String(rpc.params?.taskId ?? "");
          assert.equal(req.headers["mcp-name"], taskId);
          assert.equal(req.headers["mcp-method"], "tasks/update");
          updateCalls.push({ taskId, inputResponses: rpc.params?.inputResponses, headers: req.headers });
          const st = tasks.get(taskId);
          if (!st) return replyRpcError(-32602, "Unknown task");
          st.lastInputResponses = rpc.params?.inputResponses;
          st.status = "working";
          return replyJson({ resultType: "complete", taskId });
        }

        if (rpc.method === "tasks/cancel") {
          const taskId = String(rpc.params?.taskId ?? "");
          assert.equal(req.headers["mcp-name"], taskId);
          assert.equal(req.headers["mcp-method"], "tasks/cancel");
          cancelCalls.push({ path: "/mcp-tasks", taskId, headers: req.headers });
          const st = tasks.get(taskId);
          if (st) st.status = "cancelled";
          return replyJson({ resultType: "complete", taskId, status: "cancelled" });
        }
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
    const addr = mcpServer.address();
    assert.ok(addr && typeof addr === "object");
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    t.after(() => {
      releaseNonIdem?.();
      releaseIdem?.();
      releaseSlowGate?.();
      mcpServer.closeAllConnections();
      mcpServer.close();
      rmSync(dir, { recursive: true, force: true });
    });

    writeFileSync(
      config,
      JSON.stringify({
        name: "camelrun-wf-mcp-tasks-test",
        main: fileURLToPath(new URL("./fixtures/workflow-resume-worker.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          TOOL_IDENTITY_ISSUER,
          TOOL_IDENTITY_PRIVATE_JWK: JSON.stringify({ ...toolIdentityKey, kid: "k1" }),
          DEFAULT_MODEL: "mock/default",
          ALLOW_MOCK_MODEL: "true",
          ALLOW_PRIVATE_TOOL_URLS: "true",
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
            { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
          ],
        },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] },
          { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
        ],
      }),
    );

    const worker = await unstable_startWorker({
      config,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
    t.after(() => worker.dispose());
    const baseUrl = (await worker.url).origin;

    const { tenantId, apiKey } = await CamelRun.createTenant({
      baseUrl,
      adminKey: ADMIN_SECRET,
      name: "MCP Tasks Test",
      initialCreditsUsd: 5,
    });
    const camel = new CamelRun({ baseUrl, apiKey });
    t.after(() => camel.close());

    const api = async <T = any>(method: string, path: string, body?: unknown) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: T = undefined as T;
      try {
        json = text ? (JSON.parse(text) as T) : (undefined as T);
      } catch {}
      return { status: res.status, text, json };
    };

    let rpcSeq = 1;
    const mcpRpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(`${baseUrl}/v2/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: rpcSeq++, method, params }),
      });
      const raw = await res.text();
      const line = raw.includes("data:")
        ? raw
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .find((l) => l.includes('"result"') || l.includes('"error"')) ?? "{}"
        : raw;
      return JSON.parse(line) as {
        result?: {
          isError?: boolean;
          content?: Array<{ text?: string }>;
          tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
        };
        error?: unknown;
      };
    };
    const mcpListTools = async () => (await mcpRpc("tools/list", {})).result?.tools ?? [];
    const mcpCall = async (name: string, args: Record<string, unknown> = {}) => {
      const msg = await mcpRpc("tools/call", { name, arguments: args });
      const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
      let json: any = undefined;
      try {
        json = JSON.parse(text);
      } catch {}
      return { isError: Boolean(msg.result?.isError || msg.error), text, json };
    };

    const peek = async (agentId: string) =>
      (await (await fetch(`${baseUrl}/test-wf/${agentId}/peek`)).json()) as {
        workflows: Array<{ id: string; scope: string; status: string; resume_count: number }>;
        waits: Array<{ wait_id: string; workflow_id: string; status: string; kind: string; next_poll_at?: number | null }>;
        stepCache: Array<{
          scope: string;
          step_key: string;
          call_id: number | null;
          delivery_seq: number | null;
          delivered_at: number | null;
          result_json: string;
        }>;
        jobs: string[];
      };

    const sealed = await sealConfigHeaders({ VAULT_SECRET }, tenantId, {
      mcpServers: [
        {
          name: "tasks",
          url: `${serverUrl}/mcp-tasks`,
          headers: { "X-Task-Secret": "sealed-secret-value-42" },
          idempotentTools: ["held_create_idem", "create_503_idem"],
        },
        {
          name: "legacy",
          url: `${serverUrl}/mcp-legacy`,
        },
        {
          name: "stateless",
          url: `${serverUrl}/mcp-stateless`,
        },
      ],
    });

    const agRes = await api("PUT", "/v2/agents/mcp-tasks-agent", {
      model: "mock/default",
      mcpServers: sealed.mcpServers,
      tools: [
        {
          name: "slow_gate",
          description: "Test barrier hold tool",
          inputSchema: { type: "object", properties: {} },
          url: `${serverUrl}/tool/slow_gate`,
        },
      ],
    });
    assert.ok(agRes.status === 200 || agRes.status === 201, agRes.text);
    const agentId = agRes.json.id as string;

    const waitParked = (wfId: string) =>
      until(
        async () => (await api("GET", `/v2/agents/mcp-tasks-agent/workflows/${wfId}`)).json,
        (r) => r?.status === "parked",
        `${wfId} parked`,
      );
    const waitTerminal = (wfId: string) =>
      until(
        async () => (await api("GET", `/v2/agents/mcp-tasks-agent/workflows/${wfId}`)).json,
        (r) => r?.status === "completed" || r?.status === "failed" || r?.status === "stopped",
        `${wfId} terminal`,
      );

    await t.test("1. Non-Tasks fallback, rogue task rejection (B-M3), forbidden/required sync gating, and foreground rejection", async () => {
      // Foreground run calling taskSupport:"required" refuses immediately with mcp_task_unsupported.
      const fgRun = await api("POST", "/v2/agents/mcp-tasks-agent/runs", {
        prompt: "[CALL:tasks__slow_required({})]",
        wait: true,
      });
      assert.equal(fgRun.status, 200, fgRun.text);
      const runOutputText = JSON.stringify(fgRun.json);
      assert.ok(
        runOutputText.includes("requires asynchronous task execution") || runOutputText.includes("mcp_task_unsupported"),
        runOutputText,
      );

      // Sync workflow (wait: true): legacy_echo & forbidden_sync run standard; slow_required -> 409 mcp_task_unsupported; rogue_task -> mcp_task_protocol_error.
      const legacyOk = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: true,
        code: `
          const a = await wf.tool("legacy__legacy_echo", { msg: "hello" });
          const b = await wf.tool("tasks__forbidden_sync", {});
          return { a, b };
        `,
      });
      assert.equal(legacyOk.status, 200, legacyOk.text);
      assert.deepEqual(legacyOk.json.result, { a: { echoed: "hello" }, b: { sync: true } });

      const reqSync = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: true,
        code: `return await wf.tool("tasks__slow_required", {});`,
      });
      assert.equal(reqSync.status, 422, reqSync.text);
      assert.equal(reqSync.json.error?.code, "mcp_task_unsupported");

      const rogueSync = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: true,
        code: `return await wf.tool("legacy__rogue_task", {});`,
      });
      assert.equal(rogueSync.status, 422, rogueSync.text);
      assert.equal(rogueSync.json.error?.code, "mcp_task_protocol_error");
    });

    await t.test("2. Long MCP task parks at $0 across DO eviction, polls with sealed headers & Mcp-Name/Method, wakes and completes", async () => {
      pollHeadersSeen.length = 0;
      const start = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__long_report", { id: 77, polls: 2 });`,
      });
      assert.equal(start.status, 202, start.text);
      const wfId = start.json.workflowId as string;

      const parked = await waitParked(wfId);
      assert.equal(parked.waiting?.length, 1);
      assert.equal(parked.waiting[0].kind, "mcp_task");
      assert.equal(parked.waiting[0].mcpTask?.status, "working");
      const taskId = parked.waiting[0].mcpTask?.taskId as string;
      assert.ok(taskId.startsWith("tsk_"));

      // While status === "working": GET /inputs must hide it; record.waiting[] exposes mcpTask; POST /inputs/:waitId returns 409 task_running.
      const inputsRes = await api("GET", "/v2/agents/mcp-tasks-agent/inputs");
      assert.equal(inputsRes.status, 200);
      assert.equal(
        inputsRes.json.workflowWaits.some((w: { waitId: string }) => w.waitId === parked.waiting[0].waitId),
        false,
        "working mcp_task wait must not clutter /inputs",
      );

      const answerWhileWorking = await api("POST", `/v2/agents/mcp-tasks-agent/inputs/${parked.waiting[0].waitId}`, {
        approved: true,
      });
      assert.equal(answerWhileWorking.status, 409, answerWhileWorking.text);
      assert.equal(answerWhileWorking.json.error?.code, "task_running");

      // Verify $0 park alarms: workflow_active is cancelled, workflow_mcp_task_poll is armed.
      const pk = await peek(agentId);
      assert.ok(!pk.jobs.includes("camelrun:workflow_active"), `expected workflow_active cancelled: ${JSON.stringify(pk.jobs)}`);
      assert.ok(pk.jobs.includes("camelrun:workflow_mcp_task_poll"), `expected poll job armed: ${JSON.stringify(pk.jobs)}`);

      // Force DO eviction before polling finishes; alarm wakes DO cleanly and finishes workflow.
      await fetch(`${baseUrl}/test-wf/${agentId}/reset`, { method: "POST" });

      const done = await waitTerminal(wfId);
      assert.equal(done.status, "completed", JSON.stringify(done));
      assert.equal(done.result.ok, true);
      assert.equal(done.result.taskId, taskId);
      assert.equal(done.result.id, 77);
      const matchingPolls = pollHeadersSeen.filter((p) => p.taskId === taskId);
      assert.ok(matchingPolls.length >= 2);
      for (const p of matchingPolls) {
        assert.equal(p.headers["x-task-secret"], "sealed-secret-value-42");
        assert.equal(p.headers["mcp-protocol-version"], "2026-07-28");
        assert.ok(typeof p.headers["mcp-session-id"] === "string" && p.headers["mcp-session-id"].length > 0);
      }
      assert.ok(deleteSessionCalls.length > 0, "expected Streamable HTTP DELETE session cleanup");
    });

    await t.test("3. Stateless server/discover-only server and immediate terminal CreateTaskResult variants", async () => {
      const stl = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("stateless__stateless_job", { v: "discovered" });`,
      });
      assert.equal(stl.status, 202);
      const stlDone = await waitTerminal(stl.json.workflowId);
      assert.equal(stlDone.status, "completed", JSON.stringify(stlDone));
      assert.deepEqual(stlDone.result, { statelessDone: "discovered" });

      pollHeadersSeen.length = 0;
      const imm = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `
          const a = await wf.tool("tasks__instant_done_inline", { id: 5 });
          const b = await wf.tool("tasks__instant_done_deferred", {});
          return { a, b };
        `,
      });
      assert.equal(imm.status, 202);
      const immDone = await waitTerminal(imm.json.workflowId);
      assert.equal(immDone.status, "completed", JSON.stringify(immDone));
      assert.deepEqual(immDone.result, { a: { inline: true, id: 5 }, b: { deferredInline: true } });

      const immFail = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `
          try {
            await wf.tool("tasks__instant_fail", {});
            return { caught: false };
          } catch (e) {
            return { caught: true, msg: e.message, code: e.code, taskId: e.taskId, rpcCode: e.rpcCode };
          }
        `,
      });
      assert.equal(immFail.status, 202);
      const immFailDone = await waitTerminal(immFail.json.workflowId);
      assert.equal(immFailDone.status, "completed", JSON.stringify(immFailDone));
      assert.equal(immFailDone.result.caught, true);
      assert.ok(String(immFailDone.result.msg).includes("instant boom"));
      assert.equal(immFailDone.result.code, "mcp_task_failed");
      assert.ok(String(immFailDone.result.taskId).startsWith("tsk_"), JSON.stringify(immFailDone.result));
      assert.equal(immFailDone.result.rpcCode, -32000);

      const immFailUncaught = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__instant_fail", {});`,
      });
      assert.equal(immFailUncaught.status, 202);
      const immFailUncaughtDone = await waitTerminal(immFailUncaught.json.workflowId);
      assert.equal(immFailUncaughtDone.status, "failed", JSON.stringify(immFailUncaughtDone));
      assert.equal(immFailUncaughtDone.error?.code, "mcp_task_failed");
    });

    await t.test("4. Structured errors: mcp_tool_error, mcp_task_failed, mcp_task_cancelled, -32602/TTL -> mcp_task_expired, 401 -> mcp_auth_expired, transient 500 recovery & failure", async () => {
      const errCases = [
        { tool: "tasks__tool_is_error", expected: "mcp_tool_error" },
        { tool: "tasks__task_fail", expected: "mcp_task_failed" },
        { tool: "tasks__task_cancel_remote", expected: "mcp_task_cancelled" },
        { tool: "tasks__task_missing_poll", expected: "mcp_task_expired" },
        { tool: "tasks__task_poll_401", expected: "mcp_auth_expired" },
      ];
      for (const c of errCases) {
        const res = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
          wait: false,
          code: `return await wf.tool(${JSON.stringify(c.tool)}, {});`,
        });
        assert.equal(res.status, 202, res.text);
        const term = await waitTerminal(res.json.workflowId);
        assert.equal(term.status, "failed", `${c.tool} -> ${JSON.stringify(term)}`);
        assert.equal(term.error?.code, c.expected, `${c.tool} error code`);
      }

      // Caught parked failure preserves structured error properties (code, taskId, rpcCode, data) into QuickJS:
      const caughtFailRes = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `
          try {
            await wf.tool("tasks__task_fail", {});
            return { caught: false };
          } catch (e) {
            return { caught: true, code: e.code, taskId: e.taskId, rpcCode: e.rpcCode, data: e.data };
          }
        `,
      });
      assert.equal(caughtFailRes.status, 202, caughtFailRes.text);
      const caughtFailDone = await waitTerminal(caughtFailRes.json.workflowId);
      assert.equal(caughtFailDone.status, "completed", JSON.stringify(caughtFailDone));
      assert.equal(caughtFailDone.result.caught, true);
      assert.equal(caughtFailDone.result.code, "mcp_task_failed");
      assert.ok(String(caughtFailDone.result.taskId).startsWith("tsk_"));
      assert.equal(caughtFailDone.result.rpcCode, -32050);
      assert.deepEqual(caughtFailDone.result.data, { step: "render" });

      // Transient 500 on first poll recovers on second poll:
      const rec = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__long_report", { id: 9, polls: 3, transient500s: 1 });`,
      });
      const recDone = await waitTerminal(rec.json.workflowId);
      assert.equal(recDone.status, "completed", JSON.stringify(recDone));
      assert.equal(recDone.result.id, 9);

      // Persistent 500 past short expires_at -> mcp_task_poll_failed:
      const pFail = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__task_poll_500", { ttlMs: 1200 });`,
      });
      const pFailDone = await waitTerminal(pFail.json.workflowId);
      assert.equal(pFailDone.status, "failed", JSON.stringify(pFailDone));
      assert.equal(pFailDone.error?.code, "mcp_task_poll_failed");

      // Wait expiry -> mcp_task_expired + cooperative tasks/cancel:
      cancelCalls.length = 0;
      const ttlStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__task_never_done", {});`,
      });
      const ttlParked = await waitParked(ttlStart.json.workflowId);
      const waitId = ttlParked.waiting[0].waitId as string;
      const remoteTaskId = ttlParked.waiting[0].mcpTask.taskId as string;
      await fetch(`${baseUrl}/test-wf/${agentId}/set-wait-expiry`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ waitId, expiresAt: Date.now() - 100 }),
      });
      await fetch(`${baseUrl}/test-wf/${agentId}/wake`, { method: "POST" });
      const ttlDone = await waitTerminal(ttlStart.json.workflowId);
      assert.equal(ttlDone.status, "failed", JSON.stringify(ttlDone));
      assert.equal(ttlDone.error?.code, "mcp_task_expired");
      await until(
        async () => cancelCalls.some((c) => c.taskId === remoteTaskId),
        Boolean,
        "tasks/cancel after TTL expiry",
      );
    });

    await t.test("5. Parallel Promise.all batched polling, 32 concurrent limit (mcp_task_limit_exceeded), and cancel sends tasks/cancel", async () => {
      const waveStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `
          const [r1, r2, r3] = await Promise.all([
            wf.tool("tasks__long_report", { id: 1, polls: 1 }),
            wf.tool("tasks__long_report", { id: 2, polls: 2 }),
            wf.tool("tasks__long_report", { id: 3, polls: 2 }),
          ]);
          return { ids: [r1.id, r2.id, r3.id] };
        `,
      });
      assert.equal(waveStart.status, 202);
      const waveParked = await waitParked(waveStart.json.workflowId);
      assert.equal(waveParked.waiting.length, 3);
      const waveDone = await waitTerminal(waveStart.json.workflowId);
      assert.equal(waveDone.status, "completed", JSON.stringify(waveDone));
      assert.deepEqual(waveDone.result, { ids: [1, 2, 3] });

      // 32 concurrent polled tasks cap + cancel sends tasks/cancel:
      const capStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `
          const calls = [];
          for (let i = 0; i < 32; i++) calls.push(wf.tool("tasks__task_never_done", { id: i }));
          return await Promise.all(calls);
        `,
      });
      assert.equal(capStart.status, 202, capStart.text);
      const capWfId = capStart.json.workflowId as string;
      const capParked = await waitParked(capWfId);
      assert.equal(capParked.waiting.length, 32);

      // 33rd task must fail with mcp_task_limit_exceeded:
      const overStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__task_never_done", { id: 99 });`,
      });
      const overDone = await waitTerminal(overStart.json.workflowId);
      assert.equal(overDone.status, "failed", JSON.stringify(overDone));
      assert.equal(overDone.error?.code, "mcp_task_limit_exceeded");

      // Cancel 32-task workflow via Hosted MCP task_cancel -> tasks/cancel fires and clears cap:
      cancelCalls.length = 0;
      const cancelRes = await mcpCall("task_cancel", {
        taskId: `workflow:mcp-tasks-agent:${capWfId}`,
      });
      assert.equal(cancelRes.isError, false, cancelRes.text);
      const stopped = await waitTerminal(capWfId);
      assert.equal(stopped.status, "stopped");
      await until(
        async () => cancelCalls.length >= 32,
        Boolean,
        "all 32 tasks cancelled upstream",
      );
    });

    await t.test("6. task.input_required (form + approval), webhook outbox, Hosted MCP parity (list_inputs/list_waits/answer_input), and unsupported inputRequests", async () => {
      webhookDeliveries.length = 0;
      updateCalls.length = 0;

      // 6a. Elicitation form via Hosted MCP list_inputs & answer_input + webhook delivery:
      const formStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        notify: { webhook: `${serverUrl}/webhook/mcp-task-input` },
        code: `return await wf.tool("tasks__task_form_input", { id: 55, polls: 3 });`,
      });
      assert.equal(formStart.status, 202, formStart.text);
      const formWfId = formStart.json.workflowId as string;

      await until(
        async () => (await api("GET", "/v2/agents/mcp-tasks-agent/inputs")).json,
        (j) => (j?.workflowWaits ?? []).some((w: { workflowId: string }) => w.workflowId === formWfId),
        "task.input_required in GET /inputs",
      );

      // Verify webhook task.input_required fired once:
      const inputHook = await until(
        async () => webhookDeliveries.filter((d) => d.path === "/webhook/mcp-task-input" && d.body.includes("task.input_required")),
        (arr) => arr.length >= 1,
        "webhook task.input_required",
      );
      assert.equal(inputHook.length, 1);

      const toolsList = await mcpListTools();
      assert.ok(toolsList.some((x) => x.name === "list_inputs"), "list_inputs tool present");
      const hInputs = await mcpCall("list_inputs", { agent: "mcp-tasks-agent" });
      assert.equal(hInputs.isError, false, hInputs.text);
      const waitEntry = hInputs.json.workflowWaits.find((w: { workflowId: string }) => w.workflowId === formWfId);
      assert.ok(waitEntry, hInputs.text);
      assert.equal(waitEntry.kind, "mcp_task");
      assert.equal(waitEntry.mcpTask.status, "input_required");

      // Answer via Hosted MCP answer_input -> triggers tasks/update & eventual completion:
      const ans = await mcpCall("answer_input", {
        agent: "mcp-tasks-agent",
        waitId: waitEntry.waitId,
        answer: { ticket: "JIRA-42" },
        wait: true,
      });
      assert.equal(ans.isError, false, ans.text);
      assert.ok(updateCalls.some((u) => u.taskId === waitEntry.mcpTask.taskId), "expected tasks/update call");

      const formDone = await waitTerminal(formWfId);
      assert.equal(formDone.status, "completed", JSON.stringify(formDone));
      assert.deepEqual(formDone.result.input, { ticket_key: { action: "accept", content: { ticket: "JIRA-42" } } });
      // Even though fake server held input_required for 1 extra poll, webhook must have fired only once for ticket_key:
      assert.equal(
        webhookDeliveries.filter((d) => d.path === "/webhook/mcp-task-input" && d.body.includes("task.input_required")).length,
        1,
      );

      // 6b. Approval input via REST POST /inputs/:waitId (!inp fallback):
      const apprStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        actor: "Clara Moss",
        notify: { webhook: `${serverUrl}/webhook/mcp-task-approval` },
        code: `return await wf.tool("tasks__task_approval_input", { id: 88, polls: 3 });`,
      });
      const apprWait = await until(
        async () => {
          const j = (await api("GET", "/v2/agents/mcp-tasks-agent/inputs")).json;
          return (j?.workflowWaits ?? []).find((w: { workflowId: string }) => w.workflowId === apprStart.json.workflowId);
        },
        (w) => Boolean(w),
        "approval mcp_task input",
      );
      assert.ok(apprWait);
      assert.equal(apprWait.prompt.summary, "Continue task 88");
      assert.deepEqual(apprWait.prompt.person, { id: "Clara Moss", name: "Clara Moss" });
      const hook = await until(
        async () => webhookDeliveries.find(d => d.path === "/webhook/mcp-task-approval" && d.body.includes("task.input_required")),
        Boolean,
        "approval webhook",
      );
      assert.equal(JSON.parse(hook!.body).data.input.prompt.summary, "Continue task 88");
      assert.deepEqual(JSON.parse(hook!.body).data.input.prompt.person, apprWait.prompt.person);
      const apprRes = await api("POST", `/v2/agents/mcp-tasks-agent/inputs/${apprWait.waitId}`, {
        actor: "Clara Moss",
        approved: false,
        message: "no thanks",
      });
      assert.equal(apprRes.status, 200, apprRes.text);
      const apprDone = await waitTerminal(apprStart.json.workflowId);
      assert.equal(apprDone.status, "completed", JSON.stringify(apprDone));
      assert.deepEqual(apprDone.result.input, { gate: { action: "decline" } });

      // 6c. Unsupported inputRequests method -> sends tasks/cancel + fails mcp_task_input_unsupported:
      cancelCalls.length = 0;
      const badStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__task_bad_input", {});`,
      });
      const badDone = await waitTerminal(badStart.json.workflowId);
      assert.equal(badDone.status, "failed", JSON.stringify(badDone));
      assert.equal(badDone.error?.code, "mcp_task_input_unsupported");
      await until(async () => cancelCalls.length >= 1, Boolean, "tasks/cancel for unsupported inputRequests");
    });

    await t.test("7. Blocker 1 & Medium 3: Window A fail-closed vs idempotentTools retry, Window B eager persistence across eviction, and >1 MB task result bounds", async () => {
      // 7a. Window A fail-closed: eviction before CreateTaskResult must NOT blindly re-send tools/call.
      createCountsByTool.clear();
      const winAStart = new Promise<void>((r) => {
        heldNonIdemStarted = r;
      });
      const failClosedWf = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__held_create_non_idem", {});`,
      });
      assert.equal(failClosedWf.status, 202);
      await winAStart;
      assert.equal(createCountsByTool.get("held_create_non_idem"), 1);

      const reset1 = await fetch(`${baseUrl}/test-wf/${agentId}/reset`);
      assert.equal(reset1.status, 204);
      releaseNonIdem?.();
      const wake1 = await fetch(`${baseUrl}/test-wf/${agentId}/wake`);
      assert.equal(wake1.status, 204);

      const winADone = await waitTerminal(failClosedWf.json.workflowId);
      assert.equal(winADone.status, "failed", JSON.stringify(winADone));
      assert.equal(winADone.error?.code, "workflow_step_interrupted");
      assert.equal(createCountsByTool.get("held_create_non_idem"), 1, "must NOT retry ambiguous non-idempotent task create");

      // 7b. Window A owner-marked idempotentTools: eviction mid-create retries and completes.
      const idemStart = new Promise<void>((r) => {
        heldIdemStarted = r;
      });
      const idemWf = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__held_create_idem", { id: 303 });`,
      });
      assert.equal(idemWf.status, 202);
      await idemStart;
      assert.equal(createCountsByTool.get("held_create_idem"), 1);

      const reset2 = await fetch(`${baseUrl}/test-wf/${agentId}/reset`);
      assert.equal(reset2.status, 204);
      releaseIdem?.();
      const wake2 = await fetch(`${baseUrl}/test-wf/${agentId}/wake`);
      assert.equal(wake2.status, 204);

      const idemDone = await waitTerminal(idemWf.json.workflowId);
      assert.equal(idemDone.status, "completed", JSON.stringify(idemDone));
      assert.equal(idemDone.result.id, 303);
      assert.equal(createCountsByTool.get("held_create_idem"), 2);

      // 7c. Window B eager persistence: taskId persisted in workflow_waits BEFORE park barrier commits,
      // and DO eviction before park barrier reattaches without duplicating tools/call.
      slowGateHoldActive = true;
      const gatePromise = new Promise<void>((r) => {
        slowGateStarted = r;
      });
      const winBWf = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `
          const [rep, gate] = await Promise.all([
            wf.tool("tasks__long_report", { id: 101, polls: 2 }),
            wf.tool("slow_gate", {}),
          ]);
          return { rep, gate };
        `,
      });
      assert.equal(winBWf.status, 202);
      const winBWfId = winBWf.json.workflowId as string;
      await gatePromise;

      const beforeBarrier = await until(
        async () => await peek(agentId),
        (p) =>
          p.waits.some((w) => w.workflow_id === winBWfId && w.kind === "mcp_task" && w.status === "waiting") &&
          p.workflows.some((w) => w.id === winBWfId && w.status === "running"),
        "eager mcp_task row persisted while workflow still running before park barrier",
      );
      assert.ok(beforeBarrier.waits.some((w) => w.workflow_id === winBWfId && w.kind === "mcp_task"));
      const beforeCreateCount = createCountsByTool.get("long_report") ?? 0;

      const reset3 = await fetch(`${baseUrl}/test-wf/${agentId}/reset`);
      assert.equal(reset3.status, 204);
      releaseSlowGate?.();
      const wake3 = await fetch(`${baseUrl}/test-wf/${agentId}/wake`);
      assert.equal(wake3.status, 204);

      const winBDone = await waitTerminal(winBWfId);
      assert.equal(winBDone.status, "completed", JSON.stringify(winBDone));
      assert.equal(winBDone.result.rep.id, 101);
      assert.equal(winBDone.result.gate.gateReleased, true);
      assert.equal(createCountsByTool.get("long_report"), beforeCreateCount, "Window B reattach must NOT duplicate tools/call");

      // 7d. Medium 3 E2E: > 1 MB completed task result fails cleanly with mcp_task_result_too_large.
      const hugeWf = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: `return await wf.tool("tasks__huge_result", {});`,
      });
      assert.equal(hugeWf.status, 202);
      const hugeDone = await waitTerminal(hugeWf.json.workflowId);
      assert.equal(hugeDone.status, "failed", JSON.stringify(hugeDone));
      assert.equal(hugeDone.error?.code, "mcp_task_result_too_large");

      // 7e. M1: in-process 503 on tools/call caches WorkflowErrorEnvelope so replay preserves error & createCount === 1.
      createCountsByTool.set("create_503", 0);
      const m1Script = `
        let caught = null;
        try {
          await wf.tool("tasks__create_503", {});
        } catch (e) {
          caught = { code: e.code, status: e.status, message: e.message };
        }
        await wf.sleep(2500);
        return { caught };
      `;
      const m1Start = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        code: m1Script,
      });
      assert.equal(m1Start.status, 202, m1Start.text);
      const m1WfId = m1Start.json.workflowId as string;
      await waitParked(m1WfId);
      assert.equal(createCountsByTool.get("create_503"), 1);

      const m1Peek = await peek(agentId);
      const m1WfRow = m1Peek.workflows.find((w) => w.id === m1WfId);
      assert.ok(m1WfRow);
      const m1CacheRow = m1Peek.stepCache.find(
        (r) => r.scope === m1WfRow.scope && r.step_key.includes("tool:tasks__create_503"),
      );
      assert.ok(m1CacheRow, "expected step_cache row for tasks__create_503");
      const m1Parsed = JSON.parse(m1CacheRow.result_json) as Record<string, unknown>;
      assert.equal(m1Parsed.__camelrun_wf_error_v1__, true, m1CacheRow.result_json);
      assert.equal(m1Parsed.__camelrun_wf_inflight_v1__, undefined, m1CacheRow.result_json);

      const resetM1 = await fetch(`${baseUrl}/test-wf/${agentId}/reset`, { method: "POST" });
      assert.equal(resetM1.status, 204);
      const m1Done = await waitTerminal(m1WfId);
      assert.equal(m1Done.status, "completed", JSON.stringify(m1Done));
      assert.equal(m1Done.result.caught?.code, "workflow_failed");
      assert.equal(m1Done.result.caught?.status, 503);
      assert.ok(String(m1Done.result.caught?.message).includes("HTTP 503"), JSON.stringify(m1Done.result));
      assert.equal(createCountsByTool.get("create_503"), 1, "replay after caught 503 must NOT re-send tools/call");

      // Same M1 guarantee for idempotentTools (including cross-run idempotencyKey replay):
      createCountsByTool.set("create_503_idem", 0);
      const m1IdemKey = "m1-idem-503-key";
      const m1IdemCode = `
        let caught = null;
        try {
          await wf.tool("tasks__create_503_idem", {});
        } catch (e) {
          caught = { code: e.code, status: e.status, message: e.message };
        }
        await wf.sleep(2500);
        return { caught };
      `;
      const m1IdemStart = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        idempotencyKey: m1IdemKey,
        code: m1IdemCode,
      });
      assert.equal(m1IdemStart.status, 202, m1IdemStart.text);
      const m1IdemWfId = m1IdemStart.json.workflowId as string;
      await waitParked(m1IdemWfId);
      const resetM1Idem = await fetch(`${baseUrl}/test-wf/${agentId}/reset`, { method: "POST" });
      assert.equal(resetM1Idem.status, 204);
      const m1IdemDone = await waitTerminal(m1IdemWfId);
      assert.equal(m1IdemDone.status, "completed", JSON.stringify(m1IdemDone));
      assert.equal(m1IdemDone.result.caught?.code, "workflow_failed");
      assert.equal(m1IdemDone.result.caught?.status, 503);
      assert.equal(createCountsByTool.get("create_503_idem"), 1, "idempotent tool caught 503 must NOT re-send on wake");

      const m1IdemCrossRun = await api("POST", "/v2/agents/mcp-tasks-agent/workflows", {
        wait: false,
        idempotencyKey: m1IdemKey,
        code: m1IdemCode,
      });
      assert.equal(m1IdemCrossRun.status, 202, m1IdemCrossRun.text);
      const m1IdemCrossDone = await waitTerminal(m1IdemCrossRun.json.workflowId);
      assert.equal(m1IdemCrossDone.status, "completed", JSON.stringify(m1IdemCrossDone));
      assert.equal(m1IdemCrossDone.result.caught?.status, 503);
      assert.equal(createCountsByTool.get("create_503_idem"), 1, "cross-run idempotencyKey replay must NOT re-send 503");
    });
  });
});
