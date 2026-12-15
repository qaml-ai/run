/**
 * OpenAI Agents API compatibility (`/openai/v1/*`), driven by the official `openai` SDK against the worker in Miniflare
 * with the deterministic `mock/*` model. Also: cross-tenant isolation, and the importer's key hygiene against a fake
 * api.openai.com (the key never reaches SQLite, logs, responses or any other host).
 */
import { bundleWorkers, freePort, loadDirModules } from "./helpers/miniflare-bundle.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import OpenAI from "openai";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const IMPORT_KEY = "sk-proj-IMPORTKEY0123456789abcdefSECRET";

/**
 * Every file under `dir`. The entry types come from the directory listing itself, with no `stat` per entry: a live
 * Durable Object's SQLite `-shm`/`-wal` file can vanish between the listing and a `stat`. Reading the files is the
 * caller's (which allows exactly those two to be gone).
 */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  let last: T;
  for (;;) {
    last = await read();
    if (done(last)) return last;
    if (Date.now() > until) throw new Error(`timed out; last value: ${JSON.stringify(last).slice(0, 2000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

// ---- A fake api.openai.com for the importer ----

interface Outbound {
  url: string;
  authorization: string | null;
}

function fakeOpenAI(outbound: Outbound[]) {
  const page = (data: unknown[]) => Response.json({ object: "list", data, first_id: null, last_id: null, has_more: false });
  const agent = {
    id: "agent_imported01",
    object: "agent",
    created_at: 1_790_000_000,
    updated_at: 1_790_000_000,
    name: "Imported helper",
    instructions: "You were imported.",
    metadata: { origin: "openai" },
    model: "mock/default",
    tools: [
      { type: "function", name: "lookup_order", description: "Look up an order", parameters: { type: "object", properties: { id: { type: "string" } } }, defer_loading: false },
      { type: "mcp", server_label: "crm", transport: { type: "http", server_url: "https://mcp.example.com/mcp", headers: { "X-Api-Key": "***" } }, allowed_tools: null, connection_origin: "service", credential_id: "cred_1", request_metadata: {}, required: false },
      { type: "computer_use", include_screenshots: false },
    ],
  };
  const session = {
    id: "sess_imported01",
    object: "agent.session",
    created_at: 1_790_000_100,
    status: "idle",
    agent: { ...agent, tools: [agent.tools[0]] },
    environment: { type: "openai_hosted", id: "env_1", network: { access: "restricted", allowed_domains: ["example.com"] }, container_size: "large" },
    metadata: { customer: "acme" },
    vault_ids: ["vault_1"],
    spend_control: { consumed: 0.1, limit: null },
  };
  const items = [
    { id: "msg_1", type: "message", role: "user", content: [{ type: "input_text", text: "Where is order 42?" }], turn_id: "turn_a", status: "completed", phase: null },
    { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup_order", arguments: { id: "42" }, turn_id: "turn_a", status: "completed" },
    { id: "fco_1", type: "function_call_output", call_id: "call_1", output: "shipped", error: null, turn_id: "turn_a", status: "completed" },
    { id: "rs_1", type: "reasoning", summary: [], turn_id: "turn_a", status: "completed" },
    { id: "msg_2", type: "message", role: "assistant", content: [{ type: "output_text", text: "Order 42 has shipped." }], turn_id: "turn_a", status: "completed", phase: "final_answer" },
  ];
  // As OpenAI returns them: no setup commands, variables, file contents or MCP credentials.
  const automations = [
    {
      id: "auto_imported01",
      object: "agent.automation",
      type: "periodic",
      name: "weekly digest",
      expression: "0 8 * * 1",
      timezone: "America/New_York",
      status: "paused",
      pause_reason: null,
      created_at: 1_790_000_300,
      created_by: { type: "developer" },
      metadata: { kind: "digest" },
      target: {
        type: "new_session",
        agent: { instructions: "Write the digest.", model: "mock/default", multi_agent: { enabled: false, max_concurrent_subagents: null }, reasoning: { effort: null, summary: null }, service_tier: "auto", text: { format: { type: "text" }, verbosity: "medium" }, tools: [] },
        agent_id: null,
        environment: { type: "openai_hosted", capability_directories: null, container_size: null, desktop: null, environment_id: null, environment_template_id: null, files: null, network: { access: "restricted", allowed_domains: ["example.com"] }, packages: null, plugins: null, skills: null },
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "This week's digest." }] }],
        metadata: { origin: "digest" },
        vault_ids: [],
      },
    },
    {
      id: "auto_imported02",
      object: "agent.automation",
      type: "once",
      name: "done already",
      run_at: 1_790_000_000,
      status: "completed",
      created_at: 1_790_000_000,
      created_by: { type: "developer" },
      metadata: {},
      target: { type: "existing_session", session_id: "sess_imported01", instructions: "x" },
    },
  ];
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    outbound.push({ url: request.url, authorization: request.headers.get("authorization") });
    if (request.headers.get("authorization") !== `Bearer ${IMPORT_KEY}`) {
      // OpenAI echoes (a masked form of) the key it was given: the importer must not pass that on.
      return Response.json({ error: { message: `Incorrect API key provided: ${request.headers.get("authorization")}`, type: "invalid_request_error", code: "invalid_api_key" } }, { status: 401 });
    }
    if (request.headers.get("openai-beta") !== "agents=v1") return new Response("beta header missing", { status: 400 });
    const p = url.pathname;
    if (p === "/v1/agents") return page([agent]);
    if (p === "/v1/agents/sessions") return page([session]);
    if (p === "/v1/agents/sessions/sess_imported01/items") return page(items);
    if (p === "/v1/agents/sessions/sess_imported01/turns") return page([{ id: "turn_a", object: "agent.session.turn", created_at: 1_790_000_200, status: "completed" }]);
    if (p === "/v1/agents/sessions/sess_imported01/artifacts") return page([]);
    if (p === "/v1/agents/automations") return page(automations);
    if (p === "/v1/vaults") return page([{ id: "vault_1", object: "vault", name: "prod", created_at: 1, metadata: {} }]);
    if (p === "/v1/vaults/vault_1/credentials") {
      return page([{ id: "cred_1", object: "vault.credential", name: "crm-token", vault_id: "vault_1", created_at: 1, updated_at: 1, metadata: {}, auth: { type: "static_bearer", mcp_server_url: "https://mcp.example.com/mcp" } }]);
    }
    return Response.json({ error: { message: "not found", type: "invalid_request_error" } }, { status: 404 });
  };
}

test("OpenAI Agents API compatibility: the official SDK runs against camelRun", { timeout: 600_000 }, async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-openai-compat-"));
  const workerOut = join(tmpDir, "worker");
  const sandboxOut = join(tmpDir, "sandbox");
  const persist = join(tmpDir, "do");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  bundleWorkers(workerOut, sandboxOut);

  const adminSecret = "openai-compat-admin";
  const outbound: Outbound[] = [];
  const handle = fakeOpenAI(outbound);
  const fake = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const out = await handle(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers }));
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => fake.close(() => resolve())));
  const fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;

  // Everything the runtime prints passes through this process's stdout/stderr: keep a copy to search for the key.
  const logs: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stream.write;
    t.after(() => {
      stream.write = write;
    });
  }

  const port = await freePort();
  const mf = new Miniflare({
    host: "127.0.0.1",
    port,
    resourcePersistencePath: persist,
    workers: [
      {
        config: {
          name: "camelrun-worker-v2",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
            AgentDeletionWorkflow: { type: "workflow", name: "camelrun-worker-v2-agent-deletion" },
            OpenAIAutomationWorkflow: { type: "workflow", name: "camelrun-worker-v2-openai-automation" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: "openai-compat-vault-secret-32-bytes!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            OPENAI_IMPORT_BASE_URL: { type: "text", value: fakeBase },
            TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
            CODEMODE_SANDBOX: { type: "durable-object", worker: "camelrun-v2-codemode-sandbox", exportName: "CodemodeSandbox" },
            DURABLE_TASK_ENGINE: { type: "text", value: "cloudflare_workflows" },
            AGENT_DELETION_WORKFLOW: { type: "workflow", name: "camelrun-worker-v2-agent-deletion", worker: "camelrun-worker-v2", exportName: "AgentDeletionWorkflow" },
            OPENAI_AUTOMATION_WORKFLOW: { type: "workflow", name: "camelrun-worker-v2-openai-automation", worker: "camelrun-worker-v2", exportName: "OpenAIAutomationWorkflow" },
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
  await mf.ready;
  const base = `http://127.0.0.1:${port}`;

  const tenant = async (name: string) => {
    const res = await fetch(`${base}/v2/tenants`, {
      method: "POST",
      headers: { "x-admin-key": adminSecret, "content-type": "application/json" },
      body: JSON.stringify({ name, initialCreditsUsd: 5 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { apiKey: string }).apiKey;
  };
  const keyA = await tenant("openai-a");
  const keyB = await tenant("openai-b");
  const client = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: keyA, maxRetries: 0 });
  const other = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: keyB, maxRetries: 0 });
  const agents = client.beta.agents;

  const weatherTool = {
    type: "function" as const,
    name: "get_weather",
    description: "Current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  };

  let agentId = "";
  let sessionId = "";

  await t.test("agents: create, retrieve, update, list", async () => {
    const agent = await agents.create({ model: "mock/default", name: "helper", instructions: "Be brief.", tools: [weatherTool], metadata: { team: "core" } });
    assert.match(agent.id, /^agent_/);
    assert.equal(agent.object, "agent");
    assert.equal(agent.model, "mock/default");
    assert.equal(agent.tools[0]?.type, "function");
    agentId = agent.id;
    const got = await agents.retrieve(agentId);
    assert.equal(got.name, "helper");
    const updated = await agents.update(agentId, { name: "helper-2" });
    assert.equal(updated.name, "helper-2");
    assert.equal(updated.instructions, "Be brief.");
    const ids: string[] = [];
    for await (const a of agents.list()) ids.push(a.id);
    assert.ok(ids.includes(agentId));
  });

  await t.test("agents: MCP credentials are write-only and server URLs are SSRF-guarded", async () => {
    const agent = await agents.create({
      model: "mock/default",
      // `authorization` is a session-tool field in the SDK's types; camelRun accepts it on agents too.
      tools: [{ type: "mcp", server_label: "docs", transport: { type: "http", server_url: "https://mcp.example.com/mcp", authorization: "tok-mcp-SECRET", headers: { "X-Api-Key": "hdr-SECRET" } } as never }],
    });
    const raw = JSON.stringify(await agents.retrieve(agent.id));
    assert.ok(!raw.includes("tok-mcp-SECRET") && !raw.includes("hdr-SECRET"), raw);
    assert.ok(raw.includes("[redacted]"));
    for (const url of ["https://169.254.169.254/latest/meta-data", "https://localhost/mcp", "http://10.0.0.1/mcp", "file:///etc/passwd"]) {
      await assert.rejects(
        agents.create({ model: "mock/default", tools: [{ type: "mcp", server_label: "x", transport: { type: "http", server_url: url } }] }),
        (err: unknown) => err instanceof OpenAI.BadRequestError && (err.error as { param?: string }).param === "tools[0].transport.server_url",
      );
    }
    await agents.delete(agent.id);
  });

  await t.test("unsupported features are clear OpenAI-style 400s", async () => {
    await assert.rejects(agents.create({ model: "mock/default", tools: [{ type: "computer_use" }] }), (err: unknown) => {
      assert.ok(err instanceof OpenAI.BadRequestError);
      assert.equal((err.error as { code?: string }).code, "unsupported_parameter");
      return true;
    });
    // Environment packages, setup commands and env are accepted and built once (as the sandbox user);
    // what camelRun cannot install is a 400 naming the field.
    const badEnv = async (environment: Record<string, unknown>, param: RegExp, message: RegExp) => {
      await assert.rejects(agents.environments.create({ environment: { type: "openai_hosted", ...environment } } as never), (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.match(String((err.error as { param?: string }).param), param);
        assert.match(err.message, message);
        return true;
      });
    };
    await badEnv({ packages: { system: ["git", "libpq-dev:amd64"] } }, /packages\.system/, /libpq-dev:amd64.*not a Debian package/);
    await badEnv({ packages: { system: ["ppa:deadsnakes/ppa"] } }, /packages\.system/, /not a Debian package/);
    await badEnv({ packages: { python: ["-r/etc/passwd"] } }, /environment/, /not a package name/);
    await badEnv({ env: { OPENAI_API_KEY: "x" } }, /env/, /reserved/);
    await badEnv({ env: { CAMELFS_DAEMON_TOKEN: "x" } }, /env/, /reserved/);
    await badEnv({ env: { PATH: "/x" } }, /env/, /reserved/);
    await badEnv({ network: { access: "restricted", allowed_domains: ["example.com"] }, packages: { python: ["requests"] } }, /packages/, /allowed domains/);
    // Accepted, then refused where it would run: this test worker's camelfs backend has no container snapshots.
    await assert.rejects(
      agents.environments.create({ environment: { type: "openai_hosted", packages: { python: ["requests"], system: ["git"] }, setup_commands: [{ command: "echo hi" }], env: { MODE: "test" } } } as never),
      (err: unknown) => err instanceof OpenAI.APIError && err.status === 501 && /snapshots/.test(err.message),
    );
    // System packages the image lacks build too (apt, from Debian's archive), even under a restricted network: the
    // build reaches only the Debian mirror.
    await assert.rejects(
      agents.environments.create({ environment: { type: "openai_hosted", network: { access: "restricted", allowed_domains: [] }, packages: { system: ["units"] } } } as never),
      (err: unknown) => err instanceof OpenAI.APIError && err.status === 501 && /snapshots/.test(err.message),
    );
    // System packages the image already has need no build: the environment is ready at once.
    const sysOnly = await agents.environments.create({ environment: { type: "openai_hosted", packages: { system: ["git", "curl"] } } } as never);
    assert.equal((sysOnly as unknown as { status: string }).status, "ready");
    // Vaults and their credentials: openai-agents-compat-vaults.test.ts and openai-agents-compat-vault-oauth.test.ts.
    await assert.rejects(agents.retrieve("agent_doesnotexist"), (err: unknown) => {
      assert.ok(err instanceof OpenAI.NotFoundError);
      assert.equal((err.error as { type?: string }).type, "not_found_error");
      return true;
    });
    const anon = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: "not-a-camelrun-key", maxRetries: 0 });
    await assert.rejects(anon.beta.agents.list(), (err: unknown) => err instanceof OpenAI.AuthenticationError);
  });

  await t.test("environment network: disabled and restricted become the session agent's enforced network policy", async () => {
    const policyOf = async (id: string) => {
      const res = await fetch(`${base}/v2/agents/oai_${id}`, { headers: { authorization: `Bearer ${keyA}` } });
      assert.equal(res.status, 200, await res.clone().text());
      return ((await res.json()) as { network?: unknown }).network ?? null;
    };
    const hosted = (network: unknown) => ({ type: "openai_hosted", network }) as never;
    const open = await agents.sessions.create({ agent_id: agentId, environment: hosted({ access: "enabled" }) });
    assert.equal(await policyOf(open.id), null);
    const none = await agents.sessions.create({ agent_id: agentId, environment: hosted({ access: "disabled" }) });
    assert.deepEqual(await policyOf(none.id), { allowedHosts: [] });
    assert.deepEqual((none.environment as { network?: unknown }).network, { access: "disabled", allowed_domains: [] });
    const some = await agents.sessions.create({
      agent_id: agentId,
      environment: hosted({ access: "restricted", allowed_domains: ["Earthquake.USGS.gov", "*.example.com", "earthquake.usgs.gov"] }),
    });
    assert.deepEqual(await policyOf(some.id), { allowedHosts: ["*.example.com", "earthquake.usgs.gov"] });
    assert.deepEqual((some.environment as { network?: unknown }).network, { access: "restricted", allowed_domains: ["earthquake.usgs.gov", "*.example.com"] });
    const empty = await agents.sessions.create({ agent_id: agentId, environment: hosted({ access: "restricted" }) });
    assert.deepEqual(await policyOf(empty.id), { allowedHosts: [] });
    // A stored environment keeps its policy for every session that names it.
    const env = await agents.environments.create({ environment: { type: "openai_hosted", network: { access: "restricted", allowed_domains: ["pypi.org"] } } } as never);
    const onEnv = await agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted", environment_id: env.id } as never });
    assert.deepEqual(await policyOf(onEnv.id), { allowedHosts: ["pypi.org"] });
    // blocked_domains: every host but those exact names (camelRun's denylist), shown back on the session.
    const deny = await agents.sessions.create({
      agent_id: agentId,
      environment: hosted({ access: "restricted", allowed_domains: [], blocked_domains: ["Ads.Example.com", "tracker.example.net", "ads.example.com."] }),
    });
    assert.deepEqual(await policyOf(deny.id), { allowedHosts: [], blockedHosts: ["ads.example.com", "tracker.example.net"] });
    assert.deepEqual((deny.environment as { network?: unknown }).network, { access: "restricted", allowed_domains: [], blocked_domains: ["ads.example.com", "tracker.example.net"] });
    assert.deepEqual(((await agents.sessions.retrieve(deny.id)).environment as { network?: unknown }).network, { access: "restricted", allowed_domains: [], blocked_domains: ["ads.example.com", "tracker.example.net"] });
    // A stored environment with a denylist, and packages, which install under it (the registries are reachable).
    const denyEnv = await agents.environments.create({ environment: { type: "openai_hosted", network: { access: "restricted", blocked_domains: ["example.com"] } } } as never);
    const onDenyEnv = await agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted", environment_id: denyEnv.id } as never });
    assert.deepEqual(await policyOf(onDenyEnv.id), { allowedHosts: [], blockedHosts: ["example.com"] });
    await assert.rejects(
      agents.environments.create({ environment: { type: "openai_hosted", network: { access: "restricted", blocked_domains: ["example.com"] }, packages: { python: ["requests"] } } } as never),
      (err: unknown) => err instanceof OpenAI.APIError && err.status === 501 && /snapshots/.test(err.message),
      "accepted, then refused only because this test backend has no snapshots",
    );
    // Bad policies are 400s naming the field.
    for (const [network, param] of [
      [{ access: "enabled", allowed_domains: ["example.com"] }, "environment.network.allowed_domains"],
      [{ access: "restricted", allowed_domains: ["https://example.com/x"] }, "environment.network.allowed_domains"],
      [{ access: "restricted", allowed_domains: ["10.0.0.1"] }, "environment.network.allowed_domains"],
      [{ access: "sometimes" }, "environment.network.access"],
      // OpenAI: a nonempty blocked_domains needs access: restricted, cannot be combined with nonempty allowed_domains,
      // and takes no wildcard.
      [{ access: "enabled", blocked_domains: ["example.com"] }, "environment.network.blocked_domains"],
      [{ access: "disabled", blocked_domains: ["example.com"] }, "environment.network.blocked_domains"],
      [{ access: "restricted", allowed_domains: ["a.example.com"], blocked_domains: ["b.example.com"] }, "environment.network.blocked_domains"],
      [{ access: "restricted", blocked_domains: ["*.example.com"] }, "environment.network.blocked_domains"],
      [{ access: "restricted", blocked_domains: ["https://example.com"] }, "environment.network.blocked_domains"],
      [{ access: "restricted", blocked_domains: ["example.com:443"] }, "environment.network.blocked_domains"],
      [{ access: "restricted", blocked_domains: ["1.2.3.4"] }, "environment.network.blocked_domains"],
      [{ access: "restricted", blocked_domains: Array.from({ length: 101 }, (_, i) => `h${i}.example.com`) }, "environment.network.blocked_domains"],
    ] as const) {
      await assert.rejects(agents.sessions.create({ agent_id: agentId, environment: hosted(network) }), (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.equal((err.error as { param?: string }).param, param, JSON.stringify(network));
        return true;
      });
    }
    for (const s of [open, none, some, empty, onEnv, deny, onDenyEnv]) await agents.sessions.delete(s.id);
  });

  await t.test("sessions: create with input, wait for idle, items and turns", async () => {
    const session = await agents.sessions.create({ agent_id: agentId, environment: { type: "none" }, input: "Hello there", metadata: { case: "basic" } });
    assert.equal(session.object, "agent.session");
    assert.equal(session.agent.id, agentId);
    sessionId = session.id;
    const idle = await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "idle");
    assert.deepEqual(idle.required_actions, []);
    const items = [];
    for await (const item of agents.sessions.items.list(sessionId, { order: "asc" })) items.push(item);
    assert.equal(items[0]?.type, "message");
    assert.equal((items[0] as { role: string }).role, "user");
    const last = items[items.length - 1] as { role: string; content: Array<{ text: string }>; phase: string };
    assert.equal(last.role, "assistant");
    assert.match(last.content[0]!.text, /\[mock\/default\] Hello there/);
    assert.equal(last.phase, "final_answer");
    const turns = [];
    for await (const turn of agents.sessions.turns.list(sessionId)) turns.push(turn);
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.status, "completed");
    const turn = await agents.sessions.turns.retrieve(turns[0]!.id, { session_id: sessionId });
    assert.equal(turn.session_id, sessionId);
    const listed = [];
    for await (const s of agents.sessions.list({ agent_id: agentId })) listed.push(s.id);
    assert.ok(listed.includes(sessionId));
  });

  await t.test("sessions.stream with toolHandlers runs a client function tool to the final answer", async () => {
    let called: unknown = null;
    const stream = agents.sessions.stream(sessionId, {
      input: 'What is the weather? [CALL:get_weather {"city":"SF"}]',
      toolHandlers: {
        get_weather: async (args: Record<string, unknown>) => {
          called = args;
          return { city: args.city, temp_c: 21 };
        },
      },
    });
    const result = await stream.finalResult();
    assert.deepEqual(called, { city: "SF" });
    assert.match(result.output_text, /get_weather=/);
    assert.match(result.output_text, /temp_c/);
    const items = [];
    for await (const item of agents.sessions.items.list(sessionId, { order: "asc" })) items.push(item);
    const call = items.find((i) => i.type === "function_call") as { call_id: string; name: string } | undefined;
    const output = items.find((i) => i.type === "function_call_output") as { call_id: string; output: string } | undefined;
    assert.equal(call?.name, "get_weather");
    assert.equal(output?.call_id, call?.call_id);
  });

  await t.test("events: required_actions, tool_result, unknown calls and idempotency", async () => {
    await agents.sessions.events.create(sessionId, {
      events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: 'Again [CALL:get_weather {"city":"Oslo"}]' }] }] }],
    });
    const waiting = await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "requires_action");
    const action = waiting.required_actions[0] as { type: string; call_id: string; name: string; arguments: { city: string }; turn_id: string };
    assert.equal(action.type, "function_call");
    assert.equal(action.name, "get_weather");
    assert.equal(action.arguments.city, "Oslo");
    await assert.rejects(
      agents.sessions.events.create(sessionId, { events: [{ type: "agent.session.input.tool_result", call_id: "call_nope", turn_id: action.turn_id, success: true, output: "x" }] }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && err.message.includes("Unknown pending tool call: call_nope") && err.code === "invalid_request_error",
    );
    const ev = { type: "agent.session.input.tool_result" as const, call_id: action.call_id, turn_id: action.turn_id, success: true, output: "cold" };
    await agents.sessions.events.create(sessionId, { events: [ev], "Idempotency-Key": "tr-1" });
    await agents.sessions.events.create(sessionId, { events: [ev], "Idempotency-Key": "tr-1" }); // a retry is accepted, not re-applied
    const done = await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "idle");
    assert.ok(done.usage);
  });

  await t.test("a message sent while a function call is pending steers that turn, after the tool result", async () => {
    const say = (text: string) => ({ type: "agent.session.input.message" as const, input: [{ role: "user" as const, content: [{ type: "input_text" as const, text }] }] });
    const turnsBefore: string[] = [];
    for await (const turn of agents.sessions.turns.list(sessionId)) turnsBefore.push(turn.id);
    await agents.sessions.events.create(sessionId, { events: [say('Steer test [CALL:get_weather {"city":"Rome"}]')] });
    const waiting = await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "requires_action");
    const action = waiting.required_actions[0] as { call_id: string; turn_id: string };
    // As on OpenAI: accepted (202), not a 400, and the call stays pending.
    const steerRes = await fetch(`${base}/openai/v1/agents/sessions/${sessionId}/events`, {
      method: "POST",
      headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" },
      body: JSON.stringify({ events: [say("STEERED-9147 answer with this code")] }),
    });
    assert.equal(steerRes.status, 202, await steerRes.clone().text());
    const still = await agents.sessions.retrieve(sessionId);
    assert.equal(still.status, "requires_action");
    assert.equal((still.required_actions[0] as { call_id: string }).call_id, action.call_id);
    await agents.sessions.events.create(sessionId, {
      events: [{ type: "agent.session.input.tool_result", call_id: action.call_id, turn_id: action.turn_id, success: true, output: "TEST-9147" }],
    });
    await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "idle");
    // One turn: the steer joined it. Its items: the call, its output, then the steering message, then the answer to it.
    const turnsAfter: Array<{ id: string; status: string }> = [];
    for await (const turn of agents.sessions.turns.list(sessionId)) turnsAfter.push(turn);
    assert.deepEqual(turnsAfter.filter((t) => !turnsBefore.includes(t.id)).map((t) => [t.id, t.status]), [[action.turn_id, "completed"]]);
    const items: Array<Record<string, unknown>> = [];
    for await (const item of agents.sessions.items.list(sessionId, { order: "asc" })) items.push(item as unknown as Record<string, unknown>);
    const turnItems = items.filter((i) => i.turn_id === action.turn_id);
    const kinds = turnItems.map((i) => (i.type === "message" ? `${String(i.role)}:${JSON.stringify(i.content)}` : String(i.type)));
    const at = (re: RegExp) => kinds.findIndex((k) => re.test(k));
    assert.ok(at(/^function_call$/) >= 0 && at(/^function_call$/) < at(/^function_call_output$/), kinds.join(" | "));
    assert.ok(at(/^function_call_output$/) < at(/^user:.*STEERED-9147/), kinds.join(" | "));
    assert.ok(at(/^user:.*STEERED-9147/) < at(/^assistant:.*STEERED-9147/), kinds.join(" | "));
  });

  await t.test("sessions validate, preserve and clear inactivity timeouts", async () => {
    // These fields are new in 7.74.0, ahead of the SDK pinned in v2.
    type Fields = { expires_after?: unknown; access_programs?: unknown };
    const expires_after = { anchor: "last_active_at", minutes: 10 };
    const create = { agent_id: agentId, environment: { type: "none" }, expires_after } as const;
    const session = await agents.sessions.create(create);
    assert.deepEqual((session as Fields).expires_after, expires_after);
    const one = { ...expires_after, minutes: 1 };
    const update = { expires_after: one, access_programs: { cyber: "standard" } };
    const changed = await agents.sessions.update(session.id, update as never);
    assert.deepEqual((changed as Fields).access_programs, update.access_programs);
    assert.deepEqual((changed as Fields).expires_after, one);
    await agents.sessions.update(session.id, { metadata: { kept: "true" } });
    const listed = (await agents.sessions.list({ agent_id: agentId })).data.find((s) => s.id === session.id);
    assert.deepEqual((listed as Fields).expires_after, one);
    for (const bad of [{ ...one, anchor: "created_at" }, ...[null, 0, -1, 1.5, "2"].map((minutes) => ({ ...one, minutes }))]) {
      const invalid = (e: unknown) => e instanceof OpenAI.BadRequestError && e.param === `expires_after.${bad.anchor === one.anchor ? "minutes" : "anchor"}`;
      await assert.rejects(agents.sessions.create({ ...create, expires_after: bad } as never), invalid);
      await assert.rejects(agents.sessions.update(session.id, { expires_after: bad } as never), invalid);
    }
    await assert.rejects(agents.sessions.update(session.id, { access_programs: { cyber: "daybreak_red" } } as never), OpenAI.BadRequestError);
    assert.deepEqual((await agents.sessions.retrieve(session.id) as Fields).expires_after, one);
    await agents.sessions.update(session.id, { expires_after: null } as never);
    assert.equal((await agents.sessions.retrieve(session.id) as Fields).expires_after, null);
    await agents.sessions.delete(session.id);
  });

  await t.test("session update refuses unknown parameters with OpenAI's unknown_parameter error", async () => {
    const update = (body: unknown) =>
      fetch(`${base}/openai/v1/agents/sessions/${sessionId}`, {
        method: "POST",
        headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const [body, param] of [
      [{ audit_unknown_policy: true }, "audit_unknown_policy"],
      [{ agent: { instructions: "x" } }, "agent.instructions"],
    ] as const) {
      const res = await update(body);
      assert.equal(res.status, 400, param);
      const { error } = (await res.json()) as { error: { type: string; code: string; param: string; message: string } };
      assert.deepEqual(error, { type: "invalid_request_error", code: "unknown_parameter", param, message: `Unknown parameter: '${param}'.` });
    }
    const ok = await update({ agent: { reasoning: { effort: "low" } }, metadata: { k: "v" } });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual(((await ok.json()) as { metadata: Record<string, string> }).metadata, { k: "v" });
  });

  await t.test("sessions.create with stream: true", async () => {
    const stream = await agents.sessions.create({ agent_id: agentId, environment: { type: "none" }, input: "Streamed hello", stream: true });
    const result = await stream.finalResult();
    assert.match(result.output_text, /Streamed hello/);
    const s = await agents.sessions.retrieve(result.session_id);
    assert.equal(s.status, "idle");
  });

  await t.test("sessions.create hot path: one authorize step, ordered events, spend limit, errors in order", async () => {
    const post = (body: unknown, key = keyA, raw?: string) =>
      fetch(`${base}/openai/v1/agents/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: raw ?? JSON.stringify(body),
      });
    // No input: authorize (key, agent, spare), prepare (TenantDO), init (AgentDO). Nothing is read back.
    const plain = await post({ agent_id: agentId, environment: { type: "none" }, spend_control: { limit: 3 } });
    assert.equal(plain.status, 200, await plain.clone().text());
    assert.match(plain.headers.get("server-timing") ?? "", /^authorize;dur=\d+, prepare;dur=\d+, init;dur=\d+, state;dur=\d+$/);
    const s1 = (await plain.json()) as { id: string; status: string };
    assert.equal(s1.status, "idle");
    assert.equal((await agents.sessions.retrieve(s1.id)).id, s1.id);
    // With input and a spend limit: the first turn starts in the same AgentDO call, with the session's limit.
    const withInput = await post({ agent_id: agentId, environment: { type: "none" }, input: "Hot path hello", spend_control: { limit: 2.5 } });
    assert.equal(withInput.status, 200, await withInput.clone().text());
    const s2 = (await withInput.json()) as { id: string; status: string };
    assert.ok(["in_progress", "idle"].includes(s2.status), s2.status);
    const runs = (await (await fetch(`${base}/v2/agents/oai_${s2.id}/runs`, { headers: { authorization: `Bearer ${keyA}` } })).json()) as { runs: Array<{ id: string }> };
    assert.equal(runs.runs.length, 1);
    // Streamed: agent.session.created first, then the turn, then idle and [DONE].
    const streamed = await post({ agent_id: agentId, environment: { type: "none" }, input: "Hot stream hello", stream: true });
    assert.equal(streamed.status, 200);
    assert.match(streamed.headers.get("server-timing") ?? "", /^authorize;dur=\d+, prepare;dur=\d+, init;dur=\d+$/);
    const text = await streamed.text();
    const types = text.split("\n").filter((l) => l.startsWith("data: {")).map((l) => (JSON.parse(l.slice(6)) as { type: string }).type);
    assert.equal(types[0], "agent.session.created", types.join(","));
    // (The mock model answers at once, possibly before the stream's socket opens: then there are no deltas, and the
    // message arrives whole in item.added/item.done.)
    for (const want of ["agent.session.turn.created", "agent.session.turn.in_progress", "agent.session.turn.completed", "agent.session.idle"]) {
      assert.ok(types.includes(want), `${want} in ${types.join(",")}`);
    }
    assert.ok(types.indexOf("agent.session.turn.created") < types.indexOf("agent.session.turn.in_progress"));
    assert.ok(types.indexOf("agent.session.turn.in_progress") < types.indexOf("agent.session.turn.completed"));
    assert.match(text, /Hot stream hello/);
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    // Errors keep their order: the key before the body, the body before the agent.
    assert.equal((await post(null, "cr_live_not-a-key", "{not json")).status, 401);
    assert.equal((await post(null, keyA, "{not json")).status, 400);
    assert.equal((await post({ agent_id: "agent_missing", environment: { type: "none" } })).status, 404);
    assert.equal((await post({ agent_id: agentId, environment: { type: "openai_hosted", environment_id: "env_missing" } })).status, 404);
    // Another tenant's agent is not found.
    assert.equal((await post({ agent_id: agentId, environment: { type: "none" } }, keyB)).status, 404);
    // The spare agent objects are not sessions.
    const listed: string[] = [];
    for await (const s of agents.sessions.list()) listed.push(s.id);
    assert.ok(listed.every((id) => id.startsWith("sess_")), listed.join(","));
    for (const id of [s1.id, s2.id]) await agents.sessions.delete(id);
  });

  await t.test("events.stream emits the turn lifecycle with no replay", async () => {
    const controller = new AbortController();
    const events = await agents.sessions.events.stream(sessionId, {}, { signal: controller.signal });
    const seen: string[] = [];
    const reading = (async () => {
      try {
        for await (const ev of events) {
          seen.push(ev.type);
          if (ev.type === "agent.session.idle" && seen.includes("agent.session.turn.completed")) break;
        }
      } catch {
        // aborted
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
    await agents.sessions.events.create(sessionId, { events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text: "Ping" }] }] }] });
    await Promise.race([reading, new Promise((r) => setTimeout(r, 30_000))]);
    controller.abort();
    assert.ok(!seen.includes("agent.session.created"), "no replay of earlier events");
    for (const type of ["agent.session.turn.created", "agent.session.turn.item.done", "agent.session.turn.completed", "agent.session.idle"]) {
      assert.ok(seen.includes(type), `${type} in ${seen.join(",")}`);
    }
  });

  await t.test("an open event stream that settles a turn keeps updates made while it was open (#1446)", async () => {
    const session = await agents.sessions.create({ agent_id: agentId, environment: { type: "none" }, metadata: { stage: "before" } });
    const controller = new AbortController();
    // The stream reads the session once, here, and holds that copy.
    const events = await agents.sessions.events.stream(session.id, {}, { signal: controller.signal });
    const seen: string[] = [];
    const reading = (async () => {
      try {
        for await (const ev of events) {
          seen.push(ev.type);
          if (ev.type === "agent.session.idle" && seen.includes("agent.session.turn.completed")) break;
        }
      } catch {
        // aborted
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
    // While it is open: a $1 cap, new metadata, and a message under an idempotency key (kept in the session).
    await agents.sessions.update(session.id, { spend_control: { limit: 1 }, metadata: { stage: "after" } });
    const message = { type: "agent.session.input.message" as const, input: [{ role: "user" as const, content: [{ type: "input_text" as const, text: "Settle me" }] }] };
    await agents.sessions.events.create(session.id, { events: [message], "Idempotency-Key": "settle-msg-1" });
    // The turn ends: the stream records its cost.
    await Promise.race([reading, new Promise((r) => setTimeout(r, 30_000))]);
    controller.abort();
    assert.ok(seen.includes("agent.session.turn.completed"), seen.join(","));
    await new Promise((r) => setTimeout(r, 500));
    const after = await agents.sessions.retrieve(session.id);
    assert.equal(after.spend_control.limit, 1, "the cap set while the stream was open survives its cost record");
    assert.deepEqual(after.metadata, { stage: "after" });
    // The idempotency key survives too: a retry of the message is accepted, not applied again.
    await agents.sessions.events.create(session.id, { events: [message], "Idempotency-Key": "settle-msg-1" });
    await new Promise((r) => setTimeout(r, 500));
    const turns = [];
    for await (const turn of agents.sessions.turns.list(session.id)) turns.push(turn);
    assert.equal(turns.length, 1, "one turn for one idempotency key");
    // A second stream settles the same run again: its cost is counted once.
    const usage = (await waitFor(() => agents.sessions.retrieve(session.id), (s) => s.status === "idle")).spend_control.consumed;
    const again = new AbortController();
    const second = await agents.sessions.events.stream(session.id, {}, { signal: again.signal });
    void (async () => {
      try {
        for await (const _ of second) {
          // nothing
        }
      } catch {
        // aborted
      }
    })();
    await new Promise((r) => setTimeout(r, 500));
    again.abort();
    const final = await agents.sessions.retrieve(session.id);
    assert.equal(final.spend_control.consumed, usage);
    assert.equal(final.spend_control.limit, 1);
    await agents.sessions.delete(session.id);
  });

  await t.test("sessions.list pages past a full storage page, unfiltered and by metadata (#1446)", async () => {
    const agent = await agents.create({ model: "mock/default", name: "pager" });
    const make = (grp: string) => agents.sessions.create({ agent_id: agent.id, environment: { type: "none" }, metadata: { grp } });
    // 101 sessions in creation order: two "a", 98 "b", then one more "a" past the first storage page of 100.
    const first = [await make("a"), await make("a")];
    for (let i = 0; i < 98; i += 14) await Promise.all(Array.from({ length: Math.min(14, 98 - i) }, () => make("b")));
    await new Promise((r) => setTimeout(r, 5));
    const last = await make("a");
    const page1 = await agents.sessions.list({ agent_id: agent.id, limit: 100, order: "asc" });
    assert.equal(page1.data.length, 100);
    assert.equal(page1.has_more, true, "row 101 exists");
    assert.ok(page1.hasNextPage());
    const page2 = await page1.getNextPage();
    assert.deepEqual(page2.data.map((s) => s.id), [last.id]);
    assert.equal(page2.has_more, false);
    const seen: string[] = [];
    for await (const s of agents.sessions.list({ agent_id: agent.id, limit: 100 })) seen.push(s.id);
    assert.equal(seen.length, 101, "the SDK iterator reaches every session");
    // Filtered: the next match is beyond the storage page the first page ended in.
    const f1 = await agents.sessions.list({ agent_id: agent.id, limit: 2, order: "asc", metadata: { grp: "a" } });
    assert.deepEqual(f1.data.map((s) => s.id).sort(), first.map((s) => s.id).sort());
    assert.equal(f1.has_more, true, "a third match exists past the storage page");
    const f2 = await f1.getNextPage();
    assert.deepEqual(f2.data.map((s) => s.id), [last.id]);
    assert.equal(f2.has_more, false);
    const matches: string[] = [];
    for await (const s of agents.sessions.list({ agent_id: agent.id, limit: 2, metadata: { grp: "a" } })) matches.push(s.id);
    assert.equal(matches.length, 3);
  });

  await t.test("the Python SDK (when OPENAI_PYTHON names a python with openai installed)", { skip: !process.env.OPENAI_PYTHON }, async () => {
    const { stdout: out } = await promisify(execFile)(process.env.OPENAI_PYTHON!, [join(ROOT, "tests/fixtures/openai-agents-python-smoke.py")], {
      env: { ...process.env, CAMELRUN_BASE: base, CAMELRUN_KEY: keyA },
      encoding: "utf8",
      timeout: 120_000,
    });
    const seen = JSON.parse(out.trim().split("\n").pop()!) as { calls: unknown[]; text: string; items: string[] };
    assert.deepEqual(seen.calls, [{ a: 2, b: 3 }]);
    assert.match(seen.text, /add=/);
    assert.ok(seen.items.includes("function_call") && seen.items.includes("function_call_output"), seen.items.join(","));
  });

  await t.test("automations: new_session targets create a session on each fire, exactly as sessions.create", async () => {
    const plain = await agents.create({ model: "mock/default", name: "scheduled", instructions: "Answer briefly." });
    const runAt = Math.ceil(Date.now() / 1000) + 3;
    const fileData = Buffer.from("hello").toString("base64");
    const input = [{ type: "message" as const, role: "user" as const, content: [{ type: "input_text" as const, text: "Daily report, please." }] }];
    const once = await agents.automations.create({
      name: "daily report",
      type: "once",
      run_at: runAt,
      metadata: { team: "ops" },
      target: {
        type: "new_session",
        agent_id: plain.id,
        environment: { type: "openai_hosted", network: { access: "disabled" } } as never,
        input,
        metadata: { source: "automation" },
      },
    });
    // Inline files are saved with the target and shown without their contents (this test worker has no camelFS
    // signing key to write them, so this one is not fired).
    const withFiles = await agents.automations.create({
      name: "with files",
      type: "once",
      run_at: runAt + 3600,
      target: {
        type: "new_session",
        agent_id: plain.id,
        environment: { type: "openai_hosted", files: [{ type: "inline", path: "/workspace/in.txt", data: fileData }] } as never,
        input,
      },
    });
    assert.deepEqual((withFiles.target as { environment: { files: unknown } }).environment.files, [{ path: "/workspace/in.txt", size_bytes: 5, type: "inline" }]);
    assert.ok(!JSON.stringify(withFiles).includes(fileData), "file contents are not returned");
    await agents.automations.delete(withFiles.id);
    // The vendor's create response keys (Dec 2 audit: POST /agents/automations, new_session, 201).
    assert.deepEqual(Object.keys(once).sort(), ["created_at", "created_by", "id", "metadata", "name", "object", "pause_reason", "run_at", "status", "target", "type"]);
    assert.match(once.id, /^auto_/);
    assert.equal(once.object, "agent.automation");
    assert.equal(once.status, "active");
    assert.equal(once.pause_reason, null);
    assert.deepEqual(once.created_by, { type: "developer" });
    assert.deepEqual(once.target, {
      type: "new_session",
      agent: null,
      agent_id: plain.id,
      environment: {
        type: "openai_hosted",
        capability_directories: null,
        container_size: null,
        desktop: null,
        environment_id: null,
        environment_template_id: null,
        files: null,
        network: { access: "disabled", allowed_domains: [] },
        packages: null,
        plugins: null,
        skills: null,
      },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Daily report, please." }] }],
      metadata: { source: "automation" },
      vault_ids: [],
    });
    // The automation owns a tenant key for its fires, listed by name.
    const keys = async () => {
      const res = await fetch(`${base}/v2/tokens`, { headers: { authorization: `Bearer ${keyA}` } });
      assert.equal(res.status, 200, await res.clone().text());
      return ((await res.json()) as { tokens: Array<{ name: string }> }).tokens.map((k) => k.name);
    };
    assert.ok((await keys()).includes(`openai-automation:${once.id}`));

    // The fire: one invocation, completed, with the session it created.
    const invocations = await waitFor(
      async () => {
        const out = [];
        for await (const inv of agents.automations.invocations.list(once.id)) out.push(inv);
        return out;
      },
      (list) => list.length === 1 && list[0]!.status !== "queued",
      60_000,
    );
    const inv = invocations[0]!;
    assert.deepEqual(Object.keys(inv).sort(), ["automation_id", "created_at", "error", "id", "object", "scheduled_at", "session_id", "skip_reason", "source", "status"]);
    assert.equal(inv.status, "completed", JSON.stringify(inv));
    assert.equal(inv.object, "agent.automation.invocation");
    assert.equal(inv.automation_id, once.id);
    assert.equal(inv.scheduled_at, runAt);
    assert.equal(inv.error, null);
    assert.equal(inv.skip_reason, null);
    assert.equal(inv.source.type, "automation");
    assert.equal((inv.source as { automation: { id: string } }).automation.id, once.id);
    assert.match(String(inv.session_id), /^sess_/);
    assert.deepEqual(await agents.automations.invocations.retrieve(inv.id, { automation_id: once.id }), inv);

    // The session is the one sessions.create would make: the agent's config, the environment and its network policy,
    // the metadata, and the input as its first turn.
    const session = await agents.sessions.retrieve(String(inv.session_id));
    assert.deepEqual(session.metadata, { source: "automation" });
    assert.equal((session.agent as unknown as { id: string; instructions: string }).id, plain.id);
    assert.equal((session.agent as unknown as { instructions: string }).instructions, "Answer briefly.");
    assert.deepEqual((session.environment as { network?: unknown }).network, { access: "disabled", allowed_domains: [] });
    const policy = await fetch(`${base}/v2/agents/oai_${session.id}`, { headers: { authorization: `Bearer ${keyA}` } });
    assert.deepEqual(((await policy.json()) as { network?: unknown }).network, { allowedHosts: [] });
    const items = await waitFor(
      async () => {
        const out = [];
        for await (const item of agents.sessions.items.list(session.id, { order: "asc" })) out.push(item);
        return out;
      },
      (list) => list.some((i) => i.type === "message" && (i as { role?: string }).role === "assistant"),
    );
    assert.equal(items[0]?.type, "message");
    assert.match(JSON.stringify(items[0]), /Daily report, please\./);

    // A one-time automation that ran is completed: no pause, no resume, no new run_at.
    const done = await agents.automations.retrieve(once.id);
    assert.equal(done.status, "completed");
    for (const call of [() => agents.automations.pause(once.id), () => agents.automations.resume(once.id), () => agents.automations.update(once.id, { run_at: runAt + 3600 })]) {
      await assert.rejects(call(), (err: unknown) => err instanceof OpenAI.BadRequestError);
    }

    // Periodic, inline agent: the target shows the agent's config without credentials; manual invocations run while
    // paused and leave the schedule alone.
    const periodic = await agents.automations.create({
      name: "new year",
      type: "periodic",
      expression: "0 0 1 1 *",
      timezone: "Europe/Paris",
      target: {
        type: "new_session",
        agent: {
          model: "mock/default",
          instructions: "Inline.",
          tools: [{ type: "mcp", server_label: "docs", transport: { type: "http", server_url: "https://mcp.example.com/mcp", authorization: "tok-auto-SECRET" } } as never],
        },
        environment: { type: "none" },
        input,
      },
    });
    assert.deepEqual(Object.keys(periodic).sort(), ["created_at", "created_by", "expression", "id", "metadata", "name", "object", "pause_reason", "status", "target", "timezone", "type"]);
    const inlineAgent = (periodic.target as { agent: { model: string; instructions: string } }).agent;
    assert.equal(inlineAgent.model, "mock/default");
    assert.equal(inlineAgent.instructions, "Inline.");
    assert.ok(!JSON.stringify(periodic).includes("tok-auto-SECRET"), "MCP credentials are not returned");
    assert.ok(JSON.stringify(periodic).includes("[redacted]"));
    const updated = await agents.automations.update(periodic.id, {
      name: "new year (no tools)",
      target: { type: "new_session", agent: { model: "mock/default", instructions: "Inline." }, environment: { type: "none" }, input },
    });
    assert.equal(updated.name, "new year (no tools)");
    assert.deepEqual((updated.target as { agent: { tools: unknown[] } }).agent.tools, []);
    assert.equal((await agents.automations.pause(periodic.id)).status, "paused");
    const manual = await agents.automations.invocations.create(periodic.id);
    assert.equal(manual.status, "completed", JSON.stringify(manual));
    assert.deepEqual(manual.source, { type: "manual" });
    assert.equal(manual.scheduled_at, null);
    assert.match(String(manual.session_id), /^sess_/);
    assert.equal((await agents.automations.retrieve(periodic.id)).status, "paused");
    assert.equal((await agents.automations.resume(periodic.id)).status, "active");

    // OpenAI's rules, as 400s naming the field.
    const bad = async (body: Record<string, unknown>, param: string, code?: string) => {
      await assert.rejects(agents.automations.create(body as never), (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.equal((err.error as { param?: string }).param, param, err.message);
        if (code) assert.equal((err.error as { code?: string }).code, code);
        return true;
      });
    };
    const target = { type: "new_session", agent_id: plain.id, environment: { type: "none" }, input };
    await bad({ name: "x", type: "once", run_at: Math.floor(Date.now() / 1000) - 60, target }, "run_at");
    await bad({ name: "x", type: "periodic", expression: "0 0 * *", timezone: "UTC", target }, "expression");
    await bad({ name: "x", type: "periodic", expression: "0 0 * * *", timezone: "Mars/Olympus", target }, "timezone");
    await bad({ name: "x", type: "periodic", expression: "0 0 * * *", timezone: "UTC", run_at: runAt + 60, target }, "run_at");
    await bad({ name: "x", type: "once", run_at: runAt + 60, target: { ...target, agent: { model: "mock/default" } } }, "target.agent_id");
    await bad({ name: "x", type: "once", run_at: runAt + 60, target: { ...target, input: [] } }, "target.input");
    await bad({ name: "x", type: "once", run_at: runAt + 60, target: { ...target, vault_ids: ["vault_1"] } }, "target.vault_ids"); // no such vault in this tenant
    await bad(
      { name: "x", type: "once", run_at: runAt + 60, target: { ...target, environment: { type: "openai_hosted", network: { access: "enabled", blocked_domains: ["example.com"] } } } },
      "target.environment.network.blocked_domains",
      "invalid_request_error",
    );
    await bad({ name: "x", type: "once", run_at: runAt + 60, target: { ...target, agent_id: "agent_doesnotexist" } }, "target.agent_id");
    await assert.rejects(
      agents.automations.update(periodic.id, { target: { type: "existing_session", session_id: "sess_x", instructions: "x" } }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && (err.error as { param?: string }).param === "target.type",
    );

    // Another tenant cannot see or fire it.
    await assert.rejects(other.beta.agents.automations.retrieve(periodic.id), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(other.beta.agents.automations.invocations.create(periodic.id), (err: unknown) => err instanceof OpenAI.NotFoundError);

    // Delete: the automation and its key go; the sessions it created stay.
    for (const id of [once.id, periodic.id]) {
      const del = await agents.automations.delete(id);
      assert.deepEqual(del, { id, deleted: true, object: "agent.automation.deleted" });
      assert.ok(!(await keys()).includes(`openai-automation:${id}`));
    }
    await assert.rejects(agents.automations.retrieve(once.id), (err: unknown) => err instanceof OpenAI.NotFoundError);
    assert.equal((await agents.sessions.retrieve(String(inv.session_id))).id, inv.session_id);
  });

  await t.test("automations: existing_session targets start a turn on that session", async () => {
    const plain = await agents.create({ model: "mock/default", instructions: "Answer briefly." });
    const session = await agents.sessions.create({ agent_id: plain.id, environment: { type: "none" } });
    const auto = await agents.automations.create({
      name: "nudge",
      type: "periodic",
      expression: "0 9 * * 1",
      timezone: "UTC",
      target: { type: "existing_session", session_id: session.id, instructions: "Weekly check-in." },
    });
    assert.deepEqual(auto.target, { type: "existing_session", session_id: session.id, instructions: "Weekly check-in." });
    const listed = [];
    for await (const a of agents.automations.list({ session_id: session.id })) listed.push(a.id);
    assert.deepEqual(listed, [auto.id]);
    const manual = await agents.automations.invocations.create(auto.id);
    assert.equal(manual.status, "completed", JSON.stringify(manual));
    assert.equal(manual.session_id, session.id);
    await agents.automations.delete(auto.id);
  });

  await t.test("tenant isolation: another tenant's key sees none of it", async () => {
    await assert.rejects(other.beta.agents.retrieve(agentId), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(other.beta.agents.sessions.retrieve(sessionId), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(other.beta.agents.sessions.items.list(sessionId), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(
      other.beta.agents.sessions.events.create(sessionId, { events: [{ type: "agent.session.input.cancel" }] }),
      (err: unknown) => err instanceof OpenAI.NotFoundError,
    );
    await assert.rejects(other.beta.agents.update(agentId, { name: "stolen" }), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(other.beta.agents.delete(agentId), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(
      other.beta.agents.sessions.create({ agent_id: agentId, environment: { type: "none" } }),
      (err: unknown) => err instanceof OpenAI.NotFoundError,
    );
    const theirs = [];
    for await (const a of other.beta.agents.list()) theirs.push(a.id);
    assert.deepEqual(theirs, []);
    const sessions = [];
    for await (const s of other.beta.agents.sessions.list()) sessions.push(s.id);
    assert.deepEqual(sessions, []);
    assert.equal((await agents.retrieve(agentId)).name, "helper-2");
  });

  await t.test("importer: copies agents and sessions, reports vaults, and never keeps the key", async () => {
    const bad = await fetch(`${base}/openai/v1/_camelrun/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" },
      body: JSON.stringify({ openai_api_key: "sk-proj-WRONGKEY0123456789abcdefSECRET" }),
    });
    const badText = await bad.text();
    assert.equal(bad.status, 400, badText);
    assert.ok(!badText.includes("WRONGKEY"), badText);

    const res = await fetch(`${base}/openai/v1/_camelrun/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" },
      body: JSON.stringify({ openai_api_key: IMPORT_KEY }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.ok(!text.includes(IMPORT_KEY) && !text.includes("IMPORTKEY"), "the report never contains the key");
    const report = JSON.parse(text) as {
      agents: { imported: string[] };
      sessions: { imported: Array<{ id: string; history_messages: number }> };
      automations: { imported: string[]; skipped: Array<{ id: string; reason: string }> };
      vaults: Array<{ id: string; needs_reentry: boolean; credentials: Array<{ name: string }> }>;
      needs_reentry: Array<{ object: string; server_label: string }>;
      assistants: { importable: boolean };
      warnings: string[];
    };
    assert.deepEqual(report.agents.imported, ["agent_imported01"]);
    assert.equal(report.sessions.imported[0]?.id, "sess_imported01");
    assert.equal(report.vaults[0]?.needs_reentry, true);
    assert.equal(report.vaults[0]?.credentials[0]?.name, "crm-token");
    assert.ok(report.needs_reentry.some((r) => r.object === "mcp_server" && r.server_label === "crm"));
    assert.equal(report.assistants.importable, false);
    assert.ok(report.warnings.some((w) => w.includes("computer_use")));
    assert.ok(report.warnings.some((w) => w.includes("network access 'restricted' to 1 domain(s) is enforced")), JSON.stringify(report.warnings));
    // This test deployment does not size VMs: the size is dropped, and said so.
    assert.ok(report.warnings.some((w) => w.includes("container_size 'large' dropped")), JSON.stringify(report.warnings));

    // A new_session automation is imported (paused, as it was); a completed one-time one is not.
    assert.equal(report.automations.imported.length, 1, JSON.stringify(report.automations));
    assert.deepEqual(report.automations.skipped.map((s) => s.id), ["auto_imported02"]);
    const digest = await agents.automations.retrieve(report.automations.imported[0]!);
    assert.equal(digest.status, "paused");
    assert.equal(digest.name, "weekly digest");
    assert.equal((digest as { expression?: string }).expression, "0 8 * * 1");
    const digestTarget = digest.target as { type: string; agent: { instructions: string }; environment: { network: unknown }; metadata: unknown };
    assert.equal(digestTarget.type, "new_session");
    assert.equal(digestTarget.agent.instructions, "Write the digest.");
    assert.deepEqual(digestTarget.environment.network, { access: "restricted", allowed_domains: ["example.com"] });
    assert.deepEqual(digestTarget.metadata, { origin: "digest" });
    assert.ok(report.warnings.some((w) => w.includes("setup commands")), JSON.stringify(report.warnings));
    await agents.automations.delete(digest.id);

    const imported = await agents.retrieve("agent_imported01");
    assert.equal(imported.name, "Imported helper");
    const items = [];
    for await (const item of agents.sessions.items.list("sess_imported01", { order: "asc" })) items.push(item);
    assert.deepEqual(items.map((i) => i.type), ["message", "function_call", "function_call_output", "message"]);
    const turns = [];
    for await (const turn of agents.sessions.turns.list("sess_imported01")) turns.push(turn.id);
    assert.deepEqual(turns, ["turn_a"]);
    // The session continues with its history.
    const result = await agents.sessions.stream("sess_imported01", { input: "And order 43?" }).finalResult();
    assert.match(result.output_text, /order 43/);

    // Key hygiene: only api.openai.com over https ever saw the key, and nothing kept it.
    const withKey = outbound.filter((o) => o.authorization?.includes(IMPORT_KEY));
    assert.ok(withKey.length > 0);
    // Every request the fake API saw came from the importer; in production the base is fixed to https://api.openai.com/v1.
    for (const o of withKey) assert.match(o.url, /^http:\/\/127\.0\.0\.1\/v1\//);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!logs.join("").includes("IMPORTKEY"), "logs never contain the key");
    const files = filesUnder(persist);
    assert.ok(files.length > 0, "Durable Object storage was persisted");
    for (const f of files) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(f);
      } catch (err) {
        // An object that closed meanwhile removes its SQLite -shm/-wal file: a file that is gone holds no key.
        if ((err as NodeJS.ErrnoException).code === "ENOENT" && /\.sqlite-(shm|wal)$/.test(f)) continue;
        throw err;
      }
      assert.ok(!bytes.includes("IMPORTKEY"), `the key is not in ${f}`);
      assert.ok(!bytes.includes("WRONGKEY"), `the rejected key is not in ${f}`);
    }
  });

  await t.test("container_size on a deployment that cannot size VMs: a tier is a 400, none is the default (null)", async () => {
    // This test worker has no Cloudflare Containers (CAMELFS_VM_SIZES is off): a tier cannot be applied.
    for (const create of [
      () => agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted", container_size: "small" } }),
      () => agents.environments.create({ environment: { type: "openai_hosted", container_size: "large" } } as never),
    ]) {
      await assert.rejects(create(), (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.deepEqual(err.error, {
          message: "`container_size` on this camelRun deployment (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on) is not supported by camelRun's OpenAI Agents API compatibility layer.",
          type: "invalid_request_error",
          code: "unsupported_parameter",
          param: "environment.container_size",
        });
        return true;
      });
    }
    await assert.rejects(
      agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted", container_size: "huge" as never } }),
      (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.deepEqual(err.error, { message: "Unknown `container_size`.", type: "invalid_request_error", code: "invalid_request_error", param: "environment.container_size" });
        return true;
      },
    );
    // Omitted: camelRun's default (standard-2), not OpenAI's default tier (medium): reported as null.
    const session = await agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted" } });
    assert.equal((session.environment as { container_size?: unknown }).container_size, null);
    const agentRes = await fetch(`${base}/v2/agents/oai_${session.id}`, { headers: { authorization: `Bearer ${keyA}` } });
    assert.equal(((await agentRes.json()) as { sandbox?: { instanceType?: string } }).sandbox?.instanceType, "standard-2");
    await agents.sessions.delete(session.id);
  });

  await t.test("container_size on Cloudflare Containers: each tier becomes the session agent's sandbox.instanceType", async () => {
    // The same build, with sizes on (CAMELFS_VM_SIZES=on and a container binding): no container is started here; the
    // container DO's start instance is covered by tests/vm-size.test.ts and tests/camelfs-cf.test.ts.
    const sizedPort = await freePort();
    const sized = new Miniflare({
      host: "127.0.0.1",
      port: sizedPort,
      resourcePersistencePath: join(tmpDir, "do-sized"),
      workers: [{
        config: {
          name: "camelrun-worker-v2-oai-sized",
          compatibilityDate: "2026-11-05",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
            CamelfsContainerDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: "openai-compat-vault-secret-32-bytes!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            CAMELFS_VM_SIZES: { type: "text", value: "on" },
            TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2-oai-sized", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2-oai-sized", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2-oai-sized", exportName: "VoiceCallDO" },
            CAMELFS_CONTAINER_DO: { type: "durable-object", worker: "camelrun-worker-v2-oai-sized", exportName: "CamelfsContainerDO" },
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
      }],
    });
    try {
      await sized.ready;
      const sizedBase = `http://127.0.0.1:${sizedPort}`;
      const created = await fetch(`${sizedBase}/v2/tenants`, {
        method: "POST",
        headers: { "x-admin-key": adminSecret, "content-type": "application/json" },
        body: JSON.stringify({ name: "openai-sized", initialCreditsUsd: 5 }),
      });
      assert.equal(created.status, 201, await created.clone().text());
      const key = ((await created.json()) as { apiKey: string }).apiKey;
      const sdk = new OpenAI({ baseURL: `${sizedBase}/openai/v1`, apiKey: key, maxRetries: 0 }).beta.agents;
      const instanceTypeOf = async (id: string) => {
        const res = await fetch(`${sizedBase}/v2/agents/oai_${id}`, { headers: { authorization: `Bearer ${key}` } });
        assert.equal(res.status, 200, await res.clone().text());
        return ((await res.json()) as { sandbox?: { instanceType?: string } }).sandbox?.instanceType;
      };
      const agent = await sdk.create({ model: "mock/default", name: "sized" });
      const tiers = { small: "standard-2", medium: "standard-3", large: "standard-4" } as const;
      for (const [size, instanceType] of Object.entries(tiers) as Array<[keyof typeof tiers, string]>) {
        const s = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted", container_size: size } });
        assert.equal((s.environment as { container_size?: unknown }).container_size, size);
        assert.equal(((await sdk.sessions.retrieve(s.id)).environment as { container_size?: unknown }).container_size, size);
        assert.equal(await instanceTypeOf(s.id), instanceType);
      }
      // Omitted: camelRun's default, standard-2, reported as null (OpenAI's default is medium).
      const plain = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted" } });
      assert.equal((plain.environment as { container_size?: unknown }).container_size, null);
      assert.equal(await instanceTypeOf(plain.id), "standard-2");
      // A stored environment's tier applies to each session that names it.
      const env = await sdk.environments.create({ environment: { type: "openai_hosted", container_size: "small" } } as never);
      const onEnv = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted", environment_id: env.id } as never });
      assert.equal((onEnv.environment as { container_size?: unknown }).container_size, "small");
      assert.equal(await instanceTypeOf(onEnv.id), "standard-2");
      // No sandbox: the default.
      const none = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "none" } });
      assert.equal(await instanceTypeOf(none.id), "standard-2");
      // A session update keeps its size.
      const large = (await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted", container_size: "large" } })).id;
      await sdk.sessions.update(large, { metadata: { k: "v" } });
      assert.equal(await instanceTypeOf(large), "standard-4");
    } finally {
      await sized.dispose();
    }
  });

  await t.test("sessions: delete", async () => {
    const del = await agents.sessions.delete(sessionId);
    assert.equal(del.deleted, true);
    await assert.rejects(agents.sessions.retrieve(sessionId), (err: unknown) => err instanceof OpenAI.NotFoundError);
  });
});
