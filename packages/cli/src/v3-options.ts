import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { v3Routes, type V3Operation } from "@camelai/run/v3";

// Only describe CLI syntax here. The API validates the actual configs, filters and limits.
type Fields = Record<string, "text" | "number" | "integer" | "boolean" | "json" | "list" | "sequence" | "answer">;
const defaults: Fields = {
  model: "text", instructions: "text", thinkingLevel: "text", language: "text", builtins: "list",
  builtinTools: "list", skills: "list", tools: "json", mcpServers: "json", approvalRequired: "list",
  toolIdentity: "json", queue: "json", dreaming: "json", compactThresholdTokens: "integer",
  compactOnIdle: "json", history: "json", browser: "json", search: "json", webProviders: "json",
  webTools: "json", workspace: "json", sandbox: "json", network: "json", memoryStores: "json",
  historyStores: "json", delegateRoster: "json", delegate: "json", workflowRoster: "json",
  verify: "json", credentials: "json", githubRepos: "json", runLimits: "json", spendLimitUsd: "number",
  idleTtlSeconds: "integer", repoId: "text", branch: "text", keyScope: "text",
};
const run: Fields = {
  prompt: "text", wait: "boolean", idempotencyKey: "text", actor: "text", spendLimitUsd: "number",
  outputSchema: "json", files: "json", maxSteps: "integer",
};
const page: Fields = { limit: "integer", cursor: "text" };
const range: Fields = { since: "text", until: "text", limit: "integer" };
const goal: Fields = { goal: "text", goalHit: "boolean" };
const admission: Fields = { ...range, session: "text", actor: "text", origin: "text", kind: "text" };
const filters: Fields = {
  session: "text", agent: "text", agentId: "text", agentSlug: "text", status: "text", model: "text",
  actor: "text", userId: "text", personId: "text", personFirstSeenSince: "text", personFirstSeenUntil: "text",
  tool: "text", errorCode: "text", errorLayer: "text", errorCategory: "text", configHash: "text", ...range, ...goal,
};
const calls: Fields = { responseOffset: "integer" };
const detail: Fields = { ...calls, include: "text" };
const artifacts: Fields = { kind: "text", branch: "text", base: "text", mountPath: "text", offset: "integer", limit: "integer" };
const context: Fields = { summary: "text", keepLast: "integer" };
const fields: Partial<Record<V3Operation, Fields>> = {
  get_billing: { ...page, detail: "boolean" },
  get_usage: { days: "integer", by: "text", session: "text", limit: "integer" },
  list_people: {
    ...page, ...range, ...goal, seen: "text", firstSeenSince: "text", firstSeenUntil: "text",
    lastSeenSince: "text", lastSeenUntil: "text",
  },
  list_goals: { session: "text", enabled: "boolean" },
  list_customer_events: { ...range, ...page, name: "text", actor: "text", personId: "text", session: "text", runId: "text" },
  list_admission_events: { ...admission, cursor: "text", errorCode: "text" },
  summarize_admission: { ...admission, days: "integer", groupBy: "text" },
  query_sql: { sql: "text", limit: "integer", schemaVersion: "text" },
  create_webhook: { url: "text", events: "list", schemaVersion: "text" },
  update_webhook: { url: "text", events: "list", enabled: "boolean" },
  create_agent: { slug: "text", name: "text", ...defaults },
  update_agent: { name: "text", ...defaults },
  replace_agent: { name: "text", ...defaults },
  create_session: { key: "text", agent: "text", idempotencyKey: "text", prompt: "text", ...defaults },
  list_sessions: {
    ...page, agent: "text", state: "text", includeSystem: "boolean", order: "text", prefix: "text",
    channel: "text", personId: "text", person: "text", email: "text",
  },
  delete_session: { keepRepo: "boolean" },
  update_session_model: { model: "text", expectedModel: "text", keyScope: "text" },
  update_session_spend_limit: { spendLimitUsd: "number", expectedSpendLimitUsd: "number" },
  send_message: run, start_run: run,
  get_session_run: { ...detail, by: "text" }, get_run: detail,
  list_calls: calls, list_session_calls: calls,
  get_run_artifacts: artifacts, get_session_run_artifacts: artifacts,
  replay_run: { turn: "integer", atSeq: "integer", overrides: "json", trials: "integer", budget: "json" },
  abort_session: { keepQueued: "boolean", supersedeInputs: "boolean" },
  list_events: { runId: "text", after: "sequence" },
  get_history: { after: "integer", before: "sequence", limit: "integer" },
  import_history: { messages: "json", append: "boolean", compaction: "json" },
  compact_session: context, reset_context: context,
  fork_session: { key: "text", atSeq: "integer", atCommit: "text", forkRepo: "boolean", instructions: "text" },
  answer_input: { approved: "boolean", answer: "answer", wait: "boolean", message: "text", actor: "text" },
  create_schedule: {
    prompt: "text", workflow: "json", intervalSeconds: "integer", cron: "text", runAt: "answer",
    timeZone: "text", enabled: "boolean",
  },
  run_stateless: { input: "text", instructions: "text", model: "text", images: "json", tools: "json", outputSchema: "json" },
  list_issues: {
    ...page, ...range, agent: "text", session: "text", personId: "text", actor: "text", state: "text",
    layer: "text", category: "text", tool: "text", model: "text", recovered: "text", offset: "integer",
  },
  update_issue: { state: "text" },
  list_runs: { ...filters, cursor: "text" },
  summarize_runs: { ...filters, groupBy: "text", days: "integer" },
};

export const positional: Partial<Record<V3Operation, string>> = {
  send_message: "prompt", start_run: "prompt", run_stateless: "input", query_sql: "sql",
};

function flagName(field: string) {
  // --url always selects the API origin, including when configuring a webhook.
  return field === "url" ? "webhook-url" : field.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
}

function cursorField(op: V3Operation, query: Record<string, string> = {}) {
  if (op === "get_history") return query.before === undefined ? "after" : "before";
  if (op === "list_events") return "after";
  if (op === "list_issues" && query.offset !== undefined) return "offset";
  const spec = fields[op] ?? {};
  return ["cursor", "responseOffset", "offset"].find(key => key in spec);
}

function optionsFor(op: V3Operation) {
  const options: Fields = {};
  for (const [key, kind] of Object.entries(fields[op] ?? {})) options[flagName(key)] = kind;
  if (cursorField(op)) Object.assign(options, { all: "boolean", cursor: "text" });
  if (op === "send_message" || op === "start_run") options.stream = "boolean";
  if (op === "get_run" || op === "get_session_run" || op === "list_events") options.follow = "boolean";
  return options;
}

export function optionHelp(op: V3Operation) {
  const lines: string[] = [];
  for (const [name, kind] of Object.entries(optionsFor(op))) {
    const label = kind === "boolean" ? "" : kind === "list" ? " a,b" : kind === "sequence" ? " n|latest"
      : kind === "answer" ? " text|JSON" : kind === "json" ? " JSON" : kind === "text" ? " value" : " n";
    const flag = "--" + name + label;
    if (!lines.length || lines.at(-1)!.length + flag.length > 76) lines.push(flag);
    else lines[lines.length - 1] += "  " + flag;
  }
  if (cursorField(op)) lines.push("Use --cursor to resume, --all to follow nextCursor (JSON array of pages).");
  if (op === "start_run" || op === "send_message") lines.push("Use --stream to submit once and follow the run to completion or input.");
  if (op === "list_events") lines.push("-f, --follow polls for new events. With --run-id it stops when the run ends.");
  if (op === "get_run" || op === "get_session_run") lines.push("-f, --follow replays events and follows the run to completion or input.");
  if (op === "get_session_run") lines.push("Use --by idempotency-key to look up a run by its retry key.");
  if (op === "create_webhook" || op === "update_webhook") lines.push("Confirm --webhook-url or --events with --yes. --url selects the API server.");
  if (op === "replace_agent") lines.push("Replacing defaults clears omitted settings. Use agents update for a partial change.");
  return lines;
}

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const common = {
  help: { ...boolean, short: "h" }, yes: { ...boolean, short: "y" }, json: boolean,
  "api-key": string, url: string, data: string, config: string, query: { ...string, multiple: true },
} as const;

// Options can precede the resource. Check applicability after parseArgs identifies the command.
const named: Record<string, typeof string | { type: "boolean"; short?: string }> = {};
for (const op of Object.keys(v3Routes) as V3Operation[]) {
  for (const [name, kind] of Object.entries(optionsFor(op))) {
    named[name] = kind === "boolean" ? boolean : string;
    if (kind === "boolean" && !["all", "stream", "follow"].includes(name)) named["no-" + name] = boolean;
  }
}
named.follow = { ...boolean, short: "f" };

export function parseV3(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { ...named, ...common } });
  return { flags: values as typeof values & Record<string, string | boolean | string[] | undefined>, positionals };
}

type Flags = ReturnType<typeof parseV3>["flags"];

function parseValue(name: string, kind: Fields[string], text: string): unknown {
  if (text === "null" && ["key-scope", "language", "repo-id"].includes(name)) return null;
  if (kind === "text") return text;
  if (kind === "list" && !text.startsWith("[") && text !== "null") return text.split(",").map(v => v.trim());
  if (kind === "json" || kind === "list" || kind === "answer") {
    try { return JSON.parse(text); } catch {
      if (kind === "answer") return text;
      throw new Error(`Invalid JSON for --${name}`);
    }
  }
  if (kind === "sequence" && text === "latest") return text;
  const value = Number(text);
  if (!text.trim() || !Number.isFinite(value) || value < 0 ||
      (kind !== "number" && !Number.isSafeInteger(value)) || (name === "limit" && value === 0)) {
    throw new Error(`Invalid --${name}: expected ${name === "limit" ? "a positive integer" : kind === "number" ? "a non-negative number" : "a non-negative integer"}`);
  }
  return value;
}

export function requestOptions(op: V3Operation, flags: Flags, words: string[]) {
  const [method] = v3Routes[op];
  const write = method !== "GET" && method !== "DELETE";
  const allowed = optionsFor(op);
  for (const name of Object.keys(flags)) {
    if (!Object.hasOwn(common, name) && !Object.hasOwn(allowed, name.replace(/^no-/, ""))) {
      throw new Error(`This command does not support --${name}`);
    }
  }
  if (flags.all && flags.follow) throw new Error("Choose either --all or --follow");
  if (flags.data !== undefined && flags.config !== undefined) throw new Error("Choose either --data or --config");
  if (!write && (flags.data !== undefined || flags.config !== undefined)) throw new Error("This command takes query parameters only");
  const query: Record<string, string> = Object.fromEntries((flags.query ?? []).map(field => {
    const i = field.indexOf("=");
    if (i < 1) throw new Error("Expected --query name=value");
    return [field.slice(0, i), field.slice(i + 1)];
  }));
  const data = flags.config === undefined ? flags.data : readFileSync(flags.config, "utf8");
  const body = (data === undefined ? {} : parseValue(flags.config ? "config" : "data", "json", data)) as Record<string, unknown>;
  if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("Expected a JSON object");

  for (const [field, kind] of Object.entries(fields[op] ?? {})) {
    const name = flagName(field);
    const raw = flags[name];
    const negative = flags["no-" + name];
    if (raw === undefined && !negative) continue;
    if (negative && raw) throw new Error(`Choose either --${name} or --no-${name}`);
    const value = kind === "boolean" ? !negative : parseValue(name, kind, String(raw));
    if (!write) query[field] = String(value);
    else body[field] = value;
  }
  // A named retry key goes in the header and overrides the file. Otherwise
  // preserve raw bodies exactly, since retries compare their canonical hash.
  let idempotencyKey: string | undefined;
  if (op === "create_session" && typeof flags["idempotency-key"] === "string") {
    idempotencyKey = flags["idempotency-key"];
    delete body.idempotencyKey;
  }
  const field = positional[op];
  if (field && words.length) {
    if (field in body) throw new Error(`Provide ${field} only once`);
    body[field] = words.join(" ");
  }
  if (field && body[field] === undefined) throw new Error(`Provide ${field} as text or with --${field}`);
  // The legacy --data/--config forms are explicit REST bodies. Named destination
  // and subscription flags use the same confirmation as hosted MCP.
  if ((op === "create_webhook" || op === "update_webhook") && !flags.yes &&
      (flags["webhook-url"] !== undefined || flags.events !== undefined)) {
    throw new Error("Confirm the webhook destination or event subscription with --yes");
  }
  if (op === "create_webhook" && !body.url) throw new Error("Provide --webhook-url. --url selects the API server.");
  if (flags.stream) {
    if (body.wait === true) throw new Error("Choose either --stream or --wait");
    body.wait = false;
  }
  const cursor = cursorField(op, query);
  if (cursor && flags.cursor !== undefined && cursor !== "cursor") {
    if (query[cursor] !== undefined) throw new Error(`Choose either --cursor or --${flagName(cursor)}`);
    query[cursor] = String(flags.cursor);
  }
  if (op === "get_history" && query.before !== undefined && query.after !== undefined) throw new Error("Choose either --before or --after");
  // The final poll is session-scoped, where receipts are opt-in. Keep the flat run's default.
  if (op === "get_run" && flags.follow) query.include ??= "responses";
  if ((op === "get_run" || op === "get_session_run") && (query.responseOffset !== undefined || flags.all)) {
    query.include ??= "responses";
    if (query.include !== "responses") throw new Error("Receipt pagination requires --include responses");
  }
  return { query, body: write ? body : undefined, idempotencyKey, cursor };
}
