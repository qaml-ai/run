import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CamelRunError, CamelRunV3, v3Routes, type V3Operation } from "@camelai/run/v3";
import type { Io } from "./cli.ts";
import { resolve } from "./config.ts";

// CLI spellings only. The SDK manifest supplies verbs, paths and positional arguments.
const commands = {
  get_me: "me get",
  get_limits: "limits get",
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
  create_agent: "agents create",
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
  update_session_model: "sessions model",
  update_session_spend_limit: "sessions spend-limit",
  ensure_session_repo: "sessions repo",
  send_message: "sessions message",
  start_run: "sessions run",
  list_session_runs: "sessions runs",
  get_session_run: "sessions get-run",
  list_session_calls: "sessions calls",
  get_session_run_artifacts: "sessions artifacts",
  cancel_session_run: "sessions cancel-run",
  replay_run: "sessions replay",
  abort_session: "sessions abort",
  list_events: "sessions events",
  get_history: "sessions history",
  import_history: "sessions import-history",
  compact_session: "sessions compact",
  reset_context: "sessions reset-context",
  fork_session: "sessions fork",
  list_inputs: "sessions inputs",
  answer_input: "sessions answer",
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

function usage(op: V3Operation) {
  const method = v3Routes[op][0];
  const options = method === "DELETE" ? "--yes" : method === "GET" ? "" : "[--data JSON]";
  return [commands[op], ...parameters(op).map(name => `<${name}>`), options].join(" ").trim();
}

export async function v3Command(argv: string[], io: Io): Promise<number> {
  const { values, positionals: [resource, action, ...ids] } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" }, yes: { type: "boolean", short: "y" },
      json: { type: "boolean" }, "api-key": { type: "string" }, url: { type: "string" },
      data: { type: "string" }, config: { type: "string" }, "idempotency-key": { type: "string" },
      query: { type: "string", multiple: true },
    },
  });
  if (!resource || resource === "help" || values.help) {
    io.out(`camelrun v3 <resource> <action> [arguments] [options]

  ${operations.map(usage).join("\n  ")}

Use an agent ID or slug and a session ID or key. Output is JSON.
  --data JSON or --config file.json    Request body (omit agent for inline session creation)
  --query name=value                   Query parameter, repeatable
  --idempotency-key key                Retry a session creation or run
  --api-key key, --url url             Override the existing login

Example: camelrun v3 sessions message ticket-41 --data '{"prompt":"Hello","wait":true}'`);
    return 0;
  }
  const op = operations.find(op => commands[op] === `${resource} ${action}`);
  if (!op) throw new Error("Unknown v3 command. Run camelrun v3 --help for usage.");
  const names = parameters(op);
  const [method] = v3Routes[op];
  if (ids.length !== names.length || (method === "DELETE" && !values.yes)) {
    throw new Error(`Usage: camelrun v3 ${usage(op)}`);
  }
  const params = Object.fromEntries(names.map((name, index) => [name, ids[index]]));
  const query = Object.fromEntries((values.query ?? []).map(field => {
    const i = field.indexOf("=");
    if (i < 1) throw new Error("Expected --query name=value");
    return [field.slice(0, i), field.slice(i + 1)];
  }));

  if (values.data !== undefined && values.config !== undefined) throw new Error("Choose either --data or --config");
  const data = values.config !== undefined ? readFileSync(values.config, "utf8") : values.data;
  let body: Record<string, unknown> | undefined;
  if (method === "GET" || method === "DELETE") {
    if (data !== undefined) throw new Error("This command takes --query parameters only");
  } else {
    try { body = JSON.parse(data ?? "{}"); } catch { throw new Error("Invalid JSON request body"); }
    if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("Expected a JSON object");
  }
  const key = values["idempotency-key"];
  if (key !== undefined && op !== "create_session") {
    if (op !== "send_message" && op !== "start_run") throw new Error("This command does not support --idempotency-key");
    body!.idempotencyKey = key;
  }
  const credentials = resolve({ apiKey: values["api-key"], url: values.url }, io.env);
  try {
    const client = new CamelRunV3({ apiKey: credentials.apiKey, baseUrl: credentials.url });
    const { sessionToken: _, ...result } = await client.request(op, {
      params, query, body, idempotencyKey: op === "create_session" ? key : undefined,
    });
    if (op === "create_webhook") delete result.secret;
    io.out(JSON.stringify(result, null, 2));
  } catch (error) {
    // A proxy or transport may echo the bearer in an error message or code.
    const redact = (value: string) => String(value).replaceAll(credentials.apiKey, "[redacted]");
    if (error instanceof CamelRunError) {
      throw new CamelRunError(redact(error.message), { code: redact(error.code), status: error.status });
    }
    throw new Error(error instanceof Error ? redact(error.message) : "Request failed");
  }
  return 0;
}
