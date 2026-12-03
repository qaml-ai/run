import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { CamelRun, CamelRunError, type AgentConfig, type AgentEvent, type RunOptions, type RunRecord } from "@camelai/run";
import { NodeServices } from "@effect/platform-node";
import { Argument, CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { Cause, Effect, Layer, Redacted, Schema } from "effect";
import * as Context from "effect/Context";
import { CliConfigStore, CliUsageError, DEFAULT_URL, type Credentials } from "./config.ts";
import { VERSION } from "./version.ts";

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Write without a newline (streamed text). */
  write: (text: string) => void;
  tty: boolean;
  env: NodeJS.ProcessEnv;
}

const defaultIo: Io = {
  out: text => process.stdout.write(text + "\n"),
  err: text => process.stderr.write(text + "\n"),
  write: text => process.stdout.write(text),
  tty: !!process.stdout.isTTY,
  env: process.env,
};

class RequestError extends Schema.TaggedError<RequestError>()("RequestError", { message: Schema.String }) {}
class RunExit extends Schema.TaggedError<RunExit>()("RunExit", { code: Schema.Literals([1, 2]) }) {}

const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({
  try: run,
  catch: error => error instanceof CamelRunError || error instanceof CliUsageError
    ? error : new RequestError({ message: error instanceof Error ? error.message : String(error) }),
});

const promptKey = Effect.suspend(() => process.stdin.isTTY
  ? attempt(async signal => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try { return (await rl.question("API key (create one at https://run.camelai.com/console): ", { signal })).trim(); }
    finally { rl.close(); }
  })
  : Effect.fail(new CliUsageError({ message: "Usage: camelrun login --api-key cr_live_… (or run it in a terminal to paste the key)" })));

class CliIo extends Context.Service<CliIo, Io & { promptKey: typeof promptKey }>()("camelrun/cli/Io") {}

const makeClient = CliConfigStore.use(store => Effect.succeed(
  <A>(flags: { apiKey?: string; url?: string }, call: (api: CamelRun) => Promise<A>, credentials?: Credentials) => Effect.acquireUseRelease(
    Effect.map(credentials ? Effect.succeed(credentials) : store.resolve(flags), ({ apiKey, url }) =>
      new CamelRun({ apiKey: Redacted.value(apiKey), baseUrl: url })),
    client => attempt(() => call(client)),
    client => Effect.sync(() => client.close()),
  ),
));
class CliClient extends Context.Service<CliClient, Effect.Success<typeof makeClient>>()("camelrun/cli/Client") {
  static layer = Layer.effect(this, makeClient);
}

const textFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.atLeast(0), Flag.map(values => values.at(-1)));
const toggle = (name: string, description: string, alias?: string) => (alias ? Flag.Boolean(name).pipe(Flag.withAlias(alias)) : Flag.Boolean(name)).pipe(
  Flag.withDescription(description), Flag.withoutNegation,
  Flag.withOptionalValue("true"), Flag.atLeast(0), Flag.map(values => values.at(-1) ?? false),
);

// The CLI has always accepted options on either side of command names.
const root = Command.make("camelrun").pipe(
  Command.withDescription("camelrun: manage agents on camelRun v2 from a terminal"),
  Command.withSharedFlags({
    json: toggle("json", "Print JSON (the default when stdout is not a terminal)"),
    apiKey: textFlag("api-key", "Override CAMELRUN_API_KEY or the saved key"),
    url: textFlag("url", "Override CAMELRUN_URL or the saved URL"),
    yes: toggle("yes", "Confirm agent or API key deletion", "y"),
    all: toggle("all", "Include unavailable models"),
    provider: textFlag("provider", "Filter models by provider"),
    model: textFlag("model", "Set the agent model"),
    instructions: textFlag("instructions", "Set the agent instructions"),
    builtins: textFlag("builtins", "Set comma-separated agent builtins"),
    config: textFlag("config", "Read agent configuration from a JSON file"),
    noWait: toggle("no-wait", "Submit a run without waiting"),
    steer: toggle("steer", "Steer the active run"),
    idempotencyKey: textFlag("idempotency-key", "Set the run idempotency key"),
    maxSteps: textFlag("max-steps", "Set the maximum number of run steps"),
    spendLimit: textFlag("spend-limit", "Set the run spend limit in USD"),
    limit: textFlag("limit", "Limit the number of history messages"),
    after: textFlag("after", "Read history after this sequence number"),
    name: textFlag("name", "Name the new API key"),
  }),
);

const commandContext = Effect.gen(function*() {
  const io = yield* CliIo;
  const flags = yield* root;
  const client = yield* CliClient;
  const json = flags.json || !io.tty;
  const print = (value: unknown, human?: () => string) => io.out(json || !human ? JSON.stringify(value, null, 2) : human());
  const request = <A>(call: (api: CamelRun) => Promise<A>, credentials?: Credentials) => client(flags, call, credentials);
  return { flags, io, json, print, request };
});

function command<const N extends string, const Args extends Command.Command.Config, Eff extends Effect.Effect<unknown, unknown, unknown>>(
  name: N, description: string, args: Args,
  handle: (args: Command.Command.Config.Infer<Args>, context: Effect.Success<typeof commandContext>) => Generator<Eff, void | 0 | 1 | 2, never>,
) {
  return Command.make(name, args, Effect.fn(`Cli.${name}`)(function*(input: Command.Command.Config.Infer<Args>) {
    const context = yield* commandContext;
    const code = yield* Effect.gen(() => handle(input, context));
    if (code) return yield* new RunExit({ code });
  })).pipe(Command.withDescription(description));
}

const login = command("login", "Save an API key after checking it against the runtime", {}, function*(_, { flags, io, print, request }) {
  const apiKey = flags.apiKey || (yield* io.promptKey);
  if (!apiKey) return yield* new CliUsageError({ message: "No API key given" });
  const url = flags.url || io.env.CAMELRUN_URL || DEFAULT_URL;
  const credentials = { apiKey: Redacted.make(apiKey), url };
  const me = yield* request(api => api.me(), credentials);
  const path = yield* (yield* CliConfigStore).save(credentials);
  print({ tenantId: me.tenantId, name: me.name, url, saved: path }, () => `Logged in as ${me.name} (tenant ${me.tenantId}) on ${url}. Saved to ${path}`);
});
const logout = command("logout", "Forget the saved key", {}, function*(_, { print }) {
  const path = yield* (yield* CliConfigStore).forget();
  print({ loggedOut: !!path }, () => path ? `Removed ${path}` : "No saved key");
});
const whoami = command("whoami", "Show the account and its balance", {}, function*(_, { print, request }) {
  const me = yield* request(async api => ({ ...await api.me(), url: api.baseUrl }));
  print(me, () => `${me.name} (tenant ${me.tenantId}) on ${me.url}\nBalance: $${me.balanceUsd.toFixed(2)}, tier ${me.tier}`);
});
const models = command("models", "List models the account can use", {}, function*(_, { flags: { all, provider }, print, request }) {
  const models = yield* request(api => api.models.list({ includeUnavailable: all, provider }));
  print(models, () => table(models.map(m => ({ id: m.id, provider: m.provider, available: m.available ? "yes" : m.unavailableReason ?? "no" })), ["id", "provider", "available"]));
});

const agentArg = { agent: Argument.String("agent").pipe(Argument.withDescription("Agent key or id (agt_…)")) };
const agentList = command("list", "List agents", {}, function*(_, { print, request }) {
  const list = yield* request(api => api.agents.list());
  print(list, () => list.length ? table(list.map(a => ({ key: a.key, id: a.id, model: a.model ?? "" })), ["key", "id", "model"]) : "No agents");
});
const agentGet = command("get", "Show an agent", agentArg, function*({ agent }, { print, request }) {
  print((yield* request(api => api.agents.get(agent))).summary);
});
const agentUpsert = command("upsert", "Create or update the agent configuration", { key: Argument.String("key") }, function*({ key }, { flags, print, request }) {
  const { config: file, model, instructions, builtins } = flags;
  const config: AgentConfig = file ? yield* attempt(async () => JSON.parse(await readFile(file, "utf8")) as AgentConfig) : {};
  if (model) config.model = model;
  if (instructions !== undefined) config.instructions = instructions;
  if (builtins !== undefined) config.builtins = builtins.split(",").map(b => b.trim()).filter(Boolean) as AgentConfig["builtins"];
  const handle = yield* request(api => api.agents.upsert(key, config));
  print(handle.summary, () => `${handle.created ? "Created" : "Updated"} ${handle.key} (${handle.id})${handle.model ? `, model ${handle.model}` : ""}`);
});
const agentDelete = command("delete", "Delete an agent with its history and files", agentArg, function*({ agent }, { flags, print, request }) {
  if (!flags.yes) return yield* new CliUsageError({ message: `This deletes ${agent} with its history and files. Add --yes to confirm.` });
  const result: { deleted?: boolean; status?: string; statusUrl?: string } = yield* request(api => api.agents.delete(agent));
  print(result, () => result.status === "deleting" ? `Deleting ${agent}: it finishes in the background (${result.statusUrl})`
    : result.status === "deleted" || result.deleted ? `Deleted ${agent}` : `${agent} was not deleted`);
});
const agents = Command.make("agents").pipe(
  Command.withDescription("List, get, upsert, or delete agents by key or id"),
  Command.withSubcommands([agentList, agentGet, agentUpsert, agentDelete]));

const promptArgs = { ...agentArg, prompt: Argument.String("prompt").pipe(Argument.atLeast(1)) };
const run = command("run", "Run and print the reply", promptArgs, function*({ agent, prompt }, { flags, print, request }) {
  const result = yield* request(async api => {
    const handle = await api.agents.get(agent);
    const options = runOptions(flags);
    const text = prompt.join(" ");
    return flags.steer ? handle.steer(text, options)
      : flags.noWait ? handle.submit(text, options)
      : handle.run(text, { ...options, throwOnError: false });
  });
  print(result, () => {
    if (result.status === "completed") return result.text ?? "";
    if (result.status === "input_required") return `Run ${result.id} waits on a person: ${JSON.stringify(result.inputs ?? [])}`;
    if (result.status === "failed") return `Run ${result.id} failed: ${errorText(result)}`;
    return `Run ${result.id}: ${result.status}`;
  });
  return exitCode(result);
});

const stream = command("stream", "Run and print the reply as it is written", promptArgs, function*({ agent, prompt }, { flags, io, json, request }) {
  return yield* request(async api => {
    const handle = await api.agents.get(agent);
    const events = handle.stream(prompt.join(" "), runOptions(flags));
    let wrote = false;
    for await (const event of events) {
      if (json) { io.out(JSON.stringify(event)); continue; }
      const delta = event.type === "text_delta" && field(event, "delta");
      if (typeof delta === "string" && delta) { io.write(delta); wrote = true; }
      else if (event.type === "tool_call_start") io.err(`[${String(field(event, "name") ?? "tool")}]`);
    }
    const run = await events.result;
    if (wrote) io.write("\n");
    if (json) io.out(JSON.stringify({ type: "run", run }));
    else if (run.status !== "completed") io.err(`Run ${run.id}: ${run.status}${run.error ? `: ${errorText(run)}` : ""}`);
    if (run.status === "queued" || run.status === "running") {
      io.err(`Run ${run.id} is still ${run.status}; the event stream ended before it finished.`);
      return 1 as const;
    }
    return exitCode(run);
  });
});

const history = command("history", "Read an agent’s message history", agentArg, function*({ agent }, { flags: { limit, after }, print, request }) {
  const messages = yield* request(async api => {
    const handle = await api.agents.get(agent);
    return handle.history({ limit: num(limit, "--limit"), after: num(after, "--after") });
  });
  print(messages, () => messages.map(m => `#${m.seq ?? "?"} ${m.role}: ${contentText(m.content)}`).join("\n") || "No messages");
});

const keyList = command("list", "List API keys", {}, function*(_, { print, request }) {
  const list = yield* request(api => api.tokens.list());
  print(list, () => list.length ? table(list.map(t => ({ id: t.id, name: t.name ?? "", prefix: t.prefix ?? "" })), ["id", "name", "prefix"]) : "No API keys");
});
const keyCreate = command("create", "Create an API key and print it once", {}, function*(_, { flags: { name }, print, request }) {
  const token = yield* request(api => api.tokens.create(name ? { name } : {}));
  print(token, () => `Created ${token.id}. Save this key now; it is not shown again:\n${token.apiKey ?? token.token}`);
});
const keyDelete = command("delete", "Revoke an API key", { id: Argument.String("id") }, function*({ id }, { flags, print, request }) {
  if (!flags.yes) return yield* new CliUsageError({ message: `This revokes API key ${id}. Add --yes to confirm.` });
  const result = yield* request(api => api.tokens.delete(id));
  print(result, () => result.deleted ? `Deleted ${id}` : `${id} was not deleted`);
});
const keys = Command.make("keys").pipe(
  Command.withDescription("List, create, or delete API keys"),
  Command.withSubcommands([keyList, keyCreate, keyDelete]));

const help = Command.make("help", { topics: Argument.String("topic").pipe(Argument.variadic()) }, () =>
  Effect.fail(new CliError.ShowHelp({ commandPath: [root.name], errors: [] }))).pipe(Command.unlisted);
const mcp = Command.make("mcp", {}, () => Effect.fail(new CliUsageError({
  message: "camelrun mcp was removed in 2.0. Connect your MCP client to the hosted server instead: https://run.camelai.com/mcp",
}))).pipe(Command.unlisted);

const app = root.pipe(Command.withSubcommands([
  { group: "Setup", commands: [login, logout, whoami, models] },
  { group: "Agents", commands: [agents, run, stream, history] },
  { group: "API keys", commands: [keys] },
  help, mcp,
]));

const cliConfig = CliConfig.layer({ builtIns: [
  GlobalFlag.Action({ flag: toggle("version", "Show version information", "v"), run: GlobalFlag.Version.run }),
  GlobalFlag.Action({ flag: toggle("help", "Show help information", "h"), run: GlobalFlag.Help.run }),
] });
const formatter = CliOutput.defaultFormatter({ colors: false });
const helpFooter = `Exit codes: 0 done, 1 error, 2 the run waits on a person (answer it in the console or the API).
MCP clients: connect to the hosted server, https://run.camelai.com/mcp (no install).
API: https://github.com/qaml-ai/run/blob/main/v2/docs/API_V2.md`;

function report(error: unknown, io: Io): number {
  if (error instanceof RunExit) return error.code;
  if (error instanceof CliError.ShowHelp) {
    const { commandPath: [, group, subcommand], errors } = error;
    if (!group && !errors.length) return 0;
    const command = group === "agents" ? agents : group === "keys" ? keys : undefined;
    if (command && !subcommand && errors.every(e => e._tag === "UnknownSubcommand")) {
      io.err(`Usage: camelrun ${group} ${command.subcommands.flatMap(g => g.commands.map(c => c.name)).join("|")}`);
    } else io.err(`${errors.map(e => e.message).join("\n")}\n\nRun camelrun --help for usage.`);
  } else if (error instanceof CamelRunError) {
    io.err(`${error.message}${error.status ? ` (${error.status}${error.code ? ` ${error.code}` : ""})` : ""}`);
    if (error.status === 401) io.err("Check your API key: camelrun login");
  } else io.err(error instanceof Error ? error.message : String(error));
  return 1;
}

export function cliEffect(io: Io = defaultIo, argv?: readonly string[]): Effect.Effect<number> {
  const args = argv ?? process.argv.slice(2);
  const end = args.indexOf("--");
  // Effect accepts inline boolean values. The CLI's boolean switches are valueless.
  const assignment = args.slice(0, end < 0 ? args.length : end)
    .find(arg => /^(?:--(?:json|yes|all|no-wait|steer|help|version)|-[hvy]+)=/.test(arg));
  const config = { version: VERSION };
  const run = assignment
    ? Effect.fail(new CliUsageError({ message: `Option '${assignment.split("=")[0]}' does not take an argument\n\nRun camelrun --help for usage.` }))
    : argv ? Command.runWith(app, config)(argv) : Command.run(app, config);
  return run.pipe(
    Effect.provide(Layer.mergeAll(
      cliConfig, Layer.succeed(CliIo, { ...io, promptKey }),
      CliClient.layer.pipe(Layer.provideMerge(CliConfigStore.layer(io.env))),
      CliOutput.layerPresenter({ present: event => Effect.sync(() => {
        if (event._tag === "Version") io.out(event.version);
        if (event._tag === "Help" && (event.reason === "Requested" || event.commandPath.length === 1)) {
          io.out(`${formatter.formatHelpDoc(event.helpDoc)}\n\n${helpFooter}`);
        }
      }) }),
    )),
    Effect.provide(NodeServices.layer),
    Effect.matchCause({ onSuccess: () => 0, onFailure: cause => report(Cause.squash(cause), io) }),
  );
}

/** Run the CLI; resolves with its exit code: 0, 1 for an error, 2 when a run waits on a person. */
export const runCli = (argv: readonly string[], io: Io = defaultIo) => Effect.runPromise(cliEffect(io, argv));
export const main = runCli;

function runOptions(flags: { idempotencyKey?: string; maxSteps?: string; spendLimit?: string }): RunOptions {
  const spend = flags.spendLimit === undefined ? undefined : Number(flags.spendLimit);
  if (spend !== undefined && !(spend >= 0)) throw new CliUsageError({ message: "--spend-limit takes a number of USD, 0 or more" });
  return { idempotencyKey: flags.idempotencyKey || undefined, maxSteps: num(flags.maxSteps || undefined, "--max-steps"), spendLimitUsd: spend };
}

function num(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new CliUsageError({ message: `${name} takes a whole number` });
  return n;
}

function field(event: AgentEvent, name: string): unknown {
  const data = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
  return data[name] ?? event[name];
}

const errorText = ({ error }: RunRecord) => typeof error === "string" ? error : error?.message ?? error?.code ?? "";
const exitCode = ({ status }: RunRecord) => status === "input_required" ? 2 : status === "failed" || status === "cancelled" ? 1 : 0;

/** The text of a history message's content, whatever its shape. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join(" ");
  if (!content || typeof content !== "object") return "";
  if ("text" in content && typeof content.text === "string") return content.text;
  return "content" in content ? contentText(content.content) : "";
}

function table(rows: Record<string, string>[], columns: string[]) {
  const widths = columns.map(column => Math.max(column.length, ...rows.map(row => (row[column] ?? "").length)));
  const line = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(columns), ...rows.map(row => line(columns.map(column => row[column] ?? "")))].join("\n");
}
