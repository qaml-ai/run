import { CamelRunError, CamelRunV3, v3Routes, type SlotHistory, type V3Operation } from "@camelai/run/v3";
import { contentText, table, type Io } from "./cli.ts";
import { optionHelp, pageCursor, parseV3, positional, requestOptions } from "./v3-options.ts";
import { eventLine, plain, requesterLabel, streamV3 } from "./v3-stream.ts";
import { resolve } from "./config.ts";

// CLI spellings only. The SDK manifest supplies verbs, paths and positional arguments.
export const commands = {
  get_me: "me get",
  get_limits: "limits get",
  get_slot_history: "slots history",
  get_billing: "billing get",
  get_usage: "usage get",
  list_experiments: "experiments list",
  get_experiment: "experiments get",
  get_experiment_results: "experiments results",
  list_people: "people list",
  get_person: "people get",
  list_goals: "goals list",
  get_goal: "goals get",
  list_customer_events: "events list",
  list_admission_events: "admission-events list",
  summarize_admission: "admission-events summary",
  query_sql: "analytics sql",
  list_webhooks: "webhooks list",
  create_webhook: "webhooks create",
  update_webhook: "webhooks update",
  test_webhook: "webhooks test",
  delete_webhook: "webhooks delete",
  get_credential: "credentials get",
  put_credential: "credentials put",
  delete_credential: "credentials delete",
  create_agent: "agents create",
  list_models: "models list",
  get_model: "models get",
  list_agents: "agents list",
  get_agent: "agents get",
  replace_agent: "agents replace",
  update_agent: "agents update",
  delete_agent: "agents delete",
  create_session: "sessions create",
  list_sessions: "sessions list",
  get_session: "sessions get",
  delete_session: "sessions delete",
  get_session_deletion: "sessions deletion",
  reset_session_models: "sessions reset-models",
  update_session_config: "sessions config",
  update_session_model: "sessions model",
  update_session_spend_limit: "sessions spend-limit",
  ensure_session_repo: "sessions repo",
  upload_files: "sessions upload",
  send_message: "sessions message",
  start_run: "sessions run",
  list_session_runs: "sessions runs",
  get_session_run: "sessions get-run",
  list_session_calls: "sessions calls",
  get_session_run_artifacts: "sessions artifacts",
  cancel_session_run: "sessions cancel-run",
  replay_run: "sessions replay",
  get_replay: "replays get",
  cancel_replay: "replays cancel",
  abort_session: "sessions abort",
  list_events: "sessions events",
  get_history: "sessions history",
  import_history: "sessions import-history",
  compact_session: "sessions compact",
  reset_context: "sessions reset-context",
  fork_session: "sessions fork",
  list_inputs: "sessions inputs",
  answer_input: "sessions answer",
  start_workflow: "workflows start",
  list_workflows: "workflows list",
  get_workflow: "workflows get",
  resume_workflow: "workflows resume",
  cancel_workflow: "workflows cancel",
  start_workflow_entry: "workflows start-entry",
  get_workflow_entry: "workflows get-entry",
  cancel_workflow_entry: "workflows cancel-entry",
  validate_workflow: "workflows validate",
  create_schedule: "sessions schedule",
  list_schedules: "sessions schedules",
  delete_schedule: "sessions delete-schedule",
  dream: "sessions dream",
  run_stateless: "runs stateless",
  list_issues: "issues list",
  get_issue: "issues get",
  update_issue: "issues update",
  list_runs: "runs list",
  summarize_runs: "runs summary",
  get_run: "runs get",
  list_calls: "runs calls",
  get_run_artifacts: "runs artifacts",
  cancel_run: "runs cancel",
} satisfies Record<V3Operation, string>;

const operations = Object.keys(commands) as V3Operation[];
function parameters(op: V3Operation) {
  return Array.from(v3Routes[op][1].matchAll(/:(\w+)/g), match => match[1]);
}

const requiresYes = (op: V3Operation) => v3Routes[op][0] === "DELETE" || op === "put_credential";

function usage(op: V3Operation) {
  const args = parameters(op).map(name => `<${name}>`);
  if (op === "upload_files") args.push("<file>...");
  else if (positional[op]) args.push(`[${positional[op]}…]`);
  if (requiresYes(op)) args.push("--yes");
  return [commands[op], ...args].join(" ");
}

const examples: Partial<Record<V3Operation, string>> = {
  get_slot_history: "--since 24h --bucket-ms 300000 --group-by agent",
  create_agent: '--slug help --instructions "Be brief" --builtins web_search',
  update_agent: '--name "Support"', replace_agent: '--config defaults.json',
  create_session: "--agent help --key ticket-41 --idempotency-key ticket-41",
  list_models: "--include unavailable --provider azure --all",
  list_sessions: "--agent help --state queued --model-differs --limit 20 --all",
  reset_session_models: "--model-differs --agent help --dry-run",
  update_session_config: "--instructions \"Answer briefly\" --tools '[]'",
  update_session_model: "--model azure/gpt-6-luna --expected-model camelrun/default",
  update_session_spend_limit: "--spend-limit-usd 5 --expected-spend-limit-usd 2",
  upload_files: "report.csv chart.png",
  send_message: '"Continue" --wait', start_run: '"Hello" --stream', run_stateless: '"Translate hello into Greek"',
  list_events: "--after latest --follow", get_history: "--before latest --limit 20",
  import_history: "--config history.json", answer_input: '--answer "Yes"',
  fork_session: "--key ticket-copy", create_schedule: '--prompt "Check for updates" --interval-seconds 3600',
  replay_run: `--turn 1 --budget '{"maxSpendUsd":1}'`, get_replay: "--results-limit 5 --all",
  get_run: "--follow", get_session_run: "--include responses --all",
  list_runs: "--status failed --limit 10", summarize_runs: "--group-by session --days 7",
  list_people: "--seen first --limit 10 --all", list_goals: "--enabled",
  list_customer_events: "--session ticket-41", list_admission_events: "--kind session_busy",
  summarize_admission: "--group-by day --days 7", get_usage: "--by session --days 7", get_billing: "--no-detail",
  query_sql: '"SELECT session_id, run_id FROM runs LIMIT 5"',
  create_webhook: "--webhook-url https://example.org/events --events run.completed --yes",
  put_credential: "--aws-role-arn arn:aws:iam::123456789012:role/Monitor --env-name AWS_ACCESS_KEY_ID --allowed-hosts cloudtrail.us-east-1.amazonaws.com --yes",
  update_webhook: "--no-enabled", list_issues: "--state open", update_issue: "--state resolved",
};

function help(op?: V3Operation, resource?: string) {
  const lines: string[] = [];
  if (op) {
    const [method, path] = v3Routes[op];
    lines.push(`camelrun v3 ${usage(op)} [options]`, `${method} ${path}`, "", ...optionHelp(op));
    const sample: Record<string, string> = { agent: "help", session: "ticket-41", runId: "run_123", personId: "one@example.org" };
    const args = parameters(op).map(key => op === "get_model" ? "azure/gpt-6-luna" : sample[key] ?? key + "_123");
    const example = [commands[op], ...args, examples[op] ?? (method === "DELETE" ? "--yes" : "")].join(" ").trim();
    lines.push("", `Example\n  camelrun v3 ${example}`);
  } else {
    const list = operations.filter(key => !resource || commands[key].startsWith(resource + " "));
    if (!list.length) throw new Error("Unknown v3 resource. Run camelrun v3 --help.");
    lines.push("camelrun v3 <resource> <action> [arguments] [options]", "", ...list.map(key => "  " + usage(key)),
      "", "Use an agent ID or slug and a session ID or key. Add --help to any command for its flags.",
      "", "Examples", "  camelrun v3 sessions run ticket-41 \"Hello\" --stream", "  camelrun v3 people list --limit 20 --all --json");
  }
  lines.push("", "  --json                     JSON (automatic in pipes). Streams emit one JSON record per line.",
    "  --api-key key, --url url   Override CAMELRUN_API_KEY, CAMELRUN_API_URL or the saved login.");
  if (!op || v3Routes[op][0] === "GET" || v3Routes[op][0] === "DELETE") {
    lines.push("  --query name=value         Additional REST query parameter, repeatable.");
  }
  if (!op || !["GET", "DELETE"].includes(v3Routes[op][0])) {
    lines.push("  --data JSON, --config file Request body. Named flags override fields.");
  }
  lines.push("  Use --no-<flag> for false (e.g. --no-wait). Deletes require --yes.");
  return lines.join("\n");
}

const columns: Record<string, string[]> = {
  files: ["path", "commit", "contentType"],
  models: ["id", "provider", "aliases", "reasoning", "contextWindow", "available", "unavailableReason", "retiredOn", "replacement"],
  people: ["id", "aliases", "runsCount", "failedRunsCount", "goalHitsCount"],
  goals: ["slug", "name", "session", "enabled"],
  agents: ["slug", "name", "id", "handoffTools"],
  sessions: ["key", "id", "sessionKey", "sessionId", "agent", "state", "handedOff", "handoffTools", "effectiveModel", "costUsd"],
  experiments: ["id", "sessionKey", "lifecycle", "state"],
  runs: ["id", "sessionKey", "agent", "status", "handedOff", "handoff", "title", "costUsd", "inputs"],
  calls: ["id", "kind", "name", "model", "status", "costUsd"],
  issues: ["id", "state", "layer", "category", "tool", "key"],
  webhooks: ["id", "url", "events", "enabled", "schemaVersion"],
};

type Result = Record<string, unknown>;

function tableColumns(op: V3Operation, key: string, rows: Result[]) {
  if (key === "rows") return [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (op === "get_usage" && key === "sessions") {
    return ["sessionKey", "sessionId", "deleted", "cost", "responses", "input", "output", "vmMs", "activeMs", "models"];
  }
  return columns[key];
}

function slotTable({ buckets, coverage, scope, nextCursor }: SlotHistory) {
  const rows = buckets.map(b => ({
    start: new Date(b.start).toISOString(),
    agent: b.agentId ?? (scope.groupBy === "agent" ? "unassigned" : "tenant"),
    peakAt: new Date(b.peakAt).toISOString(),
    running: String(b.running), queued: String(b.queued),
    concurrency: String(b.queuedByCause.concurrency), rate_limit: String(b.queuedByCause.rate_limit),
    limit: String(b.limit ?? "unlimited"), atLimitMs: String(b.atLimitMs),
  }));
  const output = rows.length ? table(rows, Object.keys(rows[0])) : "No slot history for this range.";
  return [
    coverage.truncated && "Partial coverage. Use --json for details.",
    output,
    nextCursor && `For the next page, repeat with --cursor ${JSON.stringify(nextCursor)}`,
  ].filter(Boolean).join("\n");
}

function human(op: V3Operation, result: Result) {
  if (op === "get_slot_history" && Array.isArray(result.buckets)) return plain(slotTable(result as Result & SlotHistory));
  const lines: string[] = [];
  const cell = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);
  for (const [key, value] of Object.entries(result)) {
    if (op === "list_inputs" && (key === "runs" || key === "workflowWaits") && Array.isArray(value)) {
      for (const row of value) {
        const inputs = key === "runs" ? row?.inputs : [row];
        if (!Array.isArray(inputs)) continue;
        for (const input of inputs) {
          if (key === "runs" && input?.status && input.status !== "pending") continue;
          const label = requesterLabel(input?.prompt);
          if (label) lines.push(`${input.id ?? input.waitId ?? "Approval"}${label}`);
        }
      }
    }
    if (key === "messages" && Array.isArray(value)) {
      if (!value.length) lines.push("No messages");
      for (const row of value) lines.push(`#${row.seq ?? "?"} ${row.role}  ${contentText(row.content) || cell(row.content)}`);
    } else if (key === "events" && Array.isArray(value) && value.length && value.every(row => row?.seq != null && row.type)) {
      lines.push(...value.map(eventLine));
    } else if (Array.isArray(value) && value.length && value.every(row => row && typeof row === "object")) {
      const rows = key === "agents" ? value.map(row => ({ ...row, handoffTools: row.config?.handoffTools })) : value;
      const names = tableColumns(op, key, rows);
      const visible = names?.filter(name => rows.some(row => row[name] !== undefined));
      if (visible?.length) {
        lines.push(table(rows.map(row => Object.fromEntries(visible.map(name => [name, cell(row[name] ?? "")]))), visible));
      } else {
        lines.push(key, ...value.map(row => "  " + cell(row)));
      }
    } else {
      lines.push(`${key}  ${cell(value)}`);
    }
  }
  // Preserve a structured fallback for unrecognised replies.
  if (!["scope", "coverage", "state", "status", "slug", "deleted", "schemaVersion", "sessionId"].some(key => key in result)
      && !Object.values(result).some(Array.isArray)) return JSON.stringify(result, null, 2);
  return plain(lines.join("\n"));
}

export async function v3Command(argv: string[], io: Io): Promise<number> {
  const { flags, positionals: [resource, action, ...args] } = parseV3(argv);
  const op = operations.find(op => commands[op] === `${resource} ${action}`);
  if (!resource || resource === "help" || !action || (flags.help && op)) {
    io.out(help(op, resource === "help" ? undefined : resource));
    return 0;
  }
  if (!op) throw new Error("Unknown v3 command. Run camelrun v3 --help for usage.");
  const names = parameters(op);
  if (args.length < names.length || (!positional[op] && args.length > names.length) || (requiresYes(op) && !flags.yes)) {
    throw new Error(`Usage: camelrun v3 ${usage(op)}`);
  }
  const params = Object.fromEntries(names.map((name, index) => [name, args[index]]));
  const { query, body, idempotencyKey, traceparent, cursor } = requestOptions(op, flags, args.slice(names.length));
  if (op === "put_credential" && (!body?.awsRoleArn || "value" in body || "inject" in body)) {
    throw new Error("Provide --aws-role-arn. AWS role credentials do not accept value or inject.");
  }
  const credentials = resolve({ apiKey: flags["api-key"], url: flags.url }, io.env);
  const json = !!flags.json || !io.tty;
  let arrayOpen = false;

  try {
    const client = new CamelRunV3({ apiKey: credentials.apiKey, baseUrl: credentials.url });
    if (op === "list_events" && flags.follow) return await streamV3(client, params.session, { json, query }, io);

    // Keep page envelopes intact. Empty filtered pages can still have a continuation.
    const seen = new Set<string>();
    const page = body ?? query;
    if (cursor && page[cursor] !== undefined) seen.add(String(page[cursor]));
    for (;;) {
      const { sessionToken: _, ...result } = await client.request(op, { params, query, body, idempotencyKey, traceparent });
      if (op === "create_webhook") delete result.secret;
      if (flags.stream || flags.follow) {
        const session = params.session ?? result.sessionId;
        if (result.indexedOnly) throw new Error("Only indexed run data is available. Omit --follow to read it.");
        if (typeof session !== "string") throw new Error("Missing session ID in run response");
        return await streamV3(client, session, { json, query, run: result }, io);
      }
      const prefix = flags.all && json ? (arrayOpen ? "," : "[") : "";
      io.out(prefix + (json ? JSON.stringify(result, null, 2) : human(op, result)));
      if (flags.all && json) arrayOpen = true;
      if (!flags.all || !cursor || result.nextCursor == null) break;
      const next = pageCursor(op, cursor, String(result.nextCursor), "nextCursor");
      if (!next || seen.has(next)) throw new Error("Invalid or repeated nextCursor returned by camelRun");
      seen.add(next);
      page[cursor] = next;
    }
    return 0;
  } catch (error) {
    // A proxy or transport may echo the bearer in an error message or code.
    const redact = (value: string) => String(value).replaceAll(credentials.apiKey, "[redacted]");
    if (error instanceof CamelRunError) {
      throw new CamelRunError(redact(error.message), { code: redact(error.code), status: error.status });
    }
    if (error instanceof TypeError) throw new Error(`Network request failed (${redact(error.message)}). Check CAMELRUN_API_URL or --url.`);
    throw new Error(error instanceof Error ? redact(error.message) : "Request failed");
  } finally {
    // Even when a later request fails, already printed pages remain valid JSON.
    if (arrayOpen) io.out("]");
  }
}
