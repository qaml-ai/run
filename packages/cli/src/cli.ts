import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { CamelRun, CamelRunError, type AgentConfig, type AgentEvent, type RunOptions, type RunRecord } from "@camelai/run";
import { DEFAULT_URL, forget, resolve, save } from "./config.ts";
import { VERSION } from "./version.ts";

const HELP = `camelrun: manage agents on camelRun v2 from a terminal

Usage: camelrun <command> [options]

Setup
  login [--api-key cr_live_…]      Save an API key (checked against the runtime)
  logout                           Forget the saved key
  whoami                           The account the key belongs to, and its balance
  models [--all] [--provider p]    Models the account can use (--all adds the unavailable ones)

Agents (an agent is its key or its id, agt_…)
  agents list
  agents get <agent>
  agents upsert <key> [--model m] [--instructions text] [--builtins a,b] [--config file.json]
                                   Create the agent, or bring it to this configuration
  agents delete <agent> --yes      Delete it with its history and files
  run <agent> <prompt…> [--no-wait] [--steer] [--idempotency-key k] [--max-steps n] [--spend-limit usd]
                                   Run and print the reply
  stream <agent> <prompt…>         Run and print the reply as it is written
  history <agent> [--limit n] [--after seq]

API keys
  keys list
  keys create [--name n]           Prints the new key once
  keys delete <id> --yes

Options
  --json                           Print JSON (the default when stdout is not a terminal)
  --api-key <key>, --url <url>     Instead of CAMELRUN_API_KEY / CAMELRUN_URL / the saved login

Exit codes: 0 done, 1 error, 2 the run waits on a person (answer it in the console or the API).
MCP clients: connect to the hosted server, https://run.camelai.com/mcp (no install).
API: https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md`;

const OPTIONS = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
  "api-key": { type: "string" }, url: { type: "string" }, yes: { type: "boolean", short: "y" },
  all: { type: "boolean" }, provider: { type: "string" },
  model: { type: "string" }, instructions: { type: "string" }, builtins: { type: "string" }, config: { type: "string" },
  "no-wait": { type: "boolean" }, steer: { type: "boolean" }, "idempotency-key": { type: "string" },
  "max-steps": { type: "string" }, "spend-limit": { type: "string" },
  limit: { type: "string" }, after: { type: "string" }, name: { type: "string" },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];
type Print = (value: unknown, human?: () => string) => void;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Write without a newline (streamed text). */
  write: (text: string) => void;
  tty: boolean;
  env: NodeJS.ProcessEnv;
}

class UsageError extends Error {}

const defaultIo: Io = {
  out: text => process.stdout.write(text + "\n"),
  err: text => process.stderr.write(text + "\n"),
  write: text => process.stdout.write(text),
  tty: !!process.stdout.isTTY,
  env: process.env,
};

/** Run the CLI; resolves with its exit code: 0, 1 for an error, 2 when a run waits on a person. */
export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch (error) { io.err(`${(error as Error).message}\n\nRun camelrun --help for usage.`); return 1; }
  const { values: flags, positionals } = parsed;
  if (flags.version) { io.out(VERSION); return 0; }
  const [command, ...args] = positionals;
  if (!command || flags.help || command === "help") { io.out(HELP); return 0; }
  const json = flags.json || !io.tty;
  const print: Print = (value, human) => io.out(json || !human ? JSON.stringify(value, null, 2) : human());
  let client: CamelRun | undefined;
  const api = () => {
    const credentials = resolve({ apiKey: flags["api-key"], url: flags.url }, io.env);
    client ??= new CamelRun({ apiKey: credentials.apiKey, baseUrl: credentials.url });
    return client;
  };
  try {
    switch (command) {
      case "login": return await login(flags, io, print);
      case "logout": {
        const path = forget(io.env);
        print({ loggedOut: !!path }, () => path ? `Removed ${path}` : "No saved key");
        return 0;
      }
      case "whoami": {
        const me = await api().me();
        print({ ...me, url: api().baseUrl }, () => `${me.name} (tenant ${me.tenantId}) on ${api().baseUrl}\nBalance: $${me.balanceUsd.toFixed(2)}, tier ${me.tier}`);
        return 0;
      }
      case "models": {
        const models = await api().models.list({ includeUnavailable: flags.all, provider: flags.provider });
        print(models, () => table(models.map(m => ({ id: m.id, provider: m.provider, available: m.available ? "yes" : m.unavailableReason ?? "no" })), ["id", "provider", "available"]));
        return 0;
      }
      case "agents": return await agents(args, flags, api, print);
      case "run": {
        const [agent, ...words] = args;
        if (!agent || !words.length) throw new UsageError("Usage: camelrun run <agent> <prompt…>");
        const handle = await api().agents.get(agent);
        const options = runOptions(flags);
        const run = flags.steer ? await handle.steer(words.join(" "), options)
          : flags["no-wait"] ? await handle.submit(words.join(" "), options)
          : await handle.run(words.join(" "), { ...options, throwOnError: false });
        return printRun(run, print);
      }
      case "stream": {
        const [agent, ...words] = args;
        if (!agent || !words.length) throw new UsageError("Usage: camelrun stream <agent> <prompt…>");
        const handle = await api().agents.get(agent);
        const stream = handle.stream(words.join(" "), runOptions(flags));
        let wrote = false;
        for await (const event of stream) {
          if (json) { io.out(JSON.stringify(event)); continue; }
          const delta = textDelta(event);
          if (delta) { io.write(delta); wrote = true; }
          else if (event.type === "tool_call_start") io.err(`[${String(field(event, "name") ?? "tool")}]`);
        }
        const run = await stream.result;
        if (wrote) io.write("\n");
        if (json) io.out(JSON.stringify({ type: "run", run }));
        else if (run.status !== "completed") io.err(`Run ${run.id}: ${run.status}${run.error ? `: ${errorText(run)}` : ""}`);
        // The stream ended before the run did: it has not finished, so this is not a success (#1449).
        if (run.status === "queued" || run.status === "running") {
          io.err(`Run ${run.id} is still ${run.status}; the event stream ended before it finished.`);
          return 1;
        }
        return exitCode(run);
      }
      case "history": {
        if (!args[0]) throw new UsageError("Usage: camelrun history <agent> [--limit n] [--after seq]");
        const handle = await api().agents.get(args[0]);
        const messages = await handle.history({ limit: num(flags.limit, "--limit"), after: num(flags.after, "--after") });
        print(messages, () => messages.map(m => `#${m.seq ?? "?"} ${m.role}: ${contentText(m.content)}`).join("\n") || "No messages");
        return 0;
      }
      case "keys": return await keys(args, flags, api, print);
      case "mcp":
        throw new UsageError("camelrun mcp was removed in 2.0. Connect your MCP client to the hosted server instead: https://run.camelai.com/mcp");
      default:
        throw new UsageError(`Unknown command ${command}. Run camelrun --help for usage.`);
    }
  } catch (error) {
    if (error instanceof UsageError) { io.err(error.message); return 1; }
    if (error instanceof CamelRunError) {
      io.err(`${error.message}${error.status ? ` (${error.status}${error.code ? ` ${error.code}` : ""})` : ""}`);
      if (error.status === 401) io.err("Check your API key: camelrun login");
      return 1;
    }
    io.err((error as Error).message ?? String(error));
    return 1;
  } finally {
    client?.close();
  }
}

async function login(flags: Flags, io: Io, print: Print) {
  let apiKey = flags["api-key"];
  if (!apiKey) {
    if (!process.stdin.isTTY) throw new UsageError("Usage: camelrun login --api-key cr_live_… (or run it in a terminal to paste the key)");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { apiKey = (await rl.question("API key (create one at https://run.camelai.com/console): ")).trim(); } finally { rl.close(); }
  }
  if (!apiKey) throw new UsageError("No API key given");
  const url = flags.url || io.env.CAMELRUN_URL || DEFAULT_URL;
  const client = new CamelRun({ apiKey, baseUrl: url });
  try {
    const me = await client.me();
    const path = save({ apiKey, url }, io.env);
    print({ tenantId: me.tenantId, name: me.name, url, saved: path }, () => `Logged in as ${me.name} (tenant ${me.tenantId}) on ${url}. Saved to ${path}`);
    return 0;
  } finally { client.close(); }
}

async function agents(args: string[], flags: Flags, api: () => CamelRun, print: Print) {
  const [sub, target] = args;
  switch (sub) {
    case "list": {
      const list = await api().agents.list();
      print(list, () => list.length ? table(list.map(a => ({ key: a.key, id: a.id, model: a.model ?? "" })), ["key", "id", "model"]) : "No agents");
      return 0;
    }
    case "get": {
      if (!target) throw new UsageError("Usage: camelrun agents get <agent>");
      const handle = await api().agents.get(target);
      print(handle.summary, () => JSON.stringify(handle.summary, null, 2));
      return 0;
    }
    case "upsert": {
      if (!target) throw new UsageError("Usage: camelrun agents upsert <key> [--model m] [--instructions text] [--builtins a,b] [--config file.json]");
      const config: AgentConfig = flags.config ? JSON.parse(readFileSync(flags.config, "utf8")) as AgentConfig : {};
      if (flags.model) config.model = flags.model;
      if (flags.instructions !== undefined) config.instructions = flags.instructions;
      if (flags.builtins !== undefined) config.builtins = flags.builtins.split(",").map(b => b.trim()).filter(Boolean) as AgentConfig["builtins"];
      const handle = await api().agents.upsert(target, config);
      print(handle.summary, () => `${handle.created ? "Created" : "Updated"} ${handle.key} (${handle.id})${handle.model ? `, model ${handle.model}` : ""}`);
      return 0;
    }
    case "delete": {
      if (!target) throw new UsageError("Usage: camelrun agents delete <agent> --yes");
      if (!flags.yes) throw new UsageError(`This deletes ${target} with its history and files. Add --yes to confirm.`);
      // Deletion finishes in the background since the API answers 202 (`status: "deleting"` and a `statusUrl`).
      const result = (await api().agents.delete(target)) as { deleted?: boolean; status?: string; statusUrl?: string };
      print(result, () =>
        result.status === "deleting" ? `Deleting ${target}: it finishes in the background (${result.statusUrl})`
        : result.status === "deleted" || result.deleted ? `Deleted ${target}`
        : `${target} was not deleted`);
      return 0;
    }
    default: throw new UsageError("Usage: camelrun agents list|get|upsert|delete");
  }
}

async function keys(args: string[], flags: Flags, api: () => CamelRun, print: Print) {
  const [sub, id] = args;
  switch (sub) {
    case "list": {
      const list = await api().tokens.list();
      print(list, () => list.length ? table(list.map(t => ({ id: t.id, name: t.name ?? "", prefix: t.prefix ?? "" })), ["id", "name", "prefix"]) : "No API keys");
      return 0;
    }
    case "create": {
      const token = await api().tokens.create(flags.name ? { name: flags.name } : {});
      const secret = token.apiKey ?? token.token;
      print(token, () => `Created ${token.id}. Save this key now; it is not shown again:\n${secret}`);
      return 0;
    }
    case "delete": {
      if (!id) throw new UsageError("Usage: camelrun keys delete <id> --yes");
      if (!flags.yes) throw new UsageError(`This revokes API key ${id}. Add --yes to confirm.`);
      const result = await api().tokens.delete(id);
      print(result, () => result.deleted ? `Deleted ${id}` : `${id} was not deleted`);
      return 0;
    }
    default: throw new UsageError("Usage: camelrun keys list|create|delete");
  }
}

function runOptions(flags: Flags): RunOptions {
  const spend = flags["spend-limit"] === undefined ? undefined : Number(flags["spend-limit"]);
  if (spend !== undefined && !(spend >= 0)) throw new UsageError("--spend-limit takes a number of USD, 0 or more");
  return {
    ...(flags["idempotency-key"] ? { idempotencyKey: flags["idempotency-key"] } : {}),
    ...(flags["max-steps"] ? { maxSteps: num(flags["max-steps"], "--max-steps") } : {}),
    ...(spend !== undefined ? { spendLimitUsd: spend } : {}),
  };
}

function num(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new UsageError(`${name} takes a whole number`);
  return n;
}

function field(event: AgentEvent, name: string): unknown {
  const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
  return data[name] ?? event[name];
}

function textDelta(event: AgentEvent): string | undefined {
  if (event.type !== "text_delta") return undefined;
  const delta = field(event, "delta");
  return typeof delta === "string" ? delta : undefined;
}

function errorText(run: RunRecord) {
  return typeof run.error === "string" ? run.error : run.error?.message ?? run.error?.code ?? "";
}

function exitCode(run: RunRecord) {
  return run.status === "input_required" ? 2 : run.status === "failed" || run.status === "cancelled" ? 1 : 0;
}

function printRun(run: RunRecord, print: Print) {
  print(run, () => {
    if (run.status === "completed") return run.text ?? "";
    if (run.status === "input_required") return `Run ${run.id} waits on a person: ${JSON.stringify(run.inputs ?? [])}`;
    if (run.status === "failed") return `Run ${run.id} failed: ${errorText(run)}`;
    return `Run ${run.id}: ${run.status}`;
  });
  return exitCode(run);
}

/** The text of a history message's content, whatever its shape. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join(" ");
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if ("content" in obj) return contentText(obj.content);
  }
  return "";
}

function table(rows: Record<string, string>[], columns: string[]) {
  const widths = columns.map(column => Math.max(column.length, ...rows.map(row => (row[column] ?? "").length)));
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(columns), ...rows.map(row => line(columns.map(column => row[column] ?? "")))].join("\n");
}
