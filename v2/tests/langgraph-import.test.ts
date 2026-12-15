import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

// POST /v2/import/langgraph against a fake LangGraph Agent Server: translation, the report, key hygiene, the SSRF
// guard on the customer-supplied URL, and tenant isolation. Repos run on a local camelfsd.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CAMELFSD_BIN = join(ROOT, "camelfsd/bin/camelfsd");
const ADMIN_SECRET = "langgraph-import-admin-secret";
const VAULT_SECRET = "langgraph-import-vault-secret-32-bytes!!";
const CAMELFS_TOKEN = "langgraph-import-camelfs-dev-token";
const SOURCE_KEY = "lsv2_sk_fixture_TOPSECRET_9f8e7d6c5b4a";

const RESEARCH = "5f1c2a8e-1111-4c1d-9a00-000000000001";
const SQL = "5f1c2a8e-2222-4c1d-9a00-000000000002";
const T1 = "7a000000-0000-4000-8000-000000000001";
const T2 = "7a000000-0000-4000-8000-000000000002";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitFor(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timed out waiting for ${url}`);
}

const researchAssistant = {
  assistant_id: RESEARCH,
  graph_id: "research_agent",
  name: "Researcher",
  config: { configurable: { model: "anthropic:claude-sonnet-4-5" } },
  context: {
    system_prompt: "You are a careful research assistant.",
    mcp_servers: [{ name: "docs", url: "https://mcp.example.com/mcp", headers: { authorization: "Bearer mcp-header" } }, { name: "local", command: "uvx" }],
    skills: ["/skills/"],
    memory: ["/AGENTS.md"],
    tools: ["send_email", "read_file"],
    subagents: [{ name: "critic", description: "Reviews drafts", system_prompt: "Be critical.", tools: ["lookup_paper"] }],
    interrupt_on: { write_file: true, send_email: { allowed_decisions: ["approve", "reject"] }, read_file: false },
  },
  metadata: {},
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
  version: 1,
};
const sqlAssistant = { ...researchAssistant, assistant_id: SQL, graph_id: "sql_graph", name: "SQL", context: {} };

const t1State = {
  values: {
    messages: [
      { type: "system", content: "internal system prompt", id: "m0" },
      { type: "human", content: "Research camel milk", id: "m1" },
      {
        type: "ai",
        id: "m2",
        content: [{ type: "text", text: "Let me plan." }, { type: "thinking", thinking: "hmm" }],
        tool_calls: [{ id: "call_1", name: "write_todos", args: { todos: [{ content: "Find sources", status: "completed" }] } }],
      },
      { type: "tool", id: "m3", tool_call_id: "call_1", name: "write_todos", content: "Updated todo list" },
      { type: "tool", id: "m3b", tool_call_id: "call_unknown", name: "x", content: "orphan" },
      { type: "ai", id: "m4", content: "", tool_calls: [{ id: "call_2", name: "write_file", args: { file_path: "/draft.md", content: "x" } }] },
    ],
    todos: [
      { content: "Find sources", status: "completed" },
      { content: "Write draft", status: "in_progress" },
    ],
    files: {
      "/draft.md": { content: ["# Draft", "Camel milk is"], created_at: "2026-11-02T00:00:00Z", modified_at: "2026-11-02T00:00:00Z" },
      "/AGENTS.md": { content: "Prefer primary sources.", encoding: "utf-8" },
      "/skills/cite/SKILL.md": { content: "---\nname: cite\ndescription: Cite sources\n---\n# Cite\n" },
      "/../etc/passwd": { content: "nope" },
    },
    custom_counter: 3,
  },
  next: ["tools"],
  tasks: [{ id: "task1", name: "tools", interrupts: [{ id: "i1", value: { action_requests: [{ name: "write_file", args: {} }] } }] }],
  interrupts: [{ id: "i1", value: {} }],
  metadata: { assistant_id: RESEARCH, graph_id: "research_agent" },
  checkpoint: { checkpoint_id: "cp1" },
  created_at: "2026-11-02T00:00:00Z",
};

interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

function startFakeAgentServer(): Promise<{ server: Server; url: string; seen: SeenRequest[] }> {
  const seen: SeenRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seen.push({ method: req.method ?? "", path: url.pathname, headers: req.headers, body });
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    let path = url.pathname;
    if (path.startsWith("/redirect/")) {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (path.startsWith("/echo/")) {
      // A misbehaving server that echoes the key in its error body.
      json(500, { detail: `bad key ${String(req.headers["x-api-key"])}` });
      return;
    }
    if (path.startsWith("/deploy")) path = path.slice("/deploy".length);
    if (req.headers["x-api-key"] !== SOURCE_KEY) {
      json(401, { detail: "Invalid API key" });
      return;
    }
    const offset = Number((body as { offset?: number } | undefined)?.offset ?? 0);
    if (path === "/assistants/search") return json(200, offset ? [] : [researchAssistant, sqlAssistant]);
    if (path === `/assistants/${RESEARCH}/schemas`) {
      return json(200, { graph_id: "research_agent", state_schema: { properties: { messages: {}, todos: {}, files: {}, custom_counter: {} } } });
    }
    if (path === `/assistants/${SQL}/schemas`) return json(200, { graph_id: "sql_graph", state_schema: { properties: { query: {}, rows: {} } } });
    if (path === "/threads/search") {
      const all = [
        { thread_id: T1, status: "interrupted", metadata: { assistant_id: RESEARCH, graph_id: "research_agent" } },
        { thread_id: T2, status: "idle", metadata: { assistant_id: SQL, graph_id: "sql_graph" } },
      ];
      const limit = Number((body as { limit?: number }).limit ?? 10);
      return json(200, all.slice(offset, offset + limit));
    }
    if (path === `/threads/${T1}/state`) return json(200, t1State);
    if (path === `/threads/${T1}/history`) return json(200, [{ metadata: { assistant_id: RESEARCH, graph_id: "research_agent" } }]);
    if (path === `/threads/${T2}/state`) return json(200, { values: { query: "select 1", rows: [] }, metadata: {} });
    if (path === `/threads/${T2}/history`) return json(200, []);
    if (path === "/store/namespaces") return json(200, [["users", "u1"], ["users", "u1", "prefs"]]);
    if (path === "/store/items/search") {
      const ns = (body as { namespace_prefix: string[] }).namespace_prefix.join(".");
      const item = (namespace: string[], key: string, value: unknown) => ({ namespace, key, value, created_at: "2026-11-03T00:00:00Z", updated_at: "2026-11-03T00:00:00Z" });
      if (ns === "users.u1") {
        return json(200, { items: [item(["users", "u1"], "profile", { name: "Ada" }), item(["users", "u1", "prefs"], "theme", { dark: true })] });
      }
      if (ns === "users.u1.prefs") return json(200, { items: [item(["users", "u1", "prefs"], "theme", { dark: true })] });
      return json(200, { items: [] });
    }
    if (path === "/runs/crons/search") {
      return json(200, offset ? [] : [
        { cron_id: "c1", thread_id: T1, assistant_id: RESEARCH, schedule: "0 9 * * *", timezone: "America/Chicago", enabled: true, payload: { input: { messages: [{ role: "user", content: "Daily digest" }] } } },
        { cron_id: "c2", thread_id: null, assistant_id: RESEARCH, schedule: "*/30 * * * *", end_time: "2027-01-01T00:00:00Z", enabled: true, payload: { input: { messages: [{ type: "human", content: "Check inbox" }] } } },
        { cron_id: "c3", thread_id: T2, assistant_id: SQL, schedule: "0 0 * * *", enabled: true, payload: { input: { messages: [{ type: "human", content: "Report" }] } } },
      ]);
    }
    json(404, { detail: `not found ${path}` });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, seen });
    });
  });
}

describe("POST /v2/import/langgraph", () => {
  let dir: string;
  let camelfsd: ChildProcess | undefined;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let fake: Awaited<ReturnType<typeof startFakeAgentServer>>;
  let call: (path: string, init?: RequestInit & { key?: string }) => Promise<{ status: number; json: any; text: string }>;
  let keyA: string;
  let keyB: string;
  let reportA: any;

  before(async () => {
    assert.ok(existsSync(CAMELFSD_BIN), `build camelfsd first: ${CAMELFSD_BIN}`);
    dir = mkdtempSync(join(tmpdir(), "camelrun-langgraph-import-"));
    fake = await startFakeAgentServer();

    const fsPort = await freePort();
    camelfsd = spawn(
      CAMELFSD_BIN,
      ["--listen", `127.0.0.1:${fsPort}`, "--data-dir", join(dir, "camelfs"), "--backend", "local", "--vm-driver", "local", "--dev-token", CAMELFS_TOKEN],
      { stdio: "ignore" },
    );
    await waitFor(`http://127.0.0.1:${fsPort}/healthz`);

    const config = join(dir, "wrangler.json");
    writeFileSync(
      config,
      JSON.stringify({
        name: "camelrun-langgraph-import-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: `http://127.0.0.1:${fsPort}`,
          CAMELFS_DEV_TOKEN: CAMELFS_TOKEN,
          DEFAULT_MODEL: "mock/default",
        },
        r2_buckets: [{ binding: "MEDIA_BUCKET", bucket_name: "langgraph-import-media" }],
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
          ],
        },
        migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }],
      }),
    );
    worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
    const origin = "https://langgraph-import.test";
    call = async (path, init = {}) => {
      const headers = new Headers(init.headers);
      if (init.key) headers.set("authorization", `Bearer ${init.key}`);
      if (init.body) headers.set("content-type", "application/json");
      const res = await worker.fetch(`${origin}${path}`, { ...init, headers } as never);
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, json, text };
    };
    const tenant = async (name: string) => {
      const res = await call("/v2/tenants", {
        method: "POST",
        headers: { "x-admin-key": ADMIN_SECRET },
        body: JSON.stringify({ name, initialCreditsUsd: 5 }),
      });
      assert.equal(res.status, 201, `create tenant: ${res.status}`);
      return res.json.apiKey as string;
    };
    keyA = await tenant("langgraph-a");
    keyB = await tenant("langgraph-b");
  });

  after(async () => {
    await worker?.dispose();
    fake?.server.closeAllConnections();
    fake?.server.close();
    camelfsd?.kill("SIGKILL");
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const importBody = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ url: `${fake.url}/deploy`, apiKey: SOURCE_KEY, modelMap: { "anthropic:claude-sonnet-4-5": "mock/default" }, ...extra });

  it("requires a tenant key", async () => {
    const anon = await call("/v2/import/langgraph", { method: "POST", body: importBody() });
    assert.equal(anon.status, 401);
    const agent = await call("/v2/agents/token-probe", { method: "PUT", key: keyA, body: JSON.stringify({ model: "mock/default" }) });
    assert.ok(agent.status === 200 || agent.status === 201, agent.text);
    const scoped = await call("/v2/import/langgraph", { method: "POST", key: agent.json.agentToken, body: importBody() });
    assert.equal(scoped.status, 403);
  });

  it("a dry run reports the plan and writes nothing", async () => {
    const res = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: importBody({ dryRun: true }) });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.dryRun, true);
    assert.deepEqual(res.json.imported.agents.map((a: any) => [a.threadId, a.status]), [[T1, "planned"]]);
    assert.equal((await call(`/v2/agents/lg-${T1}`, { key: keyA })).status, 404);
    assert.equal((await call(`/v2/definitions/lg-${RESEARCH}`, { key: keyA })).status, 404);
    assert.ok(!res.text.includes(SOURCE_KEY));
  });

  it("imports assistants, threads, files, todos, store and crons, and reports what cannot move", async () => {
    fake.seen.length = 0;
    const res = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: importBody() });
    assert.equal(res.status, 200, res.text);
    reportA = res.json;
    const r = reportA;

    // Definitions: the Deep Agent and its subagent; the SQL graph is not a Deep Agent.
    assert.deepEqual(r.imported.definitions.map((d: any) => d.slug), [`lg-${RESEARCH}`]);
    assert.deepEqual(r.imported.definitions[0].subagents, [`lg-${RESEARCH}--critic`]);
    const def = await call(`/v2/definitions/lg-${RESEARCH}`, { key: keyA });
    assert.equal(def.status, 200, def.text);
    const cfg = def.json.config;
    assert.equal(cfg.model, "mock/default");
    assert.deepEqual(cfg.mcpServers.map((s: any) => [s.name, s.url]), [["docs", "https://mcp.example.com/mcp"]]);
    assert.ok(cfg.builtins.includes("files") && cfg.builtins.includes("delegate") && cfg.builtins.includes("skills"));
    assert.match(cfg.instructions, /careful research assistant/);
    assert.match(cfg.instructions, /AGENTS\.md/);
    assert.match(cfg.instructions, new RegExp(`lg-${RESEARCH}--critic`));
    const sub = await call(`/v2/definitions/lg-${RESEARCH}--critic`, { key: keyA });
    assert.equal(sub.json.config.instructions, "Be critical.");
    assert.equal((await call(`/v2/definitions/lg-${SQL}`, { key: keyA })).status, 404);

    // The report: what was not imported and what needs the customer's hands.
    const has = (list: any[], kind: string, id: string, re: RegExp) =>
      assert.ok(list.some((n) => n.kind === kind && n.id === id && re.test(n.reason)), `${kind} ${id} ${re} in ${JSON.stringify(list)}`);
    has(r.actionRequired, "graph", "research_agent", /graph code is not imported/);
    has(r.actionRequired, "tool", `${RESEARCH}:send_email`, /webhook tool, MCP tool or SDK tool/);
    has(r.actionRequired, "tool", `${RESEARCH}:critic:lookup_paper`, /subagent custom tool/);
    has(r.actionRequired, "tool", `${RESEARCH}:mcp:local`, /stdio/);
    // interrupt_on -> approvalRequired on the definition: builtins by their camelRun names, other tools by name.
    assert.deepEqual(cfg.approvalRequired, ["write", "delete_file", "repo_restore", "repo_checkpoint", "send_email", "apply_patch"]);
    assert.ok(!r.actionRequired.some((n: any) => n.kind === "approval"), "interrupt_on is imported, not left to the customer");
    has(r.notImported, "approval", `${RESEARCH}:write_file`, /approve or decline/);
    assert.ok(!r.notImported.some((n: any) => n.id === `${RESEARCH}:send_email` && n.kind === "approval"), "approve/reject decisions map fully");
    has(r.notImported, "approval", RESEARCH, /subagent runs do not stop/);
    assert.equal(sub.json.config.approvalRequired, undefined);
    assert.ok(!r.actionRequired.some((n: any) => n.id === `${RESEARCH}:read_file`), "interrupt_on false and builtin tool names are not reported as tools");
    assert.ok(!r.notImported.some((n: any) => n.id === `${RESEARCH}:read_file`), "interrupt_on false is not an approval");
    has(r.notImported, "state", "sql_graph", /not a Deep Agent/);
    has(r.notImported, "state", "research_agent", /custom_counter/);
    has(r.notImported, "thread", T2, /sql_graph/);
    has(r.notImported, "thread", T1, /pending interrupt/);
    has(r.notImported, "state", T1, /custom_counter/);
    has(r.notImported, "message", T1, /system message dropped/);
    has(r.notImported, "message", T1, /call_unknown/);
    has(r.notImported, "file", `${T1}:/../etc/passwd`, /unsafe path/);
    has(r.notImported, "cron", "c3", /was not imported/);
    has(r.notImported, "cron", "c2", /end_time/);
    assert.match(r.notes.join(" "), /no egress allowlist/);

    // The thread: history translated with tool calls paired.
    const agents = r.imported.agents;
    assert.equal(agents.length, 1);
    assert.equal(agents[0].agentKey, `lg-${T1}`);
    assert.equal(agents[0].status, "imported");
    const hist = await call(`/v2/agents/lg-${T1}/history?after=0&limit=50`, { key: keyA });
    assert.equal(hist.status, 200, hist.text);
    const msgs = hist.json.messages.map((m: any) => [m.role, m.content.text ?? null, (m.content.toolCalls ?? []).map((c: any) => c.name).join(","), m.content.toolCallId ?? null, m.content.isError ?? null]);
    assert.deepEqual(msgs, [
      ["user", "Research camel milk", "", null, null],
      ["assistant", "Let me plan.", "write_todos", null, null],
      ["tool", "Updated todo list", "", "call_1", null],
      ["assistant", null, "write_file", null, null],
      ["tool", "[not imported: this tool call had no result when the thread was exported]", "", "call_2", true],
    ]);
    assert.deepEqual(hist.json.messages[1].content.toolCalls[0].args, { todos: [{ content: "Find sources", status: "completed" }] });
    assert.deepEqual(hist.json.messages[0].content.meta, { langgraph: { id: "m1" } });

    // Files, memory, skills and todos in the thread's repo.
    const repoId = agents[0].repoId;
    const read = async (path: string) => (await call(`/v2/repos/${repoId}/files?path=${encodeURIComponent(path)}`, { key: keyA })).json?.content;
    assert.equal(await read("draft.md"), "# Draft\nCamel milk is");
    assert.equal(await read("AGENTS.md"), "Prefer primary sources.");
    assert.match(await read(".agents/skills/cite/SKILL.md"), /name: cite/);
    const todos = await read("TODOS.md");
    assert.match(todos, /- \[x\] Find sources/);
    assert.match(todos, /- \[ \] Write draft \(in progress\)/);
    const agentState = await call(`/v2/agents/lg-${T1}`, { key: keyA });
    assert.equal(agentState.json.repoId, repoId);
    assert.equal(agentState.json.definition, `lg-${RESEARCH}`);

    // Store: one file per namespace, exact namespaces only.
    assert.equal(r.imported.store.items, 2);
    assert.deepEqual(r.imported.store.files, ["store/users/u1.json", "store/users/u1/prefs.json"]);
    const storeRepo = r.imported.store.repoId;
    const u1 = JSON.parse((await call(`/v2/repos/${storeRepo}/files?path=store/users/u1.json`, { key: keyA })).json.content);
    assert.deepEqual(Object.keys(u1.items), ["profile"]);
    assert.deepEqual(u1.items.profile.value, { name: "Ada" });

    // Crons: the thread's cron on its agent; the stateless cron on its own agent.
    assert.deepEqual(r.imported.schedules.map((s: any) => [s.cronId, s.agentKey]), [["c1", `lg-${T1}`], ["c2", "lg-cron-c2"]]);
    const sch = await call(`/v2/agents/lg-${T1}/schedules`, { key: keyA });
    const c1 = (Array.isArray(sch.json) ? sch.json : sch.json.schedules).find((s: any) => s.id === "lg_c1");
    assert.equal(c1.cronExpr, "0 9 * * *");
    assert.equal(c1.timeZone, "America/Chicago");
    assert.equal(c1.prompt, "Daily digest");

    // The source saw the key only as x-api-key, and only GET/POST reads.
    assert.ok(fake.seen.length > 0);
    for (const s of fake.seen) {
      assert.equal(s.headers["x-api-key"], SOURCE_KEY);
      assert.equal(s.headers.authorization, undefined);
      assert.ok(s.method === "GET" || s.method === "POST");
    }
    assert.equal(r.source.requests, fake.seen.length);
  });

  it("stores no copy of the source key", async () => {
    assert.ok(!JSON.stringify(reportA).includes(SOURCE_KEY));
    const paths = [
      "/v2/definitions",
      `/v2/agents/lg-${T1}`,
      `/v2/agents/lg-${T1}/history?after=0&limit=50`,
      `/v2/agents/lg-${T1}/schedules`,
      `/v2/agents/lg-${T1}/events`,
      `/v2/repos/${reportA.imported.agents[0].repoId}/read-all`,
      `/v2/repos/${reportA.imported.store.repoId}/read-all`,
      "/v2/agents",
      "/v2/repos",
    ];
    for (const path of paths) {
      const res = await call(path, { key: keyA });
      assert.equal(res.status, 200, `${path}: ${res.text}`);
      assert.ok(!res.text.includes(SOURCE_KEY), `${path} leaks the source key`);
    }
  });

  it("is idempotent and the imported thread keeps running", async () => {
    const again = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: importBody({ include: { store: false, crons: false } }) });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.imported.agents[0].status, "already_imported");
    const hist = await call(`/v2/agents/lg-${T1}/history?after=0&limit=50`, { key: keyA });
    assert.equal(hist.json.messages.length, 5);

    // Drop the fixture's unreachable MCP server, then run on the imported history.
    const up = await call(`/v2/agents/lg-${T1}`, { method: "PUT", key: keyA, body: JSON.stringify({ mcpServers: [] }) });
    assert.ok(up.status === 200 || up.status === 201, up.text);
    const run = await call(`/v2/agents/lg-${T1}/runs`, { method: "POST", key: keyA, body: JSON.stringify({ prompt: "Summarize", wait: true }) });
    assert.equal(run.status, 200, run.text);
    assert.equal(run.json.status, "completed", run.text);
    assert.match(run.json.text, /Summarize/);
  });

  it("a rerun keeps workspace edits made after the import and leaves the repo head alone (#1448)", async () => {
    const agent = await call(`/v2/agents/lg-${T1}`, { key: keyA });
    const repoId = agent.json.repoId;
    const edit = await call(`/v2/repos/${repoId}/write`, {
      method: "POST",
      key: keyA,
      body: JSON.stringify({ puts: [{ path: "draft.md", content: "# Draft\nEdited after the import" }], message: "edit draft" }),
    });
    assert.equal(edit.status, 200, edit.text);
    const head = (await call(`/v2/repos/${repoId}/history?limit=1`, { key: keyA })).json.commits[0];
    const before = fake.seen.length;

    const again = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: importBody({ include: { store: false, crons: false } }) });
    assert.equal(again.status, 200, again.text);
    assert.deepEqual(again.json.imported.agents.map((a: any) => [a.threadId, a.status, a.repoId]), [[T1, "already_imported", repoId]]);
    assert.equal((await call(`/v2/repos/${repoId}/files?path=draft.md`, { key: keyA })).json.content, "# Draft\nEdited after the import");
    assert.deepEqual((await call(`/v2/repos/${repoId}/history?limit=1`, { key: keyA })).json.commits[0], head);
    // A finished thread is not read from the source again.
    assert.ok(!fake.seen.slice(before).some((s: any) => s.path.includes(`/threads/${T1}/`)), "the finished thread's state was read again");
    const hist = await call(`/v2/agents/lg-${T1}/history?after=0&limit=50`, { key: keyA });
    assert.ok(hist.json.messages.length >= 5);
  });

  it("pages threads with next", async () => {
    const res = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: importBody({ dryRun: true, threads: { limit: 1 } }) });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.next, { threads: { offset: 1 } });
    assert.ok(res.json.imported.store, "the first page brings the store");
    const second = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: importBody({ dryRun: true, threads: { limit: 1, offset: 1 } }) });
    assert.equal(second.json.imported.store, null, "later pages skip the store by default");
    assert.ok(second.json.notImported.some((n: any) => n.id === T2));
  });

  it("refuses unsafe source URLs, redirects and a bad key without echoing it", async () => {
    for (const url of [
      "http://10.0.0.1",
      "https://10.1.2.3/api",
      "https://169.254.169.254",
      "https://localhost:8123",
      "https://metadata.google.internal",
      "https://user:pass@example.com",
      "https://[::1]:8123",
      "https://192.168.1.10",
      "ftp://example.com",
      "http://example.com",
      `${fake.url}/deploy?x=1`,
    ]) {
      const res = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: JSON.stringify({ url, apiKey: SOURCE_KEY }) });
      assert.equal(res.status, 400, `${url}: ${res.text}`);
      assert.equal(res.json.error.code, "invalid_source_url", url);
      assert.ok(!res.text.includes(SOURCE_KEY));
    }

    fake.seen.length = 0;
    const redirected = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: JSON.stringify({ url: `${fake.url}/redirect`, apiKey: SOURCE_KEY }) });
    assert.equal(redirected.status, 502, redirected.text);
    assert.equal(redirected.json.error.code, "source_redirect_refused");
    assert.equal(fake.seen.length, 1, "the redirect target is never requested");

    const echoed = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: JSON.stringify({ url: `${fake.url}/echo`, apiKey: SOURCE_KEY }) });
    assert.equal(echoed.status, 502, echoed.text);
    assert.ok(!echoed.text.includes(SOURCE_KEY), "an echoed key is scrubbed from errors");
    assert.match(echoed.text, /\[redacted\]/);

    const wrong = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: JSON.stringify({ url: `${fake.url}/deploy`, apiKey: "lsv2_wrong_key_123" }) });
    assert.equal(wrong.status, 400, wrong.text);
    assert.equal(wrong.json.error.code, "source_unauthorized");
    assert.ok(!wrong.text.includes("lsv2_wrong_key_123"));

    const big = await call("/v2/import/langgraph", { method: "POST", key: keyA, body: JSON.stringify({ url: `${fake.url}/deploy`, apiKey: SOURCE_KEY, pad: "x".repeat(70_000) }) });
    assert.equal(big.status, 413);
  });

  it("keeps tenants apart", async () => {
    const a = reportA.imported.agents[0];
    assert.equal((await call(`/v2/agents/lg-${T1}`, { key: keyB })).status, 404);
    assert.equal((await call(`/v2/definitions/lg-${RESEARCH}`, { key: keyB })).status, 404);
    assert.notEqual((await call(`/v2/repos/${a.repoId}/files?path=draft.md`, { key: keyB })).status, 200);
    assert.notEqual((await call(`/v2/repos/${reportA.imported.store.repoId}/files?path=store/users/u1.json`, { key: keyB })).status, 200);

    const res = await call("/v2/import/langgraph", { method: "POST", key: keyB, body: importBody() });
    assert.equal(res.status, 200, res.text);
    const b = res.json.imported.agents[0];
    assert.equal(b.status, "imported");
    assert.notEqual(b.repoId, a.repoId);
    const stateA = await call(`/v2/agents/lg-${T1}`, { key: keyA });
    const stateB = await call(`/v2/agents/lg-${T1}`, { key: keyB });
    assert.notEqual(stateA.json.id, stateB.json.id);
    // Tenant A's agent kept its own history (5 imported + the follow-up run's 2).
    assert.equal((await call(`/v2/agents/lg-${T1}/history?after=0&limit=50`, { key: keyA })).json.messages.length, 7);
    assert.equal((await call(`/v2/agents/lg-${T1}/history?after=0&limit=50`, { key: keyB })).json.messages.length, 5);
  });
});
