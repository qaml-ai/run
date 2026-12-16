import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { CamelRun, streamAgentEvents } from "../sdk/src/index.ts";
import { buildLocalContainers } from "./helpers/container-worker.ts";
import { teardownAll } from "./helpers/local-camelfs.ts";

/**
 * Durable Object SQLite billing budget. Cloudflare bills $1.00 per million rows written (index updates
 * count) and $0.001 per million rows read beyond the free tier. This test runs agents against a
 * mock model, counts SQL rows and storage calls across AgentDO, TenantDO and camelFS, and fails when a
 * change pushes rows written or read per run above the budget. Set SQL_BUDGET_VERBOSE=1 to print every statement.
 */

const TOOL_NAME = "budget_tool";
const DROPPED_PI_INDEXES = [
  "pi_tasks_by_background", "pi_tasks_by_abort_requested", "pi_tasks_by_conversation", "pi_tasks_by_kind",
  "pi_submissions_by_conversation", "pi_documents_by_scope_kind", "pi_document_revisions_by_kind",
];
const PI_AUDIT = "Recheck the seven indexes dropped in pi/harness-host.ts against Pi's readers and migrations before updating the guard";

test("V2-L71: the installed Pi readers are the ones audited for the seven dropped indexes", () => {
  // A change to a reader need not bump pi_durable_schema. Resolve the actual
  // installed package, since package.json allows later minor versions.
  const manifest = new URL("../package.json", import.meta.resolve("@earendil-works/pi-durable"));
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  assert.equal(pkg.name, "@earendil-works/pi-durable");
  assert.equal(pkg.version, "1.10.0", PI_AUDIT);
});

interface Stat { sql: string; calls: number; rowsRead: number; rowsWritten: number }
interface Totals { read: number; written: number; stats: Stat[]; storage: Stat[] }

function sendChunk(res: ServerResponse, model: string, delta: object, finishReason: string | null) {
  res.write(
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason ? { usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } } : {}),
    })}\n\n`,
  );
  if (finishReason) {
    res.write("data: [DONE]\n\n");
    res.end();
  }
}

function sum(all: Stat[]): Totals {
  // Keep the original SQL-only budgets comparable.
  const storage = all.filter(s => s.sql.startsWith("storage."));
  const stats = all.filter(s => !s.sql.startsWith("storage."));
  return { read: stats.reduce((n, s) => n + s.rowsRead, 0), written: stats.reduce((n, s) => n + s.rowsWritten, 0), stats, storage };
}

test("DO SQLite rows written and read per run stay within budget", { timeout: 180_000 }, (t) => runBudget(t));
test("DO SQLite writes after upgrade and rollback", { timeout: 90_000 }, (t) => runBudget(t, "layouts"));

for (const streams of ["runs", "all"] as const) {
  const label = streams === "runs" ? "runs only" : "runs, calls and errors";
  test(`DO SQLite writes per model call (${label})`, { timeout: 90_000 }, (t) => runBudget(t, streams));
}

async function runBudget(t: TestContext, mode?: "runs" | "all" | "layouts") {
  const streams = mode === "layouts" ? undefined : mode;
  const directory = mkdtempSync(join(tmpdir(), "camelrun-sql-budget-"));
  const config = join(directory, "wrangler.json");
  let customCalls = 0;
  const attempts = new Map<string, number>();
  let modelCalls = 0;
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (req.url === "/tool") {
      customCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    modelCalls++;
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const messages = body.messages as Array<{ role: string; content?: unknown }>;
    let lastUser = -1;
    messages.forEach((m, i) => { if (m.role === "user") lastUser = i; });
    const userText = JSON.stringify(messages[lastUser]?.content ?? "");
    if (/delegate-run/.test(userText)) {
      if (messages.slice(lastUser + 1).some((m) => m.role === "tool")) {
        sendChunk(res, body.model, { role: "assistant", content: "" }, null);
        sendChunk(res, body.model, { content: "parent done" }, "stop");
      } else {
        sendChunk(res, body.model, { role: "assistant", tool_calls: [{
          index: 0, id: "call_delegate", type: "function",
          function: { name: "delegate", arguments: JSON.stringify({ prompt: "child task: report", key: "budget-child" }) },
        }] }, "tool_calls");
      }
      return;
    }
    if (/child task/.test(userText)) {
      sendChunk(res, body.model, { role: "assistant", content: "" }, null);
      for (let i = 0; i < 3; i++) sendChunk(res, body.model, { content: "child " }, null);
      // The child answers a moment late, so a parent that holds its call (or parks) is visible in the totals.
      await new Promise((r) => setTimeout(r, 300));
      sendChunk(res, body.model, {}, "stop");
      return;
    }
    const wanted = /tools:(\d+)/.exec(userText);
    const done = messages.slice(lastUser + 1).filter((m) => m.role === "tool").length;
    if (/evict-run/.test(userText)) {
      attempts.set(userText, (attempts.get(userText) ?? 0) + 1);
      if (attempts.get(userText) === 1) {
        sendChunk(res, body.model, { role: "assistant", content: "first " }, null);
        await new Promise(r => setTimeout(r, 650));
        sendChunk(res, body.model, { content: "draft" }, null);
      } else {
        sendChunk(res, body.model, { role: "assistant", content: /diverge/.test(userText) ? "revised" : "first draft" }, null);
        sendChunk(res, body.model, { content: " done" }, "stop");
      }
      return;
    }
    if (/watched-run/.test(userText)) {
      sendChunk(res, body.model, { role: "assistant", content: "" }, null);
      for (let i = 0; i < 125; i++) {
        await new Promise((r) => setTimeout(r, 160));
        sendChunk(res, body.model, { content: `${i} ` }, null);
      }
      sendChunk(res, body.model, {}, "stop");
      return;
    }
    if (/pipeline-error/.test(userText) && !done) {
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: "call_missing", type: "function",
        function: { name: "history_read", arguments: JSON.stringify({ storeId: "missing_store", entryId: 1 }) },
      }] }, "tool_calls");
      return;
    }
    if ((/custom-run/.test(userText) && !done) || (/tool-loop/.test(userText) && done < 3)) {
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: `call_custom_${done}`, type: "function",
        function: { name: "codemode", arguments: JSON.stringify({ code: `return await tools.${TOOL_NAME}({ n: ${done + 1} });` }) },
      }] }, "tool_calls");
      return;
    }
    if (/bash-run/.test(userText) && !done) {
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: "call_bash", type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "printf measured > budget.txt && cat budget.txt" }) },
      }] }, "tool_calls");
      return;
    }
    if (wanted && done < Number(wanted[1])) {
      sendChunk(res, body.model, { role: "assistant", tool_calls: [{
        index: 0, id: `call_${done}`, type: "function", function: { name: TOOL_NAME, arguments: JSON.stringify({ n: done }) },
      }] }, "tool_calls");
      return;
    }
    sendChunk(res, body.model, { role: "assistant", content: "" }, null);
    for (let i = 0; i < 4; i++) sendChunk(res, body.model, { content: "word " }, null);
    sendChunk(res, body.model, {}, "stop");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const providerUrl = `http://127.0.0.1:${address.port}`;
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  chmodSync(directory, 0o711); // A root-run daemon starts tenant shells as UID 1000.
  const daemonToken = "fixture-sql-budget-daemon-token-32b";
  const containers = await buildLocalContainers(directory, daemonToken, () => baseUrl);
  t.after(() => teardownAll([
    ["stop the camelFS daemons", () => containers.close()],
    ["remove the temp dir", () => rmSync(directory, { recursive: true, force: true })],
  ]));
  writeFileSync(config, JSON.stringify({
    name: "camelrun-sql-budget-test",
    main: fileURLToPath(new URL("./fixtures/sql-write-budget-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    // The bindings without CAMELFS_URL select native camelFS and keep the loopback tool fixture usable.
    vars: {
      VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "openrouter/openai/gpt-4o-mini",
      CAMELFS_CONTAINER_URL: containers.controlUrl, CAMELFS_CONTAINER_TOKEN: daemonToken,
      ...(streams && { ANALYTICS_PIPELINE_ENABLED: "true" }),
    },
    pipelines: streams && [
      { binding: "ANALYTICS_PIPELINE", stream: "runs" },
      ...(streams === "all" ? [
        { binding: "ANALYTICS_CALLS_PIPELINE", stream: "calls" },
        { binding: "ANALYTICS_ERRORS_PIPELINE", stream: "errors" },
      ] : []),
    ],
    r2_buckets: [{ binding: "CAMELFS_BUCKET", bucket_name: "sql-budget" }],
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
        { name: "CAMELFS_CONTAINER_DO", class_name: "CamelfsContainerDO" },
        { name: "CAMELFS_OBJECT_INDEX_DO", class_name: "CamelfsObjectIndexDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: [
      "TenantDO", "AgentDO", "VoiceCallDO", "CamelfsLineageDO", "CamelfsContainerDO", "CamelfsObjectIndexDO",
    ] }, { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", server: { hostname: "127.0.0.1", port: 0 }, inspector: false } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { apiKey, tenantId } = await (await fetch(`${baseUrl}/test-sql/init`)).json() as { apiKey: string; tenantId: string };
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  await camel.providers.set("openrouter", { apiKey: "fixture-provider-key", baseUrl: `${providerUrl}/v1` });

  const makeAgent = (key: string) => camel.agents.upsert(key, {
    builtins: [],
    tools: [{
      name: TOOL_NAME,
      description: "A tool",
      parameters: { type: "object", properties: { n: { type: "number" } } },
      url: `${providerUrl}/tool`,
    }],
  });
  const agent = await makeAgent("sql-budget");
  const call = async <T>(kind: "agent" | "tenant" | "lineage", id: string, action: string, params = ""): Promise<T> => {
    const res = await fetch(`${baseUrl}/test-sql/${kind}/${id}/${action}${params}`);
    assert.ok(res.ok, `${action}: ${res.status}`);
    return res.status === 204 ? (undefined as T) : (res.json() as Promise<T>);
  };
  const resetMeters = async (agentId: string) => {
    await call("agent", agentId, "reset");
    await call("tenant", tenantId, "reset");
  };
  const measure = async (prompt: string, target = agent, watch = false) => {
    await resetMeters(target.id);
    const stream = watch && target.stream(prompt);
    const deltas: [number, string][] = [];
    if (stream) {
      for await (const event of stream) {
        if (event.type === "text_delta") deltas.push([event.seq, (event.data as { delta: string }).delta]);
      }
    }
    const run = await (stream ? stream.result : target.run(prompt));
    assert.equal(run.status, "completed");
    if (prompt === "watched-run") {
      console.log("SQL_BUDGET watched text frames", deltas.length);
      assert.ok(deltas.length >= 50, "expected live text deltas throughout the stream");
      assert.equal(deltas.map(([, text]) => text).join(""), Array.from({ length: 125 }, (_, i) => `${i} `).join(""));
    }
    await new Promise((r) => setTimeout(r, 1_500)); // end-of-run alarm work (settlement) lands first
    const snapshot = {
      agent: sum(await call<Stat[]>("agent", target.id, "snapshot")),
      tenant: sum(await call<Stat[]>("tenant", tenantId, "snapshot")),
    };
    if (prompt === "watched-run") {
      // Resume the actual SSE feed from inside the answer. Exclude this verification from the meter.
      const mid = Math.floor(deltas.length / 2);
      const replay = await fetch(`${baseUrl}/v2/agents/${target.id}/events?runId=${run.id}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: "text/event-stream", "Last-Event-ID": String(deltas[mid]![0]) },
      });
      assert.ok(replay.ok && replay.body);
      const suffix = [];
      for await (const event of streamAgentEvents(replay.body)) {
        if (event.type === "text_delta") suffix.push([event.seq, (event.data as { delta: string }).delta]);
      }
      assert.deepEqual(suffix, deltas.slice(mid + 1));
    }
    return snapshot;
  };
  const verbose = process.env.SQL_BUDGET_VERBOSE === "1";
  const printStatements = (label: string, stats: Stat[]) => {
    const rows = [...stats].sort((a, b) => b.rowsWritten - a.rowsWritten)
      .map((s) => `  w=${String(s.rowsWritten).padStart(4)} r=${String(s.rowsRead).padStart(5)} calls=${String(s.calls).padStart(3)}  ${s.sql.slice(0, 110)}`);
    console.log(`${label}\n${rows.join("\n")}`);
  };
  // Rows by table, so a change in the scheduler's or pi's share shows up directly.
  const byTable = (stats: Stat[]) => {
    const out: Record<string, { w: number; r: number }> = {};
    for (const s of stats) {
      const m = /\b(?:INTO|UPDATE|FROM|TABLE(?: IF NOT EXISTS)?)\s+([a-z_][a-z0-9_]*)/i.exec(s.sql);
      const key = s.sql.includes("AS delivery_due") ? "alarm_sources" : s.sql.startsWith("storage.") ? s.sql : m?.[1] ?? "other";
      const cur = out[key] ?? { w: 0, r: 0 };
      cur.w += s.rowsWritten;
      cur.r += s.rowsRead;
      out[key] = cur;
    }
    return Object.entries(out).filter(([, v]) => v.w + v.r > 0).sort((a, b) => b[1].w - a[1].w || b[1].r - a[1].r)
      .map(([k, v]) => `${k}=w${v.w}/r${v.r}`).join(" ");
  };
  const report = (label: string, turns: number, m: Record<string, Totals>) => {
    let writes = 0;
    for (const [name, { read, written, stats, storage }] of Object.entries(m)) {
      const extra = (field: "rowsRead" | "rowsWritten") => storage.reduce((n, s) => n + s[field], 0);
      writes += written + extra("rowsWritten");
      console.log(`SQL_BUDGET ${label} ${name} turns=${turns} sql=${written}/${read} storage=${extra("rowsWritten")}/${extra("rowsRead")} ${byTable([...stats, ...storage])}`);
      if (verbose) printStatements(`${label} ${name}`, stats);
    }
    return writes;
  };

  // Warm: schema creation, pi root conversation, extension install, first-run indexes.
  const warm = async (target: typeof agent) => {
    assert.equal((await target.run("warm up")).status, "completed");
    await target.history({ limit: 5 });
    await new Promise((r) => setTimeout(r, 1_500));
  };
  if (streams) {
    // Meter one successful model call with the runs stream on in both cases. Keep the
    // original budgets below unchanged and bound the two outboxes independently.
    await warm(agent);
    const coverage = () => call<{
      streams: Record<"calls" | "errors", { sentCount: number }>; queueDepth: number; droppedCount: number;
    }>("tenant", tenantId, "coverage");
    const initial = await coverage();
    const before = modelCalls;
    const m = await measure("one plain text turn");
    assert.equal(modelCalls - before, 1);
    const total = report(`text-1turn-${streams}`, 1, m);
    const writes = (doStats: Totals, table: string) => doStats.stats
      .filter(s => s.sql.includes(table)).reduce((n, s) => n + s.rowsWritten, 0);
    const pending = writes(m.agent, "obs_pending_records");
    const outbox = writes(m.tenant, "obs_pipeline_outbox");
    const sent = writes(m.tenant, "obs_delivery_stats (stream, sent_count");
    console.log(`SQL_BUDGET ${streams} total=${total} pending=${pending} outbox=${outbox} sent=${sent}`);
    if (streams === "runs") {
      assert.deepEqual([pending, outbox, sent], [0, 0, 0]);
    } else {
      assert.ok(pending > 0 && pending <= 6, `AgentDO call staging wrote ${pending} rows`);
      assert.ok(outbox > 0 && outbox <= 5, `TenantDO call outbox wrote ${outbox} rows`);
      assert.equal(sent, 1, "TenantDO recorded a successful pipeline send");
      const after = await coverage();
      assert.equal(after.streams.calls.sentCount - initial.streams.calls.sentCount, 1);
      // Measured 113 writes for a text turn and 197 for two model calls,
      // a failed tool and its error. Include alarms and delivery in both.
      assert.ok(total <= 120, `pipeline rows written: ${total}`);
      const recovered = report("pipelines-error", 2, await measure("pipeline-error"));
      const delivered = await coverage();
      assert.equal(delivered.streams.calls.sentCount - after.streams.calls.sentCount, 3);
      assert.equal(delivered.streams.errors.sentCount - after.streams.errors.sentCount, 1);
      assert.equal(delivered.queueDepth, 0);
      assert.equal(delivered.droppedCount, 0);
      assert.ok(recovered <= 205, `pipeline recovery rows written: ${recovered}`);
    }
    return;
  }
  const key = { idempotencyKey: "replayed" };

  if (mode === "layouts") {
    // Reopen the same DO in both directions. A populated legacy object keeps
    // its rowid tables, UNIQUE constraint and AUTOINCREMENT. Rollback opens a
    // fresh-layout object without recreating Pi's indexes or losing progress.
    for (const direction of ["upgrade", "rollback"] as const) {
      const upgrade = direction === "upgrade";
      const subject = upgrade ? agent : await makeAgent("sql-budget-rollback");
      const reopen = (mode: "legacy" | "current") => call("agent", subject.id, "reopen", "?mode=" + mode);
      const select = async <T>(sql: string) => (await call<T[]>("agent", subject.id, "select", "?q=" + encodeURIComponent(sql)))[0]!;
      const historyIndex = () => call<{ messages: number; scannedThrough: number }>("agent", subject.id, "history-index");
      const checkLayout = async (preUpgrade: boolean) => {
        const indexes = (await call<{ name: string }[]>("agent", subject.id, "indexes")).map(i => i.name);
        assert.deepEqual(DROPPED_PI_INDEXES.filter(i => indexes.includes(i)), preUpgrade ? DROPPED_PI_INDEXES : []);
        assert.equal(indexes.includes("idx_runs_unsettled"), !preUpgrade);
        assert.equal(indexes.includes("idx_runs_idempotency"), !upgrade);
        const { columns } = await select<{ columns: number }>("SELECT count(*) AS columns FROM pragma_table_info('camelrun_history_state')");
        assert.equal(columns, preUpgrade ? 2 : 4);
        const { tableSql } = await select<{ tableSql: string }>(`SELECT group_concat(sql) AS tableSql FROM sqlite_master
          WHERE type = 'table' AND name IN ('runs', 'events', 'pi_document_revisions')`);
        assert.equal(tableSql.includes("AUTOINCREMENT"), upgrade);
        assert.equal(tableSql.includes("idempotency_key TEXT UNIQUE"), upgrade);
        assert.equal(tableSql.includes("WITHOUT ROWID"), !upgrade);
      };
      if (upgrade) await reopen("legacy");
      const prior = await subject.run("before restart", key);
      assert.equal(prior.status, "completed");
      await new Promise(r => setTimeout(r, 1_500));
      const before = await subject.history();
      assert.equal(before.length, 2);
      const firstIndex = await historyIndex();
      assert.equal(firstIndex.messages, 2);
      const { reserved } = await select<{ reserved: number }>("SELECT CAST(v AS INTEGER) AS reserved FROM runtime_kv WHERE k = 'event_seq_reserved_until'");
      // Pi replaces current-only bases in place. Check document identity and
      // the commit sequence, since the number of rows can stay constant.
      const revisions = () => select<{ ids: string; seq: number }>(`SELECT group_concat(document_id) AS ids, max(seq) AS seq
        FROM (SELECT document_id, max(seq) AS seq FROM pi_document_revisions GROUP BY document_id ORDER BY document_id)`);
      const previous = await revisions();
      assert.ok(previous.ids && previous.seq > 0);
      await checkLayout(upgrade);
      await reopen(upgrade ? "current" : "legacy");
      assert.equal((await subject.run("before restart", key)).id, prior.id);
      assert.deepEqual(await subject.history(), before);
      assert.equal((await historyIndex()).scannedThrough, firstIndex.scannedThrough);
      const measured = await measure("after restart", subject);
      const writes = report(direction, 1, measured);
      await checkLayout(false);
      const current = await revisions();
      assert.equal(current.ids, previous.ids);
      assert.ok(current.seq > previous.seq);
      const history = await subject.history();
      assert.deepEqual(history.slice(0, 2), before);
      assert.equal(history.length, 4);
      const events = await subject.events({ after: reserved });
      assert.ok(events.some(e => e.type === "run_completed" && e.runId !== prior.id && e.seq > reserved));
      assert.ok((await historyIndex()).scannedThrough > firstIndex.scannedThrough);
      if (!upgrade) {
        // Prove the old writer actually ran against the new tables.
        const wrote = (prefix: string) => measured.agent.stats.some(s => s.sql.startsWith(prefix) && s.rowsWritten > 0);
        assert.ok(wrote("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('event_seq_reserved_until'"));
        assert.ok(wrote("INSERT INTO camelrun_history_state (k, v) VALUES"));
        await reopen("current");
      }
      assert.equal((await historyIndex()).messages, 4, "count pages indexed by both worker versions");
      // Cold Pi open included. Measured 106–107 writes on upgrade and 103 on rollback.
      assert.ok(writes <= (upgrade ? 112 : 109), `${direction} rows written: ${writes}`);
      assert.ok(measured.agent.read <= (upgrade ? 575 : 450), `${direction} AgentDO reads: ${measured.agent.read}`);
    }
    return;
  }

  const baseline = await makeAgent("sql-budget-before");
  await call("agent", baseline.id, "disable-reports");
  await warm(baseline);
  const textBefore = await measure("one plain text turn", baseline);
  report("text-1turn-before-reports", 1, textBefore);
  const toolsBefore = await measure("use tools:5 please", baseline);
  report("tools-5-before-reports", 6, toolsBefore);
  await warm(agent);

  const text = await measure("one plain text turn");
  const warmWrites = report("text-1turn", 1, text);

  const tools = await measure("use tools:5 please");
  report("tools-5", 6, tools); // 5 tool calls + the final answer = 6 model turns
  assert.ok(tools.agent.stats.some((s) => s.sql.includes("pi_")), "pi tables were exercised");

  // Warm-up recorded the first API-key run, so later runs spend no SQL on that timestamp.
  for (const run of [textBefore, toolsBefore, text, tools]) {
    assert.deepEqual(run.tenant.stats.filter(s => s.sql.includes("first_api_key_run_at")), []);
  }
  assert.equal(typeof (await camel.settings.get()).firstApiKeyRunAt, "number");

  const fresh = await makeAgent("sql-budget-fresh");
  const firstWrites = report("first", 1, await measure("first text", fresh));
  const secondWrites = report("second", 1, await measure("second text", fresh));
  const custom = await makeAgent("sql-budget-custom");
  await warm(custom);
  const callsBefore = customCalls;
  const tool = await measure("custom-run", custom);
  assert.equal(customCalls - callsBefore, 1);
  const toolWrites = report("custom", 2, tool);

  await call("agent", fresh.id, "seed");
  const long = await measure("after 1000 settled runs", fresh);
  report("long", 1, long);
  assert.ok(long.agent.read <= 305, `AgentDO reads with 1,000 settled runs: ${long.agent.read}`);
  assert.ok(!long.tenant.storage.some(s => s.sql === "storage.list.slot_released"), "slot release rescanned recent releases");

  // V2-L71. Recheck Pi's SQLite readers if upstream changes its schema. Verify
  // scheduler/recovery lookups, first-tool timing and backwards base seeks in workerd.
  const schema = await call<{ version: number }[]>("agent", fresh.id, "select", "?q=SELECT+version+FROM+pi_durable_schema");
  assert.equal(schema[0]?.version, 3, PI_AUDIT);
  const checkPlan = async (query: string, plan: RegExp) => {
    const lines = await call<string[]>("agent", fresh.id, "explain", "?q=" + encodeURIComponent(query));
    assert.match(lines.join(" "), plan);
  };
  await checkPlan("SELECT record FROM pi_tasks WHERE status = 'running' ORDER BY id", /pi_tasks_by_status/);
  await checkPlan("SELECT id FROM runs WHERE idempotency_key = 'replayed' LIMIT 1", /SEARCH runs USING INDEX idx_runs_idempotency/);
  await checkPlan("SELECT record FROM pi_submissions WHERE status = 'queued' ORDER BY id", /pi_submissions_by_status/);
  await checkPlan(`SELECT min(json_extract(t.record, '$.startedAt')) FROM pi_submissions s CROSS JOIN pi_tasks t
    WHERE s.conversation_id = 1 AND s.request_id IN ('a','b') AND t.conversation_id = s.conversation_id
    AND t.kind IN ('a','b') AND t.abort_requested = 0 AND t.id > json_extract(s.record, '$.entry')`,
    /pi_submissions_by_request.*SEARCH t USING INTEGER PRIMARY KEY/);
  await checkPlan(`SELECT content FROM pi_document_revisions WHERE document_id = 1 AND kind = 'base'
    AND seq <= 100 ORDER BY seq DESC LIMIT 1`, /SEARCH .*document_id=.*seq</);


  // A delegation: the parent's `delegate` call runs a child agent and returns its answer. Both objects are metered
  // (the parent, and the child, which a first run created and warmed). Reported, not budgeted: the point is the
  // before/after of how the parent waits.
  const deleg = await camel.agents.upsert("sql-budget-deleg", {
    model: "openrouter/openai/gpt-4o-mini",
    builtins: ["delegate"],
  });
  assert.equal((await deleg.run("delegate-run warm up")).status, "completed");
  await new Promise((r) => setTimeout(r, 1_500));
  const childId = (await camel.agents.list()).find((a) => a.key === "budget-child")?.id;
  assert.ok(childId, "the delegation created its child agent");
  await call("agent", deleg.id, "reset");
  await call("agent", childId, "reset");
  const delegRun = await deleg.run("delegate-run measured");
  assert.equal(delegRun.status, "completed");
  assert.match(delegRun.text, /parent done/);
  await new Promise((r) => setTimeout(r, 1_500));
  const parentStats = sum(await call<Stat[]>("agent", deleg.id, "snapshot"));
  const childStats = sum(await call<Stat[]>("agent", childId, "snapshot"));
  console.log(`SQL_BUDGET delegate-1: parentWritten=${parentStats.written} parentRead=${parentStats.read} childWritten=${childStats.written} childRead=${childStats.read} totalWritten=${parentStats.written + childStats.written}`);
  console.log(`SQL_BUDGET delegate-1 parent by table: ${byTable(parentStats.stats)}`);
  console.log(`SQL_BUDGET delegate-1 child by table: ${byTable(childStats.stats)}`);

  // A real shell checkpoint. Exclude repo setup and the verification read from every meter.
  const repo = await camel.repos.create({ name: "sql-budget" });
  const shell = await camel.agents.upsert("sql-budget-shell", { repoId: repo.repoId, builtins: ["bash"] });
  await warm(shell);
  await call("lineage", repo.lineage, "reset");
  const shellRun = await measure("bash-run", shell);
  const fs = await call<{ lineage: Stat[]; objectIndex: Stat[]; container: Stat[]; pending: number }>("lineage", repo.lineage, "snapshot");
  const bash = { ...shellRun, lineage: sum(fs.lineage), objectIndex: sum(fs.objectIndex), container: sum(fs.container) };
  const bashWrites = report("bash-1", 2, bash);
  assert.equal((await camel.repos.read(repo.repoId, { path: "budget.txt" })).content, "measured");
  assert.equal(fs.pending, 0, "R2 archival finished");
  assert.ok(fs.lineage.some(s => s.sql.includes("r2_outbox") && s.rowsWritten > 0), "checkpoint went through the R2 outbox");
  assert.ok(fs.objectIndex.some(s => s.sql.includes("gc_owners") && s.rowsWritten > 0), "the object index recorded ownership");

  const watched = await makeAgent("sql-budget-watched");
  await warm(watched);
  const live = await measure("watched-run", watched, true);
  const watchedWrites = report("watched", 1, live);
  const progress = live.agent.stats.filter(s => s.sql.startsWith("UPDATE runs SET pi_progress_json"))
    .reduce((n, s) => n + s.rowsWritten, 0);
  assert.ok(progress <= 6, `watched stream checkpoints: ${progress}`);
  const beforeLoop = customCalls;
  const loopWrites = report("loop", 4, await measure("tool-loop", watched, true));
  assert.equal(customCalls - beforeLoop, 3);
  const keyed = await watched.run("keyed", key);
  assert.equal((await watched.run("keyed", key)).id, keyed.id);
  assert.equal((await watched.getRunByKey(key.idempotencyKey)).id, keyed.id);

  // Reset between prefix checkpoints, then resume the real SSE stream from
  // the last provisional delta. Exercise identical and different retry output.
  for (const [mode, answer] of [["same", "first draft done"], ["diverge", "revised done"]]) {
    const run = await watched.submit(`evict-run ${mode}`);
    let preview = "";
    let cursor = 0;
    let resets = 0;
    const signal = AbortSignal.timeout(20_000);
    for await (const event of watched.eventStream({ runId: run.id, signal })) {
      if (event.type !== "text_delta") continue;
      preview += event.delta;
      cursor = event.seq;
      if (preview === "first draft") break;
    }
    assert.equal(preview, "first draft");
    await call("agent", watched.id, "evict");
    const resumed = await fetch(`${baseUrl}/v2/agents/${watched.id}/events?runId=${run.id}`, {
      signal, headers: { Authorization: `Bearer ${apiKey}`, Accept: "text/event-stream", "Last-Event-ID": String(cursor) },
    });
    assert.ok(resumed.ok && resumed.body);
    for await (const event of streamAgentEvents(resumed.body, signal)) {
      assert.ok(event.seq > cursor);
      cursor = event.seq;
      if (event.type === "text_reset") {
        preview = String(event.text);
        resets++;
      } else if (event.type === "text_delta") preview += event.delta;
    }
    assert.ok(resets > 0);
    assert.equal(preview, answer);
    assert.equal((await watched.getRun(run.id)).text, answer);
  }
  assert.deepEqual([...attempts.values()], [2, 2]);

  // One submission through settlement, including storage operations. Measured
  // 237 / 94 / 97 / 224 / 220 with jitter from alarms and the first-run setup.
  for (const [name, written, limit] of [
    ["first", firstWrites, 245], ["second", secondWrites, 99], ["warm", warmWrites, 102],
    ["custom", toolWrites, 231], ["bash", bashWrites, 227],
    ["watched", watchedWrites, 113], ["loop", loopWrites, 483],
  ] as const) {
    assert.ok(written <= limit, `${name} wrote ${written} rows across DOs (limit ${limit})`);
  }
  assert.ok(bash.lineage.written <= 41, `lineage SQL writes: ${bash.lineage.written}`);

  // camelRun's scheduler table, never the agents package's job queue.
  assert.ok(!text.agent.stats.some((s) => s.sql.includes("cf_agents_jobs")), "cf_agents_jobs is no longer used");
  assert.ok(!tools.agent.stats.some((s) => s.sql.includes("sqlite_master")), "no sqlite_master checks during a run");

  // Budgets: the measured value plus ~10% slack (AgentDO rows, end-of-run alarm work included).
  // Measured on pi-durable 1.7.0 with camelRun's own alarm scheduler: text 86 written / 213 read,
  // 5 tools 571 / 1082. With the agents package's PiHarness and Lifecycle the same runs were
  // 92 / 414 and 577 / 1286 (cf_agents_jobs 10 written / 72 read, sqlite_master 120 read).
  // Re-measured 2026-12-02 after run reports, alarm jobs and the compat features: text 90 / 239 read, 5 tools
  // 575 / 1112. Reads jitter by a few rows run to run (pi_submissions queue timing), so textRead had no slack left.
  // Re-measured 2026-12-03 with the history tools on for every agent: text 97 / 263 read, 5 tools 602 / 1194. The
  // index's own share: 7 rows written per text run (2 messages, 2 rows each, plus 3 state rows), 27 per 5-tool run.
  // Re-measured 2026-12-07 after durable webhook outbox (#1688), browser reap (#1685) and alarm pre-arming:
  // text 105 written / 284 read, 5 tools 610 / 1219 read (~10% read slack restored for pi_submissions jitter; write budgets unchanged).
  // V2-L71, Pi 1.10.0. AgentDO SQL only, warm text 84/276 and five direct tool attempts 364/1160.
  const BUDGET = { text: 78, tools: 342, textRead: 300, toolsRead: 1220 };
  for (const [before, after] of [[textBefore, text], [toolsBefore, tools]]) {
    const reportWrites = after.agent.stats.filter(s => /^(?:INSERT INTO|UPDATE|DELETE FROM) run_reports\b/i.test(s.sql))
      .reduce((sum, s) => sum + s.rowsWritten, 0);
    assert.ok(reportWrites > 0 && reportWrites <= 4, `AgentDO run_reports rows written: ${reportWrites}`);
    // Only the first report needs to insert the started-time index entry.
    const indexed = after.tenant.stats.filter(s => /^INSERT INTO runs_index\b/i.test(s.sql));
    const indexWrites = indexed.reduce((n, s) => n + s.rowsWritten, 0);
    const indexCalls = indexed.reduce((n, s) => n + s.calls, 0);
    assert.ok(indexWrites > 0 && indexWrites <= 3 && indexCalls <= 2,
      `TenantDO runs_index writes: ${indexWrites} rows in ${indexCalls} calls`);
    // Two directory updates per healthy run. One row of slack for an API-key last-used timestamp.
    assert.ok(after.tenant.written - indexWrites <= before.tenant.written + 3, `TenantDO rows before/after reports: ${before.tenant.written}/${after.tenant.written}`);
    assert.ok(after.tenant.written <= 21, `TenantDO rows per run: ${after.tenant.written}`);
  }
  console.log(`SQL_BUDGET measured: text ${text.agent.written} written / ${text.agent.read} read, 5 tools ${tools.agent.written} / ${tools.agent.read}`);
  assert.ok(text.agent.written <= BUDGET.text, `text turn agent rows written: ${text.agent.written}`);
  assert.ok(tools.agent.written <= BUDGET.tools, `5-tool run agent rows written: ${tools.agent.written}`);
  assert.ok(text.agent.read <= BUDGET.textRead, `text turn agent rows read: ${text.agent.read}`);
  assert.ok(tools.agent.read <= BUDGET.toolsRead, `5-tool run agent rows read: ${tools.agent.read}`);
}
