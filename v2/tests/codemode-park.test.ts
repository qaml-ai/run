import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import {
  serveCodemodeRemote,
  type CodemodeRemote,
} from "@earendil-works/pi-codemode/portable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import {
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  type JsonObject,
  type TaskId,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { isClassAParkedCall, LongMcpCalls, type CodemodeBarrierCallState } from "../worker/src/lib/codemode-park-policy.ts";
import {
  CODEMODE_ATTACHMENT_TTL_MS,
  sqlAttachmentStore,
} from "../worker/src/pi/codemode-attachments.ts";
import { CHUNK, FETCH_BYTES } from "../codemode-sandbox/src/guest.ts";
import { fetchGlobals } from "../worker/src/pi/codemode-bytes.ts";
import { createCamelRunCodemodeExtension } from "../worker/src/pi/codemode-extension.ts";
import {
  createCamelRunCodingExtension,
  createCamelRunHumanExtension,
  createCamelRunBillingExtension,
  createCamelRunDelegateExtension,
  createCamelRunMcpExtension,
  HumanInputSignal,
  type HumanInputRequiredEvent,
} from "../worker/src/pi/extensions.ts";
import { buildPiModels } from "../worker/src/pi/models.ts";
import { PLATFORM_DEFAULT_RUN_LIMITS } from "../worker/src/lib/run-limits.ts";
import type { AgentConfig, Env } from "../worker/src/types.ts";

const CodemodeRunInspectDoc = defineDoc<{
  start?: { startedAt: number; seed: number; fingerprint?: string; deadline?: number };
  result?: JsonObject;
}>({
  kind: "pi.codemode.run",
  version: 1,
  scope: "task",
  initial: () => ({}),
  checkpointWhen: () => false,
});

const CodemodeJournalInspectDoc = defineDoc<{
  firstIssued?: number;
  entries: Array<{ id: number; at: number; issuedAfter?: number }>;
}>({
  kind: "pi.codemode.journal",
  version: 1,
  scope: "task",
  initial: () => ({ entries: [] }),
  checkpointWhen: () => false,
});

function makeBaseEnv(): Env {
  return {
    ADMIN_SECRET: "test-admin",
    VAULT_SECRET: "test-vault-secret-32-bytes-long!!",
    CAMELFS_URL: "http://127.0.0.1:8790",
  } as Env;
}

async function waitFor<T>(
  predicate: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeTrackedRemote(
  wasm: Awaited<ReturnType<typeof loadQuickJSWasm>>,
  getBudget = () => 500_000,
) {
  let remoteExecutions = 0;
  let activeRemoteExecutions = 0;
  const remoteFactory = (): CodemodeRemote => ({
    async execute(request, exchange) {
      remoteExecutions++;
      activeRemoteExecutions++;
      try {
        await serveCodemodeRemote(request, exchange, {
          wasm,
          maxInterruptBudget: getBudget(),
          maxMemoryLimitBytes: 32 * 1024 * 1024,
        });
      } finally {
        activeRemoteExecutions--;
      }
    },
  });
  return {
    remoteFactory,
    stats: () => ({ remoteExecutions, activeRemoteExecutions }),
  };
}

async function findCodemodeTask(harness: Harness) {
  const inspection = await harness.inspect(BACKGROUND_CONTEXT);
  return inspection.tasks.find(
    (tk) =>
      tk.record.kind === "pi.tool" &&
      (tk.record.input as { kind?: string }).kind === "model",
  );
}

function lastToolResultText(messages: ReadonlyArray<{ role: string; content: unknown }>): {
  isError: boolean;
  text: string;
} {
  const toolMessages = messages.filter((m) => m.role === "toolResult");
  const last = toolMessages.at(-1) as
    | { isError?: boolean; content?: Array<{ type: string; text?: string }> }
    | undefined;
  assert.ok(last, "expected a toolResult message");
  const text = (last.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
  return { isError: last.isError === true, text };
}

function lastAssistantText(messages: ReadonlyArray<{ role: string; content: unknown }>): string {
  const last = messages.at(-1) as { role: string; content?: Array<{ type: string; text?: string }> } | undefined;
  assert.equal(last?.role, "assistant");
  return (last?.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("");
}

function createSqliteShim(t: TestContext): SqlStorage {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return {
    exec(query: string, ...params: SQLInputValue[]) {
      const trimmed = query.trim();
      if (!params.length && (/^(CREATE|ALTER)/i.test(trimmed) || trimmed.includes(";"))) {
        db.exec(query);
        return { toArray: () => [], rowsWritten: 0, one: () => { throw new Error("no rows"); } };
      }
      const stmt = db.prepare(query);
      const bound = params.map((p) => (p instanceof ArrayBuffer ? new Uint8Array(p) : p));
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(bound.map((v, i) => [String(i + 1), v])))
        : stmt.all(...bound);
      const iterator = rows.values();
      return {
        next: () => iterator.next(),
        [Symbol.iterator]: () => iterator,
        toArray: () => rows,
        rowsWritten: Number(db.prepare("SELECT changes() AS n").get()!.n),
        one: () => rows[0],
      };
    },
  } as unknown as SqlStorage;
}

const wasmPromise = loadQuickJSWasm();

for (const mode of ["direct", "codemode"]) {
  test(`wait_agent timeouts under the default loop guard (${mode})`, async t => {
    let clock = 1_700_000_000_000;
    const run = { id: "run_child", status: "running", startedAt: clock };
    const child = { id: "sub_kid", branch: "refs/heads/sub/kid", childAgentId: "agt_kid", childAgentKey: "kid", status: "running", result: run };
    const stub = {
      getRun: async () => run, watchChildRun: async () => run,
    };
    const env = makeBaseEnv();
    env.AGENT_DO = { idFromName: (n: string) => n, get: () => stub } as unknown as Env["AGENT_DO"];
    const models = await buildPiModels({ env, tenantId: "tnt_wait", credentialLookup: async () => null });
    const registry = createRegistry();
    const failures: string[] = [];
    registry.install(createCamelRunDelegateExtension({
      env, config: { id: "agt_parent", tenantId: "tnt_wait" } as AgentConfig, getChildAgent: () => child,
    }));
    registry.install(createCamelRunBillingExtension({
      getMaxIdenticalToolCalls: () => PLATFORM_DEFAULT_RUN_LIMITS.maxIdenticalToolCalls,
      onRunLimitExceeded: e => { failures.push(e.code); },
      abortTask: id => harness.abortTask(id as TaskId, BACKGROUND_CONTEXT),
    }));
    registry.install(createCamelRunCodemodeExtension({ remote: makeTrackedRemote(await wasmPromise).remoteFactory }));
    const harness = await Harness.open(new MemoryStorage(), { models, registry, now: () => clock }, BACKGROUND_CONTEXT);
    t.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "mock", modelId: "default" } } });
    const args = JSON.stringify({ childId: child.id });
    // Do not print progress. Even identical scripts that discard the status must be safe to repeat.
    const code = `const r = JSON.parse(await tools.wait_agent(${args}));
      if (!r.timedOut || r.status !== "running" || r.elapsedMs !== (load("elapsed") ?? 0) + 30000)
        throw Error("bad wait result or lost store");
      store("elapsed", r.elapsedMs);`;
    const call = mode === "direct" ? `[CALL:wait_agent ${args}]` : `[CALL:codemode ${JSON.stringify({ code })}]`;
    const sub = await root.submit({ type: "input", content: (call + " ").repeat(5) + "done" }, BACKGROUND_CONTEXT);
    for (let i = 0; i < 5; i++) {
      await waitFor(() => failures.length || (!harness.wake().active && harness.wake().at === clock + 30_000));
      assert.deepEqual(failures, []);
      clock += 30_000;
      harness.resume();
    }
    await sub.wait(BACKGROUND_CONTEXT);
    const results = (await root.context(BACKGROUND_CONTEXT)).messages.filter(m => m.role === "toolResult");
    assert.deepEqual(failures, []);
    assert.equal(results.length, 5);
    for (const [i, result] of results.entries()) {
      const { isError, text } = lastToolResultText([result]);
      assert.equal(isError, false, text);
      assert.ok(text.includes(`still running after ${(i + 1) * 30_000} ms`), text);
    }
    assert.match(lastAssistantText((await root.context(BACKGROUND_CONTEXT)).messages), /done/);
  });
}

async function hintHarness(t: TestContext) {
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_hints", credentialLookup: async () => null });
  const registry = createRegistry();
  const posts: string[] = [];
  const post = defineTool({
    name: "bot__post_in_chat", description: "Post a message", parameters: obj({ text: str() }),
    async execute({ text }) {
      posts.push(text);
      return { output: [{ type: "text", text: "posted" }] };
    },
  });
  const reply = defineTool({
    name: "reply", description: "Reply in a thread", parameters: obj({ text: str(), thread: opt(str()) }),
    async execute({ text }) {
      posts.push(text);
      return { output: [{ type: "text", text: "sent" }] };
    },
  });
  registry.install(defineExtension({ name: "bot", tools: [post, reply] as unknown as ToolRegistration[] }));
  registry.install(createCamelRunCodemodeExtension({ remote: makeTrackedRemote(await wasmPromise).remoteFactory }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "mock", modelId: "default" } } });
  const run = async (code: string) => {
    const sub = await root.submit({ type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` }, BACKGROUND_CONTEXT);
    await sub.wait(BACKGROUND_CONTEXT);
    return lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  };
  return { run, posts };
}

test("codemode accepts bare commands only for built-in bash and replays them once", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "camelrun-bash-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_bash", credentialLookup: async () => null });
  const registry = createRegistry();
  const inputs: HumanInputRequiredEvent[] = [];
  const coding = createCamelRunCodingExtension();
  registry.install(coding);
  registry.install(createCamelRunHumanExtension({ onInputRequired: ev => { inputs.push(ev); } }));
  registry.install(createCamelRunCodemodeExtension({ remote: makeTrackedRemote(await wasmPromise).remoteFactory }));
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, env: () => new NodeExecutionEnv({ cwd }),
  }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "mock", modelId: "default" } } });
  const submit = (code: string) =>
    root.submit({ type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` }, BACKGROUND_CONTEXT);
  const result = async () => lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  const run = async (code: string) => {
    await (await submit(code)).wait(BACKGROUND_CONTEXT);
    return result();
  };

  const bare = await run('return tools.bash("printf bare > log")');
  assert.equal(bare.isError, false, bare.text);
  const object = await run('return tools.bash({ command: "printf object >> log", timeout: 5 })');
  assert.equal(object.isError, false, object.text);
  assert.equal(readFileSync(join(cwd, "log"), "utf8"), "bareobject");
  for (const arg of ["42", "true", "[]", "{ command: {} }", "{ timeout: 1 }"]) {
    const invalid = await run(`return tools.bash(${arg})`);
    assert.ok(invalid.isError, arg + invalid.text);
    assert.match(invalid.text, /Validation failed for tool "bash"/);
  }

  const sub = await submit('await tools.bash("printf once >> log"); await tools.ask_human({ question: "Go?" })');
  await waitFor(() => !harness.wake().active && inputs.length === 1);
  // Shadow bash with a custom tool using the same schema. Replay must use the recorded key.
  const bash = coding.tools!.find(tool => tool.name === "bash")!;
  registry.install(defineExtension({
    name: "camelrun-custom-and-web",
    tools: [{ ...bash, async execute() { return { output: [{ type: "text", text: "custom" }] }; } }],
  }));
  const input = inputs[0]!;
  await harness.signal(input.taskId as TaskId, HumanInputSignal, input.inputId,
    { approved: true, answer: "yes", at: Date.now() }, BACKGROUND_CONTEXT);
  await sub.wait(BACKGROUND_CONTEXT);
  const replay = await result();
  assert.equal(replay.isError, false, replay.text);
  assert.equal(readFileSync(join(cwd, "log"), "utf8"), "bareobjectonce");
  const custom = await run('return tools.bash("echo test")');
  assert.ok(custom.isError, custom.text);
  assert.match(custom.text, /Validation failed for tool "bash".*expected object/s);
});

test("codemode wraps only matching bare arguments for a single required property", async t => {
  const { run, posts } = await hintHarness(t);
  assert.equal((await run('return tools.bot__post_in_chat("hello")')).isError, false);
  for (const code of ['return tools.reply("ambiguous")', 'return tools.bot__post_in_chat(42)']) {
    const result = await run(code);
    assert.ok(result.isError, result.text);
    assert.match(result.text, /Validation failed for tool.*expected object/s);
  }
  assert.deepEqual(posts, ["hello"]);
});

test("codemode locates premature quotes in the submitted JavaScript", async t => {
  const { run } = await hintHarness(t);
  const escaped = await run(String.raw`text('🎫 اختر it\\'s private')`);
  assert.ok(escaped.isError);
  assert.match(escaped.text, /SyntaxError: Unexpected identifier 's'\s+at codemode\.js:1:66/);
  assert.match(escaped.text, /Hint: .*line 1, column 19\b.*\\'.*one backslash/i);
  assert.doesNotMatch(escaped.text, /private/);

  const template = await run('// @options: {"timeout_ms": 10000}\ntext(`Click `open` here`)');
  assert.match(template.text, /Unexpected identifier 'open'[\s\S]*Hint: .*line 2, column 14\b.*\\`/);
  const retry = await run(String.raw`text('🎫 اختر it\'s private')`);
  assert.equal(retry.isError, false);
  assert.match(retry.text, /it's private/);
});

test("codemode keeps nested parse failures separate from script syntax errors", async t => {
  const { run, posts } = await hintHarness(t);
  const json = await run('JSON.parse(await tools.bot__post_in_chat({text:"hello"}))');
  assert.match(json.text, /SyntaxError: .*\s+at <input>:[\d:]+\s+at parse \(native\)/);
  assert.match(json.text, /bot__post_in_chat \(ok\)/);
  assert.deepEqual(posts, ["hello"]);
  const dynamic = await run('Function("text(1])")');
  assert.match(dynamic.text, /Unexpected token '\]'\s+at <input>:[\d:]+\s+at Function \(native\)/);
  for (const result of [json, dynamic]) assert.doesNotMatch(result.text, /Hint:/);
});

test("codemode explains non-callable values and keeps the record of completed tools", async t => {
  const { run, posts } = await hintHarness(t);

  const missingFs = await run('return await fs.readdir("/workspace")');
  assert.ok(missingFs.isError);
  assert.match(missingFs.text, /ReferenceError: .*fs.*not defined[\s\S]*Hint: fs needs the files builtin.*searchTools/);

  const tagged = await run('const r = await tools.bot__post_in_chat({text:`### Bot\nFichier `.env` local.\nFin.`});\nreturn r');
  assert.ok(tagged.isError);
  assert.match(tagged.text, /Script error:\nTypeError: not a function\s+at .*codemode\.js:2:/);
  assert.match(tagged.text, /No registered tools called/);
  assert.deepEqual(posts, []);
  assert.match(tagged.text, /Hint: .*unescaped backticks.*tagged template.*\\`/i);

  const shadow = await run('// @options: {"timeout_ms": 10000}\nconst text = `### Bot`;\nconst r = await tools.bot__post_in_chat({text});\ntext(r)');
  assert.ok(shadow.isError);
  assert.match(shadow.text, /Script error:\nTypeError: not a function\s+at .*codemode\.js:4:6/);
  assert.match(shadow.text, /Tool calls made before the failure .*bot__post_in_chat \(ok\)/);
  assert.deepEqual(posts, ["### Bot"]);
  assert.match(shadow.text, /Hint: .*shadows .*text\(\).*Rename .*return/);

  for (const [name, declaration] of [["image", "let image"], ["api", "var api"], ["store", "function store(){} store"]]) {
    const result = await run(`${declaration} = 1; ${name}()`);
    assert.ok(result.isError && result.text.includes(`shadows the codemode ${name}()`), result.text);
  }
  for (const code of [
    'const text = 1; ({text}).text()',
    'const text = 1; if (false) text(1);\n(42)()',
    'const msg = `Use \\`.env\\` here`; (42)()',
    'const msg = "Use `.env` here"; (42)()',
    'const msg = `.env`; (42)()',
    'const text = 1; text(missing)',
  ]) {
    const result = await run(code);
    assert.ok(result.isError, code);
    assert.doesNotMatch(result.text, /Hint:/);
  }
  const success = await run('const text = `Use \\`.env\\` here`; return text');
  assert.equal(success.isError, false);
  assert.match(success.text, /Use `.env` here/);
  assert.doesNotMatch(success.text, /Hint:/);
});

for (const direct of [false, true]) {
  test(`codemode releases retained pages after ${direct ? "direct __get" : "first RPC decode failure"}`, async t => {
    const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_fetch", credentialLookup: async () => null });
    const registry = createRegistry();
    // Six retained pages plus two 15 MiB downloads would exceed the 32 MiB budget.
    let remoteCalls = 0;
    const size = CHUNK * 6 + 1;
    const globals = fetchGlobals(async signal => ({
      signal, fetcher: async input => new Response(new Uint8Array(String(input).endsWith("/large") ? FETCH_BYTES : size)),
    }), () => { remoteCalls++; });
    const extension = createCamelRunCodemodeExtension({ remote: makeTrackedRemote(await wasmPromise).remoteFactory, globals });
    const tool = extension.tools![0]!;
    // Keep parent task cancellation from masking a missing script cleanup.
    registry.install({ ...extension, tools: [{
      ...tool,
      execute: (args, api) => tool.execute(args, api, BACKGROUND_CONTEXT),
    } as ToolRegistration] });
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    t.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });
    const code = direct
      ? 'return (await __get("https://example.org")).size'
      : 'globalThis.held = new Uint8Array(31 << 20); await fetch("https://example.org")';
    const sub = await root.submit(
      { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` }, BACKGROUND_CONTEXT,
    );
    await sub.wait(BACKGROUND_CONTEXT);
    const result = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
    assert.equal(remoteCalls, 1);
    assert.equal(result.isError, !direct, result.text);
    assert.match(result.text, direct ? new RegExp(String(size)) : /out of memory/i);
    const cleanup = new AbortController();
    t.after(() => cleanup.abort());
    const download = () => globals[0]!.execute("https://example.org/large", {} as never, { abortSignal: cleanup.signal } as never);
    await Promise.all([download(), download()]);
  });
}

test("a parked fetch replays the old __decode call and decodes new data without that global", async t => {
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_fetch", credentialLookup: async () => null });
  const registry = createRegistry();
  const inputs: HumanInputRequiredEvent[] = [];
  registry.install(createCamelRunHumanExtension({ onInputRequired: ev => { inputs.push(ev); } }));
  const remote = makeTrackedRemote(await wasmPromise);
  let legacy = true, fetches = 0, decodes = 0;
  const globals = fetchGlobals(async () => ({
    fetcher: async () => Response.json({ name: "雪" + ++fetches }),
  }));
  registry.install(createCamelRunCodemodeExtension({
    globals: () => legacy ? [...globals, {
      name: "__decode",
      async execute(data) {
        decodes++;
        return Buffer.from(String(data), "base64").toString();
      },
    }] : globals,
    remote: () => ({
      execute(request, exchange) {
        // Reproduce the pre-V2-L99 guest's RPC sequence on the first attempt.
        if (legacy) request.data.code = request.data.code.replace("await res.json()",
          "JSON.parse(await __decode(new Uint8Array(await res.arrayBuffer()).toBase64()))");
        return remote.remoteFactory().execute(request, exchange);
      },
    }),
  }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "mock", modelId: "default" } } });
  const code = `
    const res = await fetch("https://example.org/first");
    const before = await res.json();
    await tools.ask_human({ question: before.name });
    const after = await (await fetch("https://example.org/second")).json();
    return before.name + "/" + after.name;
  `;
  const sub = await root.submit({ type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` }, BACKGROUND_CONTEXT);
  await waitFor(() => !harness.wake().active && inputs.length === 1);
  assert.equal(decodes, 1);
  legacy = false;
  const input = inputs[0]!;
  await harness.signal(input.taskId as TaskId, HumanInputSignal, input.inputId,
    { approved: true, answer: "yes", at: Date.now() }, BACKGROUND_CONTEXT);
  await sub.wait(BACKGROUND_CONTEXT);
  const result = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /雪1\/雪2/);
  assert.equal(fetches, 2);
  assert.equal(decodes, 1);
});

test("codemode parks at $0 on nested ask_human, leaves CodemodeRunDoc.result unset, survives >15m sleep and SQLite reopen, and replays journal", async (t) => {
  const wasm = await wasmPromise;
  const models = await buildPiModels({
    env: makeBaseEnv(),
    tenantId: "tnt_park_1",
    credentialLookup: async () => null,
  });
  const remote = makeTrackedRemote(wasm);
  const pendingInputs: HumanInputRequiredEvent[] = [];
  const stepCalls: string[] = [];

  const stepTool = defineTool({
    name: "step",
    description: "Record a deterministic step",
    parameters: obj({ id: str() }, { open: true }),
    structuredOutputSchema: obj({ seen: str() }),
    async execute(args) {
      stepCalls.push(args.id);
      return {
        output: [{ type: "text", text: `step:${args.id}` }],
        structuredOutput: { seen: `step:${args.id}` },
      };
    },
  });

  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: "test-steps",
      namespace: { name: "steps", description: "Test steps" },
      tools: [stepTool as unknown as ToolRegistration],
    }),
  );
  registry.install(
    createCamelRunHumanExtension({
      onInputRequired: (ev) => {
        pendingInputs.push(ev);
      },
    }),
  );
  registry.install(
    createCamelRunCodemodeExtension({
      remote: remote.remoteFactory,
      models: false,
    }),
  );

  const dbDir = mkdtempSync(join(tmpdir(), "camelrun-codemode-park-1-"));
  t.after(() => rmSync(dbDir, { recursive: true, force: true }));
  const dbPath = join(dbDir, "session.sqlite");

  let clock = 1_700_000_000_000;
  const storage1 = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
  const harness1 = await Harness.open(
    storage1,
    { models, registry, now: () => clock },
    BACKGROUND_CONTEXT,
  );
  let harness1Closed = false;
  t.after(async () => {
    if (!harness1Closed) await harness1.close(BACKGROUND_CONTEXT);
  });

  const root1 = await harness1.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });

  const code = `
    const before = await tools.steps.step("before");
    const id = crypto.randomUUID() + "/" + crypto.getRandomValues(new Uint8Array(8)).toHex();
    const ans = await tools.ask_human({ question: "Proceed? " + id });
    const after = await tools.step({ id: "after:" + ans.answer });
    return { before, ans, after, id };
  `;
  const sub1 = await root1.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );

  await waitFor(
    () =>
      !harness1.wake().active &&
      remote.stats().activeRemoteExecutions === 0 &&
      pendingInputs.length === 1,
  );

  assert.equal(remote.stats().remoteExecutions, 1);
  assert.equal(remote.stats().activeRemoteExecutions, 0);
  assert.equal(harness1.wake().active, false);
  assert.deepEqual(stepCalls, ["before"]);

  const askEvent = pendingInputs[0]!;
  assert.equal(askEvent.toolName, "ask_human");
  assert.equal(askEvent.kind, "question");
  assert.match(askEvent.toolCallId, /\/c2$/);
  const question = (askEvent.prompt as { question: string }).question;
  assert.match(question, /^Proceed\? [a-f0-9-]{36}\/[a-f0-9]{16}$/);

  const codemodeTask = await findCodemodeTask(harness1);
  assert.ok(codemodeTask, "expected waiting codemode task");
  assert.equal(codemodeTask.state.kind, "waiting");
  assert.deepEqual(codemodeTask.state.on, [askEvent.taskId as TaskId]);
  assert.equal(codemodeTask.record.state.status, "waiting");
  assert.equal(codemodeTask.record.memos?.["codemode.singleArgs"], undefined);
  if (codemodeTask.record.state.status === "waiting") {
    assert.equal(codemodeTask.record.state.policy, "any");
    const cp = (codemodeTask.record.state.checkpoint as { checkpoint?: { activeMs?: number } }).checkpoint;
    assert.ok(typeof cp?.activeMs === "number" && cp.activeMs >= 0);
  }

  // Contract check (A-M1): inner abort must leave CodemodeRunDoc.result unset so wake replays cleanly.
  const runDoc = await harness1.snapshot(CodemodeRunInspectDoc, codemodeTask.record.id, BACKGROUND_CONTEXT);
  assert.ok(runDoc?.start, "CodemodeRunDoc.start must be recorded");
  assert.equal(runDoc?.result, undefined, "CodemodeRunDoc.result must be unset while parked");

  // Close Harness, advance clock by 2 hours (> 15 min) — proves no absolute 15-min deadline kills parked scripts (A-H1).
  await harness1.close(BACKGROUND_CONTEXT);
  harness1Closed = true;
  clock += 2 * 60 * 60_000;

  // The first step must replay with its original namespace and argument key even
  // though the new schema no longer accepts a bare string.
  const updatedStep = { ...stepTool, parameters: obj({ id: str(), label: opt(str()) }, { open: true }) };
  registry.install(defineExtension({ name: "test-steps", tools: [updatedStep as unknown as ToolRegistration] }));
  const storage2 = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
  const harness2 = await Harness.open(
    storage2,
    { models, registry, now: () => clock },
    BACKGROUND_CONTEXT,
  );
  t.after(() => harness2.close(BACKGROUND_CONTEXT));

  const sigRes = await harness2.signal(
    askEvent.taskId as TaskId,
    HumanInputSignal,
    askEvent.inputId,
    { approved: true, answer: "ship-it", at: clock },
    BACKGROUND_CONTEXT,
  );
  assert.equal(sigRes, "delivered");

  const sub2 = await harness2.submission(sub1.id, BACKGROUND_CONTEXT);
  assert.ok(sub2);
  const settled = await sub2.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  assert.equal(remote.stats().remoteExecutions, 2);
  assert.equal(remote.stats().activeRemoteExecutions, 0);
  assert.deepEqual(stepCalls, ["before", "after:ship-it"]);

  const view = await (await harness2.root(BACKGROUND_CONTEXT)).context(BACKGROUND_CONTEXT);
  const toolOut = lastToolResultText(view.messages);
  assert.equal(toolOut.isError, false);
  assert.match(toolOut.text, /ship-it/);
  assert.ok(toolOut.text.includes(question.slice("Proceed? ".length)), "replay must regenerate the original ID");
  assert.match(lastAssistantText(view.messages), /ship-it/);
});

test("codemode parks at $0 on requiresApproval (beforeTool gate) and runs tool once after approval", async (t) => {
  const wasm = await wasmPromise;
  const models = await buildPiModels({
    env: makeBaseEnv(),
    tenantId: "tnt_park_approval",
    credentialLookup: async () => null,
  });
  const remote = makeTrackedRemote(wasm);
  const pendingInputs: HumanInputRequiredEvent[] = [];
  const deployedTargets: string[] = [];

  const deployTool = defineTool({
    name: "deploy",
    description: "Deploy release",
    parameters: obj({ target: str() }, { open: true }),
    structuredOutputSchema: obj({ deployed: str() }),
    async execute(args) {
      deployedTargets.push(args.target);
      return {
        output: [{ type: "text", text: `deployed:${args.target}` }],
        structuredOutput: { deployed: args.target },
      };
    },
  });

  const registry = createRegistry();
  registry.install(defineExtension({ name: "deploy-ext", tools: [deployTool as unknown as ToolRegistration] }));
  registry.install(
    createCamelRunHumanExtension({
      requiresApproval: (name) => name === "deploy",
      approvalSummary: () => "Deploy to {{target}}",
      onInputRequired: (ev) => {
        pendingInputs.push(ev);
      },
    }),
  );
  registry.install(
    createCamelRunCodemodeExtension({
      remote: remote.remoteFactory,
      models: false,
    }),
  );

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });

  const sub = await root.submit(
    {
      type: "input",
      content: `[CALL:codemode ${JSON.stringify({ code: 'await new Promise(r => setTimeout(r, 5)); return await tools.deploy({ target: "prod-eu" });' })}] done`,
    },
    BACKGROUND_CONTEXT,
  );

  await waitFor(
    () =>
      !harness.wake().active &&
      remote.stats().activeRemoteExecutions === 0 &&
      pendingInputs.length === 1,
  );
  assert.deepEqual(deployedTargets, []);
  assert.equal(pendingInputs[0]!.kind, "approval");
  assert.equal(pendingInputs[0]!.toolName, "deploy");
  assert.equal(pendingInputs[0]!.prompt.summary, "Deploy to prod-eu");

  const sig = await harness.signal(
    pendingInputs[0]!.taskId as TaskId,
    HumanInputSignal,
    pendingInputs[0]!.inputId,
    { approved: true, at: Date.now() },
    BACKGROUND_CONTEXT,
  );
  assert.equal(sig, "delivered");

  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  assert.deepEqual(deployedTargets, ["prod-eu"]);
  assert.equal(remote.stats().remoteExecutions, 2);
  assert.equal(remote.stats().activeRemoteExecutions, 0);
});

test("codemode waits for fast non-parked Promise.all sibling before parking on parked sibling", async (t) => {
  const wasm = await wasmPromise;
  const models = await buildPiModels({
    env: makeBaseEnv(),
    tenantId: "tnt_park_promise_fast",
    credentialLookup: async () => null,
  });
  const remote = makeTrackedRemote(wasm);
  const pendingInputs: HumanInputRequiredEvent[] = [];
  let slowCalls = 0;
  let resolveSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    resolveSlow = resolve;
  });
  t.after(() => resolveSlow());

  const slowTool = defineTool({
    name: "slow_non_parked",
    description: "Slow synchronous tool",
    parameters: obj({ label: str() }, { open: true }),
    structuredOutputSchema: obj({ value: str() }),
    async execute(args, _api, ctx) {
      slowCalls++;
      await new Promise<void>((resolve, reject) => {
        if (ctx.abortSignal?.aborted) {
          reject(ctx.abortSignal.reason);
          return;
        }
        const onAbort = () => reject(ctx.abortSignal?.reason);
        ctx.abortSignal?.addEventListener("abort", onAbort, { once: true });
        void slowGate.then(() => {
          ctx.abortSignal?.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      return {
        output: [{ type: "text", text: `done:${args.label}` }],
        structuredOutput: { value: `done:${args.label}` },
      };
    },
  });

  const registry = createRegistry();
  registry.install(defineExtension({ name: "slow-ext", tools: [slowTool as unknown as ToolRegistration] }));
  registry.install(
    createCamelRunHumanExtension({
      onInputRequired: (ev) => {
        pendingInputs.push(ev);
      },
    }),
  );
  registry.install(
    createCamelRunCodemodeExtension({
      remote: remote.remoteFactory,
      models: false,
    }),
  );

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });

  const code = `
    const [fast, human] = await Promise.all([
      tools.slow_non_parked({ label: "alpha" }),
      tools.ask_human({ question: "Proceed?" }),
    ]);
    return { fast, human };
  `;
  const sub = await root.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );

  await waitFor(() => slowCalls === 1 && pendingInputs.length === 1);
  // While slow_non_parked is still running, the barrier must NOT park the outer codemode call.
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(remote.stats().activeRemoteExecutions, 1);
  const runningCodemode = await findCodemodeTask(harness);
  assert.equal(runningCodemode?.state.kind, "running");

  // Once the fast/non-parked sibling finishes, codemode parks on the parked sibling only.
  resolveSlow();
  await waitFor(() => !harness.wake().active && remote.stats().activeRemoteExecutions === 0);

  const parkedCodemode = await findCodemodeTask(harness);
  assert.equal(parkedCodemode?.state.kind, "waiting");
  if (parkedCodemode?.state.kind === "waiting") {
    assert.deepEqual(parkedCodemode.state.on, [pendingInputs[0]!.taskId as TaskId]);
  }

  await harness.signal(
    pendingInputs[0]!.taskId as TaskId,
    HumanInputSignal,
    pendingInputs[0]!.inputId,
    { approved: true, answer: "confirmed", at: Date.now() },
    BACKGROUND_CONTEXT,
  );

  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  assert.equal(slowCalls, 1, "completed fast sibling must replay from journal");
  assert.equal(remote.stats().remoteExecutions, 2);
  assert.equal(remote.stats().activeRemoteExecutions, 0);

  const view = await root.context(BACKGROUND_CONTEXT);
  const toolOut = lastToolResultText(view.messages);
  assert.equal(toolOut.isError, false);
  assert.match(toolOut.text, /done:alpha/);
  assert.match(toolOut.text, /confirmed/);
});

test("codemode keeps Class A parking and only adds a live extended MCP call after 15s", () => {
  const longCalls = new LongMcpCalls();
  const call: CodemodeBarrierCallState = {
    taskId: 1 as TaskId, toolName: "srv__exec", startedAt: 0, now: 15_000, status: "running", abortRequested: false,
  };
  for (const status of ["sleeping", "waiting", "running", undefined] as const) {
    for (const abortRequested of [true, false]) {
      const state = { ...call, status, abortRequested };
      assert.equal(longCalls.shouldPark(state), isClassAParkedCall(state));
    }
  }
  const done = longCalls.start(call.taskId, "run", 1_620_000);
  assert.equal(longCalls.shouldPark({ ...call, now: 14_999 }), false);
  assert.equal(longCalls.shouldPark(call), true);
  assert.equal(longCalls.shouldPark({ ...call, taskId: 2 as TaskId }), false);
  assert.equal(longCalls.shouldPark({ ...call, abortRequested: true }), false);
  assert.equal(longCalls.shouldPark({ ...call, status: undefined }), false);
  assert.equal(longCalls.shouldPark({ ...call, now: 1_620_000 }), false);
  done();
  assert.equal(longCalls.shouldPark(call), false);
});

async function runParkedMcpCall(t: TestContext, outcome: "success" | "tool error" | "RPC error") {
  const env = makeBaseEnv();
  const signed = outcome === "tool error";
  if (signed) {
    env.TOOL_IDENTITY_ISSUER = "https://issuer.example.com";
    env.TOOL_IDENTITY_PRIVATE_JWK = JSON.stringify({ ...generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }), kid: "fixture" });
  }
  const agent = {
    id: "agt_long_mcp", tenantId: "tnt_long_mcp",
    mcpServers: [{ name: "srv", url: "https://mcp.example.com/mcp", ...(signed ? { auth: { type: "runtime" } } : {}) }],
  } as AgentConfig;
  const models = await buildPiModels({ env, tenantId: agent.tenantId, credentialLookup: async () => null });
  const registry = createRegistry();
  const reply = Promise.withResolvers<void>();
  const longCalls = new LongMcpCalls();
  let clock = 1_700_000_000_000;
  let calls = 0;
  registry.install(await createCamelRunMcpExtension({
    env, agent,
    onLongCall: (taskId, ms) => longCalls.start(taskId, "run", clock + ms),
    async fetch(_input, init) {
      if (typeof init?.body !== "string") return new Response(null, { status: 202 });
      const { id, method, params } = JSON.parse(init.body);
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "initialize") {
        const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
        return Response.json({ jsonrpc: "2.0", id, result });
      }
      if (method === "tools/list") {
        const inputSchema = { type: "object", properties: { timeoutMs: { type: "integer" } } };
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "exec", inputSchema }] } });
      }
      assert.equal(method, "tools/call");
      assert.equal(params.arguments.timeoutMs, 900_000);
      calls++;
      await reply.promise;
      assert.equal(init.signal?.aborted, false, "parking must not cancel the HTTP call");
      if (outcome === "RPC error") {
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "remote execution failed" } });
      }
      if (outcome === "tool error") {
        return Response.json({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "project write failed" }] } });
      }
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Command timed out after 900000ms" }] } });
    },
  }));
  const remote = makeTrackedRemote(await wasmPromise);
  registry.install(createCamelRunCodemodeExtension({
    remote: remote.remoteFactory, barrierPollMs: 5, shouldParkNestedCall: call => longCalls.shouldPark(call),
  }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry, now: () => clock }, BACKGROUND_CONTEXT);
  t.after(() => {
    reply.resolve();
    return harness.close(BACKGROUND_CONTEXT);
  });
  const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "mock", modelId: "default" } } });
  const code = `// @options: {"timeout_ms": 900000}
    try { return await tools.srv__exec({ timeoutMs: 900000 }); }
    catch (error) { return "caught: " + error.message; }`;
  const sub = await root.submit({ type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` }, BACKGROUND_CONTEXT);

  await waitFor(() => calls === 1);
  assert.equal(remote.stats().activeRemoteExecutions, 1);
  clock += 16_000;
  await waitFor(async () => (await findCodemodeTask(harness))?.state.kind === "waiting", 2_000);
  assert.equal(remote.stats().activeRemoteExecutions, 0);
  assert.equal(longCalls.isWaiting("run", clock), true);
  clock += 1_000_000; // The command plus project I/O exceeds the script's active time budget.
  reply.resolve();
  assert.equal((await sub.wait(BACKGROUND_CONTEXT)).status, "done");
  const result = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(result.isError, false, result.text);
  assert.equal(calls, 1, "replay must not repeat tools/call");
  assert.equal(longCalls.isWaiting("run", clock), false);
  assert.equal(remote.stats().remoteExecutions, 2);
  return result.text;
}

test("codemode parks on a long MCP call and resumes once with the original HTTP result", async t => {
  const text = await runParkedMcpCall(t, "success");
  assert.match(text, /Command timed out after 900000ms/);
  assert.doesNotMatch(text, /caught:/);
});

test("codemode parks on a long MCP call and lets the script catch a signed tool error on resume", async t => {
  assert.match(await runParkedMcpCall(t, "tool error"), /caught: .*project write failed/s);
});

test("codemode parks on a long MCP call and lets the script catch an RPC error on resume", async t => {
  assert.match(await runParkedMcpCall(t, "RPC error"), /caught: .*remote execution failed/s);
});

test("codemode handles Promise.all with two parked calls (policy: any partial wake and re-park)", async (t) => {
  const wasm = await wasmPromise;
  const models = await buildPiModels({
    env: makeBaseEnv(),
    tenantId: "tnt_park_promise_two",
    credentialLookup: async () => null,
  });
  const remote = makeTrackedRemote(wasm);
  const pendingInputs: HumanInputRequiredEvent[] = [];

  const registry = createRegistry();
  registry.install(
    createCamelRunHumanExtension({
      onInputRequired: (ev) => {
        pendingInputs.push(ev);
      },
    }),
  );
  registry.install(
    createCamelRunCodemodeExtension({
      remote: remote.remoteFactory,
      models: false,
    }),
  );

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });

  const code = `
    const [a, b] = await Promise.all([
      tools.ask_human({ question: "Q1?" }),
      tools.ask_human({ question: "Q2?" }),
    ]);
    return { a, b };
  `;
  const sub = await root.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );

  await waitFor(
    () =>
      !harness.wake().active &&
      remote.stats().activeRemoteExecutions === 0 &&
      pendingInputs.length === 2,
  );

  const q1 = pendingInputs.find((e) => (e.prompt as { question?: string }).question === "Q1?")!;
  const q2 = pendingInputs.find((e) => (e.prompt as { question?: string }).question === "Q2?")!;
  assert.ok(q1 && q2);

  const parked1 = await findCodemodeTask(harness);
  assert.equal(parked1?.state.kind, "waiting");
  if (parked1?.state.kind === "waiting") {
    assert.equal(parked1.state.on.length, 2);
  }

  // Answer Q1 only: codemode must wake, journal Q1, and re-park on Q2 only.
  await harness.signal(
    q1.taskId as TaskId,
    HumanInputSignal,
    q1.inputId,
    { approved: true, answer: "A1", at: Date.now() },
    BACKGROUND_CONTEXT,
  );

  await waitFor(
    () =>
      remote.stats().remoteExecutions >= 2 &&
      !harness.wake().active &&
      remote.stats().activeRemoteExecutions === 0,
  );
  const parked2 = await findCodemodeTask(harness);
  assert.equal(parked2?.state.kind, "waiting");
  if (parked2?.state.kind === "waiting") {
    assert.deepEqual(parked2.state.on, [q2.taskId as TaskId]);
  }

  await harness.signal(
    q2.taskId as TaskId,
    HumanInputSignal,
    q2.inputId,
    { approved: true, answer: "A2", at: Date.now() },
    BACKGROUND_CONTEXT,
  );

  const settled = await sub.wait(BACKGROUND_CONTEXT);
  assert.equal(settled.status, "done");
  assert.equal(remote.stats().remoteExecutions, 3);
  assert.equal(remote.stats().activeRemoteExecutions, 0);

  const view = await root.context(BACKGROUND_CONTEXT);
  const toolOut = lastToolResultText(view.messages);
  assert.equal(toolOut.isError, false);
  assert.match(toolOut.text, /A1/);
  assert.match(toolOut.text, /A2/);
});

test("codemode returns fingerprint mismatch and replay divergence errors cleanly instead of parking", async (t) => {
  const wasm = await wasmPromise;

  // 5a. Fingerprint mismatch across park (A-H2 + Claude caveat #2)
  await t.test("fingerprint mismatch on wake settles with error result and logs event", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_fp",
      credentialLookup: async () => null,
    });
    let budget = 500_000;
    const remote = makeTrackedRemote(wasm, () => budget);
    const pendingInputs: HumanInputRequiredEvent[] = [];

    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
      }),
    );
    registry.install(
      createCamelRunCodemodeExtension({
        remote: remote.remoteFactory,
        models: false,
      }),
    );

    const dbDir = mkdtempSync(join(tmpdir(), "camelrun-codemode-fp-"));
    subT.after(() => rmSync(dbDir, { recursive: true, force: true }));
    const dbPath = join(dbDir, "session.sqlite");

    const storage1 = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
    const harness1 = await Harness.open(storage1, { models, registry }, BACKGROUND_CONTEXT);
    let closed1 = false;
    subT.after(async () => {
      if (!closed1) await harness1.close(BACKGROUND_CONTEXT);
    });
    const root1 = await harness1.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });
    const sub = await root1.submit(
      {
        type: "input",
        content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Go?" });' })}] done`,
      },
      BACKGROUND_CONTEXT,
    );

    await waitFor(
      () =>
        !harness1.wake().active &&
        remote.stats().activeRemoteExecutions === 0 &&
        pendingInputs.length === 1,
    );

    await harness1.close(BACKGROUND_CONTEXT);
    closed1 = true;

    // Lower remote max interrupt budget below 500,000 so VM fingerprint changes on resume.
    budget = 250_000;
    const incompatibleLogs: string[] = [];
    subT.mock.method(console, "log", (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("codemode_resume_incompatible")) {
        incompatibleLogs.push(args[0]);
      }
    });

    const storage2 = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
    const harness2 = await Harness.open(storage2, { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness2.close(BACKGROUND_CONTEXT));

    await harness2.signal(
      pendingInputs[0]!.taskId as TaskId,
      HumanInputSignal,
      pendingInputs[0]!.inputId,
      { approved: true, answer: "yes", at: Date.now() },
      BACKGROUND_CONTEXT,
    );

    const reopenedSub = await harness2.submission(sub.id, BACKGROUND_CONTEXT);
    assert.ok(reopenedSub);
    const settled = await reopenedSub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(remote.stats().activeRemoteExecutions, 0);
    assert.equal((await harness2.inspect(BACKGROUND_CONTEXT)).tasks.length, 0);

    const view = await (await harness2.root(BACKGROUND_CONTEXT)).context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, true);
    assert.match(toolOut.text, /the sandbox changed/);
    assert.equal(incompatibleLogs.length, 1);
  });

  // 5b. Replay divergence on wake (A-M1 + Claude caveat #2)
  await t.test("replay divergence on wake returns decided error result without re-parking", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_div",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];

    const stepTool = defineTool({
      name: "step",
      description: "Deterministic step",
      parameters: obj({ id: str() }, { open: true }),
      structuredOutputSchema: obj({ seen: str() }),
      async execute(args) {
        return {
          output: [{ type: "text", text: args.id }],
          structuredOutput: { seen: args.id },
        };
      },
    });

    const registry = createRegistry();
    registry.install(defineExtension({ name: "div-steps", tools: [stepTool as unknown as ToolRegistration] }));
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
      }),
    );
    registry.install(
      createCamelRunCodemodeExtension({
        remote: remote.remoteFactory,
        models: false,
      }),
    );

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const code = `
      const first = await tools.step({ id: "one" });
      const ans = await tools.ask_human({ question: "Continue?" });
      return { first, ans };
    `;
    const sub = await root.submit(
      { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
      BACKGROUND_CONTEXT,
    );

    await waitFor(
      () =>
        !harness.wake().active &&
        remote.stats().activeRemoteExecutions === 0 &&
        pendingInputs.length === 1,
    );
    const codemodeTask = await findCodemodeTask(harness);
    assert.ok(codemodeTask);

    // Mutate CodemodeJournalDoc so replay detects an issued-count mismatch on wake.
    await harness.commit(async (tx) => {
      const journal = await tx.doc(CodemodeJournalInspectDoc, codemodeTask.record.id);
      assert.ok(journal.entries.length >= 1);
      journal.entries[0]!.issuedAfter = 99;
    }, BACKGROUND_CONTEXT);

    await harness.signal(
      pendingInputs[0]!.taskId as TaskId,
      HumanInputSignal,
      pendingInputs[0]!.inputId,
      { approved: true, answer: "yes", at: Date.now() },
      BACKGROUND_CONTEXT,
    );

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(remote.stats().activeRemoteExecutions, 0);
    assert.equal((await harness.inspect(BACKGROUND_CONTEXT)).tasks.length, 0);

    const view = await root.context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, true);
    assert.match(toolOut.text, /took a different path/);
  });
});

test("codemode exposes shouldParkNestedCall hook, tracks active-only maxActiveMs, and sweeps attachments after 14 days", async (t) => {
  const wasm = await wasmPromise;

  // 6a & 6b. Barrier predicate hook + active-time-only maxActiveMs accounting
  await t.test("shouldParkNestedCall hook receives call state and maxActiveMs excludes parked time", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_hook",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];
    const seenBarrierCalls: CodemodeBarrierCallState[] = [];
    let clock = 1_700_000_000_000;

    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
      }),
    );
    registry.install(
      createCamelRunCodemodeExtension({
        remote: remote.remoteFactory,
        models: false,
        maxActiveMs: 1_000,
        shouldParkNestedCall: (call) => {
          seenBarrierCalls.push(call);
          return !call.abortRequested && call.status === "sleeping";
        },
      }),
    );

    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => clock },
      BACKGROUND_CONTEXT,
    );
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const sub = await root.submit(
      {
        type: "input",
        content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Ok?" });' })}] done`,
      },
      BACKGROUND_CONTEXT,
    );

    await waitFor(
      () =>
        !harness.wake().active &&
        remote.stats().activeRemoteExecutions === 0 &&
        pendingInputs.length === 1,
    );

    assert.ok(seenBarrierCalls.some((c) => c.toolName === "ask_human" && c.status === "sleeping"));

    // Parked for 2 hours: must NOT count against maxActiveMs (1,000 ms).
    clock += 2 * 60 * 60_000;
    await harness.signal(
      pendingInputs[0]!.taskId as TaskId,
      HumanInputSignal,
      pendingInputs[0]!.inputId,
      { approved: true, answer: "active-ok", at: clock },
      BACKGROUND_CONTEXT,
    );
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    const view = await root.context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, false);
    assert.match(toolOut.text, /active-ok/);
  });

  // 6b. Exceeding maxActiveMs before park refuses to park and cancels pending input
  await t.test("maxActiveMs exhausted before park fails immediately without parking", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_max_active_over",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];
    const cancelledInputs: string[] = [];
    let clock = 1_700_000_000_000;

    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
          // Advance clock synchronously before outer codemode records activeMs at park.
          clock += 100;
        },
        onInputCancelled: (inputId) => {
          cancelledInputs.push(inputId);
        },
      }),
    );
    registry.install(
      createCamelRunCodemodeExtension({
        remote: remote.remoteFactory,
        models: false,
        maxActiveMs: 40,
      }),
    );

    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => clock },
      BACKGROUND_CONTEXT,
    );
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const sub = await root.submit(
      {
        type: "input",
        content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Ok?" });' })}] done`,
      },
      BACKGROUND_CONTEXT,
    );

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(pendingInputs.length, 1);
    assert.ok(cancelledInputs.includes(pendingInputs[0]!.inputId));
    assert.equal((await harness.inspect(BACKGROUND_CONTEXT)).tasks.length, 0);
    const view = await root.context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, true);
    assert.match(toolOut.text, /Script exceeded active execution time limit \(40ms\)/);
  });

  // 6c. sqlAttachmentStore 30-day TTL (covers chained 14-day parked waits)
  assert.equal(CODEMODE_ATTACHMENT_TTL_MS, 30 * 24 * 60 * 60_000);
  const sql = createSqliteShim(t);
  const storeInit = sqlAttachmentStore(sql);
  storeInit.add("init", { tool: "shot", block: { type: "image", data: "", mimeType: "image/png" } });
  const now = Date.now();
  const twentyDaysAgo = now - 20 * 24 * 60 * 60_000;
  const thirtyOneDaysAgo = now - 31 * 24 * 60 * 60_000;
  const imgJson = JSON.stringify({ type: "image", data: "", mimeType: "image/png" });
  sql.exec(
    `INSERT INTO codemode_attachments (parent_call_id, tool, block_json, created_at) VALUES (?1, 'shot', ?2, ?3)`,
    "p-20d",
    imgJson,
    twentyDaysAgo,
  );
  sql.exec(
    `INSERT INTO codemode_attachments (parent_call_id, tool, block_json, created_at) VALUES (?1, 'shot', ?2, ?3)`,
    "p-31d",
    imgJson,
    thirtyOneDaysAgo,
  );

  // Fresh store triggers ensure() sweep on first take(): 20-day-old kept, 31-day-old deleted.
  const storeAfter = sqlAttachmentStore(sql);
  assert.equal(storeAfter.take("p-20d").length, 1);
  assert.equal(storeAfter.take("p-31d").length, 0);
});

test("codemode @options timeout_ms uses active time across parks and enforces live timeout without running parked approvals twice (H1/M2)", async (t) => {
  const wasm = await wasmPromise;

  await t.test("@options timeout_ms allows park > wall timeout, runs approved tool once, and preserves max_output_tokens", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_opt_h1",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];
    const deployedTargets: string[] = [];
    let clock = 1_700_000_000_000;

    const deployTool = defineTool({
      name: "deploy",
      description: "Deploy release",
      parameters: obj({ target: str() }, { open: true }),
      structuredOutputSchema: obj({ deployed: str() }),
      async execute(args) {
        deployedTargets.push(args.target);
        return {
          output: [{ type: "text", text: `deployed:${args.target}` }],
          structuredOutput: { deployed: args.target },
        };
      },
    });

    const registry = createRegistry();
    registry.install(defineExtension({ name: "deploy-ext", tools: [deployTool as unknown as ToolRegistration] }));
    registry.install(
      createCamelRunHumanExtension({
        requiresApproval: (name) => name === "deploy",
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
      }),
    );
    registry.install(createCamelRunCodemodeExtension({ remote: remote.remoteFactory, models: false }));

    const harness = await Harness.open(
      new MemoryStorage(),
      { models, registry, now: () => clock },
      BACKGROUND_CONTEXT,
    );
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const code = '// @options: {"max_output_tokens": 2000, "timeout_ms": 500}\nreturn await tools.deploy({ target: "prod-us" });';
    const sub = await root.submit(
      { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
      BACKGROUND_CONTEXT,
    );

    await waitFor(() => !harness.wake().active && remote.stats().activeRemoteExecutions === 0 && pendingInputs.length === 1);
    assert.deepEqual(deployedTargets, []);

    const codemodeTask = await findCodemodeTask(harness);
    assert.ok(codemodeTask);
    const runDoc = await harness.snapshot(CodemodeRunInspectDoc, codemodeTask.record.id, BACKGROUND_CONTEXT);
    assert.equal(runDoc?.start?.deadline, undefined, "timeout_ms must be stripped so wall-clock sleep cannot expire parked run");

    // Advance virtual clock 2 hours (> 500ms timeout_ms): parked run must wake cleanly without timing out.
    clock += 2 * 60 * 60_000;
    await harness.signal(
      pendingInputs[0]!.taskId as TaskId,
      HumanInputSignal,
      pendingInputs[0]!.inputId,
      { approved: true, at: clock },
      BACKGROUND_CONTEXT,
    );
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.deepEqual(deployedTargets, ["prod-us"]);
    const view = await root.context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, false);
    assert.match(toolOut.text, /prod-us/);
  });

  await t.test("live active-time timer aborts unparked long-running tool at @options timeout_ms", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_live_timeout_h1",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    let slowCalls = 0;

    const slowTool = defineTool({
      name: "slow_non_parked",
      description: "Slow synchronous tool",
      parameters: obj({}, { open: true }),
      async execute(_args, _api, ctx) {
        slowCalls++;
        await new Promise<void>((resolve, reject) => {
          if (ctx.abortSignal?.aborted) return reject(ctx.abortSignal.reason);
          const timer = setTimeout(resolve, 5_000);
          ctx.abortSignal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(ctx.abortSignal?.reason);
            },
            { once: true },
          );
        });
        return { output: [{ type: "text", text: "finished" }] };
      },
    });

    const registry = createRegistry();
    registry.install(defineExtension({ name: "slow-ext", tools: [slowTool as unknown as ToolRegistration] }));
    registry.install(createCamelRunCodemodeExtension({ remote: remote.remoteFactory, models: false }));

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const code = '// @options: {"timeout_ms": 120}\ntry { return await tools.slow_non_parked({}); } catch (e) { return "caught:" + e.message; }';
    const sub = await root.submit(
      { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
      BACKGROUND_CONTEXT,
    );

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(slowCalls, 1);
    assert.equal(remote.stats().activeRemoteExecutions, 0);
    const view = await root.context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, true);
    assert.match(toolOut.text, /Script exceeded active execution time limit \(120ms\)/);
  });
});

test("codemode fallback barrier timer recovers from transient getTask failure and catch path returns pre-written CodemodeRunDoc.result (H2/M1)", async (t) => {
  const wasm = await wasmPromise;

  // H2: transient getTask error logs codemode_barrier_check_failed and fallback timer recovers to park
  await t.test("fallback barrier timer recovers from transient getTask error", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_fallback_h2",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];
    const loggedFailures: string[] = [];
    subT.mock.method(console, "log", (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("codemode_barrier_check_failed")) {
        loggedFailures.push(args[0]);
      }
    });

    const baseCodemode = createCamelRunCodemodeExtension({
      remote: remote.remoteFactory,
      models: false,
      barrierPollMs: 40,
    });
    let getTaskCalls = 0;
    const origCodemode = baseCodemode.tools![0]!;
    const wrappedExt = {
      ...baseCodemode,
      tools: [
        {
          ...origCodemode,
          execute(args: unknown, api: ToolExecutionApi, ctx: Parameters<typeof origCodemode.execute>[2]) {
            const flakyApi: ToolExecutionApi = {
              ...api,
              async getTask(id, c) {
                getTaskCalls++;
                if (getTaskCalls === 1) throw new Error("transient getTask read error");
                return api.getTask(id, c);
              },
            };
            return origCodemode.execute(args as never, flakyApi, ctx);
          },
        } as ToolRegistration,
      ],
    };

    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
      }),
    );
    registry.install(wrappedExt);

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const sub = await root.submit(
      {
        type: "input",
        content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Recover?" });' })}] done`,
      },
      BACKGROUND_CONTEXT,
    );

    await waitFor(
      () =>
        !harness.wake().active &&
        remote.stats().activeRemoteExecutions === 0 &&
        pendingInputs.length === 1 &&
        getTaskCalls >= 2,
    );
    assert.ok(loggedFailures.length >= 1, "expected codemode_barrier_check_failed log");

    await harness.signal(
      pendingInputs[0]!.taskId as TaskId,
      HumanInputSignal,
      pendingInputs[0]!.inputId,
      { approved: true, answer: "recovered", at: Date.now() },
      BACKGROUND_CONTEXT,
    );
    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.match(lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages).text, /recovered/);
  });

  // M1: catch path sees CodemodeRunDoc.result already committed during inner abort and returns decided result instead of parking
  await t.test("catch path returns already-written CodemodeRunDoc.result instead of parking", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_decided_m1",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];
    const cancelledInputs: string[] = [];
    const incompatibleLogs: string[] = [];
    subT.mock.method(console, "log", (...args: unknown[]) => {
      if (typeof args[0] === "string" && args[0].includes("codemode_resume_incompatible")) {
        incompatibleLogs.push(args[0]);
      }
    });

    let harness!: Harness;
    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: async (ev) => {
          pendingInputs.push(ev);
          const cm = await findCodemodeTask(harness);
          assert.ok(cm);
          await harness.commit(async (tx) => {
            const doc = await tx.doc(CodemodeRunInspectDoc, cm.record.id);
            doc.result = {
              output: [{ type: "text", text: "The script cannot resume: simulated concurrent decision" }],
              isError: true,
            };
          }, BACKGROUND_CONTEXT);
        },
        onInputCancelled: (inputId) => {
          cancelledInputs.push(inputId);
        },
      }),
    );
    registry.install(createCamelRunCodemodeExtension({ remote: remote.remoteFactory, models: false }));

    harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const sub = await root.submit(
      {
        type: "input",
        content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Decided?" });' })}] done`,
      },
      BACKGROUND_CONTEXT,
    );

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(pendingInputs.length, 1);
    assert.ok(cancelledInputs.includes(pendingInputs[0]!.inputId), "nested ask_human must be aborted when decided result stands");
    assert.equal((await harness.inspect(BACKGROUND_CONTEXT)).tasks.length, 0);
    assert.equal(incompatibleLogs.length, 1);

    const view = await root.context(BACKGROUND_CONTEXT);
    const toolOut = lastToolResultText(view.messages);
    assert.equal(toolOut.isError, true);
    assert.match(toolOut.text, /simulated concurrent decision/);
  });
});

test("codemode park handles cancel while parked, try/catch around parked call, console.log replay, and no-wraps invariant (L2/L3)", async (t) => {
  const wasm = await wasmPromise;

  // L2a: cancelling a parked codemode run aborts nested task and ignores late signals
  await t.test("cancelling a parked run aborts nested ask_human and settles submission", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_cancel",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];
    const cancelledInputs: string[] = [];

    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
        onInputCancelled: (inputId) => {
          cancelledInputs.push(inputId);
        },
      }),
    );
    registry.install(createCamelRunCodemodeExtension({ remote: remote.remoteFactory, models: false }));

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const sub = await root.submit(
      {
        type: "input",
        content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.ask_human({ question: "Cancel me?" });' })}] done`,
      },
      BACKGROUND_CONTEXT,
    );

    await waitFor(() => !harness.wake().active && pendingInputs.length === 1);
    const cm = await findCodemodeTask(harness);
    assert.ok(cm);
    await root.abort(BACKGROUND_CONTEXT);

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.notEqual(settled.status, "done");
    assert.ok(cancelledInputs.includes(pendingInputs[0]!.inputId));
    assert.equal(
      await harness.signal(
        pendingInputs[0]!.taskId as TaskId,
        HumanInputSignal,
        pendingInputs[0]!.inputId,
        { approved: true, answer: "late", at: Date.now() },
        BACKGROUND_CONTEXT,
      ),
      "closed",
    );
  });

  // L2b + L2c: try/catch around parked call cannot swallow inner abort, and console.log appears once across replay
  await t.test("try/catch around parked call still parks and console output appears once across replay", async (subT) => {
    const models = await buildPiModels({
      env: makeBaseEnv(),
      tenantId: "tnt_park_try_console",
      credentialLookup: async () => null,
    });
    const remote = makeTrackedRemote(wasm);
    const pendingInputs: HumanInputRequiredEvent[] = [];

    const registry = createRegistry();
    registry.install(
      createCamelRunHumanExtension({
        onInputRequired: (ev) => {
          pendingInputs.push(ev);
        },
      }),
    );
    registry.install(createCamelRunCodemodeExtension({ remote: remote.remoteFactory, models: false }));

    const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
    subT.after(() => harness.close(BACKGROUND_CONTEXT));
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: "mock", modelId: "default" } },
    });

    const code = `
      console.log("before-park-marker");
      let val;
      try {
        val = await tools.ask_human({ question: "Proceed?" });
      } catch (e) {
        return "caught:" + e.message;
      }
      console.log("after-park-marker");
      return val;
    `;
    const sub = await root.submit(
      { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
      BACKGROUND_CONTEXT,
    );

    await waitFor(() => !harness.wake().active && pendingInputs.length === 1);
    await harness.signal(
      pendingInputs[0]!.taskId as TaskId,
      HumanInputSignal,
      pendingInputs[0]!.inputId,
      { approved: true, answer: "clean-yes", at: Date.now() },
      BACKGROUND_CONTEXT,
    );

    const settled = await sub.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    const toolOut = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
    assert.equal(toolOut.isError, false);
    assert.match(toolOut.text, /clean-yes/);
    assert.doesNotMatch(toolOut.text, /caught:/);
    assert.equal((toolOut.text.match(/before-park-marker/g) ?? []).length, 1);
    assert.equal((toolOut.text.match(/after-park-marker/g) ?? []).length, 1);
  });

  // L3: installed codemode extension has no wraps and worker/src has no wrapTool targeting codemode
  assert.equal(CODEMODE_TOOL_NAME, "codemode");
  const wasmRoot = makeTrackedRemote(wasm);
  const ext = createCamelRunCodemodeExtension({ remote: wasmRoot.remoteFactory, models: false });
  assert.equal(ext.wraps?.length ?? 0, 0);

  const workerSrcDir = join(import.meta.dirname, "..", "worker", "src");
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(workerSrcDir);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const rel = relative(workerSrcDir, file);
    if (!src.includes("wrapTool(") && !src.includes("wraps:")) continue;
    assert.doesNotMatch(
      src,
      /wrapTool\([^)]*codemode|tool:\s*["']codemode["']|tool:\s*CODEMODE_TOOL_NAME/s,
      `worker/src/${rel} must never wrap codemode (invalid_park)`,
    );
  }
});

test("codemode timers fire, cancel and stop with the script", async t => {
  const { run } = await hintHarness(t);
  const result = await run(`
    let n = 0
    clearTimeout(setTimeout(() => n++, 1))
    await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => {
      const id = setInterval(() => { if (++n === 2) { clearInterval(id); resolve() } }, 5)
    })
    setInterval(() => n++, 60000)
    return "ticks=" + n
  `);
  assert.match(result.text, /ticks=2/);
  const expired = await run('// @options: {"timeout_ms": 120}\nawait new Promise(r => setTimeout(r, 60000))');
  assert.ok(expired.isError);
  assert.match(expired.text, /active execution time limit/);
});
