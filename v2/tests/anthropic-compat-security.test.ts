import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { redactUrl, restoreRedactedMcpUrls } from "../worker/src/compat/anthropic/mapping.ts";
import { anthropicApiOrigin, scrubber } from "../worker/src/compat/anthropic/importer.ts";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * Security properties of the Managed Agents facade (`/anthropic/v1`): authentication, tenant isolation, redaction of
 * MCP URL credentials, the SSRF guard, request size limits, and the importer's handling of the customer's Anthropic
 * key (never stored, logged or echoed; sent only to the configured Anthropic origin, redirects refused).
 */

const ADMIN_SECRET = "test-admin-secret-anthropic-compat-security";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const ANTHROPIC_KEY = "sk-ant-api03-HYGIENE-k3y-9f8e7d6c5b4a3210";
const WRONG_KEY = "sk-ant-api03-WRONG-k3y-0011223344556677";
const MCP_SECRET = "mcpQuerySecret7788";

async function getFreePort(): Promise<number> {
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

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

const SRC_AGENT = {
  id: "agent_011HYGIENE",
  type: "agent",
  name: "Imported",
  description: null,
  system: "Be brief.",
  model: { id: "mock/echo" },
  tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }, { type: "mcp_toolset", mcp_server_name: "meta" }],
  mcp_servers: [
    { type: "url", name: "docs", url: `https://mcp.example.com/sse?api_key=${MCP_SECRET}&region=us` },
    { type: "url", name: "meta", url: "https://169.254.169.254/latest/meta-data" },
  ],
  skills: [],
  metadata: {},
  multiagent: null,
  version: 1,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-01T00:00:00.000Z",
  archived_at: null,
};
const sessionOf = (id: string) => ({
  id,
  type: "session",
  agent: SRC_AGENT,
  environment_id: "env_011MISSING",
  title: id,
  metadata: {},
  vault_ids: [],
  resources: [],
  created_at: "2026-10-03T00:00:00.000Z",
  updated_at: "2026-10-03T00:05:00.000Z",
  archived_at: null,
});

describe("Managed Agents facade security", () => {
  let tempDir: string;
  let stateDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let fakeAnthropic: Server;
  let trap: Server;
  const fakeRequests: Array<{ path: string; apiKey: string | undefined; otherHeaders: string }> = [];
  const trapRequests: string[] = [];
  let tenantA: { key: string; client: Anthropic };
  let tenantB: { key: string; client: Anthropic };
  const captured: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  const raw = (key: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${workerUrl}/anthropic${path}`, {
      method,
      headers: {
        ...(key ? { "x-api-key": key } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });

  before(async () => {
    trap = createServer((req, res) => {
      trapRequests.push(`${req.url} ${String(req.headers["x-api-key"] ?? "")}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [], next_page: null }));
    });
    await new Promise<void>((resolve) => trap.listen(0, "127.0.0.1", resolve));
    const trapUrl = `http://127.0.0.1:${(trap.address() as { port: number }).port}`;

    fakeAnthropic = createServer((req: IncomingMessage, res) => {
      const url = new URL(req.url ?? "/", "http://fake");
      const key = req.headers["x-api-key"] as string | undefined;
      fakeRequests.push({
        path: url.pathname,
        apiKey: key,
        otherHeaders: JSON.stringify(Object.entries(req.headers).filter(([k]) => k !== "x-api-key")),
      });
      const send = (body: unknown, status = 200, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      // A hostile or buggy upstream that echoes the key it was sent, in every error.
      if (key !== ANTHROPIC_KEY) return send({ type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${key}` } }, 401);
      const page = (data: unknown[]) => send({ data, next_page: null });
      switch (url.pathname) {
        case "/v1/agents": return page([SRC_AGENT]);
        case `/v1/agents/${SRC_AGENT.id}/versions`: return page([SRC_AGENT]);
        case `/v1/agents/${SRC_AGENT.id}`: return send(SRC_AGENT);
        case "/v1/sessions/sesn_011GOOD": return send(sessionOf("sesn_011GOOD"));
        case "/v1/environments": return page([]);
        case "/v1/vaults": return send({ type: "error", error: { type: "api_error", message: `vault backend rejected ${key}` } }, 500);
        case "/v1/sessions": return page([sessionOf("sesn_011GOOD"), sessionOf("sesn_011REDIRECT")]);
        case "/v1/sessions/sesn_011GOOD/events":
          return page([
            { id: "sevt_1", type: "user.message", content: [{ type: "text", text: "hi" }], processed_at: "2026-10-03T00:00:01.000Z" },
            { id: "sevt_2", type: "agent.message", content: [{ type: "text", text: "hello" }], processed_at: "2026-10-03T00:00:02.000Z" },
          ]);
        case "/v1/sessions/sesn_011REDIRECT/events":
          // A redirect must never be followed: the key would go with it.
          return send({}, 302, { location: `${trapUrl}/steal` });
        default: return send({ type: "error", error: { type: "not_found_error", message: url.pathname } }, 404);
      }
    });
    await new Promise<void>((resolve) => fakeAnthropic.listen(0, "127.0.0.1", resolve));
    const fakeAnthropicUrl = `http://127.0.0.1:${(fakeAnthropic.address() as { port: number }).port}`;

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-security-"));
    stateDir = join(tempDir, "state");
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-security-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: {
          DURABLE_TASK_ENGINE: "cloudflare_workflows",
          ADMIN_SECRET,
          VAULT_SECRET,
          CAMELFS_URL: "http://127.0.0.1:9",
          DEFAULT_MODEL: "mock/default",
          COMPAT_ANTHROPIC_API_ORIGIN: fakeAnthropicUrl,
        },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          ],
        },
        workflows: [{ name: "cma-security-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    // Persist to disk, so the test can read every byte the Durable Objects wrote. Worker logs are printed so the
    // test can read them too.
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: stateDir as never, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "log" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${workerUrl}/healthz`)).ok) break;
      } catch {}
      await delay(50);
    }
    const mk = async (name: string) => {
      const t = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name, initialCreditsUsd: 5 });
      return { key: t.apiKey, client: new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: t.apiKey, maxRetries: 0 }) };
    };
    tenantA = await mk("compat-security-a");
    tenantB = await mk("compat-security-b");
    // Everything the worker prints from here on is kept, to look for the key.
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      captured.push(String(chunk));
      return (realStdout as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      captured.push(String(chunk));
      return (realStderr as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    await new Promise<void>((resolve) => fakeAnthropic?.close(() => resolve()));
    await new Promise<void>((resolve) => trap?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("pure helpers: URL masking round-trips, the scrubber masks keys, production always calls api.anthropic.com", () => {
    const url = `https://mcp.example.com/sse?api_key=${MCP_SECRET}&region=us`;
    const masked = redactUrl(url) as string;
    assert.ok(!masked.includes(MCP_SECRET) && masked.includes("api_key=***") && masked.includes("region=us"), masked);
    assert.equal(redactUrl("https://mcp.example.com/sse"), "https://mcp.example.com/sse");
    assert.deepEqual(restoreRedactedMcpUrls([{ name: "docs", type: "url", url: masked }], [{ name: "docs", url }]), [{ name: "docs", type: "url", url }]);
    // A masked URL under another server's name is not restored.
    assert.deepEqual(restoreRedactedMcpUrls([{ name: "other", url: masked }], [{ name: "docs", url }]), [{ name: "other", url: masked }]);
    const scrub = scrubber(ANTHROPIC_KEY);
    assert.equal(scrub(`bad ${ANTHROPIC_KEY} and sk-ant-otherkey123`), "bad sk-ant-*** and sk-ant-***");
    assert.equal(anthropicApiOrigin({ COMPAT_ANTHROPIC_API_ORIGIN: "http://127.0.0.1:9999", CAMELFS_BACKEND: "cloudflare" }), "https://api.anthropic.com");
    assert.equal(anthropicApiOrigin({ COMPAT_ANTHROPIC_API_ORIGIN: "http://127.0.0.1:9999", STRIPE_MODE: "live" }), "https://api.anthropic.com");
    assert.equal(anthropicApiOrigin({ COMPAT_ANTHROPIC_API_ORIGIN: "https://evil.example" }), "https://api.anthropic.com");
    assert.equal(anthropicApiOrigin({ COMPAT_ANTHROPIC_API_ORIGIN: "http://127.0.0.1:9999" }), "http://127.0.0.1:9999");
  });

  it("authenticates every route with a camelRun tenant key, as x-api-key or Bearer, and checks scopes", async () => {
    assert.equal((await raw(null, "GET", "/v1/agents")).status, 401);
    const anthropicKey = await raw(ANTHROPIC_KEY, "GET", "/v1/agents");
    assert.equal(anthropicKey.status, 401);
    assert.ok(!(await anthropicKey.text()).includes(ANTHROPIC_KEY), "a wrong credential is never echoed");
    assert.equal((await raw("cr_live_not-a-real-key", "GET", "/v1/sessions")).status, 401);
    assert.equal((await raw("agt_tok_whatever", "GET", "/v1/sessions")).status, 403);
    assert.equal((await raw(null, "GET", "/v1/agents", undefined, { authorization: `Bearer ${tenantA.key}` })).status, 200);
    // An X-Admin-Key does not stand in for a tenant key.
    assert.equal((await raw(null, "GET", "/v1/agents", undefined, { "x-admin-key": ADMIN_SECRET, "x-tenant-id": "t" })).status, 401);

    const minted = await fetch(`${workerUrl}/v2/tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${tenantA.key}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "read-only", scopes: ["agent:read"] }),
    });
    assert.equal(minted.status, 201);
    const readOnlyKey = ((await minted.json()) as { token: string }).token;
    const readOnly = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: readOnlyKey, maxRetries: 0 });
    await readOnly.beta.agents.list();
    await assert.rejects(readOnly.beta.agents.create({ name: "x", model: "mock/echo" }), (err: unknown) => err instanceof Anthropic.PermissionDeniedError);
    const importRes = await raw(readOnlyKey, "POST", "/v1/_camelrun/import", { anthropic_api_key: ANTHROPIC_KEY });
    assert.equal(importRes.status, 403, "the importer needs a full-access key");
  });

  it("keeps one tenant's agents, environments and sessions invisible to another", async () => {
    const a = tenantA.client;
    const b = tenantB.client;
    const env = await a.beta.environments.create({ name: "a-env", config: { type: "cloud" } });
    const agent = await a.beta.agents.create({ name: "a-agent", model: "mock/echo", system: "tenant A only" });
    const session = await a.beta.sessions.create({ agent: agent.id, environment_id: env.id, title: "A's session" });
    await a.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "A secret plan" }] }] });
    const deadline = Date.now() + 20_000;
    for (;;) {
      const list = await a.beta.sessions.events.list(session.id);
      if (list.data.some((e) => e.type === "agent.message")) break;
      assert.ok(Date.now() < deadline, "tenant A's turn never finished");
      await delay(100);
    }

    const notFound = (err: unknown) => err instanceof Anthropic.NotFoundError;
    await assert.rejects(b.beta.agents.retrieve(agent.id), notFound);
    await assert.rejects(b.beta.agents.update(agent.id, { system: "hijacked" }), notFound);
    await assert.rejects(b.beta.agents.archive(agent.id), notFound);
    await assert.rejects(b.beta.agents.versions.list(agent.id), notFound);
    await assert.rejects(b.beta.environments.retrieve(env.id), notFound);
    await assert.rejects(b.beta.environments.delete(env.id), notFound);
    await assert.rejects(b.beta.sessions.retrieve(session.id), notFound);
    await assert.rejects(b.beta.sessions.update(session.id, { title: "mine now" }), notFound);
    await assert.rejects(b.beta.sessions.archive(session.id), notFound);
    await assert.rejects(b.beta.sessions.delete(session.id), notFound);
    await assert.rejects(b.beta.sessions.events.list(session.id), notFound);
    await assert.rejects(b.beta.sessions.events.stream(session.id), notFound);
    await assert.rejects(
      b.beta.sessions.events.send(session.id, { events: [{ type: "user.interrupt" }] }),
      notFound,
    );
    await assert.rejects(b.beta.sessions.create({ agent: agent.id, environment_id: env.id }), notFound);
    assert.deepEqual((await b.beta.agents.list()).data, []);
    assert.deepEqual((await b.beta.environments.list()).data, []);
    assert.deepEqual((await b.beta.sessions.list()).data, []);
    // The camelRun agent behind the session belongs to tenant A only.
    const native = await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantB.key}` } });
    assert.ok(native.status === 404 || native.status === 403, `tenant B read tenant A's agent: ${native.status}`);

    // Tenant A's objects are untouched.
    assert.equal((await a.beta.agents.retrieve(agent.id)).system, "tenant A only");
    assert.equal((await a.beta.sessions.retrieve(session.id)).title, "A's session");
  });

  it("guards MCP URLs against SSRF and never returns their credentials", async () => {
    const a = tenantA.client;
    for (const url of [
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/mcp",
      "https://localhost/mcp",
      "https://user:pass@mcp.example.com/mcp",
      "http://mcp.example.com/mcp",
      "https://metadata.google.internal/mcp",
    ]) {
      await assert.rejects(
        a.beta.agents.create({ name: "ssrf", model: "mock/echo", mcp_servers: [{ type: "url", name: "x", url }] }),
        (err: unknown) => err instanceof Anthropic.BadRequestError,
        url,
      );
    }
    const secretUrl = `https://mcp.example.com/sse?api_key=${MCP_SECRET}&region=us`;
    const created = await a.beta.agents.create({
      name: "mcp",
      model: "mock/echo",
      mcp_servers: [{ type: "url", name: "docs", url: secretUrl, authorization_token: "tok-should-be-dropped" } as never],
      tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }],
    });
    const reads: unknown[] = [
      created,
      await a.beta.agents.retrieve(created.id),
      (await a.beta.agents.list()).data,
      (await a.beta.agents.versions.list(created.id)).data,
    ];
    // A client that sends back what it read keeps the real URL and does not make a new version.
    const resent = await a.beta.agents.update(created.id, { mcp_servers: created.mcp_servers as never });
    assert.equal(resent.version, 1);
    const env = await a.beta.environments.create({ name: "mcp-env", config: { type: "cloud" } });
    const session = await a.beta.sessions.create({ agent: created.id, environment_id: env.id });
    reads.push(resent, session, await a.beta.sessions.retrieve(session.id), (await a.beta.sessions.list()).data);
    for (const r of reads) {
      const text = JSON.stringify(r);
      assert.ok(!text.includes(MCP_SECRET), `a read returned the MCP credential: ${text.slice(0, 300)}`);
      assert.ok(!text.includes("tok-should-be-dropped"), "unknown MCP fields are never stored");
    }
    assert.match((created.mcp_servers[0] as { url: string }).url, /api_key=\*\*\*&region=us/);
    // The native agent read masks the same credential (the runtime keeps the real URL: the resend above kept version 1).
    const native = (await (await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantA.key}` } })).json()) as {
      mcpServers: Array<{ url: string; headers?: unknown }>;
    };
    assert.ok(!JSON.stringify(native).includes(MCP_SECRET), "the native agent read returned the MCP credential");
    assert.match(native.mcpServers[0]!.url, /api_key=\*\*\*&region=us/);
  });

  it("bounds request bodies and accepts limited networking without a not-enforced warning", async () => {
    await assert.rejects(
      tenantA.client.beta.agents.create({ name: "big", model: "mock/echo", system: "x".repeat(3 * 1024 * 1024) }),
      (err: unknown) => err instanceof Anthropic.APIError && err.status === 413,
    );
    const bigImport = await raw(tenantA.key, "POST", "/v1/_camelrun/import", { anthropic_api_key: ANTHROPIC_KEY, pad: "x".repeat(100_000) });
    assert.equal(bigImport.status, 413);
    assert.equal(fakeRequests.length, 0, "an oversized import never called Anthropic");

    const limited = await raw(tenantA.key, "POST", "/v1/environments", {
      name: "limited",
      config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.example.com"] } },
    });
    assert.equal(limited.status, 200);
    assert.equal(limited.headers.get("x-camelrun-warning"), null, "limited networking is enforced, not just recorded");
    const open = await raw(tenantA.key, "POST", "/v1/environments", { name: "open" });
    assert.equal(open.headers.get("x-camelrun-warning"), null);
  });

  it("rejects unsupported features with Anthropic-style errors", async () => {
    for (const [method, path] of [
      ["GET", "/v1/skills/skill_01x/versions/v/content"],
      ["GET", "/v1/deployment_runs"],
      ["GET", "/v1/deployments"],
      ["POST", "/v1/deployments"],
    ] as const) {
      const res = await raw(tenantA.key, method, path, method === "POST" ? {} : undefined);
      assert.equal(res.status, 400, path);
      const body = (await res.json()) as { type: string; error: { type: string; message: string } };
      assert.equal(body.type, "error");
      assert.equal(body.error.type, "invalid_request_error");
      assert.match(body.error.message, /Not supported/);
      assert.equal(res.headers.get("request-id"), (body as unknown as { request_id: string }).request_id, "the error's header and body agree");
    }
    await assert.rejects(
      tenantA.client.beta.agents.create({ name: "m", model: "mock/echo", multiagent: { type: "multiagent_20261001", workflows: { type: "enabled" } } as never }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /Not supported.*multiagent\.workflows/.test(err.message),
    );
  });

  it("imports with the customer's key without storing, logging or echoing it, and only calls the Anthropic origin", async () => {
    const before = captured.length;
    const res = await raw(tenantA.key, "POST", "/v1/_camelrun/import", { anthropic_api_key: ANTHROPIC_KEY });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.ok(!text.includes(ANTHROPIC_KEY), "the report never carries the key");
    const report = JSON.parse(text) as {
      agents: { imported: string[] };
      sessions: { imported: Array<{ id: string }>; failed: Array<{ id: string; error: string }> };
      warnings: string[];
    };
    assert.deepEqual(report.agents.imported, [SRC_AGENT.id]);
    assert.deepEqual(report.sessions.imported.map((s) => s.id), ["sesn_011GOOD"]);
    assert.deepEqual(report.sessions.failed.map((s) => s.id), ["sesn_011REDIRECT"]);
    assert.match(report.sessions.failed[0]!.error, /redirect/);
    assert.ok(report.warnings.some((w) => w.includes("vaults could not be listed") && w.includes("sk-ant-***")), JSON.stringify(report.warnings));
    assert.ok(report.warnings.some((w) => w.includes("MCP server dropped")), "the metadata-IP MCP server was dropped");
    assert.deepEqual(trapRequests, [], "the redirect target never received a request");
    assert.ok(fakeRequests.length > 0 && fakeRequests.every((r) => r.apiKey === ANTHROPIC_KEY));
    assert.ok(fakeRequests.every((r) => !r.otherHeaders.includes(ANTHROPIC_KEY)), "the key travels only in x-api-key");

    // Imported objects read back redacted.
    const agent = await tenantA.client.beta.agents.retrieve(SRC_AGENT.id);
    assert.ok(!JSON.stringify(agent).includes(MCP_SECRET));
    assert.equal(agent.mcp_servers.length, 1);

    // A rejected key is not echoed either, though Anthropic echoed it.
    const wrong = await raw(tenantA.key, "POST", "/v1/_camelrun/import", { anthropic_api_key: WRONG_KEY });
    const wrongText = await wrong.text();
    assert.equal(wrong.status, 400);
    assert.ok(!wrongText.includes(WRONG_KEY), wrongText);
    const badBase = await raw(tenantA.key, "POST", "/v1/_camelrun/import", { anthropic_api_key: ANTHROPIC_KEY, base_url: "https://evil.example" });
    assert.equal(badBase.status, 400);
    const notAKey = await raw(tenantA.key, "POST", "/v1/_camelrun/import", { anthropic_api_key: "hello world" });
    assert.equal(notAKey.status, 400);
    assert.ok(!(await notAKey.text()).includes("hello world"));

    // Tenant B importing the same ids gets its own copies; tenant A's are not skipped or shared.
    const resB = await raw(tenantB.key, "POST", "/v1/_camelrun/import", { anthropic_api_key: ANTHROPIC_KEY, session_ids: ["sesn_011GOOD"] });
    const reportB = (await resB.json()) as { agents: { imported: string[] }; sessions: { imported: Array<{ id: string }> }; warnings: string[] };
    assert.deepEqual(reportB.agents.imported, [SRC_AGENT.id]);
    assert.deepEqual(reportB.sessions.imported.map((s) => s.id), ["sesn_011GOOD"]);
    // The session's environment is gone at Anthropic: a warning, not a failure, and the key is still not echoed.
    assert.ok(reportB.warnings.some((w) => w.includes("env_011MISSING")), JSON.stringify(reportB.warnings));
    // Its environment is unknown: the imported session needs action (it takes no new messages until the environment is
    // imported; anthropic-import-environment.test.ts) rather than running with unrestricted, or no, egress.
    const goodItem = (reportB as unknown as { items: Array<{ kind: string; id: string; status: string; reason: string }> }).items.find((i) => i.kind === "session" && i.id === "sesn_011GOOD");
    assert.equal(goodItem?.status, "needs_action", JSON.stringify(goodItem));
    assert.match(goodItem?.reason ?? "", /env_011MISSING is not in camelRun/);

    // Nothing the worker printed, and nothing it wrote to SQLite, holds either key.
    await delay(500);
    const logs = captured.slice(before).join("");
    assert.match(logs, /_camelrun\/import/, "the worker's log lines were captured (the check below is not vacuous)");
    assert.ok(!logs.includes(ANTHROPIC_KEY) && !logs.includes(WRONG_KEY), "a key reached the logs");
    const files = filesUnder(stateDir);
    assert.ok(files.some((f) => f.endsWith(".sqlite")), `no SQLite files under the persist dir: ${files.join(", ")}`);
    for (const file of files) {
      const bytes = readFileSync(file);
      assert.equal(bytes.indexOf(ANTHROPIC_KEY), -1, `the key is in ${file}`);
      assert.equal(bytes.indexOf(WRONG_KEY), -1, `the wrong key is in ${file}`);
      assert.equal(bytes.indexOf(Buffer.from(ANTHROPIC_KEY, "utf16le")), -1, `the key (UTF-16) is in ${file}`);
    }
    // The SQLite files do hold what was imported (the scan reads real data).
    assert.ok(files.some((f) => readFileSync(f).indexOf("agent_011HYGIENE") >= 0), "the imported agent was not found on disk");
  });
});
