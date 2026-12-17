// Regenerate with node --experimental-strip-types v2/scripts/v3-docs.ts from the repository root.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { v3Routes, type V3Operation } from "../worker/src/v3-routes.ts";
import { AGENT_PREFIX, STATUS, UNASSIGNED, UNTITLED_AGENT, v3ErrorCode } from "../worker/src/v3/model.ts";

type Schema = Record<string, unknown>;
const text = { type: "string" };
const flag = { type: "boolean" };
const int = { type: "integer" };
const cursor = { type: ["string", "null"] };
const usd = { type: "number", minimum: 0 };
const ref = (name: string) => ({ $ref: "#/components/schemas/" + name });
const object = (properties: Schema = {}, ...required: string[]) => ({ type: "object", properties, ...(required.length && { required }) });
const list = (items: Schema) => ({ type: "array", items });
const state = { ...text, enum: Object.values(STATUS) };
const agentId = { ...text, pattern: "^" + AGENT_PREFIX };
const identity = { id: agentId, slug: text, name: text };
const parent = {
  agent: { type: ["string", "null"], description: "Recorded agent slug, if available." },
  agentId: { ...agentId, type: ["string", "null"], description: "Exact agent ID, or null for an unbound session." },
  agentName: { type: ["string", "null"] },
};
const runStatus = { ...text, enum: ["queued", "running", "input_required", "completed", "failed", "cancelled"] };
const runId = { ...text, description: "Same value as id on run lists." };
const activeMs = { ...int, minimum: 0, description: "Time spent running, in milliseconds." };
const config = { instructions: text, model: text, tools: list(object()), builtins: list(text), mcpServers: list(object()), spendLimitUsd: usd };
const sessionRef = { ...text, description: "Session ID or key" };
const agentRef = { ...text, description: "Agent ID or slug" };
const defaults = object({ name: text, ...config });
const schemas = {
  Agent: object({ ...identity, config: object(config), createdAt: int, updatedAt: int }, "id", "slug", "name", "config"),
  Session: object({
    id: { ...text, pattern: "^agt_" }, key: text, state, kind: { ...text, enum: ["customer", "system"] },
    status: { ...text, enum: ["running", "idle"], description: "Runtime activity on session detail. Use state for the lifecycle." },
    ...parent,
    agentRevision: { type: ["integer", "null"] },
    sessionToken: { ...text, readOnly: true, description: "Only on authorized creation. Keep private." },
  }, "id", "key", "state", "agent", "agentId", "agentName"),
  Deletion: object({
    sessionId: text, statusUrl: text, status: { ...text, enum: [STATUS.deleting, "deleted", "failed"] },
  }, "sessionId", "statusUrl", "status"),
  Run: object({
    id: text, runId, sessionId: { type: ["string", "null"] }, ...parent, status: runStatus,
    text, inputs: list(object()), toolCalls: list(object()), usage: object({ activeMs }),
    totals: object({ activeTimeUsd: usd }),
  }, "id", "status"),
  IndexedRun: object({
    id: text, runId, sessionId: text, sessionKey: text,
    ...parent, status: runStatus, activeMs, userId: text,
  }, "id", "runId", "sessionId", "agent", "agentId", "agentName", "status"),
  Calls: object({ runId: text, sessionId: text, calls: list(object({
    id: text, kind: { ...text, enum: ["model", "tool"] },
  }, "kind")), nextResponseOffset: int }, "calls"),
  Error: object({ error: object({
    code: { ...text, examples: ["definition_not_found", "agent_not_found"].map(v3ErrorCode) }, message: text,
  }, "code", "message") }, "error"),
};

type Operation = { summary: string; body?: Schema; query?: Schema; result?: Schema };
const run = {
  summary: "Start a run in this session",
  body: object({ prompt: text, wait: flag, actor: text, idempotencyKey: text, supersedeInputs: flag, spendLimitUsd: usd, outputSchema: object() }, "prompt"),
  result: ref("Run"),
};
const detail = {
  summary: "Get one run", query: { include: { ...text, enum: ["responses", "children", "replayPoints"] }, responseOffset: int }, result: ref("Run"),
};
const calls = { summary: "List model and tool calls", query: { responseOffset: int }, result: ref("Calls") };
const artifacts = { summary: "Read a diff or patch", query: { kind: text, branch: text, base: text, mountPath: text, offset: int, limit: int } };
const cancel = { summary: "Cancel an open run", result: ref("Run") };
const filters = {
  session: sessionRef, agent: { ...text, description: "Recorded slug, including earlier agents with the same slug." },
  agentId: { ...agentId, description: "Exact agent ID." }, agentSlug: { ...text, description: "Alias of agent." },
  status: text, actor: text, userId: text, model: text, since: text, until: text, limit: int,
};
const context = object({ summary: text, keepLast: int });
const operations: Record<V3Operation, Operation> = {
  create_agent: { summary: "Create an agent", body: object({ slug: text, name: text, ...config }, "slug"), result: ref("Agent") },
  list_agents: { summary: "List agents", result: object({ agents: list(ref("Agent")) }, "agents") },
  get_agent: { summary: "Read defaults", result: ref("Agent") },
  replace_agent: { summary: "Replace defaults", body: defaults, result: ref("Agent") },
  update_agent: { summary: "Edit name or defaults", body: defaults, result: ref("Agent") },
  delete_agent: { summary: "Delete the agent and keep its sessions", result: object({ deleted: flag }) },
  create_session: {
    summary: "Create a session", result: ref("Session"),
    body: object({ key: text, agent: { ...text, description: `Agent ID or slug. Omit to create an ${UNTITLED_AGENT}.` }, ...config }),
  },
  list_sessions: {
    summary: "Filter sessions", result: object({ sessions: list(ref("Session")), nextCursor: cursor }, "sessions"),
    query: { agent: { ...text, description: `Agent ID, slug or ${UNASSIGNED}` }, state, includeSystem: flag, cursor: text,
      limit: { ...int, minimum: 1, maximum: 200, default: 50 } },
  },
  get_session: { summary: "Get current settings and state", result: ref("Session") },
  delete_session: { summary: "Start deletion", query: { keepRepo: flag }, result: ref("Deletion") },
  get_session_deletion: { summary: "Check deletion progress", result: ref("Deletion") },
  update_session_model: { summary: "Change the model while idle", body: object({ model: text, expectedModel: text }, "model", "expectedModel") },
  update_session_spend_limit: {
    summary: "Change the spend limit while idle",
    body: object({ spendLimitUsd: usd, expectedSpendLimitUsd: usd }, "spendLimitUsd", "expectedSpendLimitUsd"),
  },
  ensure_session_repo: { summary: "Ensure a repository exists" },
  send_message: run, start_run: run,
  list_session_runs: { summary: "Read recent session runs", result: object({ runs: list(ref("Run")) }) },
  get_session_run: { ...detail, query: { ...detail.query, by: text } },
  list_session_calls: calls, get_session_run_artifacts: artifacts, cancel_session_run: cancel,
  replay_run: { summary: "Replay a recorded run", body: object({ turn: int, atSeq: int, overrides: object(), trials: int }) },
  abort_session: { summary: "Stop work in this session", body: object({ keepQueued: flag, supersedeInputs: flag }) },
  list_events: { summary: "Read a JSON event page", query: { runId: text, after: text } },
  get_history: { summary: "Read messages", query: { before: text, after: int, limit: int } },
  import_history: { summary: "Import messages", body: object({ messages: list(object()), append: flag }) },
  compact_session: { summary: "Summarize earlier messages", body: context },
  reset_context: { summary: "Reset the model context", body: context },
  fork_session: { summary: "Fork session history", body: object({ key: text, atSeq: int, atCommit: text, forkRepo: flag, instructions: text }) },
  list_inputs: { summary: "List pending inputs" },
  answer_input: { summary: "Respond to an input", body: object({ answer: {}, approved: flag, message: text, wait: flag, actor: text }) },
  create_schedule: { summary: "Schedule work", body: object({ prompt: text, intervalSeconds: int, cron: text, timeZone: text, enabled: flag }) },
  list_schedules: { summary: "List schedules" },
  delete_schedule: { summary: "Remove a schedule" },
  dream: { summary: "Consolidate memory" },
  run_stateless: {
    summary: "Run once without a session", result: ref("Run"),
    body: object({ input: text, instructions: text, model: text, tools: list(object()), outputSchema: object() }, "input"),
  },
  list_runs: {
    summary: "List indexed runs", query: { ...filters, cursor: text },
    result: object({ runs: list(ref("IndexedRun")), nextCursor: cursor }),
  },
  summarize_runs: { summary: "Group indexed runs", query: { ...filters, groupBy: text, days: int } },
  get_run: detail, list_calls: calls, get_run_artifacts: artifacts, cancel_run: cancel,
};

const content = (schema: Schema) => ({ content: { "application/json": { schema } } });
const paths: Record<string, Schema> = {};
const table = ["| HTTP | MCP tool | Action |", "| --- | --- | --- |"];
for (const operationId of Object.keys(v3Routes) as V3Operation[]) {
  const [method, template] = v3Routes[operationId];
  const { summary, body, query, result } = operations[operationId];
  const parameters: Schema[] = [];
  const path = template.replace(/:(\w+)/g, (_, name) => {
    const schema = name === "agent" ? agentRef : name === "session" ? sessionRef : text;
    parameters.push({ in: "path", name, required: true, schema });
    return "{" + name + "}";
  });
  for (const [name, schema] of Object.entries(query ?? {})) parameters.push({ in: "query", name, schema });
  if (operationId === "create_session") parameters.push({ in: "header", name: "Idempotency-Key", schema: text });
  (paths[path] ??= {})[method.toLowerCase()] = {
    operationId, summary, parameters,
    ...(body && { requestBody: { required: !!body.required || body === defaults, ...content(body) } }),
    responses: {
      "2XX": { description: "Success", ...content(result ?? object()) },
      default: { description: "Request failed", ...content(ref("Error")) },
    },
  };
  table.push(`| \`${method} ${path}\` | \`${operationId}\` | ${summary} |`);
}

export const docs = new URL("../../docs/v3/", import.meta.url);
const marker = "<!-- v3-docs.ts -->";
export function reference() {
  const intro = readFileSync(new URL("README.md", docs), "utf8").split(marker)[0].trimEnd();
  return [intro, "", marker, "", ...table, ""].join("\n");
}

// Keep generated diffs local to the changed paths and schemas.
const entries = (value: Schema, indent: string) =>
  Object.entries(value).map(([k, v]) => `${indent}${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n");
export const openapi = `{
  "openapi": "3.1.0",
  "info": {"title":"camelRun native API","version":"3.0.0"},
  "servers": [{"url":"https://run.camelai.com"}],
  "security": [{"bearer":[]}],
  "paths": {
${entries(paths, "    ")}
  },
  "components": {
    "securitySchemes": {"bearer":{"type":"http","scheme":"bearer"}},
    "schemas": {
${entries(schemas, "      ")}
    }
  }
}
`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(new URL("README.md", docs), reference());
  writeFileSync(new URL("openapi.json", docs), openapi);
}
