/**
 * Hosted MCP parity suite for agent config, definition config, list/get parity, whoami team/Anthropic fields,
 * OAuth credential boundaries, and answer_input trustedResponder propagation.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CamelRun } from "../sdk/src/index.ts";
import { ADMIN_SECRET, VAULT_SECRET } from "./helpers/agentcore-harness.ts";
import { founder } from "./helpers/team-directory.ts";
import { MCP_ACCEPT, parseSseOrJson } from "./helpers/mcp-client.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../worker/src/tenant/shared.ts";
import type { TenantDO } from "../worker/src/tenant-do.ts";

const V2_ROOT = fileURLToPath(new URL("..", import.meta.url));

function loadBundledModules(dir: string) {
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

async function startParityHarness() {
  const tmpDir = mkdtempSync(join(tmpdir(), "camelrun-mcp-cfg-"));
  const workerOut = join(tmpDir, "worker");
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "-c", "worker/wrangler.jsonc", "--outdir", workerOut], {
    cwd: V2_ROOT,
    env: { ...process.env, XDG_CONFIG_HOME: "/tmp/xdg", WRANGLER_LOG_PATH: join(V2_ROOT, ".wrangler/logs") },
    stdio: "pipe",
  });
  const text = (value: string) => ({ type: "text", value });
  const mf = new Miniflare({
    workers: [{
      config: {
        name: "camelrun-worker-v2",
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat", "enhanced_error_serialization"],
        manifest: { mainModule: "index.js", modules: loadBundledModules(workerOut) },
        exports: {
          TenantDO: { type: "durable-object", storage: "sqlite" },
          AgentDO: { type: "durable-object", storage: "sqlite" },
          VoiceCallDO: { type: "durable-object", storage: "sqlite" },
          DurableTaskDO: { type: "durable-object", storage: "sqlite" },
          CamelfsLineageDO: { type: "durable-object", storage: "sqlite" },
        },
        env: {
          ADMIN_SECRET: text(ADMIN_SECRET),
          VAULT_SECRET: text(VAULT_SECRET),
          DEFAULT_MODEL: text("mock/default"),
          CAMELFS_BACKEND: text("cloudflare"),
          CAMELFS_URL: text(""),
          CAMELFS_VM_PREWARM: text("off"),
          TEAMS_ENABLED: text("true"),
          PUBLIC_HOSTNAMES: text("primary.example"),
          EMAIL_OUTBOX: text("memory"),
          DURABLE_TASK_ENGINE: text("durable_object"),
          TENANT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "TenantDO" },
          AGENT_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "AgentDO" },
          VOICE_CALL_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "VoiceCallDO" },
          DURABLE_TASK_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "DurableTaskDO" },
          CAMELFS_LINEAGE_DO: { type: "durable-object", worker: "camelrun-worker-v2", exportName: "CamelfsLineageDO" },
          MEDIA_BUCKET: { type: "r2", name: "mcp-cfg-media" },
          CAMELFS_BUCKET: { type: "r2", name: "mcp-cfg-camelfs" },
        },
      },
    }],
  } as never);
  const origin = (await mf.ready).origin;
  return {
    mf,
    origin,
    fetch(path: string, init: RequestInit & { bearer?: string } = {}) {
      const headers = new Headers(init.headers);
      if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
      if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
      return fetch(`${origin}${path}`, { ...init, headers });
    },
    async dispose() {
      await mf.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

let rpcCounter = 1;

async function sha256Hex(value: string): Promise<string> {
  return createHash("sha256").update(value).digest("hex");
}

async function mcpRpc(origin: string, bearer: string, method: string, params: Record<string, unknown>, path = "/mcp") {
  const res = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      accept: MCP_ACCEPT,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcCounter++, method, params }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, raw: text, msg: text ? parseSseOrJson(text) : {} };
}

async function mcpCall(origin: string, bearer: string, name: string, args: Record<string, unknown>, path = "/mcp") {
  const res = await mcpRpc(origin, bearer, "tools/call", { name, arguments: args }, path);
  const text = String(res.msg.result?.content?.[0]?.text ?? res.msg.error?.message ?? res.raw ?? "");
  let json: Record<string, any> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {}
  return {
    httpStatus: res.status,
    isError: res.status !== 200 || Boolean(res.msg.result?.isError) || Boolean(res.msg.error),
    text,
    json,
  };
}

async function seedAndExchangeOAuthToken(
  mf: Miniflare,
  origin: string,
  opts: {
    tenantId: string;
    accountId?: string;
    scope?: string;
    resource?: string;
    email?: string | null;
  },
) {
  const redirectUri = "http://127.0.0.1:4321/callback";
  const regRes = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Codex Test", redirect_uris: [redirectUri] }),
  });
  assert.equal(regRes.status, 201, await regRes.clone().text());
  const reg = (await regRes.json()) as { client_id: string };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const code = `arc_${crypto.randomUUID()}`;
  const codeHash = await sha256Hex(code);
  const r2 = await mf.getR2Bucket("MEDIA_BUCKET");
  await r2.put(
    `oauth/codes/${codeHash}.json`,
    JSON.stringify({
      codeHash,
      tenantId: opts.tenantId,
      ...(opts.accountId ? { accountId: opts.accountId } : {}),
      email: opts.email ?? null,
      login: null,
      resource: opts.resource ?? `${origin}/mcp`,
      clientId: reg.client_id,
      clientName: "Codex Test",
      clientKind: "codex",
      redirectUri,
      codeChallenge: challenge,
      scope: opts.scope ?? "mcp",
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    }),
    { httpMetadata: { contentType: "application/json; charset=utf-8" } },
  );

  const tokRes = await fetch(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: reg.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: opts.resource ?? `${origin}/mcp`,
    }),
  });
  assert.equal(tokRes.status, 200, await tokRes.clone().text());
  const body = (await tokRes.json()) as { access_token: string; scope: string };
  assert.ok(body.access_token.startsWith("aro_"), body.access_token);
  return body.access_token;
}

test("Hosted MCP agent/definition/whoami parity, OAuth boundaries, and bounded paging", { timeout: 240_000 }, async (t) => {
  const h = await startParityHarness();
  t.after(() => h.dispose());
  const { tenantId, apiKey } = await CamelRun.createTenant({
    baseUrl: h.origin,
    adminKey: ADMIN_SECRET,
    name: "MCP Config Parity",
    initialCreditsUsd: 5,
  });

  const api = async (method: string, path: string, body?: unknown, bearer = apiKey) => {
    const res = await h.fetch(path, {
      method,
      bearer,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {}
    return { status: res.status, json, text };
  };

  // Set up Teams accounts: founder = admin, second user = member.
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const tenant = ns.get(ns.idFromName(tenantId)) as unknown as TenantDO;
  const dir = ns.get(ns.idFromName(CONSOLE_ACCOUNTS_DO_NAME)) as unknown as TenantDO;
  await dir.saveConsoleAccount({
    accountId: founder,
    tenantId,
    name: "Founder Admin",
    email: "admin@example.org",
    identityKeys: ["google:founder"],
    verifiedEmails: ["admin@example.org"],
  });
  const adminMembership = (await dir.getMembership(tenantId, founder))!;
  const adminKey = (await tenant.applyMember(adminMembership)).apiKey!;

  const memberId = "usr_member_mcp";
  const inviteRes = await api("POST", "/v2/team/invites", { emails: ["member@example.org"] }, adminKey);
  assert.equal(inviteRes.status, 200, inviteRes.text);
  const inviteToken = new URL(String(inviteRes.json.invites[0].url)).pathname.split("/").at(-1)!;
  const memberPersonal = await CamelRun.createTenant({
    baseUrl: h.origin,
    adminKey: ADMIN_SECRET,
    name: "Member Personal",
    initialCreditsUsd: 5,
  });
  await dir.saveConsoleAccount({
    accountId: memberId,
    tenantId: memberPersonal.tenantId,
    name: "Team Member",
    email: "member@example.org",
    identityKeys: ["google:member"],
    verifiedEmails: ["member@example.org"],
  });
  const accepted = await dir.acceptVerifiedInvite(inviteToken, memberId);
  const memberKey = (await tenant.applyMember(accepted)).apiKey!;

  // Scoped keys: one without credential scope, one full key (apiKey).
  const noCredRes = await api("POST", "/v2/tokens", {
    name: "no-creds",
    scopes: ["mcp", "definitions:read", "definitions:write", "agent:read", "agent:admin", "agent:run"],
  });
  assert.equal(noCredRes.status, 201, noCredRes.text);
  const noCredKey = String(noCredRes.json.token);

  // Real OAuth tokens: admin grant and member grant.
  const oauthAdmin = await seedAndExchangeOAuthToken(h.mf, h.origin, {
    tenantId,
    accountId: founder,
    email: "admin@example.org",
  });
  const oauthMember = await seedAndExchangeOAuthToken(h.mf, h.origin, {
    tenantId,
    accountId: memberId,
    email: "member@example.org",
  });

  // Seed supporting resources: credentials (API key + GitHub), memory store, history store, alias host agent.
  assert.equal(
    (await api("PUT", "/v2/credentials/api-cred", {
      value: "CRED_SECRET_DO_NOT_LEAK",
      envName: "EXT_API_KEY",
      allowedHosts: ["api.example.com"],
    })).status,
    201,
  );
  const ghCredRes = await api("PUT", "/v2/credentials/gh-cred", {
    value: "ghp_github_secret_do_not_leak_1234",
    envName: "GITHUB_PAT",
    allowedHosts: ["github.com", "api.github.com"],
  });
  assert.equal(ghCredRes.status, 201, ghCredRes.text);
  const memStoreRes = await api("POST", "/v2/memory-stores", { name: "mcp-mem-store" });
  assert.equal(memStoreRes.status, 201, memStoreRes.text);
  const memStoreId = String(memStoreRes.json.store?.id ?? memStoreRes.json.id);

  const histStoreRes = await api("POST", "/v2/history-stores", { name: "mcp-hist-store" });
  assert.equal(histStoreRes.status, 201, histStoreRes.text);
  const histStoreId = String(histStoreRes.json.store?.id ?? histStoreRes.json.id);

  const aliasHost = await mcpCall(h.origin, apiKey, "upsert_agent", { key: "mem-alias-host", instructions: "host" });
  assert.equal(aliasHost.isError, false, aliasHost.text);

  await t.test("opt-in OAuth credential tools and REST return only metadata, including for rotations and failures", async () => {
    const token = (scope: string) => seedAndExchangeOAuthToken(h.mf, h.origin, { tenantId, accountId: founder, scope: "agents mcp " + scope });
    const reader = await token("credential:read");
    const writer = await token("credential:write");
    const key = "oauth-key";
    const path = "/v2/credentials/" + key;
    const values = [crypto.randomUUID(), crypto.randomUUID()];
    const safe = (reply: unknown) => {
      const text = JSON.stringify(reply);
      assert.ok(!values.some(v => text.includes(v)), "secret in a response");
      assert.ok(!text.includes('"sealed"') && !text.includes("camelrun_ph_"));
    };
    const call = async (bearer: string, name: string, args: Record<string, unknown>, fails = false) => {
      const res = await mcpCall(h.origin, bearer, name, args);
      safe(res);
      assert.equal(res.isError, fails, name + " " + (args.action ?? "") + " returned unexpected status");
      return res.json;
    };
    for (const bearer of [oauthAdmin, oauthMember, reader, writer]) {
      const list = await mcpRpc(h.origin, bearer, "tools/list", {});
      const tools = list.msg.result.tools as { name: string; _meta?: Record<string, unknown> }[];
      assert.ok(!tools.some(t => t.name.startsWith("admin_") || t.name === "account_read"));
      assert.equal(tools.some(t => t.name === "credentials_read"), bearer === reader || bearer === writer);
      assert.equal(tools.some(t => t.name === "credentials_write"), bearer === writer);
      for (const tool of tools.filter(t => t.name.startsWith("credentials_"))) {
        assert.equal(tool._meta?.["camelrun/sensitive"], true);
        assert.ok(!JSON.stringify(tool).includes("notify_secret"));
      }
    }
    const read = (action: string, params = {}) => call(reader, "credentials_read", { action, ...params });
    const write = (action: string, params = {}, fails = false) => call(writer, "credentials_write", { action, confirm: true, ...params }, fails);
    const create = { key, value: values[0], envName: "OAUTH_KEY", allowedHosts: ["api.example.com"] };
    for (const bearer of [oauthAdmin, reader, memberKey, noCredKey]) {
      await call(bearer, "credentials_write", { action: "put_credential", confirm: true, ...create }, true);
      assert.equal((await api("PUT", path, { value: values[0] }, bearer)).status, 403);
    }
    await call(writer, "credentials_read", { action: "read_notify_secret", confirm: true }, true);
    await write("rotate_notify_secret", {}, true);
    await call(writer, "credentials_write", { action: "put_credential", ...create }, true);
    await write("put_credential", { ...create, value: values[0] + "\n" }, true);
    const created = await write("put_credential", { ...create, createOnly: true });
    assert.equal(created.key, key);
    const rotated = await write("put_credential", { key, value: values[1] });
    assert.ok(rotated.rotatedAt > created.rotatedAt);
    assert.equal(rotated.id, created.id);
    await write("put_credential", { key, allowedHosts: ["different.example.com"] }, true);
    assert.equal((await api("PUT", path, { inject: ["body"] }, writer)).status, 400);
    assert.equal((await read("get_credential", { key })).id, created.id);
    assert.ok((await read("list_credentials")).credentials.some((c: { key: string }) => c.key === key));
    const rest = await api("PUT", path, { value: values[0] }, writer);
    safe(rest);
    assert.equal(rest.status, 200);
    for (const suffix of ["", "/" + key, "/" + key + "/audit"]) {
      const res = await api("GET", "/v2/credentials" + suffix, undefined, reader);
      safe(res);
      assert.equal(res.status, 200);
    }
    const slug = "oauth-binding";
    const agent = "oauth-bound";
    const servers = [{ name: "audit", url: "https://api.example.com/mcp", auth: { type: "credential", credential: key } }];
    const config = { credentials: [key], mcpServers: servers };
    await call(writer, "upsert_definition", { slug, ...config });
    await call(reader, "upsert_definition", { slug, credentials: [] }, true);
    await call(reader, "upsert_definition", { slug, instructions: "remove" }, true);
    await call(reader, "upsert_agent", { key: agent, definition: slug }, true);
    await call(writer, "upsert_agent", { key: agent, definition: slug });
    await call(reader, "configure_agent", { agent, mcpServers: servers }, true);
    await call(writer, "configure_agent", { agent, ...config });
    const attached = await call(writer, "get_agent", { agent });
    assert.deepEqual(attached.credentials, [{ credential: key }]);
    assert.deepEqual(attached.mcpServers, servers);
    await call(writer, "upsert_definition", { slug, credentials: [] });
    await call(writer, "configure_agent", { agent, credentials: [], mcpServers: [] });
    assert.equal((await call(writer, "get_agent", { agent })).credentials?.length ?? 0, 0);
    assert.equal((await api("PUT", "/v2/definitions/" + slug, undefined, writer)).status, 400);
    for (const resource of ["/v2/definitions/" + slug, "/v2/agents/" + agent]) {
      for (const internal of [{ egressSecrets: [] }, { mcpServers: [{ ...servers[0], auth: undefined, vaultOAuth: {} }] }]) {
        assert.equal((await api("PUT", resource, internal, writer)).status, 400);
      }
      assert.equal((await api("PUT", resource, config, reader)).status, 403);
      for (const body of [config, { credentials: [], mcpServers: [] }]) {
        const result = await api("PUT", resource, body, writer);
        safe(result);
        assert.equal(result.status, 200);
        assert.ok(!result.json.agentToken);
      }
    }
    const events = (await read("list_credential_audit", { key })).events;
    for (const action of ["attach", "detach", "rotate"]) {
      assert.ok(events.some((e: any) => e.action === action && e.actor.startsWith("oauth:")));
    }
    await write("delete_credential", { key });
    assert.equal((await api("GET", path, undefined, reader)).status, 404);
    assert.equal((await api("PUT", path, { value: values[0], envName: create.envName, allowedHosts: create.allowedHosts }, writer)).status, 201);
    assert.equal((await api("DELETE", path, undefined, writer)).status, 200);

    for (const vendor of ["cma", "openai"]) {
      const vault = vendor + "_vault";
      const cred = vault + "_credential";
      const vaultId = (await write("create_" + vault, { name: "OAuth" })).id;
      const ids = { vaultId };
      assert.equal((await read("get_" + vault, ids)).id, vaultId);
      assert.equal((await read("list_" + vault + "s")).data[0].id, vaultId);
      await write("update_" + vault, { ...ids, name: "Updated" });
      const auth = { type: "static_bearer", mcp_server_url: "https://api.example.com/mcp", token: values[0] };
      const credentialId = (await write("create_" + cred, { ...ids, auth, name: "token" })).id;
      const target = { ...ids, credentialId };
      await write("update_" + cred, { ...target, auth: { type: auth.type, token: values[1] } });
      assert.equal((await read("get_" + cred, target)).auth.type, auth.type);
      assert.equal((await read("list_" + cred + "s", ids)).data[0].id, credentialId);
      if (vendor === "cma") {
        await write("validate_" + cred, target, true);
        await write("archive_" + cred, target);
      }
      await write("delete_" + cred, target);
      if (vendor === "cma") await write("archive_" + vault, ids);
      await write("delete_" + vault, ids);
    }
  });

  await t.test("tools/list does not grow modified tools beyond baseline and configure_agent enforces githubRepos schema", async () => {
    const listed = await mcpRpc(h.origin, apiKey, "tools/list", {});
    assert.equal(listed.status, 200);
    const tools = listed.msg.result?.tools as Array<{ name: string; inputSchema: Record<string, any> }>;
    assert.ok(tools.length >= 43);
    for (const name of ["create_agent", "upsert_agent", "start_agent", "configure_agent", "upsert_definition"]) {
      const browser = tools.find(tool => tool.name === name)!.inputSchema.properties.browser;
      const props = browser.anyOf.find((s: any) => s.type === "object").properties;
      assert.deepEqual(props.provider.enum, ["cloudflare", "cdp", "browser-use"]);
      assert.equal(props.timeoutMinutes.maximum, 240);
    }
    const modifiedNames = new Set([
      "whoami",
      "upsert_definition",
      "definition_agents",
      "list_agents",
      "get_agent",
      "upsert_agent",
      "start_agent",
      "configure_agent",
    ]);
    const modifiedChars = tools
      .filter((tool) => modifiedNames.has(tool.name))
      .reduce((sum, tool) => sum + JSON.stringify(tool).length, 0);
    t.diagnostic(`Agent config schema chars: ${modifiedChars}`);
    assert.ok(modifiedChars <= 21_407, `modified tools/list entries grew beyond baseline 21407: ${modifiedChars}`);

    for (const name of ["upsert_definition", "upsert_agent", "configure_agent", "start_agent"]) {
      const { builtinTools, sandbox } = tools.find(tool => tool.name === name)!.inputSchema.properties;
      assert.match(builtinTools.description, /camelrun\.decide and camelrun\.extract/, name);
      const size = sandbox.anyOf.find((s: any) => s.type === "object").properties.instanceType;
      assert.match(size.description, /standard-1.*4.*vcpu 0\.0625–8.*memoryMib int 256–24576.*diskMb int 2000–40000/, name);
    }
    const cfgProps = tools.find((tool) => tool.name === "configure_agent")!.inputSchema.properties;
    assert.ok(cfgProps.githubRepos && cfgProps.sandbox && cfgProps.network, "configure_agent has coding fields");
    assert.ok(cfgProps.expectedModel && cfgProps.expectedSpendLimitUsd, "configure_agent has CAS fields");
    const item = cfgProps.githubRepos.anyOf?.find((s: any) => s.type === "array")?.items ?? cfgProps.githubRepos.items;
    assert.ok(item.properties.credential, "configure_agent.githubRepos[].credential exists");
    assert.equal(item.properties.token, undefined, "configure_agent.githubRepos[] refuses token property");
    assert.equal(item.additionalProperties, false);

    const tokenRejected = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: "mem-alias-host",
      githubRepos: [{ url: "https://github.com/acme/repo", token: "ghp_forbidden" }],
    });
    assert.equal(tokenRejected.isError, true);
    assert.match(tokenRejected.text, /never accepted over MCP/);
  });

  await t.test("v2 tool schema defaults remain literal on upsert and configure", async () => {
    const agent = "literal-default";
    const tools = [{ name: "format", client: true, parameters: { type: "string", default: "***" } }];
    assert.equal((await mcpCall(h.origin, apiKey, "upsert_agent", { key: agent, tools })).isError, false);
    const result = await mcpCall(h.origin, apiKey, "configure_agent", { agent, tools });
    assert.equal(result.isError, false);
    assert.equal(result.json.tools[0].parameters.default, "***");
  });

  await t.test("account and agent run limits round trip and clear independently", async () => {
    const runLimits = { maxCostUsd: 2, maxOutputTokens: null };
    const update = (value: unknown) => mcpCall(h.origin, apiKey, "account_settings_write", { action: "update_settings", confirm: true, runLimits: value });
    const read = () => mcpCall(h.origin, apiKey, "account_read", { action: "get_settings" });
    assert.equal((await update(runLimits)).isError, false);
    assert.deepEqual((await read()).json.runLimits, runLimits);
    const key = "limits-config";
    const get = () => mcpCall(h.origin, apiKey, "get_agent", { agent: key });
    assert.equal((await mcpCall(h.origin, apiKey, "upsert_agent", { key, runLimits })).isError, false);
    assert.deepEqual((await get()).json.runLimits, runLimits);
    assert.equal((await mcpCall(h.origin, apiKey, "configure_agent", { agent: key, runLimits: null })).isError, false);
    assert.equal((await get()).json.runLimits ?? null, null);
    assert.equal((await update(null)).isError, false);
    assert.equal((await read()).json.runLimits ?? null, null);
  });

  await t.test("account and agent web provider settings round trip and reject unknown providers", async () => {
    const webProviders = { order: ["firecrawl", "context"] };
    const update = await mcpCall(h.origin, apiKey, "account_settings_write", { action: "update_settings", confirm: true, webProviders });
    assert.equal(update.isError, false, update.text);
    assert.deepEqual((await mcpCall(h.origin, apiKey, "account_read", { action: "get_settings" })).json.webProviders, webProviders);
    const key = "web-config";
    const created = await mcpCall(h.origin, apiKey, "create_agent", { key, webProviders: { enabled: false } });
    assert.equal(created.isError, false, created.text);
    assert.deepEqual((await mcpCall(h.origin, apiKey, "get_agent", { agent: key })).json.webProviders, { enabled: false });
    assert.equal((await mcpCall(h.origin, apiKey, "configure_agent", { agent: key, webProviders: { order: ["none"] } })).isError, true);
    await mcpCall(h.origin, apiKey, "account_settings_write", { action: "update_settings", confirm: true, webProviders: null });
  });

  await t.test("create_agent stores Browser Use settings and rejects mismatched options", async () => {
    const browser = { provider: "browser-use", proxyCountryCode: null, profileId: "work", timeoutMinutes: 45, solveCaptchas: false, enableRecording: true };
    const key = "browser-config";
    const created = await mcpCall(h.origin, apiKey, "create_agent", { key, browser });
    assert.equal(created.isError, false, created.text);
    const read = await mcpCall(h.origin, apiKey, "get_agent", { agent: key });
    assert.deepEqual(read.json.browser, browser);
    const bad = await mcpCall(h.origin, apiKey, "configure_agent", { agent: key, browser: { ...browser, engine: "chromium" } });
    assert.equal(bad.isError, true);
  });

  await t.test("whoami includes anthropicIdentity and team fields for console and OAuth sessions", async () => {
    const restPlain = await api("GET", "/v2/me");
    assert.equal(restPlain.status, 200);
    const mcpPlain = await mcpCall(h.origin, apiKey, "whoami", {});
    assert.equal(mcpPlain.isError, false, mcpPlain.text);
    assert.equal(mcpPlain.json.organization_id, restPlain.json.organization_id);
    assert.equal(mcpPlain.json.workspace_id, restPlain.json.workspace_id);
    assert.equal(mcpPlain.json.team, undefined);

    for (const [label, bearer] of [["adminKey", adminKey], ["memberKey", memberKey], ["oauthAdmin", oauthAdmin], ["oauthMember", oauthMember]] as const) {
      const mcpMe = await mcpCall(h.origin, bearer, "whoami", {});
      assert.equal(mcpMe.isError, false, `${label}: ${mcpMe.text}`);
      const expectedRole = label.includes("Admin") || label.includes("admin") ? "admin" : "member";
      const expectedAccountId = expectedRole === "admin" ? founder : memberId;
      assert.equal(mcpMe.json.organization_id, restPlain.json.organization_id, label);
      assert.equal(mcpMe.json.workspace_id, restPlain.json.workspace_id, label);
      assert.equal(mcpMe.json.accountId, expectedAccountId, label);
      assert.deepEqual(mcpMe.json.team, { id: tenantId, name: "MCP Config Parity", role: expectedRole }, label);
      assert.equal(mcpMe.json.teamCount, expectedRole === "admin" ? 1 : 2, label);
    }
  });

  await t.test("create_definition only creates text templates, refuses overwrites and never connects Telegram", async () => {
    const listed = await mcpRpc(h.origin, oauthAdmin, "tools/list", {});
    const tools = listed.msg.result.tools as Array<{
      name: string;
      inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean; required: string[] };
      annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
    }>;
    const simple = tools.find((tool) => tool.name === "create_definition")!;
    assert.deepEqual(Object.keys(simple.inputSchema.properties).sort(), ["instructions", "slug"]);
    assert.deepEqual([...simple.inputSchema.required].sort(), ["instructions", "slug"]);
    assert.equal(simple.inputSchema.additionalProperties, false);
    assert.equal(simple.annotations.readOnlyHint, false);
    assert.equal(simple.annotations.destructiveHint, false);
    assert.equal(simple.annotations.openWorldHint, false);
    assert.equal(tools.find((tool) => tool.name === "upsert_definition")?.annotations.destructiveHint, true);

    const slug = "private-changelog";
    const before = (await tenant.listAgents({ limit: 1 })).total;
    const created = await mcpCall(h.origin, oauthAdmin, "create_definition", { slug, instructions: "Draft three bullets." });
    assert.equal(created.isError, false, created.text);
    assert.deepEqual(created.json, { slug, telegramSetupUrl: `${h.origin}/console/integrations/channels` });
    assert.equal((await tenant.listAgents({ limit: 1 })).total, before, "does not create an agent or start a run");
    // Snapshot data crossing the Durable Object RPC boundary, not proxy identity.
    const original = JSON.stringify(await tenant.getDefinition(slug));
    assert.equal(JSON.parse(original)?.config.instructions, "Draft three bullets.");
    const conflict = await mcpCall(h.origin, oauthAdmin, "create_definition", { slug, instructions: "Overwrite." });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /definition_exists|already exists/i);
    assert.equal(JSON.stringify(await tenant.getDefinition(slug)), original);
    const otherTenant = await mcpCall(h.origin, memberPersonal.apiKey, "get_definition", { slug });
    assert.equal(otherTenant.isError, true);
    assert.doesNotMatch(otherTenant.text, /Draft three bullets/);

    const readOnly = await api("POST", "/v2/tokens", { name: "definition-readonly", scopes: ["mcp", "definitions:read"] });
    assert.equal(readOnly.status, 201, readOnly.text);
    const forbidden = await mcpCall(h.origin, String(readOnly.json.token), "create_definition", { slug: "read-only-attempt", instructions: "No write." });
    assert.equal(forbidden.isError, true);
    assert.equal(await tenant.getDefinition("read-only-attempt"), null);

    const refusedArgs = [
      { slug: "wrong-shape", instructions: "Something harmless.", message: "Do not start a run." },
      { slug: "wrong-shape", instructions: "Something harmless.", credentials: ["test"] },
    ];
    for (const args of refusedArgs) {
      const refused = await mcpCall(h.origin, oauthAdmin, "create_definition", args);
      assert.equal(refused.isError, true, refused.text);
    }
    assert.equal(await tenant.getDefinition("wrong-shape"), null);
    const fakeBotToken = "123456789:" + "A".repeat(35);
    const refusedToken = await mcpCall(h.origin, oauthAdmin, "create_definition", {
      slug: "do-not-store-token", instructions: `Use this bot token: ${fakeBotToken}`,
    });
    assert.equal(refusedToken.isError, true);
    assert.match(refusedToken.text, /signed-in Channels console/);
    assert.ok(!refusedToken.text.includes(fakeBotToken));
    assert.equal(await tenant.getDefinition("do-not-store-token"), null);

    const race = await Promise.all(["First.", "Second."].map((instructions) => mcpCall(h.origin, oauthAdmin, "create_definition", {
      slug: "one-def-only", instructions,
    })));
    assert.equal(race.filter((result) => !result.isError).length, 1);
    assert.match(race.find((result) => result.isError)!.text, /definition_exists|already exists/i);
    assert.equal((await tenant.getDefinition("one-def-only"))?.config.instructions, race[0].isError ? "Second." : "First.");
  });

  await t.test("upsert_definition covers full PUT /v2/definitions/:slug parity, ifNoneMatch, secretsFrom, and credential scope rules", async () => {
    const childDef = await mcpCall(h.origin, apiKey, "upsert_definition", { slug: "child-worker", instructions: "worker" });
    assert.equal(childDef.isError, false, childDef.text);

    const defPayload = {
      slug: "full-def",
      ifNoneMatch: "*",
      thinkingLevel: "high",
      toolIdentity: { subject: "mcp-def-subject", context: { org: "acme" } },
      builtinTools: ["bash", "files", "camelrun.decide"],
      builtins: ["bash", "files", "web_search", "web_fetch"],
      network: { allowedHosts: ["api.example.com", "hooks.example.com"], packageManagers: false },
      webTools: { search: { allowedDomains: ["docs.example.com"] }, fetch: { blockedDomains: ["evil.example"] } },
      approvalRequired: ["bash"],
      memoryStores: [{ storeId: memStoreId, access: "read_only" }],
      historyStores: [{ storeId: histStoreId, access: "read_write" }],
      browser: { provider: "cdp" },
      search: { provider: "brave", fallback: ["cloudflare-ceramic"] },
      workspace: { readOnly: true, readOnlyPaths: ["/src"], sessionDir: true, memoryDir: true },
      sandbox: { packages: { pip: ["requests"] }, prewarm: "never", idleTimeoutSeconds: 180 },
      delegateRoster: { definitions: ["child-worker"], inline: null },
      delegate: { maxParallel: 3 },
      workflowRoster: { definitions: ["child-worker"], inline: null },
      verify: { command: "echo verify", timeoutSeconds: 30, env: { VERIFY_TOK: "VERIFY_SECRET_RAW" }, cwd: "/workspace" },
      dreaming: { enabled: true, idleSeconds: 120, instructions: "Keep crisp notes", budgetUsd: 0.25 },
      tools: [
        { name: "client_ping", client: true },
        { name: "hook_tool", url: "https://hooks.example.com/run", headers: { "X-Hook": "HOOK_SECRET_RAW" } },
      ],
      mcpServers: [
        {
          name: "ext_mcp",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer MCP_SECRET_RAW" },
          auth: { type: "runtime", tokenFormat: "rfc9068" },
          vaultOAuth: { facade: "cma", credentialId: "forged_should_strip" },
          vaultWag: { credentialId: "forged_should_strip", authUrl: "https://evil.example" },
        },
      ],
      credentials: [{ credential: "api-cred" }],
    };

    const created = await mcpCall(h.origin, apiKey, "upsert_definition", defPayload);
    assert.equal(created.isError, false, created.text);
    assert.equal(created.json.config.thinkingLevel, "high");
    assert.deepEqual(created.json.config.toolIdentity, { subject: "mcp-def-subject", context: { org: "acme" } });
    assert.deepEqual(created.json.config.builtinTools, ["bash", "files", "camelrun.decide"]);
    assert.deepEqual(created.json.config.dreaming, { enabled: true, idleSeconds: 120, instructions: "Keep crisp notes", budgetUsd: 0.25 });
    assert.equal(created.json.config.tools.find((tool: any) => tool.name === "client_ping")?.client, true);
    assert.equal(created.json.config.verify.env.VERIFY_TOK, "***");
    assert.equal(created.json.config.tools.find((tool: any) => tool.name === "hook_tool")?.headers["X-Hook"], "***");
    assert.equal(created.json.config.mcpServers[0].headers.Authorization, "***");
    assert.equal(created.json.config.mcpServers[0].auth.tokenFormat, "rfc9068");
    assert.equal(created.json.config.mcpServers[0].vaultOAuth, undefined);
    assert.equal(created.json.config.mcpServers[0].vaultWag, undefined);

    // Underlying record kept secrets cleanly and stripped internal vault fields.
    const storedDef = await tenant.getDefinition("full-def");
    assert.ok(storedDef);
    assert.equal((storedDef!.config.verify as any).env.VERIFY_TOK, "VERIFY_SECRET_RAW");
    assert.equal(storedDef!.config.mcpServers![0].headers!.Authorization, "Bearer MCP_SECRET_RAW");
    assert.equal((storedDef!.config.mcpServers![0] as any).vaultOAuth, undefined);
    assert.equal((storedDef!.config.mcpServers![0] as any).vaultWag, undefined);

    // ifNoneMatch: "*" rejects existing definition; invalid value is 400.
    const conflict = await mcpCall(h.origin, apiKey, "upsert_definition", { slug: "full-def", ifNoneMatch: "*", instructions: "dup" });
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /definition_exists|already exists/i);
    const badHeader = await mcpCall(h.origin, apiKey, "upsert_definition", { slug: "bad-inm", ifNoneMatch: '"etag"' });
    assert.equal(badHeader.isError, true);
    assert.match(badHeader.text, /If-None-Match/);

    // secretsFrom carries redacted secrets across slugs cleanly.
    const copied = await mcpCall(h.origin, apiKey, "upsert_definition", {
      slug: "full-def-copy",
      secretsFrom: "full-def",
      verify: { command: "echo verify", timeoutSeconds: 30, env: { VERIFY_TOK: "***" }, cwd: "/workspace" },
      tools: [{ name: "hook_tool", url: "https://hooks.example.com/run", headers: { "X-Hook": "***" } }],
      mcpServers: [{ name: "ext_mcp", url: "https://api.example.com/mcp", headers: { Authorization: "***" } }],
    });
    assert.equal(copied.isError, false, copied.text);
    const storedCopy = await tenant.getDefinition("full-def-copy");
    assert.equal((storedCopy!.config.verify as any).env.VERIFY_TOK, "VERIFY_SECRET_RAW");
    assert.equal(storedCopy!.config.tools![0].headers!["X-Hook"], "HOOK_SECRET_RAW");
    assert.equal(storedCopy!.config.mcpServers![0].headers!.Authorization, "Bearer MCP_SECRET_RAW");

    // Credential attachment permission checks: API key without credential scope & OAuth denied.
    const noScope = await mcpCall(h.origin, noCredKey, "upsert_definition", {
      slug: "nocred-def",
      credentials: [{ credential: "api-cred" }],
    });
    assert.equal(noScope.isError, true);
    assert.match(noScope.text, /Missing required scope|insufficient_scope|forbidden/i);

    const oauthCredDef = await mcpCall(h.origin, oauthAdmin, "upsert_definition", {
      slug: "oauth-cred-def",
      credentials: [{ credential: "api-cred" }],
    });
    assert.equal(oauthCredDef.isError, true);
    assert.match(oauthCredDef.text, /OAuth sessions cannot manage native credentials/);
  });

  await t.test("helper-only allowlists require explicit intent on REST and MCP", async () => {
    const key = "helper-policy";
    const builtinTools = ["camelrun.decide"];
    const rejected = await api("PUT", "/v2/agents/" + key, { builtinTools });
    assert.equal(rejected.status, 400);
    assert.match(rejected.text, /disable files and bash/);
    const created = await mcpCall(h.origin, apiKey, "upsert_agent", { key, builtins: ["codemode"], builtinTools });
    assert.equal(created.isError, false, created.text);
    assert.deepEqual(created.json.builtinTools, builtinTools);
    const patch = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: key, builtins: ["files", "bash"], builtinTools: ["camelrun.extract"],
    });
    assert.equal(patch.isError, true);
    assert.match(patch.text, /disable files and bash/);
    const cleared = await api("PUT", "/v2/agents/" + key, { builtinTools: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.builtinTools, null);
  });

  await t.test("upsert_agent, start_agent, configure_agent, get_agent parity + CAS + OAuth rules", async () => {
    const upserted = await mcpCall(h.origin, apiKey, "upsert_agent", {
      key: "full-agent",
      ifNoneMatch: "*",
      thinkingLevel: "medium",
      toolIdentity: { subject: "agent-sub", context: { team: "core" } },
      builtinTools: ["bash", "files", "history"],
      builtins: ["bash", "files", "web_search", "web_fetch", "history"],
      network: { allowedHosts: ["api.example.com", "github.com", "api.github.com"], packageManagers: false },
      webTools: { search: { allowedDomains: ["example.com"] }, fetch: { blockedDomains: ["bad.example"] } },
      approvalRequired: ["bash"],
      memoryStores: [`agent:mem-alias-host`, { storeId: memStoreId, access: "read_write" }],
      historyStores: [{ storeId: histStoreId, access: "read_write" }],
      browser: { provider: "cdp" },
      search: { provider: "brave" },
      workspace: { readOnly: true, readOnlyPaths: ["/app"], sessionDir: true, memoryDir: true },
      sandbox: { idleTimeoutSeconds: 180, prewarm: "never" },
      delegateRoster: { definitions: ["child-worker"], inline: null },
      delegate: { maxParallel: 2 },
      workflowRoster: { definitions: ["child-worker"], inline: null },
      verify: { command: "echo ok", env: { A_VER: "AGENT_VERIFY_SECRET" } },
      dreaming: { enabled: true, idleSeconds: 90, instructions: "Dream crisp", budgetUsd: 0.4 },
      tools: [{ name: "ui_tool", client: true }],
      credentials: [{ credential: "api-cred" }],
      githubRepos: [{ url: "https://github.com/acme/widgets", credential: "gh-cred", readOnly: true }],
      spendLimitUsd: 5,
    });
    assert.equal(upserted.isError, false, upserted.text);
    assert.equal(upserted.json.agentToken, undefined, "agentToken must never be returned over MCP");
    assert.equal(upserted.json.engine, "pi");
    assert.equal(upserted.json.effectiveModel, "mock/default");
    assert.equal(upserted.json.sandbox.prewarm, "never");
    assert.equal(upserted.json.sandbox.idleTimeoutSeconds, 180);

    // ifNoneMatch: "*" blocks second create on API key.
    const dupAgent = await mcpCall(h.origin, apiKey, "upsert_agent", { key: "full-agent", ifNoneMatch: "*", instructions: "dup" });
    assert.equal(dupAgent.isError, true);
    assert.match(dupAgent.text, /agent_exists|already exists/i);

    // agent:<ref> memory store alias resolved to concrete memstore_... and history store membership synced.
    const mcpView = await mcpCall(h.origin, apiKey, "get_agent", { agent: "full-agent" });
    const restView = await api("GET", "/v2/agents/full-agent");
    assert.equal(mcpView.isError, false, mcpView.text);
    assert.equal(restView.status, 200, restView.text);
    assert.deepEqual(mcpView.json, restView.json, "get_agent matches GET /v2/agents/:idOrKey view");
    assert.equal(mcpView.json.model, "camelrun/default");
    assert.equal(mcpView.json.thinkingLevel, "medium");
    assert.equal(mcpView.json.verify.env.A_VER, "***");
    assert.equal(mcpView.json.tools[0].client, true);
    assert.deepEqual(mcpView.json.dreaming, { enabled: true, idleSeconds: 90, instructions: "Dream crisp", budgetUsd: 0.4 });
    assert.ok(mcpView.json.memoryStores.every((b: any) => b.storeId.startsWith("memstore_")), JSON.stringify(mcpView.json.memoryStores));

    const histAgents = await api("GET", `/v2/history-stores/${histStoreId}/agents`);
    assert.equal(histAgents.status, 200);
    assert.ok(histAgents.json.agents.some((row: any) => row.agentId === upserted.json.id));

    // Re-upserting with verify: "***" restores secret cleanly, and configure_agent updates & preserves secrets.
    const cfgPatch = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: "full-agent",
      thinkingLevel: "high",
      verify: { command: "echo ok", env: { A_VER: "***" } },
      dreaming: { enabled: false, idleSeconds: 60, instructions: "Patched dream", budgetUsd: 0.5 },
      tools: [{ name: "ui_tool", client: true }, { name: "ui_tool_2", client: true }],
      githubRepos: [{ url: "https://github.com/acme/widgets", credential: "gh-cred", readOnly: false }],
    });
    assert.equal(cfgPatch.isError, false, cfgPatch.text);
    assert.equal(cfgPatch.json.thinkingLevel, "high");
    assert.equal(cfgPatch.json.verify.env.A_VER, "***");
    assert.equal(cfgPatch.json.tools.length, 2);
    assert.deepEqual(cfgPatch.json.dreaming, { enabled: false, idleSeconds: 60, instructions: "Patched dream", budgetUsd: 0.5 });

    // configure_agent CAS preconditions: expectedModel and expectedSpendLimitUsd.
    const missingModelCas = await mcpCall(h.origin, apiKey, "configure_agent", { agent: "full-agent", expectedModel: "mock/default" });
    assert.equal(missingModelCas.isError, true);
    const badModelCas = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: "full-agent",
      model: "mock/echo",
      expectedModel: "wrong/model",
    });
    assert.equal(badModelCas.isError, true);
    assert.match(badModelCas.text, /model_changed|changed|mismatch/i);
    const okModelCas = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: "full-agent",
      model: "mock/echo",
      expectedModel: "camelrun/default",
    });
    assert.equal(okModelCas.isError, false, okModelCas.text);
    assert.equal(okModelCas.json.changed, true);
    assert.equal(okModelCas.json.model, "mock/echo");

    const badSpendCas = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: "full-agent",
      spendLimitUsd: 9,
      expectedSpendLimitUsd: 99,
    });
    assert.equal(badSpendCas.isError, true);
    assert.match(badSpendCas.text, /spend_limit_changed|changed/i);
    const okSpendCas = await mcpCall(h.origin, apiKey, "configure_agent", {
      agent: "full-agent",
      spendLimitUsd: 9,
      expectedSpendLimitUsd: 5,
    });
    assert.equal(okSpendCas.isError, false, okSpendCas.text);
    assert.equal(okSpendCas.json.changed, true);
    assert.equal(okSpendCas.json.spendLimitUsd, 9);

    // start_agent with full config + ifNoneMatch: "*".
    const started = await mcpCall(h.origin, apiKey, "start_agent", {
      key: "started-cfg-agent",
      ifNoneMatch: "*",
      message: "Hello!",
      thinkingLevel: "low",
      builtinTools: ["files"],
      approvalRequired: ["files"],
      tools: [{ name: "ping", client: true }],
      dreaming: { enabled: true, idleSeconds: 100, instructions: "Start dream", budgetUsd: 0.1 },
      waitSeconds: 20,
    });
    assert.equal(started.isError, false, started.text);
    assert.equal(started.json.agent.key, "started-cfg-agent");
    assert.equal(started.json.agent.agentToken, undefined);

    const startDup = await mcpCall(h.origin, apiKey, "start_agent", {
      key: "started-cfg-agent",
      ifNoneMatch: "*",
      message: "Should fail",
    });
    assert.equal(startDup.isError, true);
    assert.match(startDup.text, /agent_exists|already exists/i);

    // OAuth restrictions: native credentials blocked, credential-bearing definition blocked, ifNoneMatch honored.
    const oauthUpsertCred = await mcpCall(h.origin, oauthAdmin, "upsert_agent", {
      key: "oauth-native-cred",
      credentials: [{ credential: "api-cred" }],
    });
    assert.equal(oauthUpsertCred.isError, true);
    assert.match(oauthUpsertCred.text, /OAuth sessions cannot manage native credentials/);

    const oauthCfgCred = await mcpCall(h.origin, oauthAdmin, "configure_agent", {
      agent: "full-agent",
      credentials: [{ credential: "api-cred" }],
    });
    assert.equal(oauthCfgCred.isError, true);
    assert.match(oauthCfgCred.text, /OAuth sessions cannot manage native credentials/);

    const oauthFromCredDef = await mcpCall(h.origin, oauthAdmin, "upsert_agent", {
      key: "oauth-from-cred-def",
      definition: "full-def",
    });
    assert.equal(oauthFromCredDef.isError, true);
    assert.match(oauthFromCredDef.text, /attaches credentials/);

    const oauthCreateOnce = await mcpCall(h.origin, oauthAdmin, "upsert_agent", {
      key: "oauth-once-agent",
      ifNoneMatch: "*",
      thinkingLevel: "low",
    });
    assert.equal(oauthCreateOnce.isError, false, oauthCreateOnce.text);
    const oauthCreateDup = await mcpCall(h.origin, oauthAdmin, "upsert_agent", {
      key: "oauth-once-agent",
      ifNoneMatch: "*",
    });
    assert.equal(oauthCreateDup.isError, true);
    assert.match(oauthCreateDup.text, /agent_exists|already exists/i);

    // OAuth githubRepos[].credential: team admin OAuth allowed, team member OAuth denied.
    const adminGh = await mcpCall(h.origin, oauthAdmin, "configure_agent", {
      agent: "oauth-once-agent",
      githubRepos: [{ url: "https://github.com/acme/admin-repo", credential: "gh-cred" }],
    });
    assert.equal(adminGh.isError, false, adminGh.text);

    const memberGh = await mcpCall(h.origin, oauthMember, "configure_agent", {
      agent: "oauth-once-agent",
      githubRepos: [{ url: "https://github.com/acme/member-repo", credential: "gh-cred" }],
    });
    assert.equal(memberGh.isError, true);
    assert.match(memberGh.text, /team admin|forbidden/i);

    const noScopeAgentCred = await mcpCall(h.origin, noCredKey, "upsert_agent", {
      key: "nocred-agent",
      credentials: [{ credential: "api-cred" }],
    });
    assert.equal(noScopeAgentCred.isError, true);
    assert.match(noScopeAgentCred.text, /Missing required scope|insufficient_scope|forbidden/i);
  });

  await t.test("list_agents and definition_agents support order, keep failures24h, and bound replies <= 40 KB", async () => {
    const boundDef = await mcpCall(h.origin, apiKey, "upsert_definition", { slug: "bound-list-def", instructions: "list" });
    assert.equal(boundDef.isError, false, boundDef.text);

    const totalSeeded = 135;
    const now = Date.now();
    for (let i = 0; i < totalSeeded; i++) {
      const id = `agt_bound_${String(i).padStart(4, "0")}_${crypto.randomUUID().slice(0, 6)}`;
      await tenant.upsertAgentIndex({
        id,
        key: `bound-key-${String(i).padStart(3, "0")}-${"x".repeat(60)}`,
        tokenHash: await sha256Hex(`tok-${i}`),
        sealedToken: "sealed",
        model: "camelrun/default",
        repoId: null,
        definitionSlug: "bound-list-def",
        branch: "refs/heads/main",
      });
    }
    // Bump the earliest agent in ID order so recent vs id differ cleanly.
    const orderedById = await mcpCall(h.origin, apiKey, "list_agents", {
      limit: 20,
      order: "id",
      definitionId: "bound-list-def",
    });
    assert.equal(orderedById.isError, false, orderedById.text);
    const ids = (orderedById.json.agents as Array<{ id: string }>).map((a) => a.id);
    assert.deepEqual(ids, [...ids].sort(), "order='id' must sort ascending by agent id");
    assert.ok(orderedById.json.failures24h !== undefined, "failures24h preserved on list_agents");
    const listKeys = Object.keys(orderedById.json);
    assert.ok(listKeys.indexOf("failures24h") < listKeys.indexOf("agents"), "metadata keys precede agents");
    assert.ok(listKeys.indexOf("total") < listKeys.indexOf("agents"), "total precedes agents");

    // Touch an item that was not last updated, then compare order=recent vs order=id.
    const lastIdKey = orderedById.json.agents[0].key as string;
    await tenant.upsertAgentIndex({
      id: orderedById.json.agents[0].id,
      key: lastIdKey,
      tokenHash: await sha256Hex("tok-bump"),
      sealedToken: "sealed",
      model: "mock/default",
      repoId: null,
      definitionSlug: "bound-list-def",
      branch: `refs/heads/bump-${now}`,
    });
    const orderedByRecent = await mcpCall(h.origin, apiKey, "list_agents", {
      limit: 20,
      order: "recent",
      definitionId: "bound-list-def",
    });
    assert.equal(orderedByRecent.json.agents[0].key, lastIdKey);

    // Bounded <= 40 KB valid JSON across limit=200 + cursor traversal for both list_agents and definition_agents.
    const collected = new Set<string>();
    let cursor: string | undefined;
    for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
      const page = await mcpCall(h.origin, apiKey, "definition_agents", {
        definitionId: "bound-list-def",
        limit: 200,
        order: "id",
        ...(cursor ? { cursor } : {}),
      });
      assert.equal(page.isError, false, page.text);
      assert.ok(Buffer.byteLength(page.text, "utf8") <= 40_000, `page ${pageIdx} exceeded 40 KB: ${Buffer.byteLength(page.text, "utf8")}`);
      assert.ok(page.json.failures24h !== undefined, "definition_agents keeps failures24h");
      const defKeys = Object.keys(page.json);
      assert.ok(defKeys.indexOf("definitionId") < defKeys.indexOf("agents"));
      for (const item of page.json.agents as Array<{ id: string }>) {
        assert.ok(!collected.has(item.id), `duplicate item across bounded cursor pages: ${item.id}`);
        collected.add(item.id);
      }
      if (pageIdx === 0) assert.equal(page.json.truncated, true, "first 200-item page expected to truncate under 40 KB");
      cursor = page.json.nextCursor;
      if (!cursor) break;
    }
    assert.equal(collected.size, totalSeeded, "all seeded definition agents reachable across bounded pages");

    const boundedList = await mcpCall(h.origin, apiKey, "list_agents", { limit: 200, order: "id" });
    assert.equal(boundedList.isError, false, boundedList.text);
    assert.ok(Buffer.byteLength(boundedList.text, "utf8") <= 40_000, `list_agents exceeded 40 KB: ${Buffer.byteLength(boundedList.text, "utf8")}`);
    assert.equal(boundedList.json.truncated, true);
    assert.ok(typeof boundedList.json.nextCursor === "string" && boundedList.json.nextCursor.length > 0);

    // Per-agent OAuth tokens are rejected at tenant Hosted MCP (/mcp).
    const perAgentOAuth = await seedAndExchangeOAuthToken(h.mf, h.origin, {
      tenantId,
      accountId: founder,
      resource: `${h.origin}/v2/agents/full-agent/mcp`,
    });
    const refusedTenant = await mcpCall(h.origin, perAgentOAuth, "whoami", {});
    assert.equal(refusedTenant.httpStatus, 401);
  });
});

test("answer_input matches origin/next trustedResponder across API keys, tenant-wide OAuth, actor inputs, and per-agent OAuth", async () => {
  try {
    registerHooks({
      resolve(specifier, ctx, next) {
        if (specifier.startsWith("cloudflare:")) {
          return {
            url: "data:text/javascript,export class DurableObject{};export class WorkerEntrypoint{};export class WorkflowEntrypoint{};export class RpcTarget{};",
            shortCircuit: true,
          };
        }
        return next(specifier, ctx);
      },
    });
  } catch {
    // Already registered in this process.
  }

  const { createTenantMcpServer, serveHostedTenantMcp } = await import("../worker/src/hosted-mcp.ts");
  const r2Store = new Map<string, string>();
  const respondCalls: Array<{ inputId: string; actor?: string; trustedResponder: boolean }> = [];

  const apiToken = "cr_live_tnt_test.secret";
  const tenantOAuthToken = "aro_tenant_wide_token";
  const agentOAuthToken = "aro_per_agent_token";
  const tenantGrantId = "oag_tenant";
  const agentGrantId = "oag_agent";

  r2Store.set(`oauth/tokens/${await sha256Hex(tenantOAuthToken)}.json`, JSON.stringify({
    kind: "access",
    tokenHash: await sha256Hex(tenantOAuthToken),
    tenantId: "tnt_1",
    grantId: tenantGrantId,
    clientId: "mcp_client",
    clientKind: "codex",
    scope: "mcp",
    resource: "https://run.camelai.com/mcp",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  }));
  r2Store.set(`oauth/grants/tnt_1/${tenantGrantId}.json`, JSON.stringify({
    id: tenantGrantId,
    tenantId: "tnt_1",
    clientId: "mcp_client",
    clientKind: "codex",
    clientName: "Codex",
    scope: "mcp",
    resource: "https://run.camelai.com/mcp",
    revokedAt: null,
    createdAt: Date.now(),
  }));

  r2Store.set(`oauth/tokens/${await sha256Hex(agentOAuthToken)}.json`, JSON.stringify({
    kind: "access",
    tokenHash: await sha256Hex(agentOAuthToken),
    tenantId: "tnt_1",
    grantId: agentGrantId,
    clientId: "mcp_client",
    clientKind: "codex",
    scope: "mcp",
    resource: "https://run.camelai.com/v2/agents/a1/mcp",
    createdAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  }));
  r2Store.set(`oauth/grants/tnt_1/${agentGrantId}.json`, JSON.stringify({
    id: agentGrantId,
    tenantId: "tnt_1",
    clientId: "mcp_client",
    clientKind: "codex",
    clientName: "Codex",
    scope: "mcp",
    resource: "https://run.camelai.com/v2/agents/a1/mcp",
    revokedAt: null,
    createdAt: Date.now(),
  }));

  const fakeEnv: any = {
    PUBLIC_ORIGIN: "https://run.camelai.com",
    DEFAULT_MODEL: "mock/default",
    MEDIA_BUCKET: {
      async get(key: string) {
        const val = r2Store.get(key);
        if (!val) return null;
        return { etag: "etag-1", async json() { return JSON.parse(val); } };
      },
      async put(key: string, val: string) {
        r2Store.set(key, val);
        return { etag: "etag-2" };
      },
    },
    TENANT_DO: {
      idFromName: () => ({ toString: () => "t" }),
      get: () => ({
        verifyApiKey: async () => ({
          id: "key_1", tenantId: "tnt_1", name: "k", keyPrefix: "cr_live_tnt_test", scopes: ["*"], createdAt: 1, revokedAt: null,
        }),
        checkOAuthAccess: async () => true,
        resolveAgent: async () => ({ id: "agt_1", key: "a1", model: "mock/default", branch: "refs/heads/main" }),
      }),
    },
    AGENT_DO: {
      idFromName: () => ({ toString: () => "a" }),
      get: () => ({
        respondToInput: async (inputId: string, body: { actor?: string }, trustedResponder = false) => {
          respondCalls.push({ inputId, actor: body?.actor, trustedResponder });
          return {
            id: "run_1", status: "completed", model: "mock/default", text: "resumed",
            toolCalls: [], usage: {}, costUsd: 0, createdAt: Date.now(), updatedAt: Date.now(),
          };
        },
        getRun: async () => ({
          id: "run_1", status: "completed", model: "mock/default", text: "resumed",
          toolCalls: [], usage: {}, costUsd: 0, createdAt: Date.now(), updatedAt: Date.now(),
        }),
        getEvents: async () => ({ nextAfter: 0, events: [] }),
        listRunFiles: async () => [],
      }),
    },
  };

  const invoke = (token: string, extraArgs: Record<string, unknown> = {}) =>
    serveHostedTenantMcp(new Request("https://run.camelai.com/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: MCP_ACCEPT },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "answer_input", arguments: { agent: "a1", inputId: "inp_1", approved: true, wait: false, ...extraArgs } },
      }),
    }), fakeEnv, { waitUntil() {} });

  const resApi = await invoke(apiToken);
  assert.equal(resApi.status, 200);
  assert.notEqual(((await resApi.json()) as any).result?.isError, true);

  const resTenantOAuth = await invoke(tenantOAuthToken);
  assert.equal(resTenantOAuth.status, 200);
  assert.notEqual(((await resTenantOAuth.json()) as any).result?.isError, true);

  const resApiActor = await invoke(apiToken, { actor: "alice" });
  assert.equal(resApiActor.status, 200);
  assert.notEqual(((await resApiActor.json()) as any).result?.isError, true);

  const resOAuthActor = await invoke(tenantOAuthToken, { actor: "alice" });
  assert.equal(resOAuthActor.status, 200);
  const oAuthActorPayload = (await resOAuthActor.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  assert.equal(oAuthActorPayload.result?.isError, true);
  assert.match(oAuthActorPayload.result?.content?.[0]?.text ?? "", /tenant credential/i);

  const resAgentOAuth = await invoke(agentOAuthToken);
  assert.equal(resAgentOAuth.status, 401);

  // Direct createTenantMcpServer OAuth session (no session.trustedResponder field) also stays trusted without actor.
  const directServer = createTenantMcpServer(fakeEnv, { waitUntil() {} }, {
    publicOrigin: "https://run.camelai.com",
    auth: { kind: "oauth", tenantId: "tnt_1", keyId: tenantGrantId, scopes: ["agents", "mcp"] },
    runCreds: { kind: "oauth", tenantId: "tnt_1", grantId: tenantGrantId },
  });
  const directTransport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await directServer.connect(directTransport);
  try {
    const directRes = await directTransport.handleRequest(new Request("https://run.camelai.com/v2/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: MCP_ACCEPT },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "answer_input", arguments: { agent: "a1", inputId: "inp_2", approved: true, wait: false } },
      }),
    }));
    assert.equal(directRes.status, 200);
    assert.notEqual(((await directRes.json()) as any).result?.isError, true);
  } finally {
    await directTransport.close();
    await directServer.close();
  }

  assert.deepEqual(respondCalls, [
    { inputId: "inp_1", actor: undefined, trustedResponder: true },
    { inputId: "inp_1", actor: undefined, trustedResponder: true },
    { inputId: "inp_1", actor: "alice", trustedResponder: true },
    { inputId: "inp_2", actor: undefined, trustedResponder: true },
  ]);
});
