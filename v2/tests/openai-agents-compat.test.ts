/**
 * OpenAI Agents API compatibility (`/openai/v1/*`), driven by the official `openai` SDK against the worker in Miniflare
 * with the deterministic `mock/*` model. Also: cross-tenant isolation, and the importer's key hygiene against a fake
 * api.openai.com (the key never reaches SQLite, logs, responses or any other host).
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import OpenAI from "openai";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const IMPORT_KEY = "sk-proj-IMPORTKEY0123456789abcdefSECRET";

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

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full));
    else out.push(full);
  }
  return out;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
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
    if (p === "/v1/agents/automations") return page([]);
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
  const persist = join(tmpDir, "do");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: ROOT,
    env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") },
    stdio: "pipe",
  });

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
          compatibilityDate: "2026-03-24",
          compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
          manifest: { mainModule: "index.js", modules: loadDirModules(workerOut) },
          exports: {
            TenantDO: { type: "durable-object", storage: "sqlite" },
            AgentDO: { type: "durable-object", storage: "sqlite" },
            VoiceCallDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            ADMIN_SECRET: { type: "text", value: adminSecret },
            VAULT_SECRET: { type: "text", value: "openai-compat-vault-secret-32-bytes!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
            OPENAI_IMPORT_BASE_URL: { type: "text", value: fakeBase },
            TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
          },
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
    // A denylist cannot be expressed as camelRun's allowlist: refused, never ignored.
    await assert.rejects(
      agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted", network: { access: "restricted", blocked_domains: ["example.com"] } } }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && (err.error as { code?: string }).code === "unsupported_parameter" && /blocked_domains/.test(err.message),
    );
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
    await badEnv({ packages: { system: ["git", "libpq-dev"] } }, /packages\.system/, /libpq-dev.*does not install system packages/);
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
    // System packages the image already has need no build: the environment is ready at once.
    const sysOnly = await agents.environments.create({ environment: { type: "openai_hosted", packages: { system: ["git", "curl"] } } } as never);
    assert.equal((sysOnly as unknown as { status: string }).status, "ready");
    await assert.rejects(agents.vaults.list(), (err: unknown) => err instanceof OpenAI.BadRequestError);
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
    // Bad policies are 400s naming the field.
    for (const [network, param] of [
      [{ access: "enabled", allowed_domains: ["example.com"] }, "environment.network.allowed_domains"],
      [{ access: "restricted", allowed_domains: ["https://example.com/x"] }, "environment.network.allowed_domains"],
      [{ access: "restricted", allowed_domains: ["10.0.0.1"] }, "environment.network.allowed_domains"],
      [{ access: "sometimes" }, "environment.network.access"],
    ] as const) {
      await assert.rejects(agents.sessions.create({ agent_id: agentId, environment: hosted(network) }), (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.equal((err.error as { param?: string }).param, param, JSON.stringify(network));
        return true;
      });
    }
    for (const s of [open, none, some, empty, onEnv]) await agents.sessions.delete(s.id);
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
      const bytes = readFileSync(f);
      assert.ok(!bytes.includes("IMPORTKEY"), `the key is not in ${f}`);
      assert.ok(!bytes.includes("WRONGKEY"), `the rejected key is not in ${f}`);
    }
  });

  await t.test("container_size on a deployment that cannot size VMs: an explicit size is a 400, an omitted one is null", async () => {
    // This test worker has no Cloudflare Containers (CAMELFS_VM_SIZES is off): the size cannot be applied.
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
      (err: unknown) => err instanceof OpenAI.BadRequestError && (err.error as { param?: string }).param === "environment.container_size",
    );
    // Omitted: the effective tier is unknown here ("null when unknown or outside the public tiers").
    const session = await agents.sessions.create({ agent_id: agentId, environment: { type: "openai_hosted" } });
    assert.equal((session.environment as { container_size?: unknown }).container_size, null);
    const agentRes = await fetch(`${base}/v2/agents/oai_${session.id}`, { headers: { authorization: `Bearer ${keyA}` } });
    assert.equal(((await agentRes.json()) as { vmSize?: unknown }).vmSize, undefined);
    await agents.sessions.delete(session.id);
  });

  await t.test("container_size on Cloudflare Containers: each size becomes the session VM's vmSize, medium by default", async () => {
    // The same build, with sizes on (CAMELFS_VM_SIZES=on and a container binding): no container is started here; the
    // container DO's start options are covered by tests/vm-size.test.ts.
    const sizedPort = await freePort();
    const sized = new Miniflare({
      host: "127.0.0.1",
      port: sizedPort,
      resourcePersistencePath: join(tmpDir, "do-sized"),
      workers: [{
        config: {
          name: "camelrun-worker-v2",
          compatibilityDate: "2026-03-24",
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
            TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
            AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
            VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
            CAMELFS_CONTAINER_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "CamelfsContainerDO" },
          },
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
      const vmSizeOf = async (id: string) => {
        const res = await fetch(`${sizedBase}/v2/agents/oai_${id}`, { headers: { authorization: `Bearer ${key}` } });
        assert.equal(res.status, 200, await res.clone().text());
        return ((await res.json()) as { vmSize?: string }).vmSize ?? null;
      };
      const agent = await sdk.create({ model: "mock/default", name: "sized" });
      for (const size of ["small", "medium", "large"] as const) {
        const s = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted", container_size: size } });
        assert.equal((s.environment as { container_size?: unknown }).container_size, size);
        assert.equal(((await sdk.sessions.retrieve(s.id)).environment as { container_size?: unknown }).container_size, size);
        assert.equal(await vmSizeOf(s.id), size);
      }
      // Omitted: OpenAI's default tier, medium.
      const plain = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted" } });
      assert.equal((plain.environment as { container_size?: unknown }).container_size, "medium");
      assert.equal(await vmSizeOf(plain.id), "medium");
      // A stored environment's size applies to each session that names it.
      const env = await sdk.environments.create({ environment: { type: "openai_hosted", container_size: "small" } } as never);
      const onEnv = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "openai_hosted", environment_id: env.id } as never });
      assert.equal((onEnv.environment as { container_size?: unknown }).container_size, "small");
      assert.equal(await vmSizeOf(onEnv.id), "small");
      // No sandbox, no size.
      const none = await sdk.sessions.create({ agent_id: agent.id, environment: { type: "none" } });
      assert.equal(await vmSizeOf(none.id), null);
      // A session update keeps its size.
      await sdk.sessions.update(plain.id, { metadata: { k: "v" } });
      assert.equal(await vmSizeOf(plain.id), "medium");
      // Native /v2: vmSize is validated, and null returns to the deployment's instance type.
      const put = (body: unknown) => fetch(`${sizedBase}/v2/agents/native-sized`, {
        method: "PUT", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal((await put({ model: "mock/default", builtins: ["files", "bash"], vmSize: "huge" })).status, 400);
      const nativeRes = await put({ model: "mock/default", builtins: ["files", "bash"], vmSize: "large" });
      assert.ok(nativeRes.ok, await nativeRes.clone().text());
      const native = (await nativeRes.json()) as { id: string };
      const get = async () => ((await (await fetch(`${sizedBase}/v2/agents/${native.id}`, { headers: { authorization: `Bearer ${key}` } })).json()) as { vmSize?: string }).vmSize ?? null;
      assert.equal(await get(), "large");
      assert.ok((await put({ model: "mock/default" })).ok);
      assert.equal(await get(), "large", "an upsert that names no size keeps it");
      assert.ok((await put({ model: "mock/default", vmSize: null })).ok);
      assert.equal(await get(), null);
    } finally {
      await sized.dispose();
    }
  });

  await t.test("native /v2 vmSize on a deployment that cannot size VMs is 501 vm_size_unsupported", async () => {
    const res = await fetch(`${base}/v2/agents/native-unsized`, {
      method: "PUT",
      headers: { authorization: `Bearer ${keyA}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/default", builtins: ["files", "bash"], vmSize: "small" }),
    });
    assert.equal(res.status, 501, await res.clone().text());
    assert.equal(((await res.json()) as { error?: { code?: string } }).error?.code, "vm_size_unsupported");
  });

  await t.test("sessions: delete", async () => {
    const del = await agents.sessions.delete(sessionId);
    assert.equal(del.deleted, true);
    await assert.rejects(agents.sessions.retrieve(sessionId), (err: unknown) => err instanceof OpenAI.NotFoundError);
  });
});
