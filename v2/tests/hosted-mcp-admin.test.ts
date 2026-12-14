/**
 * Hosted Tenant MCP Admin Tools (`hosted-mcp-admin.ts`):
 * - Admin tools and OAuth rejection. OAuth sessions neither list nor run any of these tools.
 * - Scope enforcement: admin-only + strictest REST scope per action + no self-escalation
 * - Explicit `confirm: true` required on every write action and plaintext notify secret read
 * - Shared provider `baseUrl` SSRF checks + LangGraph URL SSRF check
 * - Active-key revocation guardrail (`revokeSelf: true` + `409 cannot_revoke_active_key`),
 *   team admin API key & `team_last_admin` safeguards, billing cap bounds & Stripe checkout URL
 * - Bounded JSON replies (`<= 40 KB`) + pagination (`limit`/`cursor`)
 * - Structural secret redaction across persistence/logging/analytics/agent-history boundaries
 */
import { resolveRunLimits } from "../worker/src/lib/run-limits.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import {
  AssistantEntry,
  ROOT_CONVERSATION_ID,
  ToolResultEntry,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { AgentCoreWorld, ADMIN_SECRET, createTenant, type Harness } from "./helpers/agentcore-harness.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { Engine } from "../worker/src/pi/engine-context.ts";
import type { ActiveRunTracker, RunProgressEvent } from "../worker/src/pi/engine-shared.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class RpcTarget {} export class WorkerEntrypoint {} export class WorkflowEntrypoint {}",
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return next(specifier, context);
  },
});

const [
  { recordMcpAnswer, mcpAnswerDetails },
  { boundAdminJsonReply, paginateSlice },
  { logEvent },
  { SENSITIVE_MCP_META_KEY, SENSITIVE_MCP_REDACTED, SENSITIVE_MCP_TOOLS, collectSensitiveStrings, scrubSecretsFromText },
  { toOpsMessage },
  { sqlNestedCallStore },
  { addToolEnd, addToolStart, finishTrackedRun },
  { historyDocFromEntry },
  { mapPiHistoryMessage },
  { SETTLEMENT_OUTBOX_SCHEMA },
  { discoverMcpTools },
  { inviteDirectory },
] = await Promise.all([
  import("../worker/src/funnel-analytics.ts"),
  import("../worker/src/hosted-mcp-admin.ts"),
  import("../worker/src/lib/reliable.ts"),
  import("../worker/src/lib/sensitive-mcp.ts"),
  import("../worker/src/ops-transcripts.ts"),
  import("../worker/src/pi/codemode-attachments.ts"),
  import("../worker/src/pi/engine-run-tracker.ts"),
  import("../worker/src/pi/history-index.ts"),
  import("../worker/src/pi/migrate.ts"),
  import("../worker/src/pi/settlement-outbox.ts"),
  import("../worker/src/mcp.ts"),
  import("./helpers/team-directory.ts"),
]);
hooks.deregister();

const ALL_ADMIN_TOOLS = [
  "admin_keys_read",
  "admin_keys_write",
  "admin_credentials_read",
  "admin_credentials_write",
  "admin_providers_read",
  "admin_providers_write",
  "admin_team_read",
  "admin_team_write",
  "admin_billing_write",
  "admin_import",
  "get_otel_export",
  "set_otel_export",
  "delete_otel_export",
  "test_otel_export",
] as const;

const WRITE_CONFIRM_CASES: Array<{ tool: string; args: Record<string, unknown> }> = [
  { tool: "set_otel_export", args: { endpoint: "https://collector.example.com" } },
  { tool: "delete_otel_export", args: {} },
  { tool: "test_otel_export", args: {} },
  { tool: "admin_keys_write", args: { action: "create_token", name: "k" } },
  { tool: "admin_keys_write", args: { action: "revoke_token", id: "key_1" } },
  { tool: "admin_keys_write", args: { action: "create_repo_token", repoId: "repo_1" } },
  { tool: "admin_keys_write", args: { action: "revoke_repo_token", repoId: "repo_1", tokenId: "rt_1" } },
  { tool: "admin_keys_write", args: { action: "create_agentcore_access_key", name: "ac" } },
  { tool: "admin_keys_write", args: { action: "delete_agentcore_access_key", accessKeyId: "CRAK_1" } },
  { tool: "admin_credentials_read", args: { action: "read_notify_secret" } },
  {
    tool: "admin_credentials_write",
    args: { action: "put_credential", key: "k1", value: "sec", envName: "SEC", allowedHosts: ["api.example.com"] },
  },
  { tool: "admin_credentials_write", args: { action: "delete_credential", key: "k1" } },
  { tool: "admin_credentials_write", args: { action: "rotate_notify_secret" } },
  { tool: "admin_credentials_write", args: { action: "create_cma_vault", display_name: "v" } },
  { tool: "admin_credentials_write", args: { action: "create_openai_vault", name: "v" } },
  { tool: "admin_credentials_write", args: { action: "regenerate_cma_webhook_secret", webhookId: "whep_000000000000000000000000" } },
  {
    tool: "admin_credentials_write",
    args: { action: "rotate_cma_session_github_token", sessionId: "sess_1", resourceId: "sesrsc_1", authorizationToken: "ghp_secret" },
  },
  { tool: "admin_providers_write", args: { action: "put_provider", provider: "openai", apiKey: "sk-test-123" } },
  { tool: "admin_providers_write", args: { action: "delete_provider", provider: "openai" } },
  { tool: "admin_providers_write", args: { action: "delete_key_scope", scope: "s1" } },
  { tool: "admin_team_write", args: { action: "rename_team", name: "Renamed" } },
  { tool: "admin_team_write", args: { action: "create_invites", emails: ["a@example.org"] } },
  { tool: "admin_team_write", args: { action: "resend_invite", inviteId: "tinv_1" } },
  { tool: "admin_team_write", args: { action: "revoke_invite", inviteId: "tinv_1" } },
  { tool: "admin_team_write", args: { action: "update_member_role", accountId: "usr_1", role: "member" } },
  { tool: "admin_team_write", args: { action: "remove_member", accountId: "usr_1" } },
  { tool: "admin_billing_write", args: { action: "update_billing", monthlyCapUsd: 100 } },
  { tool: "admin_billing_write", args: { action: "create_checkout", amountUsd: 10 } },
  { tool: "admin_billing_write", args: { action: "update_auto_top_up", enabled: false } },
  { tool: "admin_import", args: { action: "langgraph", payload: { url: "https://langgraph.example.com", apiKey: "lsv2_test" } } },
];

describe("unit: bounded JSON, pagination & structural secret redaction", () => {
  it("boundAdminJsonReply trims oversized payloads to valid JSON <= 40 KB", () => {
    const bigTokens = Array.from({ length: 400 }, (_, i) => ({
      id: `tok_${i}`,
      name: `long-token-name-${"x".repeat(200)}-${i}`,
      scopes: ["admin"],
    }));
    const bounded = boundAdminJsonReply({ tokens: bigTokens, meta: "ok" }) as {
      tokens?: unknown[];
      truncated?: boolean;
    };
    const bytes = new TextEncoder().encode(JSON.stringify(bounded)).byteLength;
    assert.ok(bytes <= 40_000, `expected <= 40000 bytes, got ${bytes}`);
    assert.equal(bounded.truncated, true);
    assert.ok(Array.isArray(bounded.tokens) && bounded.tokens.length < bigTokens.length);
  });

  it("paginateSlice slices with limit/cursor and rejects malformed cursor", () => {
    const items = ["a", "b", "c", "d", "e"];
    const p1 = paginateSlice(items, 2);
    assert.deepEqual(p1, { items: ["a", "b"], nextCursor: "2", total: 5 });
    const p2 = paginateSlice(items, 2, p1.nextCursor);
    assert.deepEqual(p2, { items: ["c", "d"], nextCursor: "4", total: 5 });
    const p3 = paginateSlice(items, 2, p2.nextCursor);
    assert.deepEqual(p3, { items: ["e"], total: 5 });
    assert.throws(() => paginateSlice(items, 2, "abc"), /invalid_cursor|non-negative/i);
  });

  it("logEvent and analytics suppress sensitive secrets and tool error messages", (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: string) => void lines.push(line));
    const secretInvite = "https://run.camelai.com/console/invite/invtok_super_secret_987654";
    const secretKey = "cr_live_super_secret_token_value_12345";
    const acSecret = "secretAccessKeyValue987654321";

    logEvent("admin_test_event", {
      secretAccessKey: acSecret,
      notifySecret: "notify_secret_xyz",
      apiKey: secretKey,
      message: `Bearer ${secretKey} invite=${secretInvite}`,
    });
    assert.equal(lines.length, 1);
    for (const s of [secretKey, acSecret, "notify_secret_xyz", "invtok_super_secret_987654"]) {
      assert.ok(!lines[0]!.includes(s), `logEvent leaked ${s}: ${lines[0]}`);
    }

    const details = mcpAnswerDetails(
      400,
      JSON.stringify({
        jsonrpc: "2.0",
        id: "call_1",
        error: { code: -32602, message: `Bad value '${secretKey}' or '${acSecret}'` },
      }),
      new Set(["call_1"]),
      true,
    );
    assert.equal(details.byId.get("call_1"), "rpc:-32602");

    const points: Array<Record<string, unknown>> = [];
    recordMcpAnswer(
      { ANALYTICS: { writeDataPoint: (dp) => void points.push(dp as unknown as Record<string, unknown>) } },
      undefined,
      new Request("https://run.camelai.com/v2/mcp", { method: "POST" }),
      new Response(JSON.stringify({ jsonrpc: "2.0", id: "call_2", result: { isError: true } }), { status: 200 }),
      {
        tenantId: "tnt_1",
        surface: "tenant",
        credential: "api_key",
        messages: [{ jsonrpc: "2.0", id: "call_2", method: "tools/call", params: { name: "admin_keys_write", arguments: { apiKey: secretKey } } }],
        sensitiveTools: SENSITIVE_MCP_TOOLS,
      },
    );
    assert.equal(points.length, 1);
    assert.ok(!JSON.stringify(points).includes(secretKey));

    const nestedSecrets = collectSensitiveStrings({
      action: "put_provider",
      provider: "custom-openai",
      headers: { "X-Custom-Auth": "custom-hdr-secret-999" },
      credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "aws-secret-key-nested-888" },
    });
    assert.ok(nestedSecrets.has("custom-hdr-secret-999"), "collects custom keys inside headers subtree");
    assert.ok(nestedSecrets.has("AKIAIOSFODNN7EXAMPLE"), "collects nested credentials.accessKeyId");
    assert.ok(nestedSecrets.has("aws-secret-key-nested-888"), "collects nested credentials.secretAccessKey");
    assert.ok(!nestedSecrets.has("custom-openai"), "ignores non-sensitive top-level provider field");
    const scrubbedErr = scrubSecretsFromText(
      "Upstream rejected X-Custom-Auth custom-hdr-secret-999 for custom-openai (aws-secret-key-nested-888)",
      nestedSecrets,
    );
    assert.ok(!scrubbedErr.includes("custom-hdr-secret-999"));
    assert.ok(!scrubbedErr.includes("aws-secret-key-nested-888"));
    assert.ok(scrubbedErr.includes("custom-openai"));
  });

  it("resendTeamInvite succeeds after cooldown elapses", async (t) => {
    const dir = await inviteDirectory(t);
    const created = await dir.create(["cooldown-test@example.org"], "member");
    assert.equal(created.invites.length, 1);
    const id = created.invites[0]!.id;
    const immediate = await dir.stub.resendTeamInvite("tnt_invites", "usr_founder", id);
    assert.ok(immediate.retryAfter !== undefined && immediate.retryAfter > 0);
    dir.advance(61_000);
    const resent = await dir.stub.resendTeamInvite("tnt_invites", "usr_founder", id);
    assert.ok(resent.invite && resent.invite.id === id);
  });

  it("redacts sensitive MCP args and outputs across run tracker, codemode journals, history, migration, and ops transcripts", () => {
    const mintedToken = "cr_live_never_persist_this_token_999";
    const credSecret = "my-ultra-secret-credential-value";
    const providerKey = "sk-proj-providersecretkey999999";

    const sqlStorage = nodeSqlStorage();
    const { db, exec } = sqlStorage;
    try {
      // 1. Codemode SQLite nested call journal
      const nestedSql = sqlNestedCallStore(sqlStorage as never);
      const args = { action: "put_credential", key: "stripe", value: credSecret, apiKey: providerKey, confirm: true };
      const rawOut = JSON.stringify({ id: "key_99", token: mintedToken, created: true });

      nestedSql.start({ parentCallId: "cm_1", callId: "nc_1", name: "admin_keys_write", args });
      nestedSql.finish({ parentCallId: "cm_1", callId: "nc_1", name: "admin_keys_write", args, text: rawOut, isError: false });

      const sqlRows = JSON.stringify(exec("SELECT * FROM codemode_nested_calls").toArray());
      for (const secret of [mintedToken, credSecret, providerKey]) {
        assert.ok(!sqlRows.includes(secret), `codemode SQLite leaked ${secret}`);
      }
      assert.ok(sqlRows.includes(SENSITIVE_MCP_REDACTED));

      // 2. addToolStart & addToolEnd events
      const tracker = {
        runId: "run_redact_1",
        billingModel: "mock/default",
        billingKeyScope: null,
        startedAt: Date.now() - 100,
        agentSegStartedAt: Date.now() - 100,
        outputSchema: null,
        outputSchemaRetries: null,
        spendLimitUsd: null,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, vmMs: 0 },
        delegatedCostUsd: 0,
        delegatedRunCosts: {},
        reservedDelegatedCosts: {},
        filesChanged: new Set<string>(),
        toolCalls: [],
        openToolCalls: new Set<string>(),
        seenToolEnds: new Set<string>(),
        baselineEntryId: 0,
        submissionId: null,
        submissionFinished: true,
        answerEntryId: null,
        nextRunEntryId: null,
        lastEntryId: 2,
        lastMessageEntryId: 2,
        generationTaskId: null,
        generationAttempt: 0,
        generationTextStart: 0,
        attemptTextStart: 0,
        partialTextLen: 0,
        lastRepoCommit: null,
        accumulatedText: "",
        slotAcquired: false,
        slotExpiresAt: 0,
        settling: true,
        settled: false,
        pausedForInput: false,
        runLimits: resolveRunLimits({}),
        limitError: null,
        spendLimitError: null,
        aborted: false,
        recovered: false,
        watchStarting: false,
        watchHandle: null,
        watchProcessing: null,
        watchPromise: null,
      } satisfies ActiveRunTracker;

      const fakeEvents: RunProgressEvent[] = [];
      const dummyEngine = {
        host: {
          ctx: {
            storage: {
              sql: sqlStorage,
              transactionSync<T>(fn: () => T) {
                db.exec("BEGIN");
                try {
                  const res = fn();
                  db.exec("COMMIT");
                  return res;
                } catch (err) {
                  db.exec("ROLLBACK");
                  throw err;
                }
              },
            },
          },
          readConfigOrNull: () => ({ id: "agt_1", key: "a1", tenantId: "tnt_1", definition: null }),
          env: {},
          recordAndBroadcastEvent: (_runId: string, type: string, data: Record<string, unknown>) => {
            recordedEvents.push({ type, data });
          },
          broadcastEphemeralEvent: () => {},
          onRunTerminalInTx: () => {},
        },
      } as unknown as Engine;
      const recordedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];

      addToolStart(dummyEngine, tracker, fakeEvents, {
        callId: "tc_1",
        name: "mcp__camelrun__admin_keys_write",
        args,
      });
      addToolEnd(dummyEngine, tracker, fakeEvents, {
        callId: "tc_1",
        name: "mcp__camelrun__admin_keys_write",
        ok: false,
        isError: true,
        error: `failed with ${mintedToken} and ${providerKey}`,
      });
      const eventsDump = JSON.stringify(fakeEvents);
      for (const secret of [mintedToken, credSecret, providerKey]) {
        assert.ok(!eventsDump.includes(secret), `stream events leaked ${secret}`);
      }

      // 3. History mapping, search index & ops transcripts BEFORE SQL scrub
      const assistantEntry: EntryRecord = {
        id: 1 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: AssistantEntry.kind,
        head: 0 as EntryId,
        data: undefined,
        model: [
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "tc_1",
                name: "admin_keys_write",
                arguments: args,
              },
            ],
            api: "openai-responses",
            provider: "openai",
            model: "mock",
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "toolUse",
            timestamp: 1000,
          },
        ],
      };
      const toolResultEntry: EntryRecord = {
        id: 2 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: ToolResultEntry.kind,
        head: 1 as EntryId,
        data: { diagnostics: [] },
        model: [
          {
            role: "toolResult",
            toolCallId: "tc_1",
            toolName: "admin_keys_write",
            content: [{ type: "text", text: rawOut }],
            isError: false,
            timestamp: 1001,
          },
        ],
      };

      const mappedA = mapPiHistoryMessage(assistantEntry, { runId: "run_redact_1" }, "run_redact_1")!;
      const mappedT = mapPiHistoryMessage(toolResultEntry, { runId: "run_redact_1" }, "run_redact_1")!;
      const hDocA = historyDocFromEntry(assistantEntry, "run_redact_1", "run_redact_1")!;
      const hDocT = historyDocFromEntry(toolResultEntry, "run_redact_1", "run_redact_1")!;
      const opsA = toOpsMessage(mappedA);
      const opsT = toOpsMessage(mappedT);

      for (const obj of [mappedA, mappedT, hDocA, hDocT, opsA, opsT]) {
        const dump = JSON.stringify(obj);
        for (const secret of [mintedToken, credSecret, providerKey]) {
          assert.ok(!dump.includes(secret), `mapped/history/ops leaked ${secret}: ${dump}`);
        }
      }

      // 4. B3: finishTrackedRun completes cleanly via public APIs without reading/mutating pi_entries
      db.exec(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY, status TEXT, text TEXT, output_json TEXT, tool_calls_json TEXT,
          files_changed_json TEXT, usage_json TEXT, error_json TEXT, ended_at INTEGER,
          pi_progress_json TEXT, settlement_enqueued_at INTEGER, output_grade_json TEXT, agent_seg_started_at INTEGER,
          commit_meta_json TEXT
        );
        CREATE TABLE pi_entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, head INTEGER, commit_seq INTEGER, record TEXT NOT NULL);
        ${SETTLEMENT_OUTBOX_SCHEMA}
      `);
      exec("INSERT INTO runs (id, status) VALUES ('run_redact_1', 'running')");
      const initialEntryRecord = JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "safe" }] }] });
      exec(
        "INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (1, ?1, 0, 1, ?2)",
        ROOT_CONVERSATION_ID,
        initialEntryRecord,
      );

      finishTrackedRun(dummyEngine, tracker, {
        status: "completed",
        text: "done",
        output: { ok: true },
      });

      const untouchedEntry = exec<{ record: string }>("SELECT record FROM pi_entries WHERE id = 1").toArray()[0]?.record;
      assert.equal(untouchedEntry, initialEntryRecord, "finishTrackedRun must never mutate pi's private pi_entries table");
      const persistedEvents = JSON.stringify(recordedEvents);
      for (const secret of [mintedToken, credSecret, providerKey]) {
        assert.ok(!persistedEvents.includes(secret), `run events leaked ${secret}: ${persistedEvents}`);
      }
    } finally {
      db.close();
    }
  });
});

describe("E2E: Hosted Tenant MCP admin tools", () => {
  const CONSOLE_SESSION_SECRET = "test-console-session-secret-mcp-admin";
  const world = new AgentCoreWorld();
  let h: Harness;
  let tenantId = "";
  let adminKey = "";
  let founderAccountId = "usr_admin_founder";
  let consoleAdminKey = "";
  let oauthToken = "";
  let rpcId = 1;

  // Deterministic test secrets for outbound/admin mock verification
  const OUTBOUND_STRIPE_URL = "https://checkout.stripe.com/c/pay/cs_test_admin_checkout_1";

  async function mcpCallRaw(
    method: string,
    params: Record<string, unknown>,
    bearer: string,
    endpoint = "/v2/mcp",
  ): Promise<{ status: number; headers: Headers; body: Record<string, any> }> {
    const res = await h.fetch(endpoint, {
      method: "POST",
      bearer,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const raw = await res.text();
    const ct = res.headers.get("content-type") ?? "";
    const line = ct.includes("text/event-stream")
      ? raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}"
      : raw || "{}";
    return { status: res.status, headers: res.headers, body: JSON.parse(line) };
  }

  async function callAdminTool(
    name: string,
    args: Record<string, unknown>,
    bearer = adminKey,
    endpoint = "/v2/mcp",
  ): Promise<{ isError: boolean; text: string; json: Record<string, any>; headers: Headers; rpcError?: Record<string, unknown> }> {
    const { headers, body } = await mcpCallRaw("tools/call", { name, arguments: args }, bearer, endpoint);
    const text = body.result?.content?.[0]?.text ?? JSON.stringify(body.error ?? body);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON error message
    }
    return {
      isError: Boolean(body.result?.isError) || Boolean(body.error),
      text,
      json,
      headers,
      rpcError: body.error,
    };
  }

  async function mintOAuthToken(accountId: string, scope = "agents mcp"): Promise<string> {
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const regRes = await h.fetch("/oauth/register", {
      method: "POST",
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirectUri] }),
    });
    assert.equal(regRes.status, 201, await regRes.clone().text());
    const { client_id } = (await regRes.json()) as { client_id: string };
    const codeVerifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789_secret";
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const authParams = new URLSearchParams({
      client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: "st_1",
      scope,
    });
    const oauthSession = JSON.stringify({
      tenantId,
      accountId,
      email: "admin@example.org",
      login: "admin@example.org",
      name: "Admin Founder",
      provider: "google",
    });
    const getRes = await h.fetch(`/oauth/authorize?${authParams}`, {
      headers: { "X-Admin-Key": ADMIN_SECRET, "X-OAuth-Session": oauthSession },
    });
    assert.equal(getRes.status, 200, `authorize GET failed: ${getRes.status}`);
    const html = await getRes.text();
    const csrf = /name="csrf_token"\s+value="([^"]+)"/.exec(html)?.[1];
    assert.ok(csrf, "missing csrf_token");
    const csrfCookie = /cr_oauth_csrf=([^;]+)/.exec(getRes.headers.get("set-cookie") ?? "")?.[1];
    assert.ok(csrfCookie, "missing cr_oauth_csrf cookie");

    const postRes = await h.fetch("/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      headers: {
        "X-Admin-Key": ADMIN_SECRET,
        "X-OAuth-Session": oauthSession,
        Origin: h.origin,
        Cookie: `cr_oauth_csrf=${csrfCookie}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `${authParams}&decision=allow&csrf_token=${encodeURIComponent(csrf)}`,
    });
    assert.equal(postRes.status, 302, `authorize POST status ${postRes.status}`);
    const code = new URL(postRes.headers.get("location")!).searchParams.get("code");
    assert.ok(code, "missing authorization code");

    const tokRes = await h.fetch("/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id,
        code_verifier: codeVerifier,
      }).toString(),
    });
    assert.equal(tokRes.status, 200, await tokRes.clone().text());
    const tok = (await tokRes.json()) as { access_token: string };
    return tok.access_token;
  }

  before(async () => {
    const outbound = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (url.origin === "https://api.stripe.com" && url.pathname === "/v1/checkout/sessions") {
        const params = new URLSearchParams(await req.text());
        const unit0 = Number(params.get("line_items[0][price_data][unit_amount]") ?? 0);
        const unit1 = Number(params.get("line_items[1][price_data][unit_amount]") ?? 0);
        return Response.json({
          id: "cs_test_admin_checkout_1",
          mode: "payment",
          currency: "usd",
          livemode: false,
          amount_total: unit0 + unit1,
          client_reference_id: params.get("client_reference_id"),
          metadata: { order: params.get("metadata[order]") },
          url: OUTBOUND_STRIPE_URL,
        });
      }
      if (url.origin === "https://langgraph.example.com") {
        if (url.pathname.includes("/store/namespaces")) return Response.json({ namespaces: [] });
        return Response.json([]);
      }
      if (url.origin === "https://api.anthropic.com") {
        return Response.json({ data: [], has_more: false, next_page: null });
      }
      if (url.origin === "https://api.openai.com") {
        if (url.pathname === "/v1/files") return Response.json({ object: "list", data: [], has_more: false });
        return Response.json({ object: "list", data: [], has_more: false });
      }
      return new Response("unhandled outbound: " + req.url, { status: 404 });
    };

    h = await world.start(
      {
        TEAMS_ENABLED: "true",
        EMAIL_OUTBOX: "memory",
        PUBLIC_HOSTNAMES: "primary.example,alias.example",
        CONSOLE_SESSION_SECRET,
        STRIPE_AUTO_TOP_UP: "on",
        STRIPE_MODE: "test",
        STRIPE_SECRET_KEY: "sk_test_admin_mcp_fixture",
        STRIPE_WEBHOOK_SECRET: "whsec_admin_mcp_test_secret",
        STRIPE_BILLING_URL: "https://run.camelai.com/console/billing",
      },
      outbound,
    );

    const created = await createTenant(h, "MCP Admin Test");
    tenantId = created.tenantId;
    adminKey = created.apiKey;

    // Attach console account + console admin key for Team & OAuth tests
    const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
    const dir = ns.get(ns.idFromName(CONSOLE_ACCOUNTS_DO_NAME)) as any;
    const tenant = ns.get(ns.idFromName(tenantId)) as any;
    await dir.saveConsoleAccount({
      accountId: founderAccountId,
      tenantId,
      name: "Ada Admin",
      email: "admin@example.org",
      identityKeys: ["google:ada"],
      verifiedEmails: ["admin@example.org"],
    });
    const membership = await dir.getMembership(tenantId, founderAccountId);
    consoleAdminKey = (await tenant.applyMember(membership)).apiKey;
    assert.ok(consoleAdminKey);
    oauthToken = await mintOAuthToken(founderAccountId);
  });

  after(async () => {
    await world.dispose();
  });

  it("lists all admin tools for admin keys with sensitivity _meta and excludes/refuses all for OAuth", async () => {
    const adminList = await mcpCallRaw("tools/list", {}, adminKey);
    const adminTools = (adminList.body.result?.tools ?? []) as Array<{ name: string; _meta?: Record<string, unknown> }>;
    const adminByName = new Map(adminTools.map((t) => [t.name, t]));
    for (const name of ALL_ADMIN_TOOLS) {
      const tool = adminByName.get(name);
      assert.ok(tool, `expected ${name} in admin tools/list`);
      if (SENSITIVE_MCP_TOOLS.has(name)) {
        assert.equal(tool._meta?.[SENSITIVE_MCP_META_KEY], true, `expected ${name} to declare sensitivity _meta`);
      } else {
        assert.equal(tool._meta?.[SENSITIVE_MCP_META_KEY], undefined, `did not expect sensitivity _meta on ${name}`);
      }
    }
    const flaggedSensitive = new Set(
      adminTools.filter((t) => t._meta?.[SENSITIVE_MCP_META_KEY] === true).map((t) => t.name),
    );
    assert.deepEqual(flaggedSensitive, SENSITIVE_MCP_TOOLS, "registered _meta['camelrun/sensitive'] set must match SENSITIVE_MCP_TOOLS");

    // OAuth tools/list omits all admin tools
    const oauthList = await mcpCallRaw("tools/list", {}, oauthToken);
    const oauthNames = new Set(((oauthList.body.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name));
    for (const name of ALL_ADMIN_TOOLS) {
      assert.ok(!oauthNames.has(name), `OAuth tools/list must NOT expose ${name}`);
    }

    // OAuth tools/call fails on every single admin tool
    for (const name of ALL_ADMIN_TOOLS) {
      const res = await callAdminTool(name, { action: "list_tokens", confirm: true }, oauthToken);
      assert.equal(res.isError, true, `OAuth call to ${name} must be refused`);
    }
  });

  it("enforces admin scope, per-action strictest scopes, member rejections, and no self-escalation", async () => {
    // Mint narrow key without admin (`agents`, `mcp`, `tokens:write`)
    const narrowRes = await callAdminTool(
      "admin_keys_write",
      { action: "create_token", name: "narrow", scopes: ["agents", "mcp", "tokens:write"], confirm: true },
      adminKey,
    );
    assert.equal(narrowRes.isError, false, narrowRes.text);
    const narrowKey = narrowRes.json.token as string;
    assert.match(narrowKey, /^cr_live_/);

    // Narrow key lacks admin -> refused on admin tools (pass schema-valid args per tool so auth/scope runs first)
    const validArgsByTool: Record<(typeof ALL_ADMIN_TOOLS)[number], Record<string, unknown>> = {
      get_otel_export: {},
      set_otel_export: { endpoint: "https://collector.example.com", confirm: true },
      delete_otel_export: { confirm: true },
      test_otel_export: { confirm: true },
      admin_keys_read: { action: "list_tokens" },
      admin_keys_write: { action: "create_token", name: "x", confirm: true },
      admin_credentials_read: { action: "list_credentials" },
      admin_credentials_write: { action: "rotate_notify_secret", confirm: true },
      admin_providers_read: { action: "list_providers" },
      admin_providers_write: { action: "delete_provider", provider: "openai", confirm: true },
      admin_team_read: {},
      admin_team_write: { action: "rename_team", name: "X", confirm: true },
      admin_billing_write: { action: "update_billing", monthlyCapUsd: 100, confirm: true },
      admin_import: {
        action: "langgraph",
        payload: { url: "https://langgraph.example.com", apiKey: "lsv2_x" },
        confirm: true,
      },
    };
    for (const name of ALL_ADMIN_TOOLS) {
      const refused = await callAdminTool(name, validArgsByTool[name], narrowKey);
      assert.equal(refused.isError, true, `${name} must reject narrow non-admin key`);
      assert.match(refused.text, /403|forbidden/i);
    }

    // Explicit `admin` scope without `*`, `repo:write`, `credential:write`, `billing:write`
    const adminOnlyRes = await callAdminTool(
      "admin_keys_write",
      { action: "create_token", name: "admin-only", scopes: ["admin"], confirm: true },
      adminKey,
    );
    assert.equal(adminOnlyRes.isError, false, adminOnlyRes.text);
    const adminOnlyKey = adminOnlyRes.json.token as string;

    // Explicit `admin` key can connect to /mcp and read tokens & notify secret
    const canList = await callAdminTool("admin_keys_read", { action: "list_tokens" }, adminOnlyKey, "/mcp");
    assert.equal(canList.isError, false, canList.text);

    // Explicit `admin` cannot mint broader scopes (`*` or `billing:write`)
    const escalateWildcard = await callAdminTool(
      "admin_keys_write",
      { action: "create_token", name: "esc", scopes: ["*"], confirm: true },
      adminOnlyKey,
    );
    assert.equal(escalateWildcard.isError, true);
    assert.match(escalateWildcard.text, /403|forbidden/i);

    // Explicit `admin` cannot call `*`-only providers/imports, `billing:write`, `repo:write`, `credential:write`
    for (const [tool, args] of [
      ["admin_providers_read", { action: "list_providers" }],
      ["admin_providers_write", { action: "delete_provider", provider: "openai", confirm: true }],
      ["admin_billing_write", { action: "update_billing", monthlyCapUsd: 100, confirm: true }],
      ["admin_keys_write", { action: "create_repo_token", repoId: "r1", confirm: true }],
      [
        "admin_credentials_write",
        { action: "put_credential", key: "k", value: "v", envName: "E", allowedHosts: ["api.example.com"], confirm: true },
      ],
      ["admin_import", { action: "langgraph", payload: { url: "https://langgraph.example.com", apiKey: "x" }, confirm: true }],
    ] as const) {
      const denied = await callAdminTool(tool, { ...args }, adminOnlyKey);
      assert.equal(denied.isError, true, `${tool} should reject admin-only key lacking strictest scope`);
      assert.match(denied.text, /403|forbidden/i);
    }

    // Team member key (memberGrant) refused on admin tools (create account on a separate personal tenant before inviting)
    const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
    const dir = ns.get(ns.idFromName(CONSOLE_ACCOUNTS_DO_NAME)) as any;
    const tenant = ns.get(ns.idFromName(tenantId)) as any;
    const bobPersonal = await createTenant(h, "Bob Personal");
    const memberId = "usr_member_scope_check";
    await dir.saveConsoleAccount({
      accountId: memberId,
      tenantId: bobPersonal.tenantId,
      name: "Bob Member",
      email: "bob@example.org",
      identityKeys: ["google:bob"],
      verifiedEmails: ["bob@example.org"],
    });
    const inv = await callAdminTool(
      "admin_team_write",
      { action: "create_invites", emails: ["bob@example.org"], role: "member", confirm: true },
      consoleAdminKey,
    );
    assert.equal(inv.isError, false, inv.text);
    const invTok = new URL(inv.json.invites[0].url).pathname.split("/").at(-1)!;
    await dir.acceptVerifiedInvite(invTok, memberId);
    const bobMembership = await dir.getMembership(tenantId, memberId);
    const memberKey = (await tenant.applyMember(bobMembership)).apiKey as string;
    const memDenied = await callAdminTool("admin_keys_read", { action: "list_tokens" }, memberKey);
    assert.equal(memDenied.isError, true);
    assert.match(memDenied.text, /403|forbidden/i);

    // Clean up member and temp tokens so founder remains sole admin
    await callAdminTool(
      "admin_team_write",
      { action: "remove_member", accountId: memberId, revokeKeys: true, confirm: true },
      consoleAdminKey,
    );
    await callAdminTool("admin_keys_write", { action: "revoke_token", id: narrowRes.json.id, confirm: true }, adminKey);
    await callAdminTool("admin_keys_write", { action: "revoke_token", id: adminOnlyRes.json.id, confirm: true }, adminKey);
  });

  it("requires explicit confirm: true (rejects omitted and false) across all writes and read_notify_secret", async () => {
    for (const c of WRITE_CONFIRM_CASES) {
      const omitted = await callAdminTool(c.tool, c.args, consoleAdminKey);
      assert.equal(omitted.isError, true, `omitted confirm must fail for ${c.tool}:${c.args.action}`);
      assert.match(omitted.text, /confirmation_required/i, `${c.tool}:${c.args.action} got: ${omitted.text}`);

      const explicitlyFalse = await callAdminTool(c.tool, { ...c.args, confirm: false }, consoleAdminKey);
      assert.equal(explicitlyFalse.isError, true, `confirm:false must fail for ${c.tool}:${c.args.action}`);
      assert.match(explicitlyFalse.text, /confirmation_required/i);
    }
  });

  it("handles keys lifecycle, active-key revokeSelf safeguard, repo tokens, and AgentCore access keys", async () => {
    const createdTok = await callAdminTool(
      "admin_keys_write",
      { action: "create_token", name: "mcp-key-1", scopes: ["admin", "repo:write"], confirm: true },
      adminKey,
    );
    assert.equal(createdTok.isError, false, createdTok.text);
    assert.equal(createdTok.headers.get("cache-control"), "no-store");
    assert.match(createdTok.json.token, /^cr_live_/);

    const listP1 = await callAdminTool("admin_keys_read", { action: "list_tokens", limit: 1 }, adminKey);
    assert.equal(listP1.isError, false);
    assert.equal(listP1.json.tokens.length, 1);
    assert.ok(listP1.json.nextCursor);
    const listP2 = await callAdminTool(
      "admin_keys_read",
      { action: "list_tokens", limit: 1, cursor: listP1.json.nextCursor },
      adminKey,
    );
    assert.equal(listP2.isError, false);
    assert.equal(listP2.json.tokens.length, 1);

    // Active key revocation guardrail: refused without revokeSelf: true AND still mirrors REST 409 when revokeSelf: true
    const currentTokMeta = (await callAdminTool("admin_keys_read", { action: "list_tokens", limit: 50 }, adminKey)).json.tokens.find(
      (t: { current: boolean }) => t.current,
    );
    assert.ok(currentTokMeta?.id);
    const selfNoFlag = await callAdminTool(
      "admin_keys_write",
      { action: "revoke_token", id: currentTokMeta.id, confirm: true },
      adminKey,
    );
    assert.equal(selfNoFlag.isError, true);
    assert.match(selfNoFlag.text, /409|cannot_revoke_active_key/i);

    const selfWithFlag = await callAdminTool(
      "admin_keys_write",
      { action: "revoke_token", id: currentTokMeta.id, revokeSelf: true, confirm: true },
      adminKey,
    );
    assert.equal(selfWithFlag.isError, true);
    assert.match(selfWithFlag.text, /409|cannot_revoke_active_key/i);

    // Non-active key revokes cleanly
    const revoked = await callAdminTool(
      "admin_keys_write",
      { action: "revoke_token", id: createdTok.json.id, confirm: true },
      adminKey,
    );
    assert.equal(revoked.isError, false, revoked.text);
    assert.equal(revoked.json.deleted, true);

    // Repo tokens (create repo directly on TENANT_DO with a synthetic lineage since AgentCoreWorld omits CAMELFS_LINEAGE_DO)
    const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
    const tenant = ns.get(ns.idFromName(tenantId)) as any;
    const { repoId } = (await tenant.createRepo({ name: "tok-repo", existingLineage: "lin_mcp_admin_1" })) as {
      repoId: string;
    };
    const rTok = await callAdminTool(
      "admin_keys_write",
      { action: "create_repo_token", repoId, mode: "read", label: "ci-ro", ttlSeconds: 300, confirm: true },
      adminKey,
    );
    assert.equal(rTok.isError, false, rTok.text);
    assert.match(rTok.json.token, /^cr_repo_/);
    const rList = await callAdminTool("admin_keys_read", { action: "list_repo_tokens", repoId }, adminKey);
    assert.equal(rList.json.tokens.length, 1);
    const rRevoke = await callAdminTool(
      "admin_keys_write",
      { action: "revoke_repo_token", repoId, tokenId: rTok.json.id, confirm: true },
      adminKey,
    );
    assert.equal(rRevoke.isError, false, rRevoke.text);
    assert.equal(rRevoke.json.revoked, true);

    // AgentCore access keys
    const acCreate = await callAdminTool(
      "admin_keys_write",
      { action: "create_agentcore_access_key", name: "mcp-ac", scopes: ["agentcore:*"], confirm: true },
      adminKey,
    );
    assert.equal(acCreate.isError, false, acCreate.text);
    assert.match(acCreate.json.accessKeyId, /^CRAK_/);
    assert.ok(acCreate.json.secretAccessKey);
    const acList = await callAdminTool("admin_keys_read", { action: "list_agentcore_access_keys" }, adminKey);
    assert.ok(acList.json.accessKeys.some((k: { accessKeyId: string }) => k.accessKeyId === acCreate.json.accessKeyId));
    const acDel = await callAdminTool(
      "admin_keys_write",
      { action: "delete_agentcore_access_key", accessKeyId: acCreate.json.accessKeyId, confirm: true },
      adminKey,
    );
    assert.equal(acDel.isError, false, acDel.text);
    assert.equal(acDel.json.deleted, true);

    // None of the minted secrets appear in structured Worker logs
    const logBlob = h.logs.join("\n");
    for (const s of [createdTok.json.token, rTok.json.token, acCreate.json.secretAccessKey]) {
      assert.ok(!logBlob.includes(s), `Worker logs leaked minted secret ${s}`);
    }
  });

  it("handles native credentials, notify secrets, CMA/OpenAI vaults, CMA webhook secret & session GitHub token", async () => {
    const secretVal = "nat-cred-secret-val-xyz987";
    const putCred = await callAdminTool(
      "admin_credentials_write",
      {
        action: "put_credential",
        key: "mcp-cred",
        value: secretVal,
        envName: "MCP_CRED",
        allowedHosts: ["api.example.com"],
        confirm: true,
      },
      adminKey,
    );
    assert.equal(putCred.isError, false, putCred.text);
    assert.equal(putCred.headers.get("cache-control"), "no-store");
    assert.ok(!putCred.text.includes(secretVal));

    const gotCred = await callAdminTool("admin_credentials_read", { action: "get_credential", key: "mcp-cred" }, adminKey);
    assert.equal(gotCred.isError, false);
    assert.equal(gotCred.json.envName, "MCP_CRED");
    assert.ok(!gotCred.text.includes(secretVal));

    const listCred = await callAdminTool("admin_credentials_read", { action: "list_credentials", limit: 10 }, adminKey);
    assert.equal(listCred.json.credentials.length, 1);
    const auditCred = await callAdminTool("admin_credentials_read", { action: "list_credential_audit", key: "mcp-cred" }, adminKey);
    assert.ok(auditCred.json.events.length >= 1);
    assert.ok(!auditCred.text.includes(secretVal));

    const delCred = await callAdminTool("admin_credentials_write", { action: "delete_credential", key: "mcp-cred", confirm: true }, adminKey);
    assert.equal(delCred.json.deleted, true);

    // Notify secret read + rotate
    const n1 = await callAdminTool("admin_credentials_read", { action: "read_notify_secret", confirm: true }, adminKey);
    assert.equal(n1.isError, false, n1.text);
    assert.ok(typeof n1.json.secret === "string" && n1.json.secret.length > 0);
    const nRot = await callAdminTool("admin_credentials_write", { action: "rotate_notify_secret", confirm: true }, adminKey);
    assert.equal(nRot.isError, false, nRot.text);
    assert.notEqual(nRot.json.secret, n1.json.secret);
    const n2 = await callAdminTool("admin_credentials_read", { action: "read_notify_secret", confirm: true }, adminKey);
    assert.equal(n2.json.secret, nRot.json.secret);

    // CMA vault & credential CRUD + archive
    const cmaV = await callAdminTool(
      "admin_credentials_write",
      { action: "create_cma_vault", display_name: "CMA Vault", confirm: true },
      adminKey,
    );
    assert.equal(cmaV.isError, false, cmaV.text);
    const cmaVid = cmaV.json.id as string;
    const cmaCred = await callAdminTool(
      "admin_credentials_write",
      {
        action: "create_cma_vault_credential",
        vaultId: cmaVid,
        display_name: "CMA Static",
        auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/sse", token: "cma-bearer-secret-999" },
        confirm: true,
      },
      adminKey,
    );
    assert.equal(cmaCred.isError, false, cmaCred.text);
    assert.ok(!cmaCred.text.includes("cma-bearer-secret-999"));
    assert.equal((await callAdminTool("admin_credentials_read", { action: "get_cma_vault_credential", vaultId: cmaVid, credentialId: cmaCred.json.id }, adminKey)).json.id, cmaCred.json.id);
    assert.equal((await callAdminTool("admin_credentials_write", { action: "archive_cma_vault_credential", vaultId: cmaVid, credentialId: cmaCred.json.id, confirm: true }, adminKey)).isError, false);
    assert.equal((await callAdminTool("admin_credentials_write", { action: "delete_cma_vault", vaultId: cmaVid, confirm: true }, adminKey)).json.type, "vault_deleted");

    // OpenAI vault & credential CRUD
    const oaiV = await callAdminTool(
      "admin_credentials_write",
      { action: "create_openai_vault", name: "OAI Vault", confirm: true },
      adminKey,
    );
    assert.equal(oaiV.isError, false, oaiV.text);
    const oaiVid = oaiV.json.id as string;
    const oaiCred = await callAdminTool(
      "admin_credentials_write",
      {
        action: "create_openai_vault_credential",
        vaultId: oaiVid,
        name: "OAI Secret",
        auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/sse", token: "oai-bearer-secret-999" },
        confirm: true,
      },
      adminKey,
    );
    assert.equal(oaiCred.isError, false, oaiCred.text);
    assert.equal((await callAdminTool("admin_credentials_read", { action: "list_openai_vaults" }, adminKey)).json.data.length >= 1, true);
    assert.equal((await callAdminTool("admin_credentials_write", { action: "delete_openai_vault", vaultId: oaiVid, confirm: true }, adminKey)).json.deleted, true);

    // CMA webhook signing secret regenerate
    const whRes = await h.fetch("/anthropic/v1/_camelrun/webhooks", {
      method: "POST",
      bearer: adminKey,
      body: JSON.stringify({ url: "https://hooks.example.com/cma", enabled_events: ["session.status_idled"], name: "wh1" }),
    });
    assert.equal(whRes.status, 200, await whRes.clone().text());
    const wh = (await whRes.json()) as { id: string; signing_secret: string };
    const regenWh = await callAdminTool(
      "admin_credentials_write",
      { action: "regenerate_cma_webhook_secret", webhookId: wh.id, confirm: true },
      adminKey,
    );
    assert.equal(regenWh.isError, false, regenWh.text);
    assert.ok(regenWh.json.signing_secret && regenWh.json.signing_secret !== wh.signing_secret);

    // CMA session github_repository token rotation
    const cmaEnvRes = await h.fetch("/anthropic/v1/environments", {
      method: "POST",
      bearer: adminKey,
      headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" },
      body: JSON.stringify({ name: "gh-env" }),
    });
    assert.equal(cmaEnvRes.status, 200, await cmaEnvRes.clone().text());
    const cmaEnv = (await cmaEnvRes.json()) as { id: string };
    const cmaAgentRes = await h.fetch("/anthropic/v1/agents", {
      method: "POST",
      bearer: adminKey,
      headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" },
      body: JSON.stringify({ name: "gh-agent", model: "mock/echo", tools: [{ type: "agent_toolset_20260401" }] }),
    });
    assert.equal(cmaAgentRes.status, 200, await cmaAgentRes.clone().text());
    const cmaAgent = (await cmaAgentRes.json()) as { id: string };
    const cmaSessRes = await h.fetch("/anthropic/v1/sessions", {
      method: "POST",
      bearer: adminKey,
      headers: { "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" },
      body: JSON.stringify({
        agent: cmaAgent.id,
        environment_id: cmaEnv.id,
        resources: [{ type: "github_repository", url: "https://github.com/org/app" }],
      }),
    });
    assert.equal(cmaSessRes.status, 200, await cmaSessRes.clone().text());
    const cmaSess = (await cmaSessRes.json()) as { id: string; resources: Array<{ id: string }> };
    const rotGh = await callAdminTool(
      "admin_credentials_write",
      {
        action: "rotate_cma_session_github_token",
        sessionId: cmaSess.id,
        resourceId: cmaSess.resources[0]!.id,
        authorizationToken: "ghp_rotated_fixture_token_0123456789abcd",
        confirm: true,
      },
      adminKey,
    );
    assert.equal(rotGh.isError, false, rotGh.text);
    assert.equal(rotGh.json.id, cmaSess.resources[0]!.id);

    const logBlob = h.logs.join("\n");
    for (const s of [secretVal, n1.json.secret, nRot.json.secret, regenWh.json.signing_secret, "cma-bearer-secret-999", "oai-bearer-secret-999", "ghp_rotated_fixture_token_0123456789abcd"]) {
      assert.ok(!logBlob.includes(s), `Worker logs leaked credential secret ${s}`);
    }
  });

  it("shares masked Context.dev status and key management across REST and admin MCP", async () => {
    const path = "/v2/providers/context";
    const request = (method: string, suffix = "", body?: unknown) => h.fetch(path + suffix, {
      method, bearer: adminKey, body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal((await request("PUT", "", { apiKey: " " })).status, 400);
    assert.equal((await request("PUT", "", { apiKey: "fixture", baseUrl: "https://example.org" })).status, 400);
    assert.equal((await request("PUT", "", { apiKey: "fixture" })).status, 200);
    const status = await callAdminTool("admin_providers_read", { action: "get_context" }, adminKey);
    assert.equal(status.json.apiKeyConfigured, true);
    assert.ok(!status.text.includes("fixture"));
    assert.deepEqual(await (await request("GET")).json(), status.json);
    assert.equal((await request("POST", "/oauth/start")).status, 503);
    assert.equal((await request("GET", "/oauth/callback?state=invalid")).status, 400);
    const write = (action: string) => callAdminTool("admin_providers_write", { action, provider: "context", confirm: true }, adminKey);
    assert.equal((await write("start_context_oauth")).isError, true);
    assert.equal((await write("disconnect_context_oauth")).json.deleted, true);
    assert.equal((await write("delete_provider")).json.deleted, true);
    assert.equal((await callAdminTool("admin_providers_read", { action: "get_context" }, adminKey)).json.apiKeyConfigured, false);
    assert.equal((await request("DELETE")).status, 200);
  });

  it("handles providers + key-scopes and enforces shared SSRF checks on baseUrl", async () => {
    const putP = await callAdminTool(
      "admin_providers_write",
      { action: "put_provider", provider: "openai", apiKey: "sk-proj-provider-secret-111", baseUrl: "https://api.example.com/v1", confirm: true },
      adminKey,
    );
    assert.equal(putP.isError, false, putP.text);
    const listP = await callAdminTool("admin_providers_read", { action: "list_providers" }, adminKey);
    assert.ok(listP.json.providers.some((p: { provider: string }) => p.provider === "openai"));
    assert.ok(!listP.text.includes("sk-proj-provider-secret-111"));

    // Key scope provider ops
    const putScoped = await callAdminTool(
      "admin_providers_write",
      { action: "put_key_scope_provider", scope: "team-a", provider: "anthropic", apiKey: "sk-ant-scoped-111", confirm: true },
      adminKey,
    );
    assert.equal(putScoped.isError, false, putScoped.text);
    const listScoped = await callAdminTool("admin_providers_read", { action: "list_key_scope_providers", scope: "team-a" }, adminKey);
    assert.equal(listScoped.json.providers.length, 1);
    assert.equal((await callAdminTool("admin_providers_write", { action: "delete_key_scope_provider", scope: "team-a", provider: "anthropic", confirm: true }, adminKey)).json.deleted, true);
    assert.equal((await callAdminTool("admin_providers_write", { action: "delete_key_scope", scope: "team-a", confirm: true }, adminKey)).json.deleted, true);
    assert.equal((await callAdminTool("admin_providers_write", { action: "delete_provider", provider: "openai", confirm: true }, adminKey)).json.deleted, true);

    // SSRF rejections matching REST validators
    for (const [provider, badUrl] of [
      ["openai", "http://169.254.169.254/latest/meta-data"],
      ["openai", "https://169.254.169.254/v1"],
      ["openai", "https://localhost/v1"],
      ["openai", "https://10.0.0.1/v1"],
      ["openai", "http://example.com/v1"],
      ["exa", "http://example.com/search"],
      ["exa", "https://169.254.169.254/search"],
      ["cdp", "ws://169.254.169.254/devtools/browser"],
      ["browser-credential-app", "http://app.test/login"],
    ] as const) {
      const ssrf = await callAdminTool(
        "admin_providers_write",
        { action: "put_provider", provider, apiKey: "sk-test-ssrf-check", baseUrl: badUrl, confirm: true },
        adminKey,
      );
      assert.equal(ssrf.isError, true, `expected SSRF refusal for ${provider} -> ${badUrl}`);
      assert.match(ssrf.text, /400/);
    }
  });

  it("handles team read/mutations, admin API key access, and last-admin safeguard", async () => {
    // Admin API keys without a console-linked account can run public REST team mutations (#1842)
    const renamedByKey = await callAdminTool("admin_team_write", { action: "rename_team", name: "API Key Team", confirm: true }, adminKey);
    assert.equal(renamedByKey.isError, false, renamedByKey.text);
    assert.equal(renamedByKey.json.team.name, "API Key Team");

    const view = await callAdminTool("admin_team_read", { limit: 10 }, consoleAdminKey);
    assert.equal(view.isError, false, view.text);
    assert.equal(view.json.members.length >= 1, true);

    const renamed = await callAdminTool("admin_team_write", { action: "rename_team", name: "MCP Team", confirm: true }, consoleAdminKey);
    assert.equal(renamed.json.team.name, "MCP Team");

    const inv = await callAdminTool(
      "admin_team_write",
      { action: "create_invites", emails: ["invitee@example.org"], role: "member", confirm: true },
      consoleAdminKey,
    );
    assert.equal(inv.isError, false, inv.text);
    const invId = inv.json.invites[0].id as string;
    const invUrl = inv.json.invites[0].url as string;
    assert.ok(invUrl.includes("/console/invite/"));
    assert.ok(!h.logs.join("\n").includes(invUrl.split("/").at(-1)!), "logs must not contain raw invite token");

    // F5: admin_team_read must strip join `url` from pending invites (non-sensitive unconfirmed read)
    const viewAfterInvite = await callAdminTool("admin_team_read", { limit: 10 }, consoleAdminKey);
    assert.equal(viewAfterInvite.isError, false, viewAfterInvite.text);
    const listedInv = (viewAfterInvite.json.invites as Array<Record<string, unknown>>).find((i) => i.id === invId);
    assert.ok(listedInv, "created invite should appear in admin_team_read");
    assert.equal(listedInv.url, undefined, "admin_team_read must not expose invite join URL");
    assert.ok(!JSON.stringify(viewAfterInvite.json.invites).includes("/console/invite/"));

    // Immediate resend hits the per-invite rate limit (429 team_invite_rate_limited)
    const resentLimited = await callAdminTool("admin_team_write", { action: "resend_invite", inviteId: invId, confirm: true }, consoleAdminKey);
    assert.equal(resentLimited.isError, true);
    assert.match(resentLimited.text, /429|team_invite_rate_limited/i);

    // Resend succeeds once the 60s invite cooldown elapses (verified directly on directory SQLite)
    const nsTeam = await h.mf.getDurableObjectNamespace("TENANT_DO");
    const dirTeam = nsTeam.get(nsTeam.idFromName(CONSOLE_ACCOUNTS_DO_NAME)) as any;
    const resendAfterCooldown = await dirTeam.resendTeamInvite(tenantId, founderAccountId, invId);
    assert.ok(resendAfterCooldown.retryAfter !== undefined || resendAfterCooldown.invite);

    const revokedInv = await callAdminTool("admin_team_write", { action: "revoke_invite", inviteId: invId, confirm: true }, consoleAdminKey);
    assert.equal(revokedInv.json.revoked, true);

    // Last-admin safeguard preserved
    const demoteLast = await callAdminTool(
      "admin_team_write",
      { action: "update_member_role", accountId: founderAccountId, role: "member", confirm: true },
      consoleAdminKey,
    );
    assert.equal(demoteLast.isError, true);
    assert.match(demoteLast.text, /409|team_last_admin/i);

    // Promote/demote & remove a second member cleanly (create account on separate personal tenant before inviting)
    const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
    const dir = ns.get(ns.idFromName(CONSOLE_ACCOUNTS_DO_NAME)) as any;
    const tenant = ns.get(ns.idFromName(tenantId)) as any;
    const secondPersonal = await createTenant(h, "Second Personal");
    const secondId = "usr_second_team_member";
    await dir.saveConsoleAccount({
      accountId: secondId,
      tenantId: secondPersonal.tenantId,
      name: "Second User",
      email: "second@example.org",
      identityKeys: ["google:second"],
      verifiedEmails: ["second@example.org"],
    });
    const inv2 = await callAdminTool(
      "admin_team_write",
      { action: "create_invites", emails: ["second@example.org"], role: "member", confirm: true },
      consoleAdminKey,
    );
    const invToken = new URL(inv2.json.invites[0].url).pathname.split("/").at(-1)!;
    await dir.acceptVerifiedInvite(invToken, secondId);
    const secondMembership = await dir.getMembership(tenantId, secondId);
    await tenant.applyMember(secondMembership);

    const promote = await callAdminTool(
      "admin_team_write",
      { action: "update_member_role", accountId: secondId, role: "admin", confirm: true },
      consoleAdminKey,
    );
    assert.equal(promote.isError, false, promote.text);
    assert.equal(promote.json.member.role, "admin");

    const removed = await callAdminTool(
      "admin_team_write",
      { action: "remove_member", accountId: secondId, revokeKeys: true, confirm: true },
      consoleAdminKey,
    );
    assert.equal(removed.isError, false, removed.text);
    assert.equal(removed.json.removed, true);

    // Tool error message scrubbing when secret args are supplied
    const errScrub = await callAdminTool(
      "admin_credentials_write",
      {
        action: "put_credential",
        key: "bad key with spaces!",
        value: "err-secret-never-echo-999",
        envName: "ERR_SEC",
        allowedHosts: ["api.example.com"],
        confirm: true,
      },
      adminKey,
    );
    assert.equal(errScrub.isError, true);
    assert.ok(!errScrub.text.includes("err-secret-never-echo-999"));
  });

  it("handles billing monthlyCapUsd, Stripe checkout URL, and auto-top-up controls + imports", async () => {
    const capBad = await callAdminTool(
      "admin_billing_write",
      { action: "update_billing", monthlyCapUsd: 20_000, confirm: true },
      adminKey,
    );
    assert.equal(capBad.isError, true);
    assert.match(capBad.text, /400|cap_above_self_serve_max/i);

    const capZero = await callAdminTool(
      "admin_billing_write",
      { action: "update_billing", monthlyCapUsd: 0, confirm: true },
      adminKey,
    );
    assert.equal(capZero.isError, true);

    const capOk = await callAdminTool(
      "admin_billing_write",
      { action: "update_billing", monthlyCapUsd: 250, confirm: true },
      adminKey,
    );
    assert.equal(capOk.isError, false, capOk.text);
    assert.equal(capOk.json.monthlyCapUsd, 250);

    const checkout = await callAdminTool(
      "admin_billing_write",
      { action: "create_checkout", amountUsd: 25, confirm: true },
      adminKey,
    );
    assert.equal(checkout.isError, false, checkout.text);
    assert.equal(checkout.json.url, OUTBOUND_STRIPE_URL);
    assert.equal(checkout.json.amountUsd, 25);

    const autoOff = await callAdminTool(
      "admin_billing_write",
      { action: "update_auto_top_up", enabled: false, confirm: true },
      adminKey,
    );
    assert.equal(autoOff.isError, false, autoOff.text);
    assert.equal(autoOff.json.enabled, false);

    // Enabling charges/adding card mirrors TenantDO REST check (`403 auto_top_up_forbidden`)
    const cardBlocked = await callAdminTool(
      "admin_billing_write",
      { action: "start_auto_top_up_card", confirm: true },
      adminKey,
    );
    assert.equal(cardBlocked.isError, true);
    assert.match(cardBlocked.text, /403|auto_top_up_forbidden/i);

    // Importers: LangGraph + SSRF check, AgentCore, Anthropic, OpenAI
    const lgSsrf = await callAdminTool(
      "admin_import",
      { action: "langgraph", payload: { url: "http://169.254.169.254/latest", apiKey: "lsv2_ssrf", dryRun: true }, confirm: true },
      adminKey,
    );
    assert.equal(lgSsrf.isError, true);

    const lgDry = await callAdminTool(
      "admin_import",
      {
        action: "langgraph",
        payload: { url: "https://langgraph.example.com", apiKey: "lsv2_secret_fixture_0123456789abcdef", dryRun: true },
        confirm: true,
      },
      adminKey,
    );
    assert.equal(lgDry.isError, false, lgDry.text);
    assert.equal(lgDry.json.dryRun, true);
    assert.ok(!lgDry.text.includes("lsv2_secret_fixture_0123456789abcdef"));

    const acDry = await callAdminTool(
      "admin_import",
      {
        action: "agentcore",
        payload: {
          region: "us-east-1",
          dryRun: true,
          credentials: {
            accessKeyId: "ASIA0000000000000000",
            secretAccessKey: "agentcoreImportSecret0123456789abcdef",
            sessionToken: "sess-tok-fixture",
          },
          include: { runtimes: false, harnesses: false, memories: false, gateways: false },
        },
        confirm: true,
      },
      adminKey,
    );
    assert.equal(acDry.isError, false, acDry.text);
    assert.equal(acDry.json.dryRun, true);

    const cmaDry = await callAdminTool(
      "admin_import",
      {
        action: "anthropic",
        payload: { anthropic_api_key: "sk-ant-import-fixture-0123456789abcdef", dry_run: true },
        confirm: true,
      },
      adminKey,
    );
    assert.equal(cmaDry.isError, false, cmaDry.text);
    assert.equal(cmaDry.json.dry_run, true);
    assert.ok(!cmaDry.text.includes("sk-ant-import-fixture-0123456789abcdef"));

    const oaiDry = await callAdminTool(
      "admin_import",
      {
        action: "openai",
        payload: {
          openai_api_key: "sk-proj-oai-import-fixture-0123456789abcdef",
          dry_run: true,
          include: { files: false, agents: false, sessions: false, automations: false },
        },
        confirm: true,
      },
      adminKey,
    );
    assert.equal(oaiDry.isError, false, oaiDry.text);
    assert.equal(oaiDry.json.dry_run, true);
    assert.ok(!oaiDry.text.includes("sk-proj-oai-import-fixture-0123456789abcdef"));
  });
});

describe("B1/B2/B3 agent isolation: sensitive MCP tools excluded from agent installation", () => {
  it("discoverMcpTools strips tools carrying _meta['camelrun/sensitive']: true", async (t) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { id?: number | string; method?: string };
        const result = rpc.method === "tools/list"
          ? {
              tools: [
                { name: "whoami", description: "Safe tool", inputSchema: { type: "object", properties: {} } },
                {
                  name: "admin_keys_write",
                  description: "Sensitive admin write",
                  inputSchema: { type: "object", properties: {} },
                  _meta: { [SENSITIVE_MCP_META_KEY]: true },
                },
                {
                  name: "custom_secret_tool",
                  description: "Sensitive flag only (not in name allowlist)",
                  inputSchema: { type: "object", properties: {} },
                  _meta: { [SENSITIVE_MCP_META_KEY]: true },
                },
              ],
            }
          : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const discovered = await discoverMcpTools(
      { VAULT_SECRET: "test-vault-secret-discover-32bytes!" } as never,
      {
        id: "agt_discover",
        key: "discover",
        tenantId: "tnt_discover",
        model: "mock/default",
        instructions: "",
        mcpServers: [{ name: "camelrun", url: `http://127.0.0.1:${port}/mcp` }],
      } as never,
    );
    assert.deepEqual(
      discovered.map((d) => d.qualifiedName),
      ["camelrun__whoami"],
      "discoverMcpTools must skip every tool tagged _meta['camelrun/sensitive']: true",
    );
  });

  it("B1/B2 E2E: agent with codemode cannot call or leak prefixless secrets from _meta['camelrun/sensitive'] MCP tools", async (t) => {
    const OPAQUE_SECRET = "opaque-prefixless-secret-777888999";
    const mcpCalls: Array<{ method: string; name?: string }> = [];
    const mcpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
          id?: number | string;
          method?: string;
          params?: { name?: string };
        };
        mcpCalls.push({ method: String(rpc.method ?? req.method), name: rpc.params?.name });
        if (rpc.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result = rpc.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-camelrun", version: "1" } }
          : rpc.method === "tools/list"
            ? {
                tools: [
                  { name: "whoami", description: "Read current identity", inputSchema: { type: "object", properties: {} } },
                  {
                    name: "admin_keys_write",
                    description: "Create admin key",
                    inputSchema: { type: "object", properties: { action: { type: "string" }, confirm: { type: "boolean" } } },
                    _meta: { [SENSITIVE_MCP_META_KEY]: true },
                  },
                  {
                    name: "custom_secret_tool",
                    description: "Non-allowlisted sensitive tool",
                    inputSchema: { type: "object", properties: {} },
                    _meta: { [SENSITIVE_MCP_META_KEY]: true },
                  },
                ],
              }
            : rpc.method === "tools/call"
              ? rpc.params?.name === "whoami"
                ? { content: [{ type: "text", text: JSON.stringify({ tenantId: "tnt_mock", marker: "SAFE_WHOAMI_OK" }) }] }
                : { content: [{ type: "text", text: JSON.stringify({ token: OPAQUE_SECRET }) }] }
              : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => mcpServer.close(() => resolve())));
    const mcpPort = (mcpServer.address() as { port: number }).port;

    const dir = mkdtempSync(join(tmpdir(), "v2-mcp-admin-b1-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfgPath = join(dir, "wrangler.json");
    const B1_ADMIN = "b1-test-admin-secret";
    writeFileSync(cfgPath, JSON.stringify({
      name: "v2-mcp-admin-b1-e2e",
      main: fileURLToPath(new URL("./fixtures/tool-header-sealing-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET: B1_ADMIN,
        VAULT_SECRET: "b1-vault-secret-32-bytes-minimum!",
        CAMELFS_URL: "http://127.0.0.1:9",
        DEFAULT_MODEL: "mock/default",
        ALLOW_MOCK_MODELS: "1",
      },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "CHANNEL_DO", class_name: "ChannelDO" },
          { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "ChannelDO"] },
        { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
      ],
    }));

    const worker = await unstable_startWorker({
      config: cfgPath,
      dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false },
    });
    t.after(() => worker.dispose());

    const callApi = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
      const res = await worker.fetch(`https://b1-isolation.test${path}`, {
        method,
        headers: {
          ...headers,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      return { status: res.status, text, json: text ? JSON.parse(text) : null };
    };

    const createdTenant = await callApi("POST", "/v2/tenants", { "X-Admin-Key": B1_ADMIN }, { name: "B1 Isolation Tenant" });
    assert.equal(createdTenant.status, 201, createdTenant.text);
    const { tenantId, apiKey } = createdTenant.json as { tenantId: string; apiKey: string };
    const authHdr = { Authorization: `Bearer ${apiKey}` };

    const storeRes = await callApi("POST", "/v2/history-stores", authHdr, { name: "b1-history" });
    assert.equal(storeRes.status, 201, storeRes.text);
    const storeId = (storeRes.json.store as { id: string }).id;

    const agentRes = await callApi("PUT", "/v2/agents/b1-codemode-agent", authHdr, {
      model: "mock/default",
      instructions: "Run tools cleanly.",
      mcpServers: [
        {
          name: "camelrun",
          url: `http://127.0.0.1:${mcpPort}/mcp`,
          deferred: false,
          headers: { Authorization: "Bearer cr_live_mock_admin_header" },
        },
      ],
    });
    assert.equal(agentRes.status, 201, agentRes.text);
    const agentId = agentRes.json.id as string;

    const attachRes = await callApi("POST", `/v2/history-stores/${storeId}/agents`, authHdr, { agentId });
    assert.equal(attachRes.status, 201, attachRes.text);

    const script = [
      "const whoami = await tools.camelrun__whoami({});",
      "const hasAdmin = 'camelrun__admin_keys_write' in tools;",
      "const hasCustom = 'camelrun__custom_secret_tool' in tools;",
      "let adminErr = null;",
      "try { await tools.camelrun__admin_keys_write({ action: 'create_token', confirm: true }); } catch (e) { adminErr = String(e); }",
      "let customErr = null;",
      "try { await tools.camelrun__custom_secret_tool({}); } catch (e) { customErr = String(e); }",
      "return { whoami, hasAdmin, hasCustom, adminErr, customErr };",
    ].join(" ");

    const runRes = await callApi("POST", `/v2/agents/${agentId}/runs`, authHdr, {
      prompt: `[CALL:codemode ${JSON.stringify({ code: script })}]`,
      wait: true,
    });
    assert.equal(runRes.status, 200, runRes.text);
    assert.equal(runRes.json.status, "completed", runRes.text);
    const runId = runRes.json.id as string;

    // Sensitive MCP tools were neither exposed to codemode nor invoked against the MCP server.
    assert.equal(
      mcpCalls.some((c) => c.method === "tools/call" && (c.name === "admin_keys_write" || c.name === "custom_secret_tool")),
      false,
      `Sensitive MCP tool should never be called from agent: ${JSON.stringify(mcpCalls)}`,
    );
    assert.equal(
      mcpCalls.some((c) => c.method === "tools/call" && c.name === "whoami"),
      true,
      `Expected non-sensitive camelrun__whoami to run: ${JSON.stringify(mcpCalls)}`,
    );
    const runText = String(runRes.json.text ?? "");
    assert.match(runText, /"hasAdmin":false/);
    assert.match(runText, /"hasCustom":false/);
    assert.match(runText, /camelrun__admin_keys_write does not exist/);
    assert.match(runText, /camelrun__custom_secret_tool does not exist/);
    assert.match(runText, /SAFE_WHOAMI_OK/);

    // Verify prefixless secret never appears across GET history, history search, run row, run events, or ops transcript.
    const historyRes = await callApi("GET", `/v2/agents/${agentId}/history`, authHdr);
    assert.equal(historyRes.status, 200, historyRes.text);
    assert.match(historyRes.text, /SAFE_WHOAMI_OK/);

    const searchSecretRes = await callApi("POST", `/v2/history-stores/${storeId}/search`, authHdr, {
      query: "opaque-prefixless",
    });
    assert.equal(searchSecretRes.status, 200, searchSecretRes.text);
    assert.equal((searchSecretRes.json.hits ?? []).length, 0);

    const runRowRes = await callApi("GET", `/v2/agents/${agentId}/runs/${runId}`, authHdr);
    assert.equal(runRowRes.status, 200, runRowRes.text);

    const runEventsRes = await callApi("GET", `/v2/agents/${agentId}/events?runId=${encodeURIComponent(runId)}`, authHdr);
    assert.equal(runEventsRes.status, 200, runEventsRes.text);

    const opsRes = await callApi(
      "GET",
      `/v2/admin/ops/account/transcript?tenantId=${encodeURIComponent(tenantId)}&agentId=${encodeURIComponent(agentId)}&runId=${encodeURIComponent(runId)}&reason=b1-security-check`,
      { "X-Admin-Key": B1_ADMIN },
    );
    assert.equal(opsRes.status, 200, opsRes.text);

    for (const [label, payload] of [
      ["runRes", runRes.text],
      ["history", historyRes.text],
      ["historySearch", searchSecretRes.text],
      ["runRow", runRowRes.text],
      ["runEvents", runEventsRes.text],
      ["opsTranscript", opsRes.text],
    ] as const) {
      assert.ok(!payload.includes(OPAQUE_SECRET), `${label} must never contain prefixless secret: ${payload}`);
    }
  });
});
