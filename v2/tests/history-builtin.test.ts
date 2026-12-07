/**
 * The history tools end to end in workerd. They are every agent's (no `builtins` needed, and whatever the list holds)
 * unless `history: { enabled: false }`: an agent with imported history backfills its index lazily on the first tool
 * call, `history_search`/`history_read`/`history_list` answer from it, a compaction summary carries the hint only when
 * the tools are on, the index follows new runs, a facade-shaped agent (an explicit vendor toolset) has them too, and an
 * explicit `history` sent to an object without them is refused (version skew).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { CamelRun } from "../sdk/src/index.ts";
import { normalizeHistoryConfig } from "../worker/src/lib/agent-policy.ts";
import { camelConfigFor, normalizeTools } from "../worker/src/compat/anthropic/mapping.ts";
import { filterEnabledToolEntries } from "../worker/src/pi/workflow-guards.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function loadDirModules(dir: string) {
  const modules: Record<string, { type: "esm" | "wasm"; contents: string | Uint8Array<ArrayBuffer> }> = {};
  for (const entry of readdirSync(dir)) {
    if (entry.endsWith(".map") || entry === "README.md") continue;
    const full = join(dir, entry);
    if (entry.endsWith(".wasm")) {
      const buf = readFileSync(full);
      modules[entry] = { type: "wasm", contents: new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) };
    } else if (entry.endsWith(".js") || entry.endsWith(".mjs")) {
      modules[entry] = { type: "esm", contents: readFileSync(full, "utf8") };
    }
  }
  return modules;
}

test("normalizes history config", () => {
  assert.deepEqual(normalizeHistoryConfig(null), { enabled: true });
  assert.deepEqual(normalizeHistoryConfig({}), { enabled: true });
  assert.deepEqual(normalizeHistoryConfig({ enabled: false }), { enabled: false });
  assert.throws(() => normalizeHistoryConfig(false), /must be an object/);
  assert.throws(() => normalizeHistoryConfig({ enabled: "no" }), /must be a boolean/);
});

test("facade agents get the history tools beside their vendor toolset, with no opt-out field", () => {
  const cfg = camelConfigFor(
    { model: { id: "mock/echo" }, system: "", mcp_servers: [], tools: normalizeTools([{ type: "agent_toolset_20260401" }], new Set()), skills: [] } as never,
    { model: { anthropicDirect: true } },
  );
  assert.equal((cfg as { history?: unknown }).history, undefined, "the facade sets no history field");
  const entry = (ext: string, name: string) => ({ extension: { name: ext }, tool: { name } });
  const registered = [
    entry("camelrun-history", "history_search"), entry("camelrun-history", "history_read"), entry("camelrun-history", "history_list"),
    entry("coding", "bash"), entry("camelrun-browser", "browser_open"),
  ];
  const on = filterEnabledToolEntries(registered, { builtins: cfg.builtins ?? [], tools: [], skills: [], mcpServers: [] } as never, { hasCodemodeSandbox: false });
  assert.deepEqual(on.map((e) => e.tool.name).filter((n) => n.startsWith("history_")), ["history_search", "history_read", "history_list"]);
  const off = filterEnabledToolEntries(registered, { builtins: ["bash"], tools: [], skills: [], mcpServers: [], history: { enabled: false } } as never, { hasCodemodeSandbox: false });
  assert.equal(off.some((e) => e.tool.name.startsWith("history_")), false);
  const narrowed = filterEnabledToolEntries(registered, { builtins: ["bash"], builtinTools: ["bash"], tools: [], skills: [], mcpServers: [] } as never, { hasCodemodeSandbox: false });
  assert.equal(narrowed.filter((e) => e.tool.name.startsWith("history_")).length, 3, "builtinTools narrows suites, not the history tools");
});

test("history tools: on without builtins and with a list, opted out, backfill, search, read, list, hint, after-run indexing", { timeout: 240_000 }, async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-history-builtin-"));
  const workerOut = join(tmpDir, "worker");
  const sandboxOut = join(tmpDir, "sandbox");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const wranglerEnv = { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") };
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: ROOT,
    env: wranglerEnv,
    stdio: "pipe",
  });
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "codemode-sandbox/wrangler.jsonc", "--outdir", sandboxOut], {
    cwd: ROOT,
    env: wranglerEnv,
    stdio: "pipe",
  });
  const adminSecret = "history-admin-secret";
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "camelrun-history-builtin",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: "history-vault-secret-32-bytes-minimum!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            TENANT_DO: { type: "durable-object", worker: "camelrun-history-builtin", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-history-builtin", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-history-builtin", exportName: "VoiceCallDO" },
            CODEMODE_SANDBOX: { type: "durable-object", worker: "camelrun-v2-codemode-sandbox", exportName: "CodemodeSandbox" },
          },
        },
      },
      {
        config: {
          name: "camelrun-v2-codemode-sandbox",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat"],
          manifest: { mainModule: "index.js", modules: loadDirModules(sandboxOut) },
          exports: { CodemodeSandbox: { type: "durable-object", storage: "legacy-kv" } },
          env: { CODEMODE_SANDBOX: { type: "durable-object", worker: "camelrun-v2-codemode-sandbox", exportName: "CodemodeSandbox" } },
        },
      },
    ],
  });
  t.after(() => mf.dispose());
  const origin = "https://history-builtin.test";
  const fetcher: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return mf.dispatchFetch(url, init as never) as unknown as Promise<Response>;
  };
  const tenant = await CamelRun.createTenant({ baseUrl: origin, fetch: fetcher, adminKey: adminSecret, name: "history-tenant", initialCreditsUsd: 5 });
  const headers = { authorization: `Bearer ${tenant.apiKey}`, "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetcher(`${origin}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  const T0 = Date.UTC(2023, 4, 20, 10, 0);
  const haystack = [
    { seq: 1, runId: "run_old1", role: "user", content: { text: "I just moved to Lisbon in March. My cat is called Pastel." }, tokensEst: 15, createdAt: T0 },
    { seq: 2, runId: "run_old1", role: "assistant", content: { text: "Welcome to Lisbon! Pastel is a sweet name." }, tokensEst: 10, createdAt: T0 + 1000 },
    { seq: 3, runId: "run_old2", role: "user", content: { text: "Remind me: the plumber's quote was 340 euros." }, tokensEst: 10, createdAt: T0 + 86_400_000 },
    { seq: 4, runId: "run_old2", role: "assistant", content: { text: "Noted: plumber quote 340 euros." }, tokensEst: 8, createdAt: T0 + 86_401_000 },
    { seq: 5, runId: "run_old3", role: "user", content: { text: "Let's plan a weekend in Porto." }, tokensEst: 8, createdAt: T0 + 2 * 86_400_000 },
    { seq: 6, runId: "run_old3", role: "assistant", content: { text: "Porto it is: Ribeira, port cellars, Livraria Lello." }, tokensEst: 12, createdAt: T0 + 2 * 86_400_001 },
  ];

  // On with no builtins at all; on with an explicit list that does not name it; off when opted out.
  const agents = {
    "with-history": {},
    "listed-builtins": { builtins: ["files"] },
    "without-history": { builtins: ["files"], history: { enabled: false } },
  } as const;
  for (const [key, extra] of Object.entries(agents)) {
    const put = await call("PUT", `/v2/agents/${key}`, { model: "mock/default", instructions: "Helper.", ...extra });
    assert.equal(put.status, 201, JSON.stringify(put.json));
    const imp = await call("POST", `/v2/agents/${key}/import-history`, { messages: haystack });
    assert.equal(imp.status, 200, JSON.stringify(imp.json));
  }

  // Compaction: the summary carries the hint only with the builtin on.
  const compacted = await call("POST", "/v2/agents/with-history/compact", { keepLast: 2 });
  assert.equal(compacted.status, 200, JSON.stringify(compacted.json));
  assert.match(compacted.json.summary, /<history>\nThe 4 messages this summary replaces \(positions \d+–\d+, 2023-05-20 to 2023-05-21\) are kept verbatim\./);
  assert.match(compacted.json.summary, /- 2023-05-20: I just moved to Lisbon/);
  const plain = await call("POST", "/v2/agents/without-history/compact", { keepLast: 2 });
  assert.equal(plain.status, 200);
  assert.doesNotMatch(plain.json.summary, /<history>/);

  // The first tool call backfills the index (nothing was indexed before) and answers from it.
  const search = await call("POST", "/v2/agents/with-history/runs", {
    prompt: '[CALL:history_search({"query":"plumber quote"})]',
    wait: true,
  });
  assert.equal(search.status, 200, JSON.stringify(search.json));
  const searchText = String(search.json.text ?? search.json.run?.text);
  // Its own run (the prompt and the call) is left out; the history tools' calls and results are never indexed.
  assert.match(searchText, /history_search=2 results for "plumber quote", best first:\n1\. position \d+ · assistant · 2023-05-21T10:00Z · run run_old2\n {3}Noted: plumber quote 340 euros\.\n2\. position \d+ · user · 2023-05-21T10:00Z · run run_old2\n {3}Remind me: the plumber's quote was 340 euros\./);
  assert.doesNotMatch(searchText, /still being built/);
  const position = Number(/position (\d+) · user/.exec(searchText)![1]);
  assert.doesNotMatch(searchText, /compaction/, "the compaction summary is indexed without its hint");

  const read = await call("POST", "/v2/agents/with-history/runs", {
    prompt: `[CALL:history_read({"position":${position},"before":1,"limit":3})]`,
    wait: true,
  });
  const readText = String(read.json.text ?? read.json.run?.text);
  assert.match(readText, /Welcome to Lisbon! Pastel is a sweet name\.[\s\S]*the plumber's quote was 340 euros[\s\S]*Noted: plumber quote 340 euros\./);

  const list = await call("POST", "/v2/agents/with-history/runs", { prompt: "[CALL:history_list({})]", wait: true });
  const listText = String(list.json.text ?? list.json.run?.text);
  assert.match(listText, /Compactions \(1; older turns stay searchable and readable\):\n- position \d+ · .* · summarized 4 messages before position \d+/);
  assert.match(listText, /run run_old1 · positions \d+–\d+ · 2 messages \(1 from the user\)/);

  // A run's own turns are indexed after it settles: the search run's prompt is found by a later search.
  const later = await call("POST", "/v2/agents/with-history/runs", { prompt: '[CALL:history_search({"query":"history_list","role":"user"})]', wait: true });
  const laterText = String(later.json.text ?? later.json.run?.text);
  assert.match(laterText, /history_search=1 result for "history_list"/);

  // GET /v2/agents/:id reports the index and the rows its writes cost (two per message, plus three per page).
  const state = await call("GET", "/v2/agents/with-history");
  const hi = state.json.historyIndex as { messages: number; scannedThrough: number; rowsWritten: number };
  assert.ok(hi.messages >= 10, JSON.stringify(hi));
  assert.ok(hi.rowsWritten >= 2 * hi.messages && hi.rowsWritten <= 2 * hi.messages + 3 * 10, JSON.stringify(hi));
  console.log("HISTORY_INDEX", JSON.stringify(hi));
  assert.equal((await call("GET", "/v2/agents/without-history")).json.historyIndex, undefined);

  // An explicit builtins list that does not name history: the tools are there.
  const listed = await call("POST", "/v2/agents/listed-builtins/runs", { prompt: '[CALL:history_search({"query":"plumber quote"})]', wait: true });
  assert.match(String(listed.json.text ?? listed.json.run?.text), /history_search=2 results for "plumber quote"/);
  assert.deepEqual((await call("GET", "/v2/agents/listed-builtins")).json.history, { enabled: true });
  assert.deepEqual((await call("GET", "/v2/agents/without-history")).json.history, { enabled: false });
  // `builtins: ["history"]` is still accepted, as a no-op.
  const legacy = await call("PUT", "/v2/agents/without-history", { builtins: ["files", "history"] });
  assert.ok(legacy.status === 200 || legacy.status === 201, JSON.stringify(legacy.json));
  assert.deepEqual((await call("GET", "/v2/agents/without-history")).json.history, { enabled: false }, "listing it does not override the opt-out");

  // The tools are not offered to an opted-out agent.
  const none = await call("POST", "/v2/agents/without-history/runs", { prompt: '[CALL:history_search({"query":"plumber"})]', wait: true });
  // (The mock model only calls tools the request offers: with the tools gone it answers without calling.)
  assert.doesNotMatch(String(none.json.text ?? none.json.run?.text), /history_search=/);

  // `history: null` (or `{ enabled: true }`) turns an opted-out agent back on.
  const back = await call("PUT", "/v2/agents/without-history", { history: null });
  assert.ok(back.status === 200 || back.status === 201, JSON.stringify(back.json));
  assert.deepEqual((await call("GET", "/v2/agents/without-history")).json.history, { enabled: true });
  const bad = await call("PUT", "/v2/agents/without-history", { history: false });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
});
