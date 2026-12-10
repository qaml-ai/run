/**
 * Coding handoff over Hosted MCP (hosted-mcp-coding.ts) through the real Worker, TenantDO and AgentDO (the proxied
 * credentials fixture, with the internet faked): `githubRepos` on upsert_agent/start_agent names a stored credential
 * and never takes a token; a key without a credential scope cannot use one; delegate_task applies the coder preset,
 * a $1 default budget and a per-repo agent, and refuses an unsafe notify URL before starting anything.
 * No response ever holds the token.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

const ADMIN_SECRET = "test-admin-secret-mcp-coding";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const PAT = `github_pat_${crypto.randomUUID().replaceAll("-", "")}`;

describe("coding handoff over Hosted MCP (githubRepos credentials, delegate_task)", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let base: string;
  let tenantId: string;
  let key: string;
  let otherKey: string;
  const texts: string[] = [];
  let rpcId = 1;

  async function api(method: string, path: string, body?: unknown, auth: string = key): Promise<{ status: number; json: Record<string, any>; text: string }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    texts.push(text);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  }

  async function rpc(method: string, params: Record<string, unknown>, auth: string = key): Promise<Record<string, any>> {
    const res = await fetch(`${base}/v2/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const raw = await res.text();
    texts.push(raw);
    const line = raw.includes("data:") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).find((l) => l.includes("\"result\"") || l.includes("\"error\"")) ?? "{}" : raw;
    return JSON.parse(line);
  }

  async function call(name: string, args: Record<string, unknown>, auth: string = key): Promise<{ isError: boolean; text: string; json: Record<string, any> }> {
    const msg = await rpc("tools/call", { name, arguments: args }, auth);
    const text = msg.result?.content?.[0]?.text ?? JSON.stringify(msg.error ?? msg);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { isError: Boolean(msg.result?.isError) || Boolean(msg.error), text, json };
  }

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-coding-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-mcp-coding-test",
      main: fileURLToPath(new URL("./fixtures/proxied-credentials-worker.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default", DURABLE_TASK_ENGINE: "durable_object" },
      durable_objects: {
        bindings: [
          { name: "TENANT_DO", class_name: "TenantDO" },
          { name: "AGENT_DO", class_name: "AgentDO" },
          { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          { name: "DURABLE_TASK_DO", class_name: "DurableTaskDO" },
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
        { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        { tag: "v3", new_sqlite_classes: ["DurableTaskDO"] },
      ],
    }));
    worker = await startTestWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1" }, logLevel: "none" } });
    base = (await worker.url).origin;
    await waitForWorkerHealth(base);
    const a = await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-coding", initialCreditsUsd: 5 });
    tenantId = a.tenantId;
    key = a.apiKey;
    otherKey = (await CamelRun.createTenant({ baseUrl: base, adminKey: ADMIN_SECRET, name: "mcp-coding-b", initialCreditsUsd: 5 })).apiKey;
  });

  after(async () => {
    await worker?.dispose();
    rmSync(tempDir, { recursive: true, force: true });
    // Nothing the API or MCP answered holds the token.
    for (const t of texts) assert.ok(!t.includes(PAT), "a response held the token");
  });

  it("lists delegate_task and task_artifacts, and githubRepos without a token field", async () => {
    const list = await rpc("tools/list", {});
    const tools = list.result.tools as Array<{ name: string; inputSchema: Record<string, any>; description: string }>;
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ["delegate_task", "task_artifacts", "upsert_agent", "start_agent"]) assert.ok(byName.has(name), name);
    for (const name of ["upsert_agent", "start_agent"]) {
      const props = byName.get(name)!.inputSchema.properties;
      assert.ok(props.githubRepos && props.sandbox && props.network, `${name} has the coding fields`);
      const item = props.githubRepos.anyOf?.find((s: any) => s.type === "array")?.items ?? props.githubRepos.items;
      assert.ok(item.properties.credential, `${name}.githubRepos[].credential`);
      assert.equal(item.properties.token, undefined, `${name}.githubRepos[] has no token`);
      assert.equal(item.additionalProperties, false);
    }
    const delegate = byName.get("delegate_task")!;
    assert.match(delegate.description, /never pass a token/);
    assert.match(delegate.description, /^[^.]+opens a pull request[^.]*token[^.]*\./i);
    assert.match(delegate.description, /^[^.]+\.[^.]*mode "patch"[^.]*read-only/i);
    assert.deepEqual(delegate.inputSchema.properties.mode.enum, ["pr", "patch"]);
    assert.deepEqual(delegate.inputSchema.required, ["repo"]);
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.match(init.result.instructions, /mode "patch" clones read-only/);
  });

  it("refuses a token in githubRepos over MCP, before anything is created", async () => {
    const res = await call("upsert_agent", { key: "inline-token", githubRepos: [{ url: "https://github.com/acme/app", token: PAT }] });
    assert.ok(res.isError, res.text);
    assert.match(res.text, /never accepted over MCP/);
    assert.equal((await api("GET", "/v2/agents/inline-token")).status, 404);
    const viaStart = await call("start_agent", { key: "inline-token", message: "hi", githubRepos: [{ url: "https://github.com/acme/app", token: PAT }] });
    assert.ok(viaStart.isError);
    assert.match(viaStart.text, /never accepted over MCP/);
  });

  it("refuses a credential that is not stored, saying how to store one", async () => {
    const res = await call("upsert_agent", { key: "no-cred", githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app" }] });
    assert.ok(res.isError, res.text);
    assert.match(res.text, /github_credential_not_found|No stored credential 'github-acme-app'/);
    assert.match(res.text, /PUT .*\/v2\/credentials\/github-acme-app/);
    assert.equal((await api("GET", "/v2/agents/no-cred")).status, 404, "nothing was created");
  });

  it("attaches a repository whose token is a stored credential, and reads it back without the token", async () => {
    const put = await api("PUT", "/v2/credentials/github-acme-app", { value: PAT, envName: "GITHUB_PAT", allowedHosts: ["github.com", "api.github.com"] });
    assert.equal(put.status, 201, put.text);
    const res = await call("upsert_agent", {
      key: "mcp-coder",
      builtins: ["files", "bash"],
      githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app", branch: "main" }],
      network: { allowedHosts: ["github.com", "api.github.com", "registry.npmjs.org"] },
    });
    assert.ok(!res.isError, res.text);
    const read = await api("GET", "/v2/agents/mcp-coder");
    assert.equal(read.status, 200, read.text);
    const repos = read.json.githubRepos as Array<Record<string, unknown>>;
    assert.equal(repos.length, 1);
    assert.equal(repos[0]!.url, "https://github.com/acme/app");
    assert.equal(repos[0]!.credential, "github-acme-app");
    assert.equal(repos[0]!.hasToken, true);
    assert.deepEqual(repos[0]!.checkout, { type: "branch", name: "main" });
    for (const h of ["github.com", "api.github.com", "registry.npmjs.org"]) assert.ok((read.json.network?.allowedHosts ?? []).includes(h), `network has ${h}: ${JSON.stringify(read.json.network)}`);
    // The binding points at the repo's token document, which references the credential (operator read).
    const op = await fetch(`${base}/v2/agents/mcp-coder`, { headers: { "x-admin-key": ADMIN_SECRET, "x-tenant-id": tenantId } });
    const bindings = ((await op.json()) as { egressSecrets?: Array<{ kind?: string; ghEnv?: boolean }> }).egressSecrets ?? [];
    assert.ok(bindings.some((b) => b.kind === "github" && b.ghEnv), "a github binding with GH_TOKEN");
  });

  it("refuses a key without a credential scope on MCP and REST, before any credential is read (no existence leak)", async () => {
    const minted = await api("POST", "/v2/tokens", { name: "mcp-no-cred", scopes: ["mcp", "agent:admin", "agent:read", "agent:run"] });
    assert.equal(minted.status, 201, minted.text);
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    // A stored key and an unknown one answer the same 403: nothing tells which exist, or their hosts.
    for (const credential of ["github-acme-app", "no-such-credential"]) {
      const res = await call("upsert_agent", { key: "scoped-coder", githubRepos: [{ url: "https://github.com/acme/app", credential }] }, scoped);
      assert.ok(res.isError, res.text);
      assert.match(res.text, /credential:read or credential:write/);
      assert.doesNotMatch(res.text, /not_found|allowedHosts/);
      const del = await call("delegate_task", { repo: "acme/app", task: "x", credential }, scoped);
      assert.ok(del.isError, del.text);
      assert.match(del.text, /credential:read or credential:write/);
      // REST: `githubRepos` is kept out of the TenantDO's input, the scope check is not (review finding #1).
      const rest = await api("PUT", "/v2/agents/scoped-rest", { githubRepos: [{ url: "https://github.com/acme/app", credential }] }, scoped);
      assert.equal(rest.status, 403, rest.text);
      assert.match(rest.text, /credential:read or credential:write/);
    }
    assert.equal((await api("GET", "/v2/agents/scoped-rest")).status, 404, "nothing was created");
    assert.equal((await api("GET", "/v2/agents/coder-acme--app")).status, 404, "delegate_task changed nothing");
    // The same key may attach a public repository (no credential).
    const pub = await call("upsert_agent", { key: "scoped-coder", githubRepos: [{ url: "https://github.com/acme/public" }] }, scoped);
    assert.ok(!pub.isError, pub.text);
  });

  it("REST: githubRepos[].credential works the same, and a token with it is refused", async () => {
    const ok = await api("PUT", "/v2/agents/rest-coder", { githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app" }] });
    assert.ok([200, 201].includes(ok.status), ok.text);
    assert.equal((ok.json.githubRepos as Array<Record<string, unknown>>)?.[0]?.credential ?? (await api("GET", "/v2/agents/rest-coder")).json.githubRepos[0].credential, "github-acme-app");
    const both = await api("PUT", "/v2/agents/rest-coder", { githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app", token: PAT }] });
    assert.equal(both.status, 400, both.text);
    const missing = await api("PUT", "/v2/agents/rest-coder-2", { githubRepos: [{ url: "https://github.com/acme/app", credential: "nope" }] });
    assert.equal(missing.status, 404, missing.text);
    assert.equal(missing.json.error?.code ?? missing.json.code, "github_credential_not_found");
    const presets = await api("GET", "/v2/presets/camelrun/coder");
    assert.equal(presets.status, 200, presets.text);
    assert.equal(presets.json.model, "azure/gpt-6.2-sol");
    assert.deepEqual(presets.json.builtins, ["files", "bash"]);
  });

  it("delegate_task: refuses an unsafe notify URL and a repository without a stored token before starting anything", async () => {
    const notify = await call("delegate_task", { repo: "acme/app", task: "Fix it", notify: { webhook: "https://169.254.169.254/latest" } });
    assert.ok(notify.isError);
    assert.match(notify.text, /invalid_webhook_url/);
    const none = await call("delegate_task", { repo: "other/thing", task: "Fix it" });
    assert.ok(none.isError);
    assert.match(none.text, /github-other-thing, github-other, github/);
    assert.match(none.text, /\/v2\/credentials\/github-other-thing/);
    assert.match(none.text, /An agent cannot store credentials/);
    assert.match(none.text, /mode: "patch"/);
    for (const k of ["coder-acme--app", "coder-other--thing"]) assert.equal((await api("GET", `/v2/agents/${k}`)).status, 404, `${k} was not created`);
    const tooMuch = await call("delegate_task", { repo: "acme/app", task: "Fix it", budgetUsd: 1000 });
    assert.ok(tooMuch.isError);
    const badMode = await call("delegate_task", { repo: "acme/app", task: "Fix it", mode: "push" });
    assert.ok(badMode.isError);
  });

  it("another account can use neither the credential nor the tasks", async () => {
    const res = await call("upsert_agent", { key: "thief", githubRepos: [{ url: "https://github.com/acme/app", credential: "github-acme-app" }] }, otherKey);
    assert.ok(res.isError);
    assert.match(res.text, /No stored credential 'github-acme-app'/);
    const del = await call("delegate_task", { repo: "acme/app", task: "x" }, otherKey);
    assert.ok(del.isError);
    assert.match(del.text, /github_credential_not_found|No stored credential/);
  });

  it("refuses a token passed as a credential key without echoing it", async () => {
    const res = await call("delegate_task", { repo: "acme/app", task: "x", credential: PAT });
    assert.ok(res.isError);
    assert.match(res.text, /looks like a GitHub token/);
    const up = await call("upsert_agent", { key: "tok-as-key", githubRepos: [{ url: "https://github.com/acme/app", credential: PAT }] });
    assert.ok(up.isError);
    assert.match(up.text, /looks like a GitHub token/);
    // (The after hook checks no response held PAT.)
  });

  it("delegate_task: upserts the repo's coder agent with the preset, and starts the task with its budget", async () => {
    const res = await call("delegate_task", { repo: "https://github.com/acme/app", task: "Fix issue #42: the install link is broken", model: "mock/default", requestId: "task-42" });
    assert.ok(!res.isError, res.text);
    const out = res.json;
    assert.equal(out.agentKey, "coder-acme--app");
    assert.match(out.taskId, /^run:coder-acme--app:run_/);
    assert.equal(out.taskId, `run:coder-acme--app:${out.runId}`);
    assert.equal(out.budgetUsd, 1);
    assert.equal(out.preset, "camelrun/coder");
    assert.equal(out.credential, "github-acme-app");
    assert.equal(out.repo, "https://github.com/acme/app");
    assert.match(out.branch, /^camelrun\/fix-issue-42-the-install-link-[a-z0-9]{4}$/);
    assert.equal(typeof out.done, "boolean");
    const agent = await api("GET", "/v2/agents/coder-acme--app");
    assert.equal(agent.status, 200, agent.text);
    assert.equal(agent.json.model, "mock/default");
    assert.deepEqual(agent.json.builtins, ["files", "bash"]);
    assert.match(agent.json.instructions, /gh pr create/);
    assert.equal(agent.json.githubRepos[0].credential, "github-acme-app");
    const run = await api("GET", `/v2/agents/coder-acme--app/runs/${out.runId}`);
    assert.equal(run.status, 200, run.text);
    // The task as the agent received it: the repository, the branch to create, then the task.
    let history = "";
    for (let i = 0; i < 50 && !history.includes("Branch to create for this task"); i++) {
      history = (await api("GET", "/v2/agents/coder-acme--app/history?limit=20")).text;
      if (!history.includes("Branch to create for this task")) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(history.includes(`Branch to create for this task: ${out.branch}`), history.slice(0, 2000));
    assert.ok(history.includes("Fix issue #42"));
    assert.ok(history.includes("https://github.com/acme/app (cloned at /workspace/app)"));
    const updatedAt = agent.json.updatedAt;
    // The same requestId is the same task and branch, in any case of the repository's name, and changes nothing
    // (not even with another model asked for).
    const again = await call("delegate_task", { repo: "Acme/App", task: "Fix issue #42: the install link is broken", model: "openrouter/other", requestId: "task-42" });
    assert.ok(!again.isError, again.text);
    assert.equal(again.json.runId, out.runId, again.text);
    assert.equal(again.json.branch, out.branch);
    assert.equal(again.json.retried, true);
    const unchanged = await api("GET", "/v2/agents/coder-acme--app");
    assert.equal(unchanged.json.updatedAt, updatedAt, "a retry changes nothing shared");
    assert.equal(unchanged.json.model, "mock/default");
    // Another task in another case of the name: the same agent and one repository, the clone's token document kept.
    const second = await call("delegate_task", { repo: "ACME/APP", task: "Another", budgetUsd: 2.5, model: "mock/default", requestId: "task-43" });
    assert.ok(!second.isError, second.text);
    assert.equal(second.json.agentKey, "coder-acme--app");
    assert.equal(second.json.budgetUsd, 2.5);
    assert.notEqual(second.json.runId, out.runId);
    const after2 = await api("GET", "/v2/agents/coder-acme--app");
    assert.equal(after2.json.githubRepos.length, 1);
    assert.equal(after2.json.githubRepos[0].url, "https://github.com/acme/app");
    assert.equal(after2.json.githubRepos[0].id, agent.json.githubRepos[0].id, "the same repository: no new token document, clone or VM");
  });

  it("task_artifacts: a malformed task id and a task still going are refused readably", async () => {
    const bad = await call("task_artifacts", { taskId: "swarm:sw_1" });
    assert.ok(bad.isError);
    assert.match(bad.text, /task_artifacts takes a run's task id, run:<agentKey>:<runId>|invalid_task_id/);
    const missing = await call("task_artifacts", { taskId: "run:nobody:run_x" });
    assert.ok(missing.isError);
    assert.match(missing.text, /not found/);
    // Another account cannot read this account's task.
    const runs = await api("GET", "/v2/agents/coder-acme--app/runs?limit=1");
    const runId = (runs.json.runs ?? runs.json.data ?? [])[0]?.id ?? "run_x";
    const foreign = await call("task_artifacts", { taskId: `run:coder-acme--app:${runId}` }, otherKey);
    assert.ok(foreign.isError);
    assert.match(foreign.text, /not found/);
  });

  it("task_artifacts and GET .../artifacts take any run; an agent without a git working copy gets no_git_workspace", async () => {
    const list = await rpc("tools/list", {});
    const tool = (list.result.tools as Array<{ name: string; description: string; inputSchema: Record<string, any> }>).find((t) => t.name === "task_artifacts")!;
    assert.deepEqual(tool.inputSchema.properties.kind.enum, ["diff", "patch"]);
    assert.ok(tool.inputSchema.properties.offset, "offset");
    assert.match(tool.description, /any run:<agentKey>:<runId>/);
    assert.match(tool.description, /nextOffset/);
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.match(init.result.instructions, /task_artifacts\(\{ taskId: "run:<agentKey>:<runId>", kind: "diff" \| "patch" \}\)/);

    const created = await api("PUT", "/v2/agents/plain-notes", { model: "mock/echo", builtins: ["files"] });
    assert.ok(created.status === 200 || created.status === 201, created.text);
    const run = await api("POST", "/v2/agents/plain-notes/runs", { prompt: "hello", wait: true });
    assert.equal(run.status, 200, run.text);
    const viaMcp = await call("task_artifacts", { taskId: `run:plain-notes:${run.json.id}`, kind: "patch" });
    assert.ok(viaMcp.isError, viaMcp.text);
    assert.match(viaMcp.text, /no_git_workspace|no git working copy/);
    assert.match(viaMcp.text, /githubRepos/);
    const viaRest = await api("GET", `/v2/agents/plain-notes/runs/${run.json.id}/artifacts?kind=patch&offset=0`);
    assert.equal(viaRest.status, 409, viaRest.text);
    assert.equal(viaRest.json.error?.code ?? viaRest.json.code, "no_git_workspace");
    // Input is validated before the agent is asked anything.
    for (const q of ["kind=zip", "offset=-1", "limit=999999999", "branch=$(id)", "mountPath=/etc"]) {
      const bad = await api("GET", `/v2/agents/plain-notes/runs/${run.json.id}/artifacts?${q}`);
      assert.equal(bad.status, 400, `${q}: ${bad.text}`);
    }
    assert.equal((await api("GET", `/v2/agents/plain-notes/runs/${run.json.id}/artifacts`, undefined, otherKey)).status, 404, "another account");
  });

  it("delegate_task: notify POSTs one signed task event for the task when it settles", async () => {
    const hits: Array<{ path: string; event: string; body: string }> = [];
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        hits.push({ path: req.url ?? "", event: String(req.headers["x-camelrun-event"] ?? ""), body });
        res.writeHead(200).end("ok");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const addr = srv.address();
      const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/delegate-done`;
      const res = await call("delegate_task", { repo: "acme/app", task: "Notify me when done", model: "mock/default", requestId: "task-notify", notify: { webhook: url } });
      assert.ok(!res.isError, res.text);
      assert.ok(!res.text.includes(url), "the notify URL is not echoed");
      let hit: (typeof hits)[number] | undefined;
      for (let i = 0; i < 450 && !hit; i++) {
        hit = hits.find((h) => h.path === "/delegate-done" && h.event !== "task.input_required");
        if (!hit) await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(hit, "no task event arrived");
      assert.match(hit.event, /^task\.(completed|failed|cancelled)$/);
      assert.equal(JSON.parse(hit.body).data.taskId, res.json.taskId);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("delegate_task mode: 'patch' needs no stored credential for a public repo, withholds push tokens, returns {branch, head, base, summary, testsPassed} without prUrl, and isolates from pr mode", async () => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const baseSha = "fedcba9876543210fedcba9876543210fedcba98";
    const taskPrompt = `Fix public bug [JSON:${JSON.stringify({ branch: "camelrun/fix-public-bug-1a2b", head: headSha, base: baseSha, summary: "Fixed public bug.", testsPassed: true })}]`;

    // Account with zero credentials (`otherKey`) and a scoped key lacking `credential:read` can both run patch mode on a public repo.
    const minted = await api("POST", "/v2/tokens", { name: "mcp-patch-public", scopes: ["mcp", "agent:admin", "agent:read", "agent:run"] }, otherKey);
    assert.equal(minted.status, 201, minted.text);
    const scopedNoCred = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");

    const res = await call("delegate_task", {
      repo: "acme/public",
      task: taskPrompt,
      mode: "patch",
      model: "mock/default",
      requestId: "patch-pub-1",
      waitSeconds: 20,
    }, scopedNoCred);
    assert.ok(!res.isError, res.text);
    const out = res.json;
    assert.equal(out.agentKey, "patch-acme--public");
    assert.equal(out.mode, "patch");
    assert.equal(out.preset, "camelrun/coder-patch");
    assert.equal(out.credential, undefined);
    assert.equal(out.prUrl, undefined);
    assert.equal("prUrl" in out, false);
    assert.equal(out.status, "completed");
    assert.equal(out.done, true);
    assert.equal(out.branch, "camelrun/fix-public-bug-1a2b");
    assert.equal(out.head, headSha);
    assert.equal(out.base, baseSha);
    assert.equal(out.summary, "Fixed public bug.");
    assert.equal(out.testsPassed, true);
    assert.equal(out.output?.prUrl, undefined);

    const agent = await api("GET", "/v2/agents/patch-acme--public", undefined, otherKey);
    assert.equal(agent.status, 200, agent.text);
    assert.equal(agent.json.githubRepos[0].readOnly, true);
    assert.equal(agent.json.githubRepos[0].hasToken, false);
    assert.match(agent.json.instructions, /NEVER run `git push`/);

    // Sandbox receives zero GitHub tokens / GH_TOKEN / GITHUB_TOKEN.
    const op = await fetch(`${base}/v2/agents/patch-acme--public`, {
      headers: { "x-admin-key": ADMIN_SECRET, "x-tenant-id": (await api("GET", "/v2/me", undefined, otherKey)).json.tenantId },
    });
    const bindings = ((await op.json()) as { egressSecrets?: Array<Record<string, unknown>> }).egressSecrets ?? [];
    assert.equal(bindings.length, 0, JSON.stringify(bindings));
    const sandboxEnv = (await (await fetch(`${base}/__sandbox/env`, { method: "POST", body: JSON.stringify({ bindings }) })).json()) as Record<string, string>;
    assert.equal(sandboxEnv.GH_TOKEN, undefined);
    assert.equal(sandboxEnv.GITHUB_TOKEN, undefined);
    assert.deepEqual(Object.keys(sandboxEnv), []);

    // task_status reflects the same patch output shape without prUrl.
    const polled = await call("task_status", { taskId: out.taskId }, scopedNoCred);
    assert.ok(!polled.isError, polled.text);
    assert.equal(polled.json.output.branch, "camelrun/fix-public-bug-1a2b");
    assert.equal(polled.json.output.head, headSha);
    assert.equal(polled.json.output.base, baseSha);
    assert.equal(polled.json.output.prUrl, undefined);
  });

  it("delegate_task mode: 'patch' on private repo requires stored credential read-only, withholds GH_TOKEN, and blocks push/API at egress gateway", async () => {
    // Private repo without stored credential: 404 github_credential_not_found, no agent created.
    const missing = await call("delegate_task", { repo: "acme/private", task: "Fix private bug", mode: "patch" });
    assert.ok(missing.isError);
    assert.match(missing.text, /github_credential_not_found/);
    assert.match(missing.text, /not found, or private/);
    assert.match(missing.text, /An agent cannot store credentials/);
    assert.equal((await api("GET", "/v2/agents/patch-acme--private")).status, 404);

    // Scoped key without credential scope gets 403 forbidden before any credential check.
    const minted = await api("POST", "/v2/tokens", { name: "mcp-patch-nocred", scopes: ["mcp", "agent:admin", "agent:read", "agent:run"] });
    const scoped = String(minted.json.token ?? minted.json.apiKey ?? minted.json.key ?? "");
    const forbidden = await call("delegate_task", { repo: "acme/private", task: "Fix private bug", mode: "patch" }, scoped);
    assert.ok(forbidden.isError);
    assert.match(forbidden.text, /credential:read or credential:write/);

    // Stored credential on private repo in patch mode: readOnly: true, no GH_TOKEN, gateway allows fetch only.
    assert.equal((await api("PUT", "/v2/credentials/github-acme-private", { value: PAT, envName: "GITHUB_PAT", allowedHosts: ["github.com", "api.github.com"] })).status, 201);
    const res = await call("delegate_task", { repo: "acme/private", task: "Fix private bug", mode: "patch", model: "mock/default", requestId: "patch-priv-1" });
    assert.ok(!res.isError, res.text);
    assert.equal(res.json.agentKey, "patch-acme--private");
    assert.equal(res.json.credential, "github-acme-private");

    const op = await fetch(`${base}/v2/agents/patch-acme--private`, { headers: { "x-admin-key": ADMIN_SECRET, "x-tenant-id": tenantId } });
    const bindings = ((await op.json()) as { egressSecrets?: Array<Record<string, unknown>> }).egressSecrets ?? [];
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0]!.ghEnv, undefined);
    const sandboxEnv = (await (await fetch(`${base}/__sandbox/env`, { method: "POST", body: JSON.stringify({ bindings }) })).json()) as Record<string, string>;
    assert.equal(sandboxEnv.GH_TOKEN, undefined);
    assert.equal(sandboxEnv.GITHUB_TOKEN, undefined);

    const ph = String(bindings[0]!.placeholder);
    const gw = async (url: string, method = "GET") =>
      (await fetch(`${base}/__sandbox/gateway`, {
        method: "POST",
        body: JSON.stringify({ tenantId, bindings, allowedHosts: ["github.com", "api.github.com"], request: { url, method, headers: { authorization: `token ${ph}` } } }),
      })).json() as Promise<{ status: number }>;
    assert.equal((await gw("https://github.com/acme/private.git/info/refs?service=git-upload-pack")).status, 200);
    assert.equal((await gw("https://github.com/acme/private.git/git-upload-pack", "POST")).status, 200);
    assert.equal((await gw("https://github.com/acme/private.git/git-receive-pack", "POST")).status, 502);
    assert.equal((await gw("https://api.github.com/repos/acme/private/pulls", "POST")).status, 502);
    await fetch(`${base}/__sandbox/upstream`); // clear recorded echo

    // PR mode and patch mode on the same repo (acme/app) use separate agents and never overwrite each other.
    const patchOnApp = await call("delegate_task", { repo: "acme/app", task: "Patch alongside PR", mode: "patch", model: "mock/default", requestId: "patch-on-app" });
    assert.ok(!patchOnApp.isError, patchOnApp.text);
    assert.equal(patchOnApp.json.agentKey, "patch-acme--app");
    const prAgent = await api("GET", "/v2/agents/coder-acme--app");
    const patchAgent = await api("GET", "/v2/agents/patch-acme--app");
    assert.equal(prAgent.json.githubRepos[0].readOnly, undefined);
    assert.equal(patchAgent.json.githubRepos[0].readOnly, true);
  });

  it("REST: POST /v2/coding-tasks and GET /v2/presets/camelrun/coder-patch support pr and patch modes and reject invalid mode", async () => {
    const preset = await api("GET", "/v2/presets/camelrun/coder-patch");
    assert.equal(preset.status, 200, preset.text);
    assert.equal(preset.json.slug, "camelrun/coder-patch");

    const bad = await api("POST", "/v2/coding-tasks", { repo: "acme/public", task: "Fix it", mode: "nope" });
    assert.equal(bad.status, 400, bad.text);
    assert.equal(bad.json.error?.code ?? bad.json.code, "invalid_coding_mode");

    const badWait = await api("POST", "/v2/coding-tasks", { repo: "acme/public", task: "Fix it", wait: "yes" });
    assert.equal(badWait.status, 400, badWait.text);
    const badWaitSecs = await api("POST", "/v2/coding-tasks", { repo: "acme/public", task: "Fix it", waitSeconds: 46 });
    assert.equal(badWaitSecs.status, 400, badWaitSecs.text);

    const badPreset = await api("POST", "/v2/coding-tasks", { repo: "acme/public", task: "Fix it", mode: "patch", preset: "camelrun/coder" });
    assert.equal(badPreset.status, 400, badPreset.text);

    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const baseSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const res = await api("POST", "/v2/coding-tasks", {
      repo: "acme/public-rest",
      task: `REST patch [JSON:${JSON.stringify({ branch: "camelrun/rest-patch-1234", head: headSha, base: baseSha, summary: "Done.", testsPassed: true })}]`,
      mode: "patch",
      model: "mock/default",
      requestId: "rest-patch-1",
      wait: true,
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.agentKey, "patch-acme--public-rest");
    assert.equal(res.json.mode, "patch");
    assert.equal(res.json.branch, "camelrun/rest-patch-1234");
    assert.equal(res.json.head, headSha);
    assert.equal(res.json.base, baseSha);
    assert.equal(res.json.summary, "Done.");
    assert.equal(res.json.testsPassed, true);
    assert.equal("prUrl" in res.json, false);

    // Retry returns same task idempotently.
    const retry = await api("POST", "/v2/coding-tasks", { repo: "acme/public-rest", task: "ignored", mode: "patch", requestId: "rest-patch-1" });
    assert.equal(retry.status, 200, retry.text);
    assert.equal(retry.json.runId, res.json.runId);
    assert.equal(retry.json.retried, true);
  });

  it("REST: POST /v2/coding-tasks waitSeconds caps slow runs at 202 running and stops waiting on client abort (L-a)", async () => {
    const t0 = Date.now();
    const capped = await api("POST", "/v2/coding-tasks", {
      repo: "acme/public-slow-1",
      task: "Slow REST task [DELAY:5000]",
      mode: "patch",
      model: "mock/default",
      waitSeconds: 1,
    });
    const elapsedCap = Date.now() - t0;
    assert.equal(capped.status, 202, capped.text);
    assert.equal(capped.json.status, "running");
    assert.equal(capped.json.done, false);
    assert.ok(elapsedCap >= 800 && elapsedCap < 4500, `expected ~1s capped wait, got ${elapsedCap}ms`);
    await api("POST", `/v2/agents/${capped.json.agentKey}/abort`, {});

    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 250);
    const t1 = Date.now();
    await assert.rejects(
      fetch(`${base}/v2/coding-tasks`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          repo: "acme/public-slow-2",
          task: "Slow abortable REST task [DELAY:6000]",
          mode: "patch",
          model: "mock/default",
          waitSeconds: 10,
        }),
        signal: ac.signal,
      }),
      (err: Error) => err.name === "AbortError" || ac.signal.aborted,
    );
    clearTimeout(abortTimer);
    const elapsedAbort = Date.now() - t1;
    assert.ok(elapsedAbort < 2000, `expected early abort before 10s waitSeconds, took ${elapsedAbort}ms`);
    await api("POST", "/v2/agents/patch-acme--public-slow-2/abort", {});
  });
});
