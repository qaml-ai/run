import { basename, extname } from "node:path";
import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { v3Routes, type V3Operation } from "@camelai/run/v3";
import { fields, type Fields } from "./v3-fields.ts";

export const positional: Partial<Record<V3Operation, string>> = {
  upload_files: "files",
  send_message: "prompt", start_run: "prompt", run_stateless: "input", query_sql: "sql",
};

const mediaTypes: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".txt": "text/plain", ".csv": "text/csv", ".md": "text/markdown", ".json": "application/json", ".pdf": "application/pdf",
};

function localFiles(paths: string[]) {
  let bytes = Buffer.byteLength('{"files":[]}');
  if (paths.length > 20) throw new Error("Upload at most 20 files at a time");
  return paths.map(path => {
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
    const name = basename(path);
    const contentType = mediaTypes[extname(path).toLowerCase()];
    bytes += Buffer.byteLength(JSON.stringify({ name, base64: "", contentType })) + 4 * Math.ceil(stat.size / 3);
    if (bytes > 32 * 1024 * 1024) throw new Error("Upload exceeds 32 MiB of JSON including base64");
    bytes++; // Comma before the next file.
    return { name, base64: readFileSync(path, "base64"), contentType };
  });
}

export function flagName(field: string) {
  // --url always selects the API origin, including when configuring a webhook.
  return field === "url" ? "webhook-url" : field.replace(/[A-Z]/g, c => "-" + c.toLowerCase());
}

function cursorField(op: V3Operation, query: Record<string, string> = {}) {
  if (op === "get_history") return query.before === undefined ? "after" : "before";
  if (op === "list_events") return "after";
  if (op === "list_issues" && query.offset !== undefined) return "offset";
  const spec = fields[op] ?? {};
  return ["cursor", "resultsCursor", "responseOffset", "offset"].find(key => key in spec);
}

export function pageCursor(op: V3Operation, field: string, text: string, source: "--cursor" | "nextCursor") {
  // Issues accepts a cursor on the wire, but uses it as a numeric offset.
  if (field === "resultsCursor" || (field === "cursor" && op !== "list_issues")) return text;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || (field === "before" && Number(text) === 0)) {
    throw new Error(`Invalid ${source}: expected ${field === "before" ? "a positive" : "a non-negative"} integer for ${field}`);
  }
  return text;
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
  const options = optionsFor(op);
  for (const [name, kind] of Object.entries(options)) {
    const label = kind === "boolean" ? "" : kind === "list" ? " a,b" : kind === "sequence" ? " n|latest"
      : kind === "answer" ? " text|JSON" : kind === "json" ? " JSON" : kind === "text" ? " value" : " n";
    const flag = "--" + name + label;
    if (!lines.length || lines.at(-1)!.length + flag.length > 76) lines.push(flag);
    else lines[lines.length - 1] += "  " + flag;
  }
  if (fields[op]?.approvalRequired) lines.push('In --tools JSON, set "approvalSummary":"Refund ${{amount}}" to describe an approval using tool arguments.');
  if (fields[op]?.handoffTools) lines.push("Use --handoff-tools transfer,escalate to tag tools, or --handoff-tools '[]' to clear the list.");
  if (fields[op]?.sandbox) lines.push(
    'Use --sandbox \'{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}\'',
    'or --sandbox \'{"instanceType":"standard-4"}\'. This replaces the sandbox.',
    "Larger sizes cost more per command second.",
  );
  if (op === "update_session_config") lines.push("Use --sandbox null to clear the environment and restore the default size.");
  if (fields[op]?.handedOff) lines.push("Filter by acknowledged handoff with --handed-off or --no-handed-off. Omit for both.");
  if (cursorField(op)) lines.push("Use --cursor to resume, --all to follow nextCursor (JSON array of pages).");
  if (op === "get_slot_history") lines.push(
    "Defaults to the last 24 hours in hourly buckets. Use inclusive ISO times,",
    "epoch milliseconds or a duration like --since 24h.",
    "Use --group-by tenant or agent. --agent accepts an ID, slug or unassigned.",
    "--agent implies --group-by agent and cannot be used with --group-by tenant.",
  );
  if (op === "upload_files") lines.push("Upload up to 20 local files (32 MiB JSON including base64 and repository metadata). Save --json output for sessions run --config.");
  if (op === "start_run" || op === "send_message") lines.push("Use --stream to submit once and follow the run to completion or input.");
  if (op === "answer_input") lines.push("Use --traceparent for a new run started by a background tool result. Resumed runs keep their trace.");
  else if (options.traceparent) lines.push("Use --traceparent to continue a W3C trace on run creation.");
  if (op === "list_events") lines.push("-f, --follow polls for new events. With --run-id it stops when the run ends.");
  if (op === "get_run" || op === "get_session_run") lines.push("-f, --follow replays events and follows the run to completion or input.");
  if (op === "get_session_run") lines.push("Use --by idempotency-key to look up a run by its retry key.");
  if (op === "create_webhook" || op === "update_webhook") lines.push(
    "Confirm --webhook-url or --events with --yes. --url selects the API server.",
    "Raw webhook bodies supplied through --data or --config bypass this confirmation.",
  );
  if (op === "replace_agent") lines.push("Replacing defaults clears omitted settings. Use agents update for a partial change.");
  if (op === "put_credential") lines.push(
    "Supply --aws-role-arn and confirm with --yes. Never pass AWS keys.",
    "On create, supply --env-name and --allowed-hosts with exact regional AWS hosts.",
  );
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
  if (text === "null" && ["budget-usd", "key-scope", "language", "repo-id"].includes(name)) return null;
  if (kind === "text") return text;
  if (kind === "list" && !text.trimStart().startsWith("[") && text.trim() !== "null") {
    return text.split(",").map(v => v.trim()).filter(Boolean);
  }
  if (kind === "json" || kind === "list" || kind === "answer") {
    try { return JSON.parse(text); } catch {
      if (kind === "answer") return text;
      throw new Error(`Invalid JSON for --${name}`);
    }
  }
  if (kind === "sequence" && text === "latest") return text;
  const value = Number(text);
  const positive = name === "limit" || name === "before" || name === "bucket-ms";
  if (!text.trim() || !Number.isFinite(value) || value < 0 ||
      (kind !== "number" && !Number.isSafeInteger(value)) || (positive && value === 0)) {
    throw new Error(`Invalid --${name}: expected ${positive ? "a positive integer" : kind === "number" ? "a non-negative number" : "a non-negative integer"}`);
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

  if (fields[op]?.secretsFrom && (Object.hasOwn(body, "secretsFrom") ||
      (body.config && typeof body.config === "object" && Object.hasOwn(body.config, "secretsFrom")))) {
    throw new Error("Pass --secrets-from or --query secretsFrom=... outside the JSON body");
  }

  for (const [field, kind] of Object.entries(fields[op] ?? {})) {
    const name = flagName(field);
    const raw = flags[name];
    const negative = flags["no-" + name];
    if (raw === undefined && !negative) continue;
    if (op === "get_slot_history" && Object.hasOwn(query, field)) throw new Error(`Specify ${field} only once`);
    if (negative && raw) throw new Error(`Choose either --${name} or --no-${name}`);
    const nullable = (op === "start_workflow" || op === "start_workflow_entry" || op === "validate_workflow")
      && (field === "description" || field === "spendLimitUsd");
    const value = nullable && raw === "null" ? null : kind === "boolean" ? !negative : parseValue(name, kind, String(raw));
    if (!write || field === "secretsFrom") query[field] = String(value);
    else body[field] = value;
  }
  if (op === "get_slot_history" && query.agent !== undefined) {
    if (query.groupBy === "tenant") throw new Error("Cannot combine --agent with --group-by tenant");
    query.groupBy ??= "agent";
  }
  // Keep transport metadata out of the JSON body and its canonical retry hash.
  let traceparent: string | undefined;
  if (fields[op]?.traceparent && typeof body.traceparent === "string") {
    traceparent = body.traceparent;
    delete body.traceparent;
  }
  let idempotencyKey: string | undefined;
  if (op === "create_session" && typeof flags["idempotency-key"] === "string") {
    idempotencyKey = flags["idempotency-key"];
    delete body.idempotencyKey;
  }
  const field = positional[op];
  if (field && words.length) {
    if (field in body) throw new Error(`Provide ${field} only once`);
    body[field] = op === "upload_files" ? localFiles(words) : words.join(" ");
  }
  if (op === "upload_files" && !body.files) throw new Error("Provide one or more file paths or --files JSON");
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
  if (!write && cursor && flags.cursor !== undefined) {
    if (cursor !== "cursor" && query[cursor] !== undefined) throw new Error(`Choose either --cursor or --${flagName(cursor)}`);
    query[cursor] = pageCursor(op, cursor, String(flags.cursor), "--cursor");
  }
  if (op === "get_history" && query.before !== undefined && query.after !== undefined) throw new Error("Choose either --before or --after");
  // The final poll is session-scoped, where receipts are opt-in. Keep the flat run's default.
  if (op === "get_run" && flags.follow) query.include ??= "responses";
  if ((op === "get_run" || op === "get_session_run") && (query.responseOffset !== undefined || flags.all)) {
    query.include ??= "responses";
    if (query.include !== "responses") throw new Error("Receipt pagination requires --include responses");
  }
  return { query, body: write ? body : undefined, idempotencyKey, traceparent, cursor };
}
