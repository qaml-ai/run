/**
 * The Claude Managed Agents importer's migration report, driven directly with a fake Anthropic API and an in-memory
 * sink: every item has a status and reason, workspace files are reported (and copied with copy_files), models are
 * mapped or named as unmappable, and nothing the importer leaves behind goes without a warning.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importFromAnthropic, MAX_COPY_FILE_BYTES, type ImportFile, type ImportSink } from "../worker/src/compat/anthropic/importer.ts";
import { NOT_MOVED, type ImportReport, type ReportItem } from "../worker/src/compat/anthropic/import-report.ts";

const KEY = "sk-ant-report-test-key-0001";
const ORIGIN = "http://127.0.0.1:1";

const AGENT = {
  id: "agent_011REPORT",
  type: "agent",
  name: "Report agent",
  system: "Write reports.",
  model: { id: "claude-sonnet-5-5" },
  tools: [
    {
      type: "agent_toolset_20260401",
      default_config: { enabled: false },
      configs: [
        { name: "bash", enabled: true },
        { name: "read", enabled: true },
        { name: "write", enabled: true, permission_policy: { type: "always_ask" } },
        { name: "web_search", enabled: true, allowed_domains: ["example.com"] },
      ],
    },
    {
      type: "mcp_toolset",
      mcp_server_name: "crm",
      default_config: { permission_policy: { type: "always_ask" } },
      configs: [{ name: "search", permission_policy: { type: "always_allow" } }, { name: "delete", permission_policy: { type: "always_ask" } }],
    },
  ],
  mcp_servers: [{ type: "url", name: "crm", url: "https://mcp.example.com/mcp" }],
  skills: [{ type: "anthropic", skill_id: "xlsx" }, { type: "custom", skill_id: "skill_01QUARTERLY", version: "latest" }],
  metadata: {},
  multiagent: { type: "coordinator", agents: [] },
  version: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
};
const OR_AGENT = { ...AGENT, id: "agent_011ROUTED", model: { id: "claude-haiku-5-5" }, tools: [], mcp_servers: [], skills: [], multiagent: null };
const BAD_AGENT = { ...OR_AGENT, id: "agent_011NOMODEL", model: { id: "claude-retired-1" } };
const ENV = {
  id: "env_011REPORT",
  type: "environment",
  name: "prod",
  metadata: {},
  config: {
    type: "cloud",
    networking: { type: "limited", allowed_hosts: ["api.example.com"], allow_mcp_servers: true, allow_package_managers: false },
    packages: { type: "packages", apt: [], cargo: [], gem: [], go: [], npm: [], pip: ["pandas"] },
  },
  archived_at: null,
};
const SESSION = {
  id: "sesn_011REPORT",
  type: "session",
  agent: AGENT,
  environment_id: ENV.id,
  title: "Q3 report",
  metadata: {},
  vault_ids: ["vlt_011CRM"],
  resources: [
    // As Anthropic returns it: the session's copy of the upload, at its path in the sandbox.
    { id: "sesrsc_011A", type: "file", file_id: "file_011INPUTCOPY", mount_path: "/mnt/session/uploads/input/data.csv" },
    { id: "sesrsc_011B", type: "github_repository", url: "https://github.com/acme/reports" },
    { id: "sesrsc_011C", type: "memory_store", memory_store_id: "memstore_011X" },
  ],
  archived_at: null,
};
const BAD_SESSION = { ...SESSION, id: "sesn_011BADMODEL", agent: BAD_AGENT, vault_ids: [], resources: [] };
const EVENTS = [
  { id: "sevt_1", type: "user.message", content: [{ type: "text", text: "Write the Q3 report" }], processed_at: "2026-10-03T00:00:01.000Z" },
  { id: "sevt_2", type: "agent.tool_use", name: "write", input: { file_path: "/workspace/report.md", content: "# Q3" }, processed_at: "2026-10-03T00:00:02.000Z" },
  { id: "sevt_3", type: "agent.tool_result", tool_use_id: "sevt_2", content: [{ type: "text", text: "ok" }], processed_at: "2026-10-03T00:00:03.000Z" },
  { id: "sevt_4", type: "agent.message", content: [{ type: "text", text: "Done: report.md and chart.png" }], processed_at: "2026-10-03T00:00:04.000Z" },
];
const STORE = {
  id: "memstore_011X",
  type: "memory_store",
  name: "Team Notes",
  description: "What the team prefers.",
  metadata: { team: "reports" },
  created_at: "2026-09-01T00:00:00.000Z",
  updated_at: "2026-09-02T00:00:00.000Z",
  archived_at: null,
};
const MEMORIES = [
  { type: "memory", id: "mem_011A", path: "/prefs.md", content: "Use tabs.", created_at: "2026-09-01T00:00:01.000Z" },
  { type: "memory", id: "mem_011B", path: "/huge.md", content: "x".repeat(102_401) },
];
const CHART = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 250, 251]);
const FILES = [
  { id: "file_011CHART", type: "file", filename: "chart.png", mime_type: "image/png", size_bytes: CHART.byteLength, downloadable: true },
  { id: "file_011HUGE", type: "file", filename: "dump.bin", mime_type: "application/octet-stream", size_bytes: MAX_COPY_FILE_BYTES + 1, downloadable: true },
  // The session's copy of the mounted upload: not downloadable, reported with the session's resources.
  // Anthropic names the copy after the upload, not after its mount path.
  { id: "file_011INPUTCOPY", type: "file", filename: "q3-orders.csv", mime_type: "text/csv", size_bytes: 10, downloadable: false },
];

function fakeAnthropic(opts: { sessions?: unknown[]; agents?: unknown[] } = {}) {
  const calls: string[] = [];
  const betas = new Map<string, string>();
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push(url.pathname + url.search);
    betas.set(url.pathname, new Headers(init?.headers).get("anthropic-beta") ?? "");
    const key = new Headers(init?.headers).get("x-api-key");
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (key !== KEY) return json({ type: "error", error: { type: "authentication_error", message: "bad key" } }, 401);
    const page = (data: unknown[]) => json({ data, next_page: null });
    switch (url.pathname) {
      case "/v1/sessions": return page(opts.sessions ?? [SESSION]);
      case "/v1/agents": return page(opts.agents ?? [AGENT, OR_AGENT]);
      case `/v1/agents/${AGENT.id}/versions`: return page([AGENT]);
      case `/v1/agents/${OR_AGENT.id}/versions`: return page([OR_AGENT]);
      case `/v1/agents/${BAD_AGENT.id}/versions`: return page([BAD_AGENT]);
      case "/v1/environments": return page([ENV]);
      case "/v1/vaults": return page([{ id: "vlt_011CRM", display_name: "crm" }]);
      case "/v1/memory_stores": return page([STORE]);
      case `/v1/memory_stores/${STORE.id}`: return json(STORE);
      case `/v1/memory_stores/${STORE.id}/memories`: return page(MEMORIES);
      case `/v1/sessions/${SESSION.id}`: return json(SESSION);
      case `/v1/sessions/${SESSION.id}/events`: return page(EVENTS);
      case `/v1/sessions/${BAD_SESSION.id}/events`: return page([]);
      case "/v1/files": return page(url.searchParams.get("scope_id") === SESSION.id ? FILES : []);
      case "/v1/files/file_011CHART/content": return new Response(CHART, { status: 200, headers: { "content-type": "image/png" } });
      default: return json({ type: "error", error: { type: "not_found_error", message: url.pathname } }, 404);
    }
  };
  return { fetchImpl, calls, betas };
}

function memorySink(opts: { writeError?: string } = {}) {
  const sessions: Array<{ id: string; messages: number; files: ImportFile[] }> = [];
  const stores: Array<{ store: Record<string, unknown>; memories: Array<{ path: string; content: string }> }> = [];
  let writes = 0;
  const sink: ImportSink = {
    putAgentVersions: async () => {
      writes++;
    },
    createEnvironment: async () => {
      writes++;
    },
    createSession: async (session, messages, files) => {
      writes++;
      sessions.push({ id: session.id as string, messages: messages.length, files });
      return files.map((f) => (opts.writeError ? { path: f.path, error: opts.writeError } : { path: f.path }));
    },
    putMemoryStore: async (store, memories) => {
      writes++;
      stores.push({ store, memories });
    },
    exists: async () => false,
  };
  return { sink, sessions, stores, writes: () => writes };
}

const mapModel = async (id: string) => {
  if (id === "claude-retired-1") throw new Error("'anthropic/claude-retired-1' has no known price, so platform-billed runs on it fail with model_price_unknown");
  if (id === "claude-haiku-5-5") return "openrouter/anthropic/claude-haiku-5.5";
  return `anthropic/${id}`;
};

async function run(body: Record<string, unknown>, extra: { sessions?: unknown[]; agents?: unknown[]; writeError?: string } = {}) {
  const anthropic = fakeAnthropic(extra);
  const mem = memorySink(extra);
  const report = await importFromAnthropic({ anthropic_api_key: KEY, ...body }, mem.sink, {
    origin: ORIGIN,
    fetchImpl: anthropic.fetchImpl,
    mapModel,
    networkingEnforced: true,
  });
  return { report, mem, calls: anthropic.calls, betas: anthropic.betas };
}

const fileItems = (r: ImportReport) => r.items.filter((i) => i.kind === "file");
const find = (r: ImportReport, pred: (i: ReportItem) => boolean) => {
  const it = r.items.find(pred);
  assert.ok(it, `no such item in ${JSON.stringify(r.items.map((i) => `${i.kind}:${i.path ?? i.id}`))}`);
  return it;
};
const comparable = ({ dry_run: _d, summary: _s, ...rest }: ImportReport) => rest;

describe("Claude Managed Agents import report", () => {
  it("a dry run reports the session's workspace file as needs_action, and so does the real run", async () => {
    const dry = await run({ dry_run: true });
    assert.equal(dry.report.dry_run, true);
    assert.equal(dry.mem.writes(), 0, "a dry run writes nothing");

    const written = find(dry.report, (i) => i.kind === "file" && i.path === "/workspace/report.md");
    assert.equal(written.status, "needs_action");
    assert.equal(written.source, "transcript");
    assert.equal(written.session_id, SESSION.id);
    assert.match(written.reason, /outside \/mnt\/session\/outputs/);
    assert.match(written.next_step ?? "", /POST \/v2\/repos\/<repoId>\/write/);
    assert.ok(written.docs?.startsWith("https://"));

    const chart = find(dry.report, (i) => i.kind === "file" && i.id === "file_011CHART");
    assert.equal(chart.status, "needs_action");
    assert.match(chart.reason, /copy_files was not set/);
    // The mounted upload is reported once, as the resource, not again as its session copy.
    const input = dry.report.items.filter((i) => i.id === "file_011INPUTCOPY");
    assert.equal(input.length, 1, JSON.stringify(input));
    assert.equal(input[0]!.source, "mounted_resource");
    assert.equal(input[0]!.path, "/mnt/session/uploads/input/data.csv");

    const ready = dry.report.sessions_ready.find((s) => s.id === SESSION.id);
    assert.equal(ready?.ready_to_use, false);
    assert.ok(ready.blockers.some((b) => b.includes("/workspace/report.md")), JSON.stringify(ready.blockers));
    assert.ok(dry.report.warnings.some((w) => w.includes("/workspace/report.md")));
    assert.match(dry.report.summary, /dry run/);
    assert.match(dry.report.summary, /Ready to use: 0 of 1 session/);
    assert.match(dry.report.summary, /After importing:/);

    const real = await run({});
    assert.equal(real.report.dry_run, false);
    assert.deepEqual(comparable(real.report), comparable(dry.report), "the real run reports what its dry run said");
    assert.equal(find(real.report, (i) => i.path === "/workspace/report.md").status, "needs_action");
    assert.deepEqual(real.mem.sessions.map((s) => ({ id: s.id, files: s.files.length })), [{ id: SESSION.id, files: 0 }]);
    assert.ok(!real.calls.some((c) => c.includes("/content")), "nothing is downloaded without copy_files");
  });

  it("copy_files copies the session's outputs into its workspace, within the size limits, with a status per file", async () => {
    const dry = await run({ dry_run: true, copy_files: true });
    const chartDry = find(dry.report, (i) => i.id === "file_011CHART");
    assert.equal(chartDry.status, "imported");
    assert.equal(chartDry.camelrun_path, "/workspace/outputs/chart.png");
    assert.ok(!dry.calls.some((c) => c.includes("/content")), "a dry run downloads nothing");

    const real = await run({ copy_files: true });
    assert.deepEqual(comparable(real.report), comparable(dry.report));
    const [created] = real.mem.sessions;
    assert.deepEqual(created?.files.map((f) => f.path), ["outputs/chart.png"]);
    assert.deepEqual(new Uint8Array(Buffer.from(created!.files[0]!.base64, "base64")), CHART);

    const huge = find(real.report, (i) => i.id === "file_011HUGE");
    assert.equal(huge.status, "needs_action");
    assert.match(huge.reason, new RegExp(`limit of ${MAX_COPY_FILE_BYTES} bytes per file`));
    // Files outside /mnt/session/outputs/ stay needs_action: the API cannot read them.
    assert.equal(find(real.report, (i) => i.path === "/workspace/report.md").status, "needs_action");

    const failing = await run({ copy_files: true }, { writeError: "camelfs unavailable" });
    const chartFail = find(failing.report, (i) => i.id === "file_011CHART");
    assert.equal(chartFail.status, "needs_action");
    assert.match(chartFail.reason, /camelfs unavailable/);
    assert.equal(chartFail.camelrun_path, undefined);
  });

  it("copies memory stores with their current memories, sending only the memory beta, and says what it left out", async () => {
    const dry = await run({ dry_run: true });
    const item = find(dry.report, (i) => i.kind === "memory_store" && i.id === STORE.id);
    assert.equal(item.status, "imported_with_changes");
    assert.match(item.reason, /1 memory\(ies\) copied as they are now; their version history is not copied/);
    assert.deepEqual(item.changes, ["not copied: /huge.md: over 102400 bytes"]);
    assert.match(item.next_step ?? "", /POST \/v1\/memory_stores\/memstore_011X\/memories/);
    assert.equal(dry.mem.stores.length, 0, "a dry run writes nothing");
    // Anthropic answers 400 to both betas on a memory store call: the importer sends only the memory one.
    assert.equal(dry.betas.get("/v1/memory_stores"), "agent-memory-2026-07-22");
    assert.equal(dry.betas.get(`/v1/memory_stores/${STORE.id}/memories`), "agent-memory-2026-07-22");
    assert.equal(dry.betas.get("/v1/agents"), "managed-agents-2026-04-01");
    assert.ok(dry.calls.includes(`/v1/memory_stores/${STORE.id}/memories?view=full&limit=20`));
    // The session that attached it is told the store is copied but not mounted.
    const ref = find(dry.report, (i) => i.kind === "memory_store_reference" && i.session_id === SESSION.id);
    assert.equal(ref.status, "needs_action");
    assert.match(ref.reason, /the store is copied, but an imported session does not mount it/);
    assert.match(ref.next_step ?? "", /"memory_store_id": "memstore_011X"/);

    const real = await run({});
    assert.deepEqual(comparable(real.report), comparable(dry.report));
    assert.deepEqual(real.mem.stores.map((s) => [s.store.id, s.store.name, s.memories.map((m) => [m.path, m.content])]), [
      [STORE.id, "Team Notes", [["/prefs.md", "Use tabs."]]],
    ]);

    // With session_ids, only the stores those sessions attach, fetched one by one.
    const only = await run({ session_ids: [SESSION.id], dry_run: true });
    assert.ok(only.calls.includes(`/v1/memory_stores/${STORE.id}`));
    assert.ok(!only.calls.some((c) => c.startsWith("/v1/memory_stores?")));
    assert.equal(find(only.report, (i) => i.kind === "memory_store").status, "imported_with_changes");
  });

  it("names what each model became and any model it could not map, never substituting one", async () => {
    const { report } = await run({ dry_run: true }, { sessions: [SESSION, BAD_SESSION], agents: [AGENT, OR_AGENT, BAD_AGENT] });
    const byId = new Map(report.models.map((m) => [m.anthropic_model, m]));
    assert.deepEqual(
      { ...byId.get("claude-sonnet-5-5"), used_by: undefined },
      { anthropic_model: "claude-sonnet-5-5", camelrun_model: "anthropic/claude-sonnet-5-5", status: "imported", reason: "the same model, sent straight to Anthropic", used_by: undefined },
    );
    assert.deepEqual(byId.get("claude-sonnet-5-5")?.used_by, [`${AGENT.id}@1`, SESSION.id]);
    const routed = byId.get("claude-haiku-5-5");
    assert.equal(routed?.status, "imported_with_changes");
    assert.equal(routed?.camelrun_model, "openrouter/anthropic/claude-haiku-5.5");
    assert.match(routed?.reason ?? "", /OpenRouter/);
    const retired = byId.get("claude-retired-1");
    assert.equal(retired?.status, "needs_action");
    assert.equal(retired?.camelrun_model, null, "an unmappable model is not replaced by another");
    assert.match(retired?.reason ?? "", /model_price_unknown/);
    assert.ok(retired?.next_step);
    const bad = report.sessions_ready.find((s) => s.id === BAD_SESSION.id);
    assert.equal(bad?.ready_to_use, false);
    assert.ok(bad.blockers.some((b) => b.startsWith("model claude-retired-1")), JSON.stringify(bad.blockers));
    assert.ok(report.warnings.some((w) => w.startsWith("model claude-retired-1")));
    assert.match(report.summary, /claude-retired-1 -> NOT MAPPED/);
  });

  it("reports tool, permission and networking differences", async () => {
    const { report } = await run({ dry_run: true });
    const t = report.tools.filter((d) => d.subject === `${AGENT.id}@1`);
    const has = (kind: string, status: string, re: RegExp) =>
      assert.ok(t.some((d) => d.kind === kind && d.status === status && re.test(d.detail)), `${kind}/${status} ${re}: ${JSON.stringify(t)}`);
    has("toolset", "honoured", /bash, read, write enabled/);
    // Each tool's enabled flag is honoured exactly: no "disabled at Anthropic but available" difference.
    assert.ok(!t.some((d) => d.kind === "toolset" && d.status === "changed"), JSON.stringify(t));
    has("permission", "honoured", /always_ask honoured for write/);
    // A restriction camelRun cannot enforce disables the tool rather than dropping the restriction.
    has("toolset", "dropped", /web_search imported disabled: its allowed_domains cannot be enforced/);
    // The always_ask default still covers every tool but the always_allow exception, as at Anthropic.
    has("permission", "honoured", /MCP server crm: always_ask on every tool except search \(always_allow\)/);
    assert.ok(!t.some((d) => d.kind === "permission" && d.status === "changed"), JSON.stringify(t));
    has("mcp_server", "changed", /credential/);
    has("skill", "dropped", /xlsx/);
    has("skill", "needs_action", /skill_01QUARTERLY/);
    has("multiagent", "dropped", /multiagent/);
    const net = report.tools.find((d) => d.subject === ENV.id);
    assert.equal(net?.kind, "networking");
    assert.equal(net?.status, "enforced");
    const env = find(report, (i) => i.kind === "environment");
    assert.equal(env.status, "needs_action");
    assert.match(env.reason, /pip \(pandas\)/);
    assert.ok(!env.changes?.some((c) => /not enforced/.test(c)));
    // Limited networking without allow_package_managers cannot install them: new sessions are refused until it changes.
    assert.match(env.reason, /allow_package_managers: true; new sessions on it are refused until they change/);
  });

  it("leaves no category the importer skips without a warning and a note", async () => {
    const { report } = await run({ dry_run: true });
    assert.deepEqual(report.not_moved.map((n) => n.what), NOT_MOVED.map((n) => n.what));
    for (const n of report.not_moved) assert.ok(n.next_step && n.docs.startsWith("https://"), n.what);
    assert.ok(report.warnings.some((w) => /Workspace files, environment packages, vault secrets, MCP credentials, memory store history, files, deployments and scheduled runs are not/.test(w)));
    // Every needs_action item, model and tool difference has a warning line.
    for (const it of report.items.filter((i) => i.status === "needs_action")) {
      assert.ok(report.warnings.some((w) => w.startsWith(`${it.kind} ${it.path ?? it.id}:`)), `${it.kind} ${it.id}`);
      assert.ok(it.next_step, `${it.kind} ${it.id} has a next step`);
    }
    for (const d of report.tools.filter((x) => x.status !== "honoured" && x.status !== "enforced")) {
      assert.ok(report.warnings.some((w) => w.includes(d.detail)), d.detail);
    }
    // One item for each kind of thing it does not move.
    const kinds = new Set(report.items.filter((i) => i.status === "needs_action").map((i) => i.kind));
    for (const k of ["vault", "vault_reference", "file", "repository_reference", "memory_store_reference", "environment"]) assert.ok(kinds.has(k as never), k);
    for (const k of ["agent", "agent_version", "environment", "session", "file", "vault"] as const) assert.ok(report.counts[k], k);
    assert.equal(report.counts.all.total, report.items.length);
    assert.equal(report.checklist.length, 8);

    // An empty account still says what the importer never moves.
    const empty = await run({ dry_run: true }, { sessions: [], agents: [] });
    assert.ok(empty.report.warnings.length > 0);
    assert.equal(empty.report.not_moved.length, NOT_MOVED.length);
  });

  it("refuses a copy_files that is not a boolean before calling Anthropic", async () => {
    await assert.rejects(run({ copy_files: "yes" }), /copy_files must be true or false/);
  });
});
