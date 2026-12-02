import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { unstable_startWorker } from "wrangler";
import { applyVaultHeaders, mcpUrlKey } from "../worker/src/compat/vaults.ts";
import type { McpServerSpec } from "../worker/src/types.ts";
import { CamelRun } from "../sdk/src/index.ts";

/**
 * Managed Agents vaults (`/anthropic/v1/vaults`) with the official `@anthropic-ai/sdk` 1.14.0: the exact read shapes
 * (no secret on any read), `static_bearer` credentials injected as the bound MCP server's `Authorization` header (seen
 * by a real MCP server), rotation and archive reaching the next turn, the vendor's refusals and limits, network policy,
 * tenant isolation, and no token in logs.
 */

const ADMIN_SECRET = "test-admin-secret-anthropic-vaults";
const VAULT_SECRET = "test-vault-secret-32-bytes-minimum!!";
const TOKEN_1 = "crm-token-ONE-7c1e2a9f";
const TOKEN_2 = "crm-token-TWO-55b0d3e1";
const TOKEN_OTHER_VAULT = "crm-token-FIRSTVAULT-0a9b";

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

async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("Managed Agents vaults (/anthropic/v1/vaults) with the official Anthropic SDK", () => {
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let mcp: Server;
  let mcpBase: string;
  /** Every request the MCP server saw: its path, JSON-RPC method and Authorization header. */
  const mcpRequests: Array<{ path: string; method: string; authorization: string | null; team: string | null }> = [];
  let client: Anthropic;
  let tenantKey: string;
  let otherClient: Anthropic;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  before(async () => {
    mcp = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        let rpc: { id?: number | string; method?: string } = {};
        try {
          rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        mcpRequests.push({ path: new URL(req.url ?? "/", "http://x").pathname, method: String(rpc.method ?? req.method), authorization: req.headers.authorization ?? null, team: (req.headers["x-team"] as string | undefined) ?? null });
        if (rpc.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        const result = rpc.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } }] }
            : {};
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
    mcpBase = `http://127.0.0.1:${(mcp.address() as { port: number }).port}`;

    for (const [stream, real] of [[process.stdout, realStdout], [process.stderr, realStderr]] as const) {
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
    }

    tempDir = mkdtempSync(join(tmpdir(), "camelrun-anthropic-vaults-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        name: "camelrun-anthropic-vaults-test",
        main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
        compatibility_date: "2026-11-05",
        compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
        vars: { ADMIN_SECRET, VAULT_SECRET, CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default" },
        durable_objects: {
          bindings: [
            { name: "TENANT_DO", class_name: "TenantDO" },
            { name: "AGENT_DO", class_name: "AgentDO" },
            { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
          ],
        },
        migrations: [
          { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
          { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] },
        ],
      }),
    );
    const workerPort = await getFreePort();
    worker = await unstable_startWorker({
      config: configPath,
      dev: { persist: false, server: { hostname: "127.0.0.1", port: workerPort }, logLevel: "none" },
    });
    workerUrl = `http://127.0.0.1:${workerPort}`;
    await waitFor("the worker", async () => ((await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok ? true : undefined), 15_000);
    const a = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "vaults-a", initialCreditsUsd: 5 });
    const b = await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "vaults-b", initialCreditsUsd: 5 });
    tenantKey = a.apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: a.apiKey, maxRetries: 0 });
    otherClient = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey: b.apiKey, maxRetries: 0 });
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    await new Promise<void>((resolve) => mcp?.close(() => resolve()));
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  const noSecret = (what: string, value: unknown) => {
    const text = JSON.stringify(value);
    for (const t of [TOKEN_1, TOKEN_2, TOKEN_OTHER_VAULT]) assert.ok(!text.includes(t), `${what} returned a vault token: ${text.slice(0, 400)}`);
  };

  /** Sends one message and returns the Authorization headers the MCP server saw for `path` during that turn. */
  async function turn(sessionId: string, path = "/crm"): Promise<Array<string | null>> {
    const from = mcpRequests.length;
    await client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
    await waitFor("the MCP server's initialize", () => (mcpRequests.slice(from).some((r) => r.path === path && r.method === "initialize") ? true : undefined));
    await waitFor("the session to be idle", async () => ((await client.beta.sessions.retrieve(sessionId)).status === "idle" ? true : undefined));
    return mcpRequests.slice(from).filter((r) => r.path === path).map((r) => r.authorization);
  }

  let vaultId = "";
  let credentialId = "";
  let agentId = "";
  let envId = "";

  it("normalizes MCP URLs as Anthropic matches them, and applies headers only to bound servers", () => {
    assert.equal(mcpUrlKey("HTTPS://MCP.Example.com:443/mcp/"), "https://mcp.example.com/mcp");
    assert.equal(mcpUrlKey("https://mcp.example.com/mcp"), "https://mcp.example.com/mcp");
    assert.notEqual(mcpUrlKey("https://mcp.example.com:8443/mcp"), "https://mcp.example.com/mcp");
    assert.notEqual(mcpUrlKey("https://mcp.example.com/other"), "https://mcp.example.com/mcp");
    const servers: McpServerSpec[] = [
      { name: "a", url: "https://a.example.com/mcp", headers: { authorization: "Bearer old", "X-Team": "t" } },
      { name: "b", url: "https://b.example.com/mcp", headers: { Authorization: "Bearer by-v2" } },
      { name: "c", url: "https://c.example.com/mcp", headers: { Authorization: "Bearer vault-was-here" } },
    ];
    assert.deepEqual(applyVaultHeaders(servers, new Map([["a", "Bearer new"]]), ["c"]), [
      { name: "a", url: "https://a.example.com/mcp", headers: { "X-Team": "t", Authorization: "Bearer new" } },
      servers[1],
      { name: "c", url: "https://c.example.com/mcp" },
    ]);
  });

  it("creates, reads, updates and lists vaults in the SDK's exact shapes", async () => {
    const vault = await client.beta.vaults.create({ display_name: "Alice", metadata: { external_user_id: "usr_1" } });
    assert.match(vault.id, /^vlt_01[0-9A-Za-z]{22}$/);
    assert.deepEqual(Object.keys(vault).sort(), ["archived_at", "created_at", "display_name", "id", "metadata", "type", "updated_at"]);
    assert.equal(vault.type, "vault");
    assert.equal(vault.display_name, "Alice");
    assert.deepEqual(vault.metadata, { external_user_id: "usr_1" });
    assert.equal(vault.archived_at, null);
    assert.ok(!Number.isNaN(Date.parse(vault.created_at)));
    vaultId = vault.id;
    assert.deepEqual(await client.beta.vaults.retrieve(vaultId), vault);
    const renamed = await client.beta.vaults.update(vaultId, { display_name: "Alice B", metadata: { external_user_id: null, team: "core" } });
    assert.equal(renamed.display_name, "Alice B");
    assert.deepEqual(renamed.metadata, { team: "core" });
    const listed: string[] = [];
    for await (const v of client.beta.vaults.list()) listed.push(v.id);
    assert.ok(listed.includes(vaultId));
    await assert.rejects(client.beta.vaults.create({} as never), (err: unknown) => err instanceof Anthropic.BadRequestError && /display_name/.test(err.message));
  });

  it("stores a static_bearer credential whose token no read returns", async () => {
    const cred = await client.beta.vaults.credentials.create(vaultId, {
      display_name: "CRM",
      auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_1 },
    });
    assert.match(cred.id, /^vcrd_01[0-9A-Za-z]{22}$/);
    assert.deepEqual(Object.keys(cred).sort(), ["archived_at", "auth", "created_at", "display_name", "id", "metadata", "type", "updated_at", "vault_id"]);
    assert.deepEqual(cred.auth, { mcp_server_url: `${mcpBase}/crm`, type: "static_bearer" });
    assert.equal(cred.type, "vault_credential");
    assert.equal(cred.vault_id, vaultId);
    assert.equal(cred.display_name, "CRM");
    credentialId = cred.id;
    noSecret("create", cred);
    noSecret("retrieve", await client.beta.vaults.credentials.retrieve(credentialId, { vault_id: vaultId }));
    const page = await client.beta.vaults.credentials.list(vaultId);
    assert.deepEqual(page.data.map((c) => c.id), [credentialId]);
    noSecret("list", page.data);
    const raw = await fetch(`${workerUrl}/anthropic/v1/vaults/${vaultId}/credentials/${credentialId}`, { headers: { "x-api-key": tenantKey } });
    noSecret("raw read", await raw.text());
  });

  it("refuses OAuth and environment-variable credentials, duplicates and URL changes with explicit errors", async () => {
    await assert.rejects(
      client.beta.vaults.credentials.create(vaultId, {
        auth: { type: "mcp_oauth", mcp_server_url: "https://mcp.example.com/mcp", access_token: "oauth-SECRET" },
      }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /mcp_oauth/.test(err.message) && /OAuth refresh flow/.test(err.message) && !err.message.includes("oauth-SECRET"),
    );
    await assert.rejects(
      client.beta.vaults.credentials.create(vaultId, {
        auth: { type: "environment_variable", secret_name: "API_KEY", secret_value: "env-SECRET", networking: { type: "unrestricted" } },
      }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /environment_variable/.test(err.message) && /egress/.test(err.message),
    );
    // Normalized as Anthropic matches: host casing and a trailing slash name the same server.
    const sameServer = `${mcpBase.replace("http://127.0.0.1", "HTTP://127.0.0.1")}/crm/`;
    await assert.rejects(
      client.beta.vaults.credentials.create(vaultId, { auth: { type: "static_bearer", mcp_server_url: sameServer, token: "dup" } }),
      (err: unknown) => err instanceof Anthropic.ConflictError,
    );
    await assert.rejects(
      client.beta.vaults.credentials.create(vaultId, { auth: { type: "static_bearer", mcp_server_url: "https://10.0.0.1/mcp", token: "x" } }),
      (err: unknown) => err instanceof Anthropic.BadRequestError,
    );
    await assert.rejects(
      client.beta.vaults.credentials.update(credentialId, { vault_id: vaultId, auth: { type: "mcp_oauth", access_token: "x" } }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /OAuth refresh flow/.test(err.message),
    );
    await assert.rejects(
      client.beta.vaults.credentials.update(credentialId, { vault_id: vaultId, auth: { type: "static_bearer", mcp_server_url: "https://x.example.com/mcp" } as never }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /cannot be changed/.test(err.message),
    );
    await assert.rejects(
      client.beta.vaults.credentials.mcpOAuthValidate(credentialId, { vault_id: vaultId }),
      (err: unknown) => err instanceof Anthropic.BadRequestError,
    );
  });

  it("sends the credential to the MCP server it is bound to, and to no other", async () => {
    const agent = await client.beta.agents.create({
      name: "vaulted",
      model: "mock/echo",
      mcp_servers: [
        { type: "url", name: "crm", url: `${mcpBase}/crm` },
        { type: "url", name: "docs", url: `${mcpBase}/docs` },
      ],
      tools: [{ type: "mcp_toolset", mcp_server_name: "crm" }, { type: "mcp_toolset", mcp_server_name: "docs" }],
    });
    agentId = agent.id;
    envId = (await client.beta.environments.create({ name: "open", config: { type: "cloud" } })).id;
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId, vault_ids: [vaultId] });
    assert.deepEqual(session.vault_ids, [vaultId]);
    noSecret("session create", session);
    const from = mcpRequests.length;
    assert.deepEqual([...new Set(await turn(session.id))], [`Bearer ${TOKEN_1}`]);
    const docs = mcpRequests.slice(from).filter((r) => r.path === "/docs");
    assert.ok(docs.length > 0, "the unbound server was contacted too");
    assert.ok(docs.every((r) => r.authorization === null), "the credential went only to its own server");
    // Every read: the facade's session and events, and the native agent behind it (headers redacted).
    noSecret("session retrieve", await client.beta.sessions.retrieve(session.id));
    noSecret("events", (await client.beta.sessions.events.list(session.id)).data);
    const native = await fetch(`${workerUrl}/v2/agents/cma_${session.id}`, { headers: { authorization: `Bearer ${tenantKey}` } });
    const nativeBody = (await native.json()) as { mcpServers: Array<{ name: string; headers?: Record<string, string> }> };
    noSecret("native agent", nativeBody);
    assert.deepEqual(nativeBody.mcpServers.find((m) => m.name === "crm")?.headers, { Authorization: "***" });
    assert.equal(nativeBody.mcpServers.find((m) => m.name === "docs")?.headers, undefined);
    // vault_ids is create-only, as at Anthropic.
    await assert.rejects(
      client.beta.sessions.update(session.id, { vault_ids: [vaultId] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /vault_ids/.test(err.message),
    );

    // A rotated token reaches the session at its next turn; an archived credential is gone from it.
    const rotated = await client.beta.vaults.credentials.update(credentialId, { vault_id: vaultId, auth: { type: "static_bearer", token: TOKEN_2 }, display_name: "CRM 2" });
    assert.equal(rotated.display_name, "CRM 2");
    noSecret("update", rotated);
    assert.deepEqual([...new Set(await turn(session.id))], [`Bearer ${TOKEN_2}`]);
    const archived = await client.beta.vaults.credentials.archive(credentialId, { vault_id: vaultId });
    assert.ok(archived.archived_at);
    assert.deepEqual(archived.auth, { mcp_server_url: `${mcpBase}/crm`, type: "static_bearer" });
    assert.deepEqual([...new Set(await turn(session.id))], [null]);
    // Archived credentials leave the default list; the URL is free for a replacement.
    assert.deepEqual((await client.beta.vaults.credentials.list(vaultId)).data, []);
    assert.equal((await client.beta.vaults.credentials.list(vaultId, { include_archived: true })).data.length, 1);
    const replacement = await client.beta.vaults.credentials.create(vaultId, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_1 } });
    assert.deepEqual([...new Set(await turn(session.id))], [`Bearer ${TOKEN_1}`]);
    await client.beta.vaults.credentials.delete(replacement.id, { vault_id: vaultId });
    assert.deepEqual([...new Set(await turn(session.id))], [null]);
  });

  it("the first vault in vault_ids with a match wins", async () => {
    const first = await client.beta.vaults.create({ display_name: "first" });
    await client.beta.vaults.credentials.create(first.id, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_OTHER_VAULT } });
    await client.beta.vaults.credentials.create(vaultId, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_1 } });
    const session = await client.beta.sessions.create({ agent: agentId, environment_id: envId, vault_ids: [first.id, vaultId] });
    assert.deepEqual([...new Set(await turn(session.id))], [`Bearer ${TOKEN_OTHER_VAULT}`]);
    // A session update that replaces mcp_servers binds the new list.
    await client.beta.sessions.update(session.id, { agent: { mcp_servers: [{ type: "url", name: "crm2", url: `${mcpBase}/crm` }], tools: [{ type: "mcp_toolset", mcp_server_name: "crm2" }] } });
    assert.deepEqual([...new Set(await turn(session.id))], [`Bearer ${TOKEN_OTHER_VAULT}`]);
  });

  it("a multiagent session's roster definitions get the vault credentials too, re-resolved at the next event", async () => {
    const researcher = await client.beta.agents.create({
      name: "Researcher",
      model: "mock/echo",
      mcp_servers: [{ type: "url", name: "crm", url: `${mcpBase}/crm` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "crm", default_config: { permission_policy: { type: "always_allow" } } }],
    });
    const lead = await client.beta.agents.create({
      name: "Lead",
      model: "mock/default",
      multiagent: { type: "multiagent_20261001", subagents: { type: "enabled", predefined_agents: [researcher.id], inline_agents: { type: "disabled" } }, workflows: { type: "disabled" } },
    } as never);
    const session = await client.beta.sessions.create({ agent: lead.id, environment_id: envId, vault_ids: [vaultId] });
    const slug = `${(session as unknown as { camelrun_agent_key: string }).camelrun_agent_key}_a0`;
    const definition = async () => {
      const res = await fetch(`${workerUrl}/v2/definitions/${encodeURIComponent(slug)}`, { headers: { authorization: `Bearer ${tenantKey}` } });
      assert.equal(res.status, 200);
      const text = await res.text();
      noSecret("roster definition", text);
      return (JSON.parse(text) as { config: { mcpServers: Array<{ name: string; headers?: Record<string, string> }> } }).config.mcpServers;
    };
    assert.deepEqual((await definition()).find((m) => m.name === "crm")?.headers, { Authorization: "***" });
    // Deleting the credential reaches the definition (threads started from now on) at the session's next event.
    const creds = (await client.beta.vaults.credentials.list(vaultId)).data;
    for (const c of creds) await client.beta.vaults.credentials.delete(c.id, { vault_id: vaultId });
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
    await waitFor("the session to be idle", async () => ((await client.beta.sessions.retrieve(session.id)).status === "idle" ? true : undefined));
    assert.equal((await definition()).find((m) => m.name === "crm")?.headers, undefined);
    // Put a credential back for the tests that follow.
    await client.beta.vaults.credentials.create(vaultId, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_1 } });
  });

  it("a tools edit keeps the session's MCP headers and vault binding, and a refused update changes nothing (#1447)", async () => {
    const TEAM = "team-header-7f3a";
    const vault = await client.beta.vaults.create({ display_name: "keep" });
    await client.beta.vaults.credentials.create(vault.id, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/keep`, token: TOKEN_1 } });
    const agent = await client.beta.agents.create({
      name: "keeper",
      model: "mock/echo",
      mcp_servers: [{ type: "url", name: "keep", url: `${mcpBase}/keep` }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "keep" }],
    });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: envId, vault_ids: [vault.id] });
    const native = `${workerUrl}/v2/agents/cma_${session.id}`;
    const auth = { authorization: `Bearer ${tenantKey}` };
    type Native = { tools: Array<{ name: string }>; mcpServers: Array<McpServerSpec> };
    const nativeState = async () => (await (await fetch(native, { headers: auth })).json()) as Native;
    // A header added to the session's MCP server through /v2, next to the vault's Authorization (stored sealed).
    const servers = (await nativeState()).mcpServers.map((m) =>
      m.name === "keep" ? { ...m, headers: { Authorization: `Bearer ${TOKEN_1}`, "X-Team": TEAM } } : m);
    const put = await fetch(native, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ mcpServers: servers }) });
    assert.equal(put.status, 200, await put.text());
    // The headers of the MCP requests of one turn. A run reuses the tools it discovered while the server's config is
    // unchanged, so each check below follows a change that makes the run connect again.
    const seen = async () => {
      const from = mcpRequests.length;
      await turn(session.id, "/keep");
      // Labels, not values, so a failed assertion prints no token.
      const label = (r: { authorization: string | null; team: string | null }) =>
        `${r.authorization === `Bearer ${TOKEN_1}` ? "vault" : r.authorization === null ? "none" : r.authorization.slice(0, 3)}|${r.team === TEAM ? "team" : r.team}`;
      return [...new Set(mcpRequests.slice(from).filter((r) => r.path === "/keep").map(label))];
    };
    assert.deepEqual(await seen(), ["vault|team"]);

    // A tools edit that keeps the server (same name and URL) keeps its headers: the stored values, never the masked read.
    const lookup = { type: "custom", name: "lookup", description: "Look up a record.", input_schema: { type: "object", properties: {} } };
    await client.beta.sessions.update(session.id, { agent: { tools: [{ type: "mcp_toolset", mcp_server_name: "keep" }, lookup] } } as never);
    assert.deepEqual(await seen(), ["vault|team"]);
    const kept = await nativeState();
    assert.deepEqual(kept.tools.map((t) => t.name), ["lookup"]);
    assert.deepEqual(kept.mcpServers.find((m) => m.name === "keep")?.headers, { Authorization: "***", "X-Team": "***" });

    // An update with an invalid title is refused before anything is written: the native agent and the session keep
    // their tools, and authentication still works.
    const refused = await fetch(`${workerUrl}/anthropic/v1/sessions/${session.id}`, {
      method: "POST",
      headers: { "x-api-key": tenantKey, "content-type": "application/json" },
      body: JSON.stringify({ title: 42, agent: { tools: [{ type: "mcp_toolset", mcp_server_name: "keep" }] } }),
    });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: { message: string } }).error.message, /title/);
    assert.deepEqual((await nativeState()).tools.map((t) => t.name), ["lookup"]);
    assert.deepEqual((await client.beta.sessions.retrieve(session.id)).agent.tools.map((t) => (t as { name?: string }).name ?? t.type), ["mcp_toolset", "lookup"]);
    // The next valid edit still finds the stored headers (a refused update wrote no "***" in their place).
    await client.beta.sessions.update(session.id, { agent: { tools: [{ type: "mcp_toolset", mcp_server_name: "keep" }] } } as never);
    assert.deepEqual((await nativeState()).tools.map((t) => t.name), []);
    assert.deepEqual(await seen(), ["vault|team"]);
  });

  it("refuses unknown, archived and other tenants' vaults, and keeps limited networking", async () => {
    await assert.rejects(
      client.beta.sessions.create({ agent: agentId, environment_id: envId, vault_ids: ["vlt_01doesnotexist"] }),
      (err: unknown) => err instanceof Anthropic.NotFoundError,
    );
    const old = await client.beta.vaults.create({ display_name: "old" });
    const oldCred = await client.beta.vaults.credentials.create(old.id, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: "old-token" } });
    const archived = await client.beta.vaults.archive(old.id);
    assert.ok(archived.archived_at);
    assert.ok((await client.beta.vaults.credentials.retrieve(oldCred.id, { vault_id: old.id })).archived_at, "archiving a vault archives its credentials");
    await assert.rejects(
      client.beta.sessions.create({ agent: agentId, environment_id: envId, vault_ids: [old.id] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /archived/.test(err.message),
    );
    // Tenant isolation: another tenant can neither read the vault nor attach it.
    await assert.rejects(otherClient.beta.vaults.retrieve(vaultId), (err: unknown) => err instanceof Anthropic.NotFoundError);
    await assert.rejects(otherClient.beta.vaults.credentials.list(vaultId), (err: unknown) => err instanceof Anthropic.NotFoundError);
    const otherAgent = await otherClient.beta.agents.create({ name: "b", model: "mock/echo", mcp_servers: [{ type: "url", name: "crm", url: `${mcpBase}/crm` }], tools: [{ type: "mcp_toolset", mcp_server_name: "crm" }] });
    const otherEnv = await otherClient.beta.environments.create({ name: "b", config: { type: "cloud" } });
    await assert.rejects(
      otherClient.beta.sessions.create({ agent: otherAgent.id, environment_id: otherEnv.id, vault_ids: [vaultId] }),
      (err: unknown) => err instanceof Anthropic.NotFoundError,
    );
    // A vault never widens networking: the MCP host must still be allowed by a limited environment.
    const limited = await client.beta.environments.create({ name: "limited", config: { type: "cloud", networking: { type: "limited", allowed_hosts: ["api.example.com"] } } });
    await assert.rejects(
      client.beta.sessions.create({ agent: agentId, environment_id: limited.id, vault_ids: [vaultId] }),
      (err: unknown) => err instanceof Anthropic.BadRequestError && /allowed_hosts/.test(err.message),
    );
    // Delete removes the vault and its credentials.
    const deleted = await client.beta.vaults.delete(old.id);
    assert.deepEqual(deleted, { id: old.id, type: "vault_deleted" });
    await assert.rejects(client.beta.vaults.retrieve(old.id), (err: unknown) => err instanceof Anthropic.NotFoundError);
  });

  it("never logs a vault token", () => {
    const all = logs.join("");
    for (const t of [TOKEN_1, TOKEN_2, TOKEN_OTHER_VAULT]) assert.ok(!all.includes(t), `a log line held a vault token`);
  });
});
