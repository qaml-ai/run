import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { serveCodemodeRemote, type CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import {
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  type TaskId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { obj, str } from "@earendil-works/pi-schema";
import { fetchGlobals } from "../worker/src/pi/codemode-bytes.ts";
import { createCamelRunCodemodeExtension } from "../worker/src/pi/codemode-extension.ts";
import {
  createCamelRunHumanExtension,
  HumanInputSignal,
  type HumanInputRequiredEvent,
} from "../worker/src/pi/extensions.ts";
import { buildPiModels } from "../worker/src/pi/models.ts";
import {
  CODEMODE_JOURNAL_RECOVERY_BYTES,
  CODEMODE_NESTED_ARGS_BUDGET_BYTES,
  measureJournalBytes,
  memoryReplayBlobStore,
  progressNestedArgs,
  sqlReplayBlobStore,
} from "../worker/src/pi/codemode-replay-blobs.ts";
import type { Env } from "../worker/src/types.ts";

const CodemodeJournalInspectDoc = defineDoc<{
  entries: Array<{ id: number; global?: { name: string } }>;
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

function makeRemote(wasm: Awaited<ReturnType<typeof loadQuickJSWasm>>): () => CodemodeRemote {
  return () => ({
    async execute(request, exchange) {
      await serveCodemodeRemote(request, exchange, {
        wasm,
        maxInterruptBudget: 500_000,
        maxMemoryLimitBytes: 32 * 1024 * 1024,
      });
    },
  });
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

async function findCodemodeTask(harness: Harness) {
  const inspection = await harness.inspect(BACKGROUND_CONTEXT);
  return inspection.tasks.find(
    (tk) => tk.record.kind === "pi.tool" && (tk.record.input as { kind?: string }).kind === "model",
  ) ?? inspection.tasks.find((tk) => tk.record.kind === "pi.tool");
}

function createSqliteShim(db: DatabaseSync): SqlStorage {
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

test("replay blob helpers spill, hydrate, and keep large progress args out of copies", () => {
  const store = memoryReplayBlobStore();
  const payload = "x".repeat(20_000);
  store.put(7, 3, "outcome", JSON.stringify(payload));
  assert.equal(store.get(7, 3, "outcome"), JSON.stringify(payload));
  store.deleteTask(7);
  assert.equal(store.get(7, 3, "outcome"), undefined);
  const small = { path: "a.txt" };
  assert.equal(progressNestedArgs(small), small);
  const large = { content: "y".repeat(20_000) };
  assert.deepEqual(progressNestedArgs(large), { truncated: true, bytes: JSON.stringify(large).length });
});

test("journal size is measured from SQLite without loading revision bodies", (t: TestContext) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE pi_documents (
      id INTEGER PRIMARY KEY, kind TEXT, family INTEGER, key_value TEXT,
      scope_kind TEXT, owner_id INTEGER, created_at INTEGER, retired_at INTEGER, record TEXT
    );
    CREATE TABLE pi_document_revisions (
      document_id INTEGER, seq INTEGER, kind TEXT, version INTEGER, content TEXT,
      PRIMARY KEY (document_id, seq)
    );
    INSERT INTO pi_documents VALUES (1, 'pi.codemode.journal', 0, '', 'task', 42, 0, NULL, '{}');
    INSERT INTO pi_document_revisions VALUES (1, 1, 'base', 1, '{"entries":[]}');
  `);
  const sql = createSqliteShim(db);
  assert.equal(measureJournalBytes(sql, 42), '{"entries":[]}'.length);
  db.prepare(`UPDATE pi_document_revisions SET content = ?`).run("x".repeat(CODEMODE_JOURNAL_RECOVERY_BYTES + 10));
  assert.ok(measureJournalBytes(sql, 42) > CODEMODE_JOURNAL_RECOVERY_BYTES);
});

test("SQL blob store survives a new store over the same database", (t: TestContext) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const sql = createSqliteShim(db);
  sqlReplayBlobStore(sql).put(9, 1, "args", "\"hello\"");
  assert.equal(sqlReplayBlobStore(sql).get(9, 1, "args"), "\"hello\"");
  sqlReplayBlobStore(sql).deleteTask(9);
  assert.equal(sqlReplayBlobStore(sql).get(9, 1, "args"), undefined);
});

test("a large fetch journals stubs and the script still reads the bytes", async (t) => {
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_replay", credentialLookup: async () => null });
  const registry = createRegistry();
  const size = 1_500_000;
  const globals = fetchGlobals(async () => ({
    fetcher: async () => new Response(new Uint8Array(size).fill(7)),
  }));
  const inputs: HumanInputRequiredEvent[] = [];
  registry.install(createCamelRunHumanExtension({ onInputRequired: (ev) => { inputs.push(ev); } }));
  registry.install(createCamelRunCodemodeExtension({
    remote: makeRemote(await wasmPromise),
    globals,
  }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });
  const code = `const bytes = new Uint8Array(await (await fetch("https://example.org/blob")).arrayBuffer());
    await tools.ask_human({ question: "journal?" });
    return bytes.byteLength + ":" + bytes[0] + ":" + bytes[bytes.length - 1];`;
  const sub = await root.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );
  const started = Date.now();
  while (inputs.length === 0 && Date.now() - started < 15_000) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(inputs.length, 1);
  const task = await findCodemodeTask(harness);
  assert.ok(task);
  const journal = await harness.snapshot(CodemodeJournalInspectDoc, task.record.id as TaskId, BACKGROUND_CONTEXT);
  const encoded = JSON.stringify(journal);
  assert.ok(encoded.length < 50_000, `journal stayed large: ${encoded.length}`);
  assert.match(encoded, /__camelReplayBlob/);
  const ask = inputs[0]!;
  await harness.signal(ask.taskId as TaskId, HumanInputSignal, ask.inputId, {
    approved: true, answer: "yes", at: Date.now(),
  }, BACKGROUND_CONTEXT);
  await sub.wait(BACKGROUND_CONTEXT);
  const result = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, new RegExp(`${size}:7:7`));
});

test("nested write arguments over the script budget fail that call and a later script still runs", async (t) => {
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_budget", credentialLookup: async () => null });
  const registry = createRegistry();
  const writes: string[] = [];
  registry.install(defineExtension({
    name: "test-write",
    tools: [defineTool({
      name: "save",
      description: "Save a file",
      parameters: obj({ path: str(), content: str() }),
      execute: async (args) => {
        writes.push(args.path);
        return { output: [{ type: "text", text: "saved " + args.path }] };
      },
    }) as unknown as ToolRegistration],
  }));
  registry.install(createCamelRunCodemodeExtension({ remote: makeRemote(await wasmPromise) }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });
  const chunk = "z".repeat(1_000_000);
  const code = `
    const chunk = ${JSON.stringify(chunk)};
    const errors = [];
    for (let i = 0; i < 12; i++) {
      try { await tools.save({ path: "f" + i, content: chunk }); }
      catch (error) { errors.push(String(error)); break; }
    }
    return errors.join("\\n") || "unexpected success";
  `;
  const sub = await root.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );
  await sub.wait(BACKGROUND_CONTEXT);
  const result = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /Worker memory budget for replay/);
  assert.match(result.text, /fewer files per script/);
  assert.ok(writes.length >= 1 && writes.length < 12, `writes=${writes.length}`);
  assert.ok(writes.length * chunk.length < CODEMODE_NESTED_ARGS_BUDGET_BYTES + chunk.length);

  const next = await root.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code: 'return await tools.save({ path: "ok", content: "hi" })' })}] done` },
    BACKGROUND_CONTEXT,
  );
  await next.wait(BACKGROUND_CONTEXT);
  const follow = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(follow.isError, false, follow.text);
  assert.match(follow.text, /saved ok/);
});

test("a parked fetch resumes from spilled replay data", async (t) => {
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_park_fetch", credentialLookup: async () => null });
  const registry = createRegistry();
  const inputs: HumanInputRequiredEvent[] = [];
  registry.install(createCamelRunHumanExtension({ onInputRequired: (ev) => { inputs.push(ev); } }));
  const size = 900_000;
  registry.install(createCamelRunCodemodeExtension({
    remote: makeRemote(await wasmPromise),
    globals: fetchGlobals(async () => ({
      fetcher: async () => new Response(new Uint8Array(size).fill(9)),
    })),
  }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness.close(BACKGROUND_CONTEXT));
  const root = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });
  const code = `
    const bytes = new Uint8Array(await (await fetch("https://example.org/blob")).arrayBuffer());
    await tools.ask_human({ question: "keep going?" });
    return bytes.byteLength + ":" + bytes[0];
  `;
  const sub = await root.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );
  const started = Date.now();
  while (inputs.length === 0 && Date.now() - started < 15_000) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(inputs.length, 1);
  const ask = inputs[0]!;
  await harness.signal(ask.taskId as TaskId, HumanInputSignal, ask.inputId, {
    approved: true, answer: "yes", at: Date.now(),
  }, BACKGROUND_CONTEXT);
  await sub.wait(BACKGROUND_CONTEXT);
  const result = lastToolResultText((await root.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(result.isError, false, result.text);
  assert.match(result.text, new RegExp(`${size}:9`));
});

test("recovery refuses an oversized leftover journal without loading it into the script", async (t) => {
  const models = await buildPiModels({ env: makeBaseEnv(), tenantId: "tnt_recover", credentialLookup: async () => null });
  const registry = createRegistry();
  const inputs: HumanInputRequiredEvent[] = [];
  registry.install(createCamelRunHumanExtension({ onInputRequired: (ev) => { inputs.push(ev); } }));
  const dbDir = mkdtempSync(join(tmpdir(), "camelrun-codemode-replay-"));
  t.after(() => rmSync(dbDir, { recursive: true, force: true }));
  const dbPath = join(dbDir, "session.sqlite");
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  const sql = createSqliteShim(db);
  registry.install(createCamelRunCodemodeExtension({
    remote: makeRemote(await wasmPromise),
    sql,
  }));
  const storage1 = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
  const harness1 = await Harness.open(storage1, { models, registry }, BACKGROUND_CONTEXT);
  const root1 = await harness1.root(BACKGROUND_CONTEXT, {
    agent: { model: { provider: "mock", modelId: "default" } },
  });
  const code = `await tools.ask_human({ question: "pause" }); return "resumed";`;
  const sub1 = await root1.submit(
    { type: "input", content: `[CALL:codemode ${JSON.stringify({ code })}] done` },
    BACKGROUND_CONTEXT,
  );
  const started = Date.now();
  while (inputs.length === 0 && Date.now() - started < 15_000) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(inputs.length, 1);
  const task = await findCodemodeTask(harness1);
  assert.ok(task);
  await harness1.close(BACKGROUND_CONTEXT);

  const huge = JSON.stringify({ entries: [{ pad: "q".repeat(CODEMODE_JOURNAL_RECOVERY_BYTES + 1000) }] });
  db.prepare(`UPDATE pi_document_revisions SET content = ? WHERE document_id IN (
    SELECT id FROM pi_documents WHERE kind = 'pi.codemode.journal' AND owner_id = ?
  )`).run(huge, task.record.id);
  assert.ok(measureJournalBytes(sql, Number(task.record.id)) > CODEMODE_JOURNAL_RECOVERY_BYTES);

  const storage2 = await openNodeSqliteStorage(dbPath, { prefix: "pi_" });
  const harness2 = await Harness.open(storage2, { models, registry }, BACKGROUND_CONTEXT);
  t.after(() => harness2.close(BACKGROUND_CONTEXT));
  const ask = inputs[0]!;
  await harness2.signal(ask.taskId as TaskId, HumanInputSignal, ask.inputId, {
    approved: true, answer: "yes", at: Date.now(),
  }, BACKGROUND_CONTEXT);
  const sub2 = await harness2.submission(sub1.id, BACKGROUND_CONTEXT);
  assert.ok(sub2);
  await sub2.wait(BACKGROUND_CONTEXT);
  const root2 = await harness2.root(BACKGROUND_CONTEXT);
  const result = lastToolResultText((await root2.context(BACKGROUND_CONTEXT)).messages);
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, /recovery budget/);
  assert.match(result.text, /fewer files per script/);
});
