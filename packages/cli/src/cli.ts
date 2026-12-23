import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { CamelRun, CamelRunError, type AgentConfig, type AgentEvent, type OtelExportView, type RunOptions, type RunRecord } from "@camelai/run";
import { baseUrl, forget, readSaved, resolve, save } from "./config.ts";
import { checkToken, credentialBody, credentialKey, parseRepo, scrub, tokenWarning } from "./github.ts";
import { API_KEY_ENV, CLIENTS, hasCodexSection, installPlan, isClient, mergeCodexConfig, renderPlan, shellLine } from "./install.ts";
import { repoCommand } from "./repo.ts";
import { TERMINAL, followRun, formatTaskId, isLifecycleEvent, parseTaskId } from "./task.ts";
import { VERSION } from "./version.ts";

const HELP = `camelrun: manage agents on camelRun v2 and v3 from a terminal

Usage: camelrun <command> [options]

v3 (same login, all hosted /v3/mcp operations)
  v3 --help                        List resources and commands
  v3 sessions run <session> "Hello" --stream
  v3 people list --limit 20 --all  Follow every page with its scope and coverage

Setup
  login [--api-key cr_live_…]      Save an API key (checked against the runtime)
  logout                           Forget the saved key
  whoami                           The account the key belongs to, and its balance
  models [--all] [--provider p]    Models the account can use (--all adds the unavailable ones)

Agents (an agent is its key or its id, agt_…)
  agents list
  agents get <agent>
  agents upsert <key> [--model m] [--instructions text] [--builtins a,b] [--config file.json]
      [--sandbox JSON] [--prompt text]  Create or update the agent and optionally start a run
      --sandbox '{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}'
                                   Replaces the whole sandbox. Larger sizes cost more per command second.
  agents delete <agent> --yes      Delete it with its history and files
  run <agent> <prompt…> [--no-wait] [--steer] [--idempotency-key k] [--max-steps n]
      [--spend-limit <usd|none|unlimited>] [--max-output-tokens <n|none|unlimited>]
      [--max-turn-output-tokens <n|none|unlimited>] [--stream-idle-timeout <s|none|unlimited>]
      [--max-turn-duration <s|none|unlimited>] [--max-identical-tool-calls <n|none|unlimited>]
                                   Run and print the reply
  stream <agent> <prompt…>         Run and print the reply as it is written
  history <agent> [--limit n] [--after seq]

OpenTelemetry (admin API key, account default or one agent ID)
  otel get [--agent id]            Show the collector and delivery status
  otel set --endpoint url [--headers-stdin] [--agent id]
                                   Replace the destination. Pipe a JSON object of headers with
                                   --headers-stdin. Omitting it clears all stored headers.
  otel test [--agent id]           Send a test span (exit 1 on failure)
  otel delete [--agent id] --yes   Remove the destination for this scope
  --traceparent value              Continue a W3C trace on run, stream, task start or agents upsert with a prompt

Coding agents (Claude Code, Codex, OpenCode)
  install <claude|codex|opencode> [--run] [--with-api-key]
                                   Print (or with --run, run) the command that connects the client to camelRun's
                                   hosted MCP server; --with-api-key uses $CAMELRUN_API_KEY instead of browser sign-in
  github connect <owner/repo> [--from-gh] [--token-stdin]
                                   Store a GitHub token for the repository as a sealed credential (prompted without
                                   echo; --from-gh reads \`gh auth token\` after you agree). It is never printed.

Tasks (a task id is run:<agent>:<runId>)
  task start <agent> <prompt…> [--budget usd] [--idempotency-key k] [--max-steps n]
                                   Hand the prompt to the agent and print the task id (budget default $1)
  task status <task>               Its state and cost so far
  task wait <task> [--timeout s]   Wait until it finishes (in 45 s chunks), then print the result
  task logs <task> [-f] [--after seq]
                                   Its events; -f follows them until it finishes
  task result <task>               The reply and structured output of a finished task
  task cancel <task>

Repositories (camelFS, for fan_out / swarms & agents)
  repo push [dir] [--repo id] [--name n] [--ref ref] [--concurrency n] [--exclude glob]... [--include-secrets] [--dry-run]
                                   Upload a local folder (respects .gitignore & skips secrets by default)
  repo diff <repoId> --from <commit> [--to commit] [--ref ref] [--stat] [--max-bytes n]
                                   Print a git-apply unified diff (or summary with --stat)
  repo apply <repoId> [dir] --from <commit> [--to commit] [--ref ref] [--dry-run]
                                   Apply changes from a repository commit range locally
  repo pull <repoId> [dir] --from <commit> [--to commit] [--ref ref] [--dry-run]
                                   Download files changed in a commit range into dir

API keys
  keys list
  keys create [--name n]           Prints the new key once
  keys delete <id> --yes

Options
  --json                           Print JSON (the default when stdout is not a terminal)
  --api-key <key>, --url <url>     Instead of CAMELRUN_API_KEY / CAMELRUN_API_URL / the saved login

Exit codes: 0 done, 1 error, 2 the run waits on a person (answer it in the console or the API),
3 the task is still running (task wait --timeout, task result).
MCP clients: connect to the hosted server, https://run.camelai.com/mcp (camelrun install <client>).
API: https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md`;

const OPTIONS = {
  json: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" },
  "api-key": { type: "string" }, url: { type: "string" }, yes: { type: "boolean", short: "y" },
  all: { type: "boolean" }, provider: { type: "string" },
  model: { type: "string" }, instructions: { type: "string" }, builtins: { type: "string" }, config: { type: "string" }, prompt: { type: "string" },
  sandbox: { type: "string" },
  "no-wait": { type: "boolean" }, steer: { type: "boolean" }, "idempotency-key": { type: "string" },
  traceparent: { type: "string" }, agent: { type: "string" }, endpoint: { type: "string" }, "headers-stdin": { type: "boolean" },
  "max-output-tokens": { type: "string" }, "max-turn-output-tokens": { type: "string" },
  "stream-idle-timeout": { type: "string" }, "max-turn-duration": { type: "string" },
  "max-identical-tool-calls": { type: "string" },
  "max-steps": { type: "string" }, "spend-limit": { type: "string" },
  limit: { type: "string" }, after: { type: "string" }, name: { type: "string" },
  run: { type: "boolean" }, "with-api-key": { type: "boolean" },
  "from-gh": { type: "boolean" }, "token-stdin": { type: "boolean" },
  budget: { type: "string" }, timeout: { type: "string" }, follow: { type: "boolean", short: "f" },
  repo: { type: "string" }, exclude: { type: "string", multiple: true },
  "include-secrets": { type: "boolean" }, "dry-run": { type: "boolean" },
  concurrency: { type: "string" },
  from: { type: "string" }, to: { type: "string" }, stat: { type: "boolean" },
  "max-bytes": { type: "string" }, ref: { type: "string" },
} as const;

export type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];
export type Print = (value: unknown, human?: () => string) => void;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Write without a newline (streamed text). */
  write: (text: string) => void;
  /** Replace the temporary line on a terminal. An empty string clears it. */
  preview?: (text: string) => void;
  tty: boolean;
  env: NodeJS.ProcessEnv;
  /** Whether stdin is a terminal a person types in (prompts need one). Default: process.stdin.isTTY. */
  stdinTty?: boolean;
  /** Read a line from the terminal without echoing it (a token). */
  readSecret?: (prompt: string) => Promise<string>;
  /** Ask a yes/no question on the terminal; default no. */
  confirm?: (question: string) => Promise<boolean>;
  /** All of stdin (`--token-stdin` or `--headers-stdin`). */
  readStdin?: () => Promise<string>;
  /** Run a program (no shell). `capture` returns its stdout instead of showing it. */
  exec?: (command: string, args: string[], options?: { capture?: boolean }) => Promise<{ code: number; stdout: string }>;
  /** The home directory for client config files. */
  home?: string;
}

export class UsageError extends Error {}
/** Exit 3: the task has not finished (task wait --timeout, task result). */
class StillRunning extends Error {}

const defaultIo: Io = {
  out: text => process.stdout.write(text + "\n"),
  err: text => process.stderr.write(text + "\n"),
  write: text => process.stdout.write(text),
  preview: text => {
    // Keep provisional text out of scrollback. Allow two columns per non-ASCII character.
    const width = Math.max(0, (process.stdout.columns ?? 80) - 1);
    const tail = text.slice(-2 * width).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
    const chars = /^[ -~]*$/.test(tail) ? width : Math.floor(width / 2);
    process.stdout.write("\r\x1b[2K" + (chars ? [...tail].slice(-chars).join("") : ""));
  },
  tty: !!process.stdout.isTTY,
  env: process.env,
};

/** Run the CLI; resolves with its exit code: 0, 1 for an error, 2 when a run waits on a person. */
export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  try {
    if (argv[0] === "v3") {
      const { v3Command } = await import("./v3.ts");
      return await v3Command(argv.slice(1), io);
    }
    return await v2Command(argv, io);
  } catch (error) {
    if (error instanceof UsageError) { io.err(error.message); return 1; }
    if (error instanceof StillRunning) { io.err(error.message); return 3; }
    if (error instanceof CamelRunError) {
      io.err(`${error.message}${error.status ? ` (${error.status}${error.code ? ` ${error.code}` : ""})` : ""}`);
      const hint = errorHint(error.status, error.code);
      if (hint) io.err(hint);
      return 1;
    }
    io.err((error as Error).message ?? String(error));
    return 1;
  }
}

async function v2Command(argv: string[], io: Io): Promise<number> {
  let parsed;
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }); }
  catch (error) { io.err(`${(error as Error).message}\n\nRun camelrun --help for usage.`); return 1; }
  const { values: flags, positionals } = parsed;
  if (flags.version) { io.out(VERSION); return 0; }
  const [command, ...args] = positionals;
  if (!command || flags.help || command === "help") { io.out(HELP); return 0; }
  const upsert = command === "agents" && args[0] === "upsert";
  if (flags.sandbox !== undefined && !upsert) throw new UsageError("--sandbox requires agents upsert");
  if (flags.prompt !== undefined && !upsert) throw new UsageError("--prompt requires agents upsert");
  const startsRun = upsert || command === "run" || command === "stream" || (command === "task" && args[0] === "start");
  if (flags.traceparent !== undefined && !startsRun) {
    throw new UsageError("--traceparent requires run, stream, task start or agents upsert with a prompt");
  }
  if (command !== "otel" && (flags.agent !== undefined || flags.endpoint !== undefined || flags["headers-stdin"])) {
    throw new UsageError("--agent, --endpoint and --headers-stdin require camelrun otel");
  }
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
        const columns = ["id", "provider", "available"];
        if (models.some(m => m.retiredOn || m.replacement)) columns.push("retiredOn", "replacement");
        print(models, () => table(models.map(m => ({
          id: m.id, provider: m.provider, available: m.available ? "yes" : m.unavailableReason ?? "no",
          retiredOn: m.retiredOn ?? "", replacement: m.replacement ?? "",
        })), columns));
        return 0;
      }
      case "agents": return await agents(args, flags, api, print);
      case "otel": return await otel(args, flags, io, api, print);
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
        const display = streamDisplay(io, json);
        let run: RunRecord | undefined;
        try {
          for await (const event of stream) display.show(event);
          run = await stream.result;
        } finally {
          display.finish(run);
        }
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
      case "install": return await install(args, flags, io, print);
      case "github": return await github(args, flags, io, print);
      case "task": return await task(args, flags, io, api, print, json);
      case "repo": return await repoCommand(args, flags, io, api, print, flags.json === true);
      case "mcp":
        throw new UsageError("camelrun mcp was removed in 2.0. Connect your MCP client to the hosted server instead: https://run.camelai.com/mcp");
      default:
        throw new UsageError(`Unknown command ${command}. Run camelrun --help for usage.`);
    }
  } finally {
    client?.close();
  }
}

async function login(flags: Flags, io: Io, print: Print) {
  let apiKey = flags["api-key"];
  if (!apiKey) {
    if (!process.stdin.isTTY) throw new UsageError("Usage: camelrun login --api-key cr_live_… (or run it in a terminal to paste the key)");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { apiKey = (await rl.question("API key (create one at https://run.camelai.com/console/api-keys): ")).trim(); } finally { rl.close(); }
  }
  if (!apiKey) throw new UsageError("No API key given");
  const url = baseUrl(flags.url, io.env);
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
      if (!target) throw new UsageError("Usage: camelrun agents upsert <key> [--model m] [--instructions text] [--builtins a,b] [--config file.json] [--sandbox JSON] [--prompt text]");
      const config: AgentConfig & { prompt?: string } = flags.config ? JSON.parse(readFileSync(flags.config, "utf8")) : {};
      if (flags.sandbox !== undefined) {
        try { config.sandbox = JSON.parse(flags.sandbox); }
        catch { throw new UsageError("Invalid JSON for --sandbox"); }
      }
      if (flags.prompt !== undefined) config.prompt = flags.prompt;
      if (flags.model) config.model = flags.model;
      if (flags.instructions !== undefined) config.instructions = flags.instructions;
      if (flags.builtins !== undefined) config.builtins = flags.builtins.split(",").map(b => b.trim()).filter(Boolean) as AgentConfig["builtins"];
      const handle = await api().agents.upsert(target, config, { traceparent: flags.traceparent });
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

// Only display the delivery classifications from tenant/otel-outbox.ts.
function otelError(value: string | null | undefined) {
  if (!value) return null;
  return /^(?:HTTP \d{3}|transport|timeout|aborted|too_large|status|collector rejected spans|queue full)$/.test(value) ? value : "export failed";
}

async function otel(args: string[], flags: Flags, io: Io, api: () => CamelRun, print: Print) {
  const [action] = args;
  if (args.length !== 1 || (action !== "get" && action !== "set" && action !== "test" && action !== "delete")) {
    throw new UsageError("Usage: camelrun otel get|set|test|delete [--agent id]");
  }
  for (const name of Object.keys(flags)) {
    if (!["agent", "endpoint", "headers-stdin", "json", "yes", "api-key", "url"].includes(name)) {
      throw new UsageError(`camelrun otel does not support --${name}`);
    }
  }
  if (flags.agent !== undefined && !flags.agent.trim()) throw new UsageError("--agent requires an agent ID");
  if (action === "delete" && !flags.yes) throw new UsageError("Add --yes to remove this OTLP destination.");
  if (action === "set" && !flags.endpoint?.trim()) throw new UsageError("Usage: camelrun otel set --endpoint url [--headers-stdin] [--agent id]");
  if (action !== "set" && (flags.endpoint !== undefined || flags["headers-stdin"])) {
    throw new UsageError("--endpoint and --headers-stdin require camelrun otel set");
  }
  const client = api().otel;
  let headers: Record<string, string> | undefined;
  if (flags["headers-stdin"]) {
    if (io.stdinTty ?? process.stdin.isTTY) throw new UsageError("Pipe the header JSON to --headers-stdin to avoid echoing secrets.");
    try {
      const input = JSON.parse(await (io.readStdin ?? defaultReadStdin)());
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.values(input).some(v => typeof v !== "string")) {
        throw new Error();
      }
      headers = input;
    } catch {
      // JSON.parse errors can quote the input.
      throw new UsageError("--headers-stdin expects a JSON object of HTTP header names and string values");
    }
  }
  let view: OtelExportView;
  try {
    view = action === "set" ? await client.set({ endpoint: flags.endpoint!, headers }, flags.agent)
      : await client[action](flags.agent);
  } catch (error) {
    // A proxy error message or code may echo the request body.
    const status = error instanceof CamelRunError ? error.status : undefined;
    const hint = status === 400 ? action === "test" ? "Configure an endpoint first." : "Check the endpoint and headers."
      : status === 404 ? "Check the agent ID." : errorHint(status, undefined);
    throw new UsageError(`OTLP ${action} failed${status ? ` (HTTP ${status})` : ""}.${hint ? " " + hint : ""}`);
  }

  // Keep the SDK's masked shape for scripts. Never serialize the raw response.
  const { agentId, configured, endpoint, status, test } = view;
  const names = Object.keys(view.headers);
  const { pending, failed, dropped, lastSuccessAt } = status;
  const lastError = otelError(status.lastError);
  const testError = otelError(test?.error);
  const safe = {
    agentId, configured, endpoint, headers: Object.fromEntries(names.map(name => [name, "***"])),
    status: { pending, failed, dropped, lastError, lastSuccessAt },
    ...(test && { test: { ok: test.ok, error: testError ?? undefined } }),
  };
  print(safe, () => [
    `${agentId ?? "Account"} OTLP destination: ${configured ? endpoint : "not configured"}`,
    `Headers: ${names.join(", ") || "none"}`,
    `Pending: ${pending}  Failed: ${failed}  Dropped: ${dropped}`,
    ...(lastSuccessAt == null ? [] : [`Last success: ${new Date(lastSuccessAt).toISOString()}`]),
    ...(lastError ? [`Last error: ${lastError}`] : []),
    ...(test ? [test.ok ? "Test succeeded" : `Test failed: ${testError ?? "export failed"}`] : []),
  ].join("\n"));
  return test?.ok === false ? 1 : 0;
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

async function install(args: string[], flags: Flags, io: Io, print: Print) {
  const [client, extra] = args;
  if (!isClient(client) || extra) throw new UsageError(`Usage: camelrun install <${CLIENTS.join("|")}> [--run] [--with-api-key]`);
  const home = io.home ?? homedir();
  const apiKey = !!flags["with-api-key"];
  const plan = installPlan(client, { baseUrl: baseUrl(flags.url, io.env, readSaved(io.env).url), apiKey, home, env: io.env });
  if (!flags.run) {
    print({ ...plan, commands: plan.commands.map(shellLine), ran: false }, () => `${renderPlan(plan)}\n\nRun it for you: camelrun install ${client} --run${apiKey ? " --with-api-key" : ""}`);
    return 0;
  }
  if (!plan.commands.length) {
    print({ ...plan, commands: [], ran: false }, () => `${renderPlan(plan)}\n\nNothing to run: OpenCode's mcp add cannot turn OAuth off ("oauth": false), so the API-key variant is the config block above.`);
    return 0;
  }
  const exec = io.exec ?? defaultExec;
  let key: string | undefined;
  if (apiKey && plan.commands.some(c => c.some(a => a.includes(`$${API_KEY_ENV}`)))) {
    try { key = resolve({ apiKey: flags["api-key"] }, io.env).apiKey; }
    catch { throw new UsageError(`--with-api-key needs a key: set ${API_KEY_ENV}, pass --api-key, or run camelrun login first`); }
  }
  const ran: string[] = [];
  let configWritten: string | undefined;
  // Codex: a camelrun section already in config.toml means `codex mcp add` would only repeat it; we patch it instead.
  const codexConfig = client === "codex" ? plan.config!.path : undefined;
  const codexHas = codexConfig && existsSync(codexConfig) && hasCodexSection(readFileSync(codexConfig, "utf8"));
  for (const argv of plan.commands) {
    if (codexHas) break;
    const [command, ...rest] = argv as [string, ...string[]];
    const real = key ? rest.map(a => a.split(`$${API_KEY_ENV}`).join(key)) : rest;
    io.err(`$ ${shellLine(argv)}`);
    let result;
    try { result = await exec(command, real); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new UsageError(`${command} is not installed (not on PATH). Install it, or copy the command above.`);
      throw error;
    }
    if (result.code !== 0) throw new UsageError(`${command} exited with ${result.code}`);
    ran.push(shellLine(argv));
  }
  if (codexConfig) {
    const before = existsSync(codexConfig) ? readFileSync(codexConfig, "utf8") : "";
    const after = mergeCodexConfig(before, plan.mcpUrl, apiKey);
    if (after !== before) {
      mkdirSync(dirname(codexConfig), { recursive: true });
      writeFileSync(codexConfig, after);
      configWritten = codexConfig;
    }
  }
  print({ ...plan, commands: plan.commands.map(shellLine), ran: true, ranCommands: ran, configWritten: configWritten ?? null }, () => [
    `Connected ${client} to ${plan.mcpUrl}.`,
    ...(configWritten ? [`Set tool_timeout_sec and the camelrun server in ${configWritten}.`] : []),
    ...plan.next,
  ].join("\n"));
  return 0;
}

async function github(args: string[], flags: Flags, io: Io, print: Print) {
  const [sub, target, extra] = args;
  if (sub !== "connect" || !target || extra) throw new UsageError("Usage: camelrun github connect <owner/repo> [--from-gh] [--token-stdin]");
  let repo;
  try { repo = parseRepo(target); } catch (error) { throw new UsageError((error as Error).message); }
  if (flags["from-gh"] && flags["token-stdin"]) throw new UsageError("Use one of --from-gh and --token-stdin");
  // Resolve the camelRun key first, so a missing login fails before anyone types a token.
  const credentials = resolve({ apiKey: flags["api-key"], url: flags.url }, io.env);
  const interactive = io.stdinTty ?? !!process.stdin.isTTY;
  let token: string;
  if (flags["from-gh"]) {
    if (!flags.yes) {
      if (!interactive) throw new UsageError("--from-gh reads your GitHub CLI token: add --yes to agree, or run it in a terminal");
      const ok = await (io.confirm ?? defaultConfirm)(`Read your GitHub CLI token (gh auth token) and store it in camelRun for ${repo.slug}? It reaches every repository your gh login can. [y/N] `);
      if (!ok) throw new UsageError("Not stored: you did not agree to read gh's token");
    }
    let result;
    try { result = await (io.exec ?? defaultExec)("gh", ["auth", "token"], { capture: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new UsageError("gh is not installed (not on PATH); run without --from-gh to paste a token");
      throw error;
    }
    if (result.code !== 0) throw new UsageError("gh auth token failed: sign in with gh auth login, or run without --from-gh to paste a token");
    token = result.stdout.trim();
  } else if (flags["token-stdin"]) {
    token = (await (io.readStdin ?? defaultReadStdin)()).trim();
  } else {
    if (!interactive) throw new UsageError("No terminal to type the token in: pipe it with --token-stdin, or use --from-gh --yes");
    io.err(`A fine-grained PAT for ${repo.slug} with Contents and Pull requests (read and write) is enough: https://github.com/settings/personal-access-tokens/new`);
    token = (await (io.readSecret ?? defaultReadSecret)(`GitHub token for ${repo.slug} (not shown): `)).trim();
  }
  const problem = checkToken(token);
  if (problem) throw new UsageError(problem);
  const warning = tokenWarning(token);
  if (warning) io.err(`Note: ${warning}`);
  const key = credentialKey(repo);
  const res = await fetch(`${credentials.url.replace(/\/+$/, "")}/v2/credentials/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${credentials.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(credentialBody(repo, token)),
  });
  const text = await res.text();
  if (!res.ok) {
    let code: string | undefined, message = text.slice(0, 300) || `HTTP ${res.status}`;
    try {
      const body = JSON.parse(text) as { error?: { code?: string; message?: string } | string; message?: string };
      if (body.error && typeof body.error === "object") { code = body.error.code; message = body.error.message ?? message; }
      else if (typeof body.error === "string") message = body.error;
      else if (typeof body.message === "string") message = body.message;
    } catch {}
    const retryAfter = res.status === 429 ? res.headers.get("retry-after") : null;
    const hint = res.status === 403 ? " This needs a team admin's API key (credential:write); OAuth and member keys cannot store credentials."
      : retryAfter ? ` Try again in ${retryAfter} s.` : "";
    throw new CamelRunError(`Storing the token failed: ${scrub(message, token).replace(/\.$/, "")}.${hint}`, { status: res.status, code });
  }
  const record = (text ? JSON.parse(text) : {}) as { id?: string; envName?: string; allowedHosts?: string[] };
  print({ repo: repo.slug, url: repo.url, credential: key, id: record.id ?? null, created: res.status === 201, envName: record.envName ?? "GITHUB_PAT", allowedHosts: record.allowedHosts ?? ["github.com", "api.github.com"] }, () => [
    `${res.status === 201 ? "Stored" : "Updated"} the GitHub token for ${repo.slug} as credential ${key} (sealed; it is never shown again).`,
    `Cloud agents get it only on requests to github.com and api.github.com. Rotate: run this again. Remove: DELETE /v2/credentials/${key}.`,
    `Next, from your coding agent: "Use camelrun to fix <issue> in ${repo.slug} with a $1 budget."`,
  ].join("\n"));
  return 0;
}

async function task(args: string[], flags: Flags, io: Io, api: () => CamelRun, print: Print, json: boolean) {
  const [sub, target, ...rest] = args;
  const usage = "Usage: camelrun task start|status|wait|logs|result|cancel (camelrun --help)";
  if (sub === "start") {
    if (!target || !rest.length) throw new UsageError("Usage: camelrun task start <agent> <prompt…> [--budget usd]");
    const options = runOptions(flags);
    const budget = flags.budget !== undefined ? usd(flags.budget, "--budget", { positive: true })!
      : options.spendLimitUsd === null ? null : usd(flags["spend-limit"], "--spend-limit", { positive: true }) ?? 1;
    const handle = await api().agents.get(target);
    // A handed-off task queues behind the account's busy-agents limit instead of failing with 429.
    const run = await handle.submit(rest.join(" "), { ...options, spendLimitUsd: budget, admission: "queue" });
    const taskId = formatTaskId(handle.key, run.id);
    print({ taskId, agent: handle.key, runId: run.id, status: run.status, budgetUsd: budget, ...(run.queuePosition ? { queuePosition: run.queuePosition } : {}) },
      () => `${taskId}\n${run.status}${run.queuePosition ? ` (queue position ${run.queuePosition})` : ""}, budget ${budget === null ? "unlimited" : `$${budget}`}. Follow it: camelrun task logs -f ${taskId}`);
    return 0;
  }
  if (!["status", "wait", "logs", "result", "cancel"].includes(sub ?? "")) throw new UsageError(usage);
  if (rest.length) throw new UsageError(usage);
  let ref;
  try { ref = parseTaskId(target); } catch (error) { throw new UsageError((error as Error).message); }
  const taskId = formatTaskId(ref.agentKey, ref.runId);
  const handle = await api().agents.get(ref.agentKey);
  switch (sub) {
    case "status": {
      const run = await handle.getRun(ref.runId);
      print(taskView(taskId, run), () => `${taskId}: ${run.status}${run.queuePosition ? ` (queue position ${run.queuePosition})` : ""}, $${cost(run).toFixed(4)}${run.error ? `: ${errorText(run)}` : ""}`);
      return 0;
    }
    case "cancel": {
      try {
        const run = await handle.cancelRun(ref.runId);
        print(taskView(taskId, run), () => `${taskId}: ${run.status}`);
        return 0;
      } catch (error) {
        if (error instanceof CamelRunError && error.status === 409) {
          const run = await handle.getRun(ref.runId);
          print(taskView(taskId, run), () => `${taskId} already finished: ${run.status}`);
          return 0;
        }
        throw error;
      }
    }
    case "result": {
      const run = await handle.getRun(ref.runId);
      if (!TERMINAL.has(run.status)) throw new StillRunning(`${taskId} is still ${run.status}. Wait for it: camelrun task wait ${taskId}`);
      return printResult(taskId, run, print);
    }
    case "wait": {
      const timeout = seconds(flags.timeout, "--timeout");
      const started = Date.now();
      const { run, timedOut } = await followRun(handle, ref.runId, {
        deadline: timeout === undefined ? undefined : started + timeout * 1000,
        onChunk: r => { if (!json) io.err(`${taskId}: ${r.status} after ${Math.round((Date.now() - started) / 1000)} s`); },
      });
      if (timedOut && !TERMINAL.has(run.status)) {
        if (json) io.out(JSON.stringify(taskView(taskId, run), null, 2));
        throw new StillRunning(`${taskId} is still ${run.status} after ${timeout} s`);
      }
      return printResult(taskId, run, print);
    }
    case "logs": {
      const after = num(flags.after, "--after") ?? 0;
      const display = streamDisplay(io, json, { runId: ref.runId, after });
      let run: RunRecord | undefined;
      try {
        if (flags.follow) {
          run = (await followRun(handle, ref.runId, { after, onEvent: display.show })).run;
          return exitCode(run);
        }
        // Every page (the API answers at most 500 events per page).
        let cursor = after;
        for (let page = 0; page < 1000; page++) {
          const events = await handle.events({ after: cursor, runId: ref.runId });
          const before = cursor;
          for (const event of events) if (typeof event.seq === "number" && event.seq > cursor) { cursor = event.seq; display.show(event); }
          if (!events.length || cursor === before) break;
        }
        return 0;
      } finally {
        display.finish(run);
      }
    }
  }
  throw new UsageError(usage);
}

function cost(run: RunRecord) {
  return (run.usage as { costUsd?: number } | undefined)?.costUsd ?? 0;
}

function taskView(taskId: string, run: RunRecord) {
  return {
    taskId, runId: run.id, status: run.status, done: TERMINAL.has(run.status), costUsd: cost(run),
    ...(run.queuePosition ? { queuePosition: run.queuePosition } : {}),
    ...(run.error ? { error: run.error } : {}),
  };
}

function printResult(taskId: string, run: RunRecord, print: Print) {
  print({ ...taskView(taskId, run), text: run.text ?? "", output: run.output ?? null, filesChanged: run.filesChanged ?? [] }, () => {
    if (run.status === "completed") return [run.text ?? "", ...(run.output != null ? [JSON.stringify(run.output, null, 2)] : [])].filter(Boolean).join("\n\n");
    if (run.status === "input_required") return `${taskId} waits on a person: ${JSON.stringify(run.inputs ?? [])}`;
    if (run.status === "failed") return `${taskId} failed: ${errorText(run)}`;
    return `${taskId}: ${run.status}`;
  });
  return exitCode(run);
}

function defaultExec(command: string, args: string[], options?: { capture?: boolean }) {
  return new Promise<{ code: number; stdout: string }>((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: options?.capture ? ["ignore", "pipe", "inherit"] : "inherit" });
    let stdout = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", reject);
    child.on("close", code => resolvePromise({ code: code ?? 1, stdout }));
  });
}

async function defaultConfirm(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

async function defaultReadStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** Read one line from the terminal in raw mode, echoing nothing (not even asterisks). */
function defaultReadSecret(prompt: string) {
  return new Promise<string>((resolvePromise, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let settled = false;
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      process.stderr.write("\n");
      if (error) reject(error); else resolvePromise(value);
    };
    const reader = secretReader();
    const onData = (chunk: string) => {
      const result = reader(chunk);
      value = result.value;
      if (result.cancelled) done(new UsageError("Cancelled"));
      else if (result.done) done();
    };
    const onEnd = () => done();
    const onError = (error: Error) => done(error);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
  });
}

function runOptions(flags: Flags): RunOptions {
  const unlimited = (value?: string) => value === "none" || value === "unlimited";
  const spend = unlimited(flags["spend-limit"]) ? null : usd(flags["spend-limit"], "--spend-limit");
  const caps: RunOptions = {};
  for (const [flag, field, min, max] of [
    ["max-output-tokens", "maxOutputTokens", 1, 10_000_000],
    ["max-turn-output-tokens", "maxTurnOutputTokens", 1, 10_000_000],
    ["stream-idle-timeout", "streamIdleTimeoutSeconds", 1, 3600],
    ["max-turn-duration", "maxTurnDurationSeconds", 1, 7200],
    ["max-identical-tool-calls", "maxIdenticalToolCalls", 2, 100],
  ] as const) {
    const value = flags[flag];
    if (value === undefined) continue;
    const cap = unlimited(value) ? null : Number(value);
    if (cap !== null && (!Number.isInteger(cap) || cap < min || cap > max)) {
      throw new UsageError(`--${flag} takes an integer from ${min} to ${max}, none or unlimited`);
    }
    caps[field] = cap;
  }
  return {
    ...(flags["idempotency-key"] ? { idempotencyKey: flags["idempotency-key"] } : {}),
    ...(flags.traceparent ? { traceparent: flags.traceparent } : {}),
    ...(flags["max-steps"] ? { maxSteps: num(flags["max-steps"], "--max-steps") } : {}),
    ...caps,
    ...(spend !== undefined ? { spendLimitUsd: spend } : {}),
  };
}

/** A finite number of USD: more than 0 with `positive`, else 0 or more. `Infinity` and "" are refused. */
function usd(value: string | undefined, name: string, options?: { positive?: boolean }): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || (options?.positive ? !(n > 0) : n < 0)) {
    throw new UsageError(`${name} takes a number of USD, ${options?.positive ? "more than 0" : "0 or more"}`);
  }
  return n;
}

function seconds(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n < 0) throw new UsageError(`${name} takes a number of seconds, 0 or more`);
  return n;
}

/** What to do about an API error, for the statuses a person can act on. */
export function errorHint(status: number | undefined, code: string | undefined): string | undefined {
  if (status === 401) return "Check your API key: camelrun login";
  if (status === 403) return "Check the key’s team, permissions and session binding.";
  if (status === 402) {
    if (code === "monthly_cap_exceeded") return "The account reached its monthly spend cap: raise it in the console (https://run.camelai.com/console) or wait for next month.";
    return "The account has no credit left: check it with camelrun whoami and add credit in the console (https://run.camelai.com/console).";
  }
  if (status === 429) {
    if (code === "admission_queue_full") return "The account's run queue is full (2,000 runs): wait for some to finish, or cancel some (camelrun task cancel).";
    if (code === "concurrency_limit_exceeded") return "The account is at its busy-agents limit: wait for a run to finish and try again (camelrun task start queues instead).";
    return "Too many requests: wait a little and try again.";
  }
  return undefined;
}

/**
 * The keystroke reader behind the hidden token prompt: Enter or end-of-input finishes, Ctrl-C cancels, Backspace
 * deletes, and escape sequences (arrow keys, bracketed paste markers \x1b[200~ … \x1b[201~) are dropped whole.
 */
export function secretReader() {
  let value = "";
  let esc: "" | "esc" | "csi" = "";
  return (chunk: string): { value: string; done: boolean; cancelled: boolean } => {
    for (const ch of chunk) {
      if (esc === "esc") { esc = ch === "[" || ch === "O" ? "csi" : ""; continue; }
      if (esc === "csi") { if (ch >= "@" && ch <= "~") esc = ""; continue; }
      if (ch === "\u001b") { esc = "esc"; continue; }
      if (ch === "\r" || ch === "\n" || ch === "\u0004") return { value, done: true, cancelled: false };
      if (ch === "\u0003") return { value, done: true, cancelled: true };
      if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
      else if (ch >= " ") value += ch;
    }
    return { value, done: false, cancelled: false };
  };
}

function num(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "") throw new UsageError(`${name} takes a whole number`);
  if (!Number.isSafeInteger(n) || n < 0) throw new UsageError(`${name} takes a whole number`);
  return n;
}

function field(event: AgentEvent, name: string): unknown {
  const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
  return data[name] ?? event[name];
}

/** TTYs can replace a live preview. NDJSON clients get every original event, including resets. */
export function streamDisplay(io: Io, json: boolean, logs?: { runId: string; after: number }) {
  let text = "";
  // With --after, show only the requested suffix unless a reset explicitly replaces the whole preview.
  let wholeRun = !logs?.after;
  let visible = false;
  const clear = () => {
    if (visible) io.preview?.("");
    visible = false;
  };
  return {
    show(event: AgentEvent) {
      if (logs && event.runId && event.runId !== logs.runId) return;
      if (json) { io.out(JSON.stringify(event)); return; }
      if (event.type === "text_delta" || event.type === "text_reset") {
        const reset = event.type === "text_reset";
        const value = field(event, reset ? "text" : "delta");
        if (typeof value !== "string") return;
        if (reset) wholeRun = true;
        text = reset ? value : text + value;
        io.preview?.(text);
        visible = !!text;
      } else if (event.type === "tool_call_start") {
        clear();
        io.err(`[${String(field(event, "name") ?? "tool")}]`);
      } else if (logs && isLifecycleEvent(event)) {
        clear();
        const final = field(event, "text");
        if (wholeRun && event.type === "run_completed" && typeof final === "string") text = final;
        io.err(`[${event.type}]`);
      }
    },
    finish(run?: Pick<RunRecord, "text" | "status">) {
      if (json) return;
      clear();
      const reply = wholeRun && run?.status === "completed" ? run.text : text;
      if (reply) io.write(reply + "\n");
    },
  };
}

export function errorText(run: Pick<RunRecord, "error">) {
  return typeof run.error === "string" ? run.error : run.error?.message ?? run.error?.code ?? "";
}

export function exitCode(run: Pick<RunRecord, "status">) {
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
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join(" ");
  if (content && typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if ("content" in obj) return contentText(obj.content);
  }
  return "";
}

export function table(rows: Record<string, string>[], columns: string[]) {
  const lines = [columns, ...rows.map(row => columns.map(column => row[column] ?? ""))]
    .map(cells => cells.map(cell => cell.replace(/\r\n|[\r\n\u2028\u2029]/g, " ")));
  const widths = columns.map((_, i) => Math.max(...lines.map(line => line[i].length)));
  return lines.map(line => line.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}
