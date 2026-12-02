/**
 * OpenAI Agents API vaults (`/openai/v1/vaults`) and session `vault_ids`, driven by the official `openai` SDK 7.66.0
 * against the worker in Miniflare: exact read shapes with no secret, `static_bearer` credentials sent as the bound MCP
 * tool's `Authorization` header (seen by a real MCP server), OpenAI's binding rule (`credential_id`, or the only
 * matching credential), rotation reaching the next turn, `vault_ids` replaced on update, refusals, tenant isolation,
 * and no token in logs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import OpenAI from "openai";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOKEN_1 = "oai-vault-token-ONE-91c2";
const TOKEN_2 = "oai-vault-token-TWO-4f7a";
const TOKEN_B = "oai-vault-token-BBB-1d0e";
const TOKEN_ENV = "oai-vault-token-ENV-77b3";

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

async function waitFor<T>(read: () => Promise<T> | T, done: (v: T) => boolean, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > until) throw new Error(`timed out; last value: ${JSON.stringify(v).slice(0, 1000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

test("OpenAI Agents API vaults with the official SDK", { timeout: 600_000 }, async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-openai-vaults-"));
  const workerOut = join(tmpDir, "worker");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: ROOT,
    env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(ROOT, ".wrangler/logs") },
    stdio: "pipe",
  });

  // A streamable-HTTP MCP server that records each request's path, method and Authorization header.
  const mcpRequests: Array<{ path: string; method: string; authorization: string | null }> = [];
  const mcp = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let rpc: { id?: number | string; method?: string } = {};
    try {
      rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {}
    mcpRequests.push({ path: new URL(req.url ?? "/", "http://x").pathname, method: String(rpc.method ?? req.method), authorization: req.headers.authorization ?? null });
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
  await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => mcp.close(() => resolve())));
  const mcpBase = `http://127.0.0.1:${(mcp.address() as AddressInfo).port}`;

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

  const adminSecret = "openai-vaults-admin";
  const port = await freePort();
  const mf = new Miniflare({
    host: "127.0.0.1",
    port,
    resourcePersistencePath: join(tmpDir, "do"),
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
            VAULT_SECRET: { type: "text", value: "openai-vaults-vault-secret-32-bytes!!" },
            DEFAULT_MODEL: { type: "text", value: "mock/default" },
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
  const keyA = await tenant("vaults-a");
  const keyB = await tenant("vaults-b");
  const agents = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: keyA, maxRetries: 0 }).beta.agents;
  const otherAgents = new OpenAI({ baseURL: `${base}/openai/v1`, apiKey: keyB, maxRetries: 0 }).beta.agents;

  const noSecret = (what: string, value: unknown) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    for (const tok of [TOKEN_1, TOKEN_2, TOKEN_B, TOKEN_ENV]) assert.ok(!text.includes(tok), `${what} returned a vault token: ${text.slice(0, 400)}`);
  };
  const mcpTool = (label: string, path: string, credentialId?: string) => ({
    type: "mcp" as const,
    server_label: label,
    transport: { type: "http" as const, server_url: `${mcpBase}${path}` },
    ...(credentialId ? { credential_id: credentialId } : {}),
  });
  const say = (text: string) => ({ type: "agent.session.input.message" as const, input: [{ role: "user" as const, content: [{ type: "input_text" as const, text }] }] });
  /** The Authorization headers `path` saw from `from` on, once it saw an initialize and the session is idle. */
  const seen = async (sessionId: string, from: number, path = "/crm") => {
    await waitFor(() => mcpRequests.slice(from), (rs) => rs.some((r) => r.path === path && r.method === "initialize"));
    await waitFor(() => agents.sessions.retrieve(sessionId), (s) => s.status === "idle");
    return [...new Set(mcpRequests.slice(from).filter((r) => r.path === path).map((r) => r.authorization))];
  };

  let vaultId = "";
  let credentialId = "";

  await t.test("vaults and credentials in the SDK's exact shapes, with no secret on any read", async () => {
    const vault = await agents.vaults.create({ name: "Alice", metadata: { team: "core" } });
    assert.match(vault.id, /^vault_[0-9a-f]{24}$/);
    assert.deepEqual(Object.keys(vault).sort(), ["created_at", "id", "metadata", "name", "object"]);
    assert.equal(vault.object, "vault");
    assert.equal(vault.name, "Alice");
    assert.equal(typeof vault.created_at, "number");
    vaultId = vault.id;
    assert.deepEqual(await agents.vaults.retrieve(vaultId), vault);
    assert.equal((await agents.vaults.update(vaultId, { name: "Alice B" })).name, "Alice B");
    const ids: string[] = [];
    for await (const v of agents.vaults.list({ metadata: { team: "core" } } as never)) ids.push(v.id);
    assert.deepEqual(ids, [vaultId]);

    const cred = await agents.vaults.credentials.create(vaultId, { name: "crm", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_1 } });
    assert.match(cred.id, /^cred_[0-9a-f]{24}$/);
    assert.deepEqual(Object.keys(cred).sort(), ["auth", "created_at", "id", "metadata", "name", "object", "updated_at", "vault_id"]);
    assert.deepEqual(cred.auth, { type: "static_bearer", mcp_server_url: `${mcpBase}/crm` });
    assert.equal(cred.object, "vault.credential");
    assert.equal(cred.vault_id, vaultId);
    credentialId = cred.id;
    noSecret("create", cred);
    noSecret("retrieve", await agents.vaults.credentials.retrieve(credentialId, { vault_id: vaultId }));
    const listed = [];
    for await (const c of agents.vaults.credentials.list(vaultId)) listed.push(c);
    assert.deepEqual(listed.map((c) => c.id), [credentialId]);
    noSecret("list", listed);
    noSecret("raw read", await (await fetch(`${base}/openai/v1/vaults/${vaultId}/credentials/${credentialId}`, { headers: { authorization: `Bearer ${keyA}` } })).text());
  });

  await t.test("OAuth and environment-variable credentials, duplicates and bad URLs are refused", async () => {
    for (const auth of [
      { type: "mcp_oauth", mcp_server_url: "https://mcp.example.com/mcp", access_token: "oauth-x" },
      { type: "environment_variable", secret_name: "API_KEY", secret_value: "env-x", networking: { type: "unrestricted" } },
    ] as const) {
      await assert.rejects(agents.vaults.credentials.create(vaultId, { name: "x", auth }), (err: unknown) => {
        assert.ok(err instanceof OpenAI.BadRequestError, String(err));
        assert.equal((err.error as { code?: string }).code, "unsupported_parameter");
        assert.equal((err.error as { param?: string }).param, "auth.type");
        assert.match(err.message, auth.type === "mcp_oauth" ? /OAuth refresh flow/ : /egress proxy/);
        return true;
      });
    }
    await assert.rejects(
      agents.vaults.credentials.create(vaultId, { name: "dup", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm/`, token: "dup" } }),
      (err: unknown) => err instanceof OpenAI.ConflictError,
    );
    await assert.rejects(
      agents.vaults.credentials.create(vaultId, { name: "ssrf", auth: { type: "static_bearer", mcp_server_url: "https://169.254.169.254/mcp", token: "x" } }),
      (err: unknown) => err instanceof OpenAI.BadRequestError,
    );
    await assert.rejects(agents.vaults.credentials.create(vaultId, { auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/x`, token: "x" } } as never), (err: unknown) => err instanceof OpenAI.BadRequestError);
  });

  await t.test("a session's vault credential reaches its MCP server, and only that server", async () => {
    const session = await agents.sessions.create({
      agent: { model: "mock/default", tools: [mcpTool("crm", "/crm"), mcpTool("docs", "/docs")] },
      environment: { type: "none" },
      vault_ids: [vaultId],
    });
    assert.deepEqual(session.vault_ids, [vaultId]);
    noSecret("session create", session);
    let from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("hello")] });
    assert.deepEqual(await seen(session.id, from), [`Bearer ${TOKEN_1}`]);
    assert.deepEqual(await seen(session.id, from, "/docs"), [null], "the unbound server gets no credential");
    noSecret("session retrieve", await agents.sessions.retrieve(session.id));
    const native = await (await fetch(`${base}/v2/agents/oai_${session.id}`, { headers: { authorization: `Bearer ${keyA}` } })).text();
    noSecret("native agent", native);

    // Rotation reaches the next turn.
    const rotated = await agents.vaults.credentials.update(credentialId, { vault_id: vaultId, auth: { type: "static_bearer", token: TOKEN_2 } });
    noSecret("update", rotated);
    from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("again")] });
    assert.deepEqual(await seen(session.id, from), [`Bearer ${TOKEN_2}`]);

    // Unlike Anthropic, OpenAI replaces vault_ids on update; [] clears them.
    const cleared = await agents.sessions.update(session.id, { vault_ids: [] });
    assert.deepEqual(cleared.vault_ids, []);
    from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("no vault")] });
    assert.deepEqual(await seen(session.id, from), [null]);
    const restored = await agents.sessions.update(session.id, { vault_ids: [vaultId] });
    assert.deepEqual(restored.vault_ids, [vaultId]);
    from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("vault again")] });
    assert.deepEqual(await seen(session.id, from), [`Bearer ${TOKEN_2}`]);

    // Deleting the credential removes it from the session at the next turn.
    const deleted = await agents.vaults.credentials.delete(credentialId, { vault_id: vaultId });
    assert.deepEqual(deleted, { id: credentialId, deleted: true, object: "vault.credential.deleted" });
    from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("deleted")] });
    assert.deepEqual(await seen(session.id, from), [null]);
  });

  await t.test("several matching credentials need credential_id; credential_id must match the tool's URL", async () => {
    const one = await agents.vaults.create({ name: "one" });
    const two = await agents.vaults.create({ name: "two" });
    await agents.vaults.credentials.create(one.id, { name: "a", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_1 } });
    const b = await agents.vaults.credentials.create(two.id, { name: "b", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_B } });
    const other = await agents.vaults.credentials.create(two.id, { name: "other", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/elsewhere`, token: "elsewhere" } });
    await assert.rejects(
      agents.sessions.create({ agent: { model: "mock/default", tools: [mcpTool("crm", "/crm")] }, environment: { type: "none" }, vault_ids: [one.id, two.id] }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && /credential_id/.test(err.message),
    );
    await assert.rejects(
      agents.sessions.create({ agent: { model: "mock/default", tools: [mcpTool("crm", "/crm", other.id)] }, environment: { type: "none" }, vault_ids: [one.id, two.id] }),
      (err: unknown) => err instanceof OpenAI.BadRequestError && /bound to/.test(err.message),
    );
    const session = await agents.sessions.create({
      agent: { model: "mock/default", tools: [mcpTool("crm", "/crm", b.id)] },
      environment: { type: "none" },
      vault_ids: [one.id, two.id],
    });
    assert.equal((session.agent.tools[0] as { credential_id?: string }).credential_id, b.id);
    const from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("hi")] });
    assert.deepEqual(await seen(session.id, from), [`Bearer ${TOKEN_B}`]);
  });

  await t.test("a stored environment's vault_ids reach every session created from it", async () => {
    const envVault = await agents.vaults.create({ name: "env" });
    await agents.vaults.credentials.create(envVault.id, { name: "crm", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/crm`, token: TOKEN_ENV } });
    const own = await agents.vaults.create({ name: "own" });
    await agents.vaults.credentials.create(own.id, { name: "docs", auth: { type: "static_bearer", mcp_server_url: `${mcpBase}/docs`, token: TOKEN_B } });

    // OpenAI's limit of 10, and explicit errors for unknown, other tenants' and archived vaults.
    const many = await Promise.all(Array.from({ length: 11 }, (_, i) => agents.vaults.create({ name: `v${i}` })));
    await assert.rejects(agents.environments.create({ environment: { type: "openai_hosted" }, vault_ids: many.map((v) => v.id) }), (err: unknown) => {
      assert.ok(err instanceof OpenAI.BadRequestError, String(err));
      assert.equal((err.error as { param?: string }).param, "vault_ids");
      assert.match(err.message, /at most 10/);
      return true;
    });
    await agents.environments.create({ environment: { type: "openai_hosted" }, vault_ids: many.slice(0, 10).map((v) => v.id) });
    await assert.rejects(
      agents.environments.create({ environment: { type: "openai_hosted" }, vault_ids: ["vault_doesnotexist000000000000"] }),
      (err: unknown) => err instanceof OpenAI.NotFoundError && /No vault found with id 'vault_doesnotexist000000000000'/.test(err.message),
    );
    const theirs = await otherAgents.vaults.create({ name: "theirs" });
    await assert.rejects(agents.environments.create({ environment: { type: "openai_hosted" }, vault_ids: [theirs.id] }), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(otherAgents.environments.create({ environment: { type: "openai_hosted" }, vault_ids: [envVault.id] }), (err: unknown) => err instanceof OpenAI.NotFoundError);

    const env = await agents.environments.create({ environment: { type: "openai_hosted" }, vault_ids: [envVault.id] });
    noSecret("environment create", env);
    assert.deepEqual(Object.keys(await agents.environments.retrieve(env.id)).sort(), Object.keys(env).sort(), "the environment object keeps the SDK's shape");
    const tools = [mcpTool("crm", "/crm"), mcpTool("docs", "/docs")];

    // A session from the environment, with no vault_ids of its own, uses the environment's.
    const session = await agents.sessions.create({ agent: { model: "mock/default", tools }, environment: { type: "openai_hosted", environment_id: env.id } as never });
    assert.deepEqual(session.vault_ids, [envVault.id]);
    let from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("from the environment")] });
    assert.deepEqual(await seen(session.id, from), [`Bearer ${TOKEN_ENV}`]);
    assert.deepEqual(await seen(session.id, from, "/docs"), [null]);

    // Its own vault_ids join them; an update replaces only its own, so [] keeps the environment's.
    const both = await agents.sessions.update(session.id, { vault_ids: [own.id] });
    assert.deepEqual(both.vault_ids, [envVault.id, own.id]);
    from = mcpRequests.length;
    await agents.sessions.events.create(session.id, { events: [say("both")] });
    assert.deepEqual(await seen(session.id, from, "/docs"), [`Bearer ${TOKEN_B}`]);
    const cleared = await agents.sessions.update(session.id, { vault_ids: [] });
    assert.deepEqual(cleared.vault_ids, [envVault.id]);
    const withOwn = await agents.sessions.create({
      agent: { model: "mock/default", tools },
      environment: { type: "openai_hosted", environment_id: env.id } as never,
      vault_ids: [own.id, envVault.id],
    });
    assert.deepEqual(withOwn.vault_ids, [envVault.id, own.id]);

    // A vault deleted since the environment was created: new sessions from it are a 404 naming the environment.
    await agents.vaults.delete(envVault.id);
    const before = (await agents.sessions.list()).data.length;
    await assert.rejects(agents.sessions.create({ agent: { model: "mock/default", tools }, environment: { type: "openai_hosted", environment_id: env.id } as never }), (err: unknown) => {
      assert.ok(err instanceof OpenAI.NotFoundError, String(err));
      assert.equal((err.error as { param?: string }).param, "environment.environment_id");
      return true;
    });
    assert.equal((await agents.sessions.list()).data.length, before, "no session was left behind");
  });

  await t.test("tenant isolation and unknown vaults", async () => {
    await assert.rejects(otherAgents.vaults.retrieve(vaultId), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(otherAgents.vaults.credentials.list(vaultId).then((p) => p.data), (err: unknown) => err instanceof OpenAI.NotFoundError);
    await assert.rejects(
      otherAgents.sessions.create({ agent: { model: "mock/default", tools: [mcpTool("crm", "/crm")] }, environment: { type: "none" }, vault_ids: [vaultId] }),
      (err: unknown) => err instanceof OpenAI.NotFoundError,
    );
    const deleted = await agents.vaults.delete(vaultId);
    assert.deepEqual(deleted, { id: vaultId, deleted: true, object: "vault.deleted" });
    await assert.rejects(agents.vaults.retrieve(vaultId), (err: unknown) => err instanceof OpenAI.NotFoundError);
  });

  await t.test("no vault token is ever logged", () => {
    const all = logs.join("");
    for (const tok of [TOKEN_1, TOKEN_2, TOKEN_B, TOKEN_ENV]) assert.ok(!all.includes(tok), "a log line held a vault token");
  });
});
