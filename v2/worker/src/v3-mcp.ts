// Loaded with hosted MCP. Each tool dispatches a single fixed REST operation through the same
// Worker with the caller's bearer. REST checks scopes and validates the complete input.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { FILE_LIMITS } from "./lib/limits.ts";
import { managedMcpCalls, type ManagedMcpCall } from "./v3/workflows.ts";
import { boundRunReply, MAX_RUN_REPLY_BYTES, traceparentField } from "./run-poll.ts";
import { fitPrefix, prettyBytes } from "./hosted-mcp-evals.ts";
import type { McpExtraLike } from "./hosted-mcp-swarm.ts";
import { MCP_BUDGET_POLICY } from "./hosted-mcp-workflows.ts";
import { withTraceparent } from "./lib/traceparent.ts";
import { sharedAgentConfigFields } from "./hosted-mcp-agent-config.ts";
import { sandboxField } from "./hosted-mcp-coding.ts";
import { collectSensitiveStrings, scrubSecretsFromText, SENSITIVE_MCP_META_KEY } from "./lib/sensitive-mcp.ts";
import { boundSqlReply, SQL_MCP_MAX_BYTES, type SqlQueryResponse } from "./observability/sql-query.ts";
import { credentialRoutes, v3Routes, webhookRoutes, type V3Operation } from "./v3-routes.ts";
import { sessionConfigFields } from "./v3/session-config.ts";
import { STATUS, UNASSIGNED, UNTITLED_AGENT, V3_SEGMENT } from "./v3/model.ts";

const descriptions: Partial<Record<V3Operation, string>> = {
  start_workflow: "Run JavaScript with wf and input on this session. Use wait=false for background work.",
  resume_workflow: "Resume a paused workflow. Set budgetUsd above spend so far.",
  start_workflow_entry: "Run JavaScript on a managed host. Poll get_workflow_entry with handle=taskId.",
  validate_workflow: "Check a managed workflow without creating a host or spending credits.",
  list_models: "List usable models. Set include=unavailable for all models or detail=false for compact rows.",
  get_model: "Read a catalog model by full ID, including availability.",
  create_agent: "Create reusable defaults under an immutable slug. This does not start a run.",
  update_agent: "Rename an agent or change selected defaults for future sessions.",
  replace_agent: "Replace the defaults for future sessions. Omitted settings are cleared.",
  delete_agent: "Delete the agent. Its existing sessions keep their snapshots.",
  create_session: "Snapshot an agent's settings in a new session with its own history. Use idempotencyKey on retries.",
  update_session_config: "Patch one existing session without resetting history. Omit fields to keep them. Send [] to clear tools or MCP servers.",
  reset_session_models: "Switch idle sessions to current agent defaults. Supply ids or modelDiffers=true with optional agent. dryRun previews candidates. Repeat with nextCursor as cursor.",
  upload_files: "Save 1–20 files in this session. The full MCP message must fit in 8 MiB. Supply either UTF-8 text or padded standard base64. Pass the returned files to send_message or start_run.",
  send_message: "Start a run in a session. This uses account credits and may invoke configured tools.",
  replay_run: "Replay a settled run with recorded tools. Supply exactly one of turn or atSeq and a positive budget.maxSpendUsd. Returns an id for get_replay.",
  get_replay: "Read a replay and its trial results. Pass nextCursor as resultsCursor for the next page.",
  cancel_replay: "Cancel a replay by the id returned by replay_run.",
  list_inputs: "List pending inputs and workflow waits. Approvals may include prompt.person and prompt.summary. Verify the tool and arguments before approving.",
  answer_input: "Resume a blocked run with an answer, tool result or approval.",
  get_slot_history: "Read peak busy sessions plus queued runs and milliseconds at the shared tenant limit. Defaults to hourly buckets over the last day.",
  query_sql: "Read tenant runs, calls, errors, admission_events, outcomes or events with SELECT. Use runs.title and runs.handoff for the stored title and confirmed handoff flag. Defaults to v3 (session_id, agent, session_ms).",
  create_webhook: "Subscribe a URL to team events. Confirm with confirm=true. Defaults to v3. Signing secrets are only available through REST.",
  update_webhook: "Change a subscription. Confirm URL or event changes with confirm=true.",
  delete_webhook: "Remove a subscription with confirm=true.",
  test_webhook: "Send a test event to a webhook.",
  get_credential: "Read credential metadata, including AWS OIDC trust settings for an IAM role.",
  put_credential: "Configure AWS SigV4 signing with an IAM role. Supply envName and exact regional allowedHosts on create. Confirm with confirm=true. Never send AWS keys.",
  delete_credential: "Remove a stored credential by key with confirm=true.",
  list_calls: "List model and tool calls for a run.",
};

function fields(): Partial<Record<V3Operation, z.ZodRawShape>> {
  const text = z.string().optional();
  const num = z.number().optional();
  const flag = z.boolean().optional();
  const any = z.unknown().optional();
  const page = { limit: num, cursor: text };
  const config = {
    ...sharedAgentConfigFields,
    sandbox: sandboxField,
    tools: sharedAgentConfigFields.tools.describe("Custom tools. Optional approvalSummary text can use {{argument}} placeholders for approval prompts."),
    handoffTools: z.array(z.string()).optional(),
  };
  const defaults = {
    name: text, ...config,
    secretsFrom: text.describe("Source agent ID or slug for matching *** placeholders. Requires credential:write for OAuth."),
  };
  const upload = {
    name: z.string().min(1).describe("Plain filename up to 255 UTF-8 bytes. No surrounding whitespace, separators, control characters, . or .."),
    contentType: z.string().max(255).optional(),
  };
  const run = { traceparent: traceparentField, prompt: z.string(), wait: flag, idempotencyKey: text, actor: text, spendLimitUsd: num, outputSchema: any, files: any };
  const workflow = {
    code: z.string(), input: any, wait: flag, idempotencyKey: text, name: text, description: text.nullable(),
    phases: any, timeoutSeconds: num, maxChildren: num, actor: text, notify: any,
  };
  const aliases = { requestId: text.describe("Alias of idempotencyKey"), validateOnly: flag.describe("Check without starting") };
  const budgetUsd = z.number().positive().max(MCP_BUDGET_POLICY.maxBudgetUsd);
  const entry = { ...workflow, repo: text, credential: text, model: text, waitSeconds: num, budgetUsd };
  const timestamp = z.union([z.number(), z.string()]).optional();
  const range = { since: timestamp, until: timestamp, limit: num };
  const goal = { goal: text, goalHit: flag };
  const admission = { ...range, session: text, actor: text, origin: text, kind: text };
  const events = z.array(z.string()).nullable().optional();
  const schemaVersion = z.enum(["v2", "v3"]).optional();
  const filters = {
    session: text, agent: text.describe("Recorded slug, including earlier agents with the same slug."),
    agentId: text.describe("Exact agent ID."), agentSlug: text.describe("Alias of agent."),
    handedOff: flag, status: text, model: text, actor: text, userId: text, personId: text, personFirstSeenSince: timestamp,
    personFirstSeenUntil: timestamp, tool: text, errorCode: text, errorLayer: text, errorCategory: text,
    configHash: text, ...range, ...goal,
  };
  const detail = { by: text, include: text, responseOffset: num };
  const artifacts = { kind: text, branch: text, base: text, mountPath: text, offset: num, limit: num };
  const context = { summary: text, keepLast: num };
  const cursor = z.union([z.number(), z.literal("latest")]).optional();
  return {
    list_people: {
      ...range, ...page, ...goal, seen: z.enum(["first", "last"]).optional(),
      firstSeenSince: timestamp, firstSeenUntil: timestamp, lastSeenSince: timestamp, lastSeenUntil: timestamp,
    },
    list_goals: { session: text, enabled: flag },
    list_customer_events: { ...range, ...page, name: text, actor: text, personId: text, session: text, runId: text },
    get_slot_history: {
      since: timestamp, until: timestamp, bucketMs: num,
      agent: text.describe(`Agent ID, current slug or ${UNASSIGNED}. Filtering implies groupBy=agent.`),
      groupBy: z.enum(["tenant", "agent"]).optional(), cursor: text,
    },
    list_admission_events: { ...admission, cursor: text, errorCode: text },
    summarize_admission: { ...admission, days: num, groupBy: z.enum(["kind", "session", "day"]).optional() },
    get_billing: { ...page, detail: flag },
    list_models: { ...page, provider: text, available: flag, include: text, q: text, reasoning: flag, detail: flag, keyScope: text },
    get_model: { keyScope: text },
    get_usage: { days: num, by: z.literal("session").optional(), session: text, limit: num },
    query_sql: { sql: z.string(), limit: num, schemaVersion },
    create_webhook: { url: z.string(), events, schemaVersion, confirm: z.literal(true) },
    update_webhook: { url: text, events, enabled: flag, confirm: flag },
    delete_webhook: { confirm: z.literal(true) },
    put_credential: {
      awsRoleArn: z.string(), envName: text, allowedHosts: z.array(z.string()).optional(),
      description: text.nullable(), metadata: z.record(z.string(), z.string()).optional(), confirm: z.literal(true),
    },
    delete_credential: { confirm: z.literal(true) },
    create_agent: { slug: z.string(), ...defaults },
    replace_agent: defaults,
    update_agent: defaults,
    create_session: {
      key: text, agent: text.describe(`Agent ID or slug. Omit to create one ${UNTITLED_AGENT}.`),
      idempotencyKey: text, prompt: text, traceparent: traceparentField, ...config,
    },
    list_sessions: {
      ...page, agent: text.describe(`Agent ID, slug or ${UNASSIGNED}.`),
      state: z.enum(STATUS).optional(), includeSystem: flag,
      modelDiffers: flag.describe("Only sessions with a different effective model from their current agent. counts.total excludes channel tests."),
      order: z.enum(["recent", "id"]).optional(),
      prefix: text, channel: text, personId: text, person: text, email: text,
    },
    delete_session: { keepRepo: flag },
    reset_session_models: { ids: z.array(z.string().min(1)).min(1).optional(), modelDiffers: z.literal(true).optional(), agent: text, dryRun: flag, cursor: text },
    update_session_config: sessionConfigFields,
    update_session_model: { model: z.string(), expectedModel: z.string(), keyScope: text.nullable() },
    update_session_spend_limit: { spendLimitUsd: z.number(), expectedSpendLimitUsd: z.number() },
    upload_files: { files: z.array(z.union([
      z.strictObject({ ...upload, text: z.string() }),
      z.strictObject({ ...upload, base64: z.string().describe("Padded standard base64") }),
    ])).min(1).max(FILE_LIMITS.attachments) },
    send_message: run,
    start_run: run,
    get_session_run: detail,
    get_run: detail,
    list_calls: { responseOffset: num },
    list_session_calls: { responseOffset: num },
    get_session_run_artifacts: artifacts,
    get_run_artifacts: artifacts,
    replay_run: { turn: num, atSeq: num, tools: z.literal("recorded").optional(), overrides: any, trials: num,
      budget: z.object({ maxSpendUsd: z.number().positive() }) },
    get_replay: { results: flag, resultsLimit: num, resultsCursor: text },
    abort_session: { keepQueued: flag, supersedeInputs: flag },
    list_events: { runId: text, after: cursor },
    get_history: { after: num, before: cursor, limit: num },
    import_history: { messages: z.array(z.unknown()).optional(), append: flag, compaction: any },
    compact_session: context,
    reset_context: context,
    fork_session: { key: text, atSeq: num, atCommit: text, forkRepo: flag, instructions: text },
    answer_input: { approved: flag, answer: any, wait: flag, message: text, actor: text, traceparent: traceparentField },
    start_workflow: { ...workflow, ...aliases, budgetUsd, pauseOnBudget: flag, spendLimitUsd: num.nullable() },
    list_workflows: { limit: num, status: text, cursor: text },
    resume_workflow: { budgetUsd: budgetUsd.nullable().optional() },
    start_workflow_entry: { ...entry, ...aliases }, validate_workflow: entry,
    get_workflow_entry: { cursor: num, waitSeconds: num },
    create_schedule: { prompt: text, workflow: any, intervalSeconds: num, cron: text, runAt: any, timeZone: text, enabled: flag },
    run_stateless: { input: z.string(), instructions: text, model: text, images: any, tools: any, outputSchema: any },
    list_issues: {
      agent: text.describe("Recorded slug or exact agent ID"), session: text, personId: text, actor: text,
      state: z.enum(["open", "resolved", "ignored", "regressed"]).optional(),
      since: timestamp, until: timestamp, layer: text, category: text, tool: text, model: text,
      recovered: z.enum(["true", "false", "all"]).optional(), limit: num, offset: num, cursor: text,
    },
    update_issue: { state: z.enum(["open", "resolved", "ignored"]) },
    list_runs: { ...filters, cursor: text },
    summarize_runs: { ...filters, groupBy: text, days: num },
  };
}

// Keep a complete JSON envelope. Trim oversized records before fitting whole rows to a list page.
function workflowReply(data: Record<string, unknown>) {
  if (prettyBytes(data) <= MAX_RUN_REPLY_BYTES) return data;
  if (data.coverage) data = { ...data, coverage: { ...data.coverage, truncated: true } };
  const hints = { result: "read the workflow over REST", output: "read the workflow over REST" };
  if (!Array.isArray(data.workflows)) {
    // boundRunReply protects taskId and cursor. Keep the workflow ID too, even when the event page alone is large.
    const { workflowId, coverage, nextCursor, ...record } = data;
    const wrap = (row: Record<string, unknown>) => ({ ...row, workflowId, coverage, nextCursor });
    const out: Record<string, unknown> = wrap(boundRunReply(record, MAX_RUN_REPLY_BYTES, wrap, hints));
    if (out.moreEvents && data.coverage) out.nextCursor = String(out.cursor);
    return out;
  }
  const rows = data.workflows;
  const page = (n: number) => ({
    ...data, workflows: rows.slice(0, n),
    ...(n < rows.length && { nextCursor: rows[n - 1].workflowId }),
  });
  if (rows.length && prettyBytes(page(1)) > MAX_RUN_REPLY_BYTES) {
    const single = page(1);
    const wrap = (row: Record<string, unknown>) => ({ ...single, workflows: [row] });
    return wrap(boundRunReply(rows[0], MAX_RUN_REPLY_BYTES, wrap, hints));
  }
  return page(fitPrefix(rows, 1, n => prettyBytes(page(n)) <= MAX_RUN_REPLY_BYTES));
}

export function createV3McpServer(
  { publicOrigin, rawBearer }: { publicOrigin: string; rawBearer: string | null },
  dispatch: ((request: Request) => Promise<Response>) | undefined,
  sensitiveTools: Set<string>,
  cap: (value: string) => string,
  managed?: (extra: McpExtraLike) => ManagedMcpCall,
): McpServer {
  const server = new McpServer({ name: "camelrun", title: "camelRun v3", version: "3.0.0" }, {
    instructions: "An agent is reusable configuration. Create a session to snapshot it. Send a prompt with send_message and check get_run. Each tool accepts its v3 REST path parameters and query or JSON body fields as top-level arguments.",
  });
  const schemas = fields();
  const segment = z.string().regex(V3_SEGMENT);
  for (const name of Object.keys(v3Routes) as V3Operation[]) {
    const [method, template] = v3Routes[name];
    const shape = { ...schemas[name] };
    const query = method === "GET" || method === "DELETE";
    if (query) {
      for (const [field, schema] of Object.entries(shape)) {
        if (schema instanceof z.ZodOptional) shape[field] = schema.nullable();
      }
    }
    for (const [, param] of template.matchAll(/:(\w+)/g)) {
      shape[param!] = name === "get_model" ? z.string().refine(id => id.split("/").every(part => V3_SEGMENT.test(part)))
        : param === "agent" ? segment.describe("Agent ID or slug")
        : param === "session" ? segment.describe("Session ID or key") : segment;
    }
    const read = method === "GET" || name === "query_sql";
    const webhook = Object.hasOwn(webhookRoutes, name);
    const credential = Object.hasOwn(credentialRoutes, name);
    const workflow = template.includes("/workflows");
    const sensitive = credential || !query;
    if (sensitive) sensitiveTools.add(name);
    server.registerTool(name, {
      description: `${descriptions[name] ?? name.replaceAll("_", " ")} (${method} ${template})`,
      inputSchema: workflow || webhook || credential || name === "reset_session_models" || name === "update_session_config" ? z.strictObject(shape) : z.object(shape).catchall(query ? z.union([z.string(), z.number(), z.boolean(), z.null()]) : z.unknown()),
      annotations: {
        readOnlyHint: read,
        destructiveHint: !read && !/^(create_|upload_files|send_message|start_run|run_stateless|fork_session)/.test(name),
        openWorldHint: method === "POST" && !read && name !== "reset_session_models",
        ...(name === "reset_session_models" && { idempotentHint: true }),
      },
      ...(sensitive ? { _meta: { [SENSITIVE_MCP_META_KEY]: true } } : {}),
    }, async (args, extra) => {
      if (!dispatch || !rawBearer) throw new Error("Authenticated dispatcher unavailable");
      const body: Record<string, unknown> = { ...args };
      if (webhook || credential) {
        if (name === "update_webhook" && ("url" in body || "events" in body) && body.confirm !== true) {
          throw new Error("Changing a webhook URL or event subscription requires confirm=true");
        }
        delete body.confirm;
      }
      const path = template.replace(/:(\w+)/g, (_, key: string) => {
        const value = body[key];
        delete body[key];
        return encodeURIComponent(String(value));
      });
      const url = new URL(path, publicOrigin);
      const headers = new Headers({ Authorization: `Bearer ${rawBearer}`, "Content-Type": "application/json" });
      if ("secretsFrom" in shape && typeof body.secretsFrom === "string") {
        url.searchParams.set("secretsFrom", body.secretsFrom);
        delete body.secretsFrom;
      }
      if (name === "create_session" && typeof body.idempotencyKey === "string") {
        headers.set("Idempotency-Key", body.idempotencyKey);
        delete body.idempotencyKey;
      }
      if (query) for (const [key, value] of Object.entries(body)) {
        if (value != null) url.searchParams.set(key, String(value));
      }
      if (name === "resume_workflow" && body.budgetUsd === null) {
        return { isError: true, content: [{ type: "text", text: JSON.stringify({
          error: { code: "budget_required", message: "Hosted MCP cannot remove a workflow budget" },
        }) }] };
      }
      // The parent is transport metadata. Keep it out of the session creation idempotency hash.
      const parent = "traceparent" in shape ? body.traceparent as string | undefined : undefined;
      if ("traceparent" in shape) delete body.traceparent;
      const request = new Request(url, { method, headers, body: query ? undefined : JSON.stringify(body) });
      if (workflow && managed) managedMcpCalls.set(request, managed(extra));
      const response = await withTraceparent(parent, () => dispatch(request));
      const data = await response.json<Record<string, unknown>>();
      // A session bearer belongs to the API client and must never enter model context.
      if (name === "create_session" || name === "fork_session") delete data.sessionToken;
      if (name === "create_webhook") delete data.secret;
      const result = name === "query_sql" && response.ok
        ? boundSqlReply(data as unknown as SqlQueryResponse, SQL_MCP_MAX_BYTES) : data;
      const text = cap(JSON.stringify(workflow ? workflowReply(result) : result));
      return {
        content: [{ type: "text", text: response.ok ? text : scrubSecretsFromText(text, collectSensitiveStrings(args)) }],
        isError: !response.ok,
      };
    });
  }
  return server;
}
