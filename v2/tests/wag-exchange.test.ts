/**
 * Workload authorization grants end to end (credentials/wag-exchange.ts): discovery of an MCP server's authorization
 * server, the jwt-bearer exchange, the token cache per (credential, agent), renewal after a 401, the backoff after a
 * refusal and the named failures, against a local mock authorization server that runs Anthropic's checks of a grant
 * (iss via discovery, signature and alg, typ, aud, nbf/exp, resource, aud_tenant, caller, scope, jti replay).
 * Nothing external is called; keys are generated here.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from "jose";
import { unstable_startWorker } from "wrangler";
import { BACKOFF_BASE_MS, JWT_BEARER_GRANT, WagTokenBroker, discoverWag, exchangeWagGrant, type VaultWagTokenRequest } from "../worker/src/credentials/wag-exchange.ts";
import { rosterChildKey } from "../worker/src/lib/delegate-roster.ts";
import { discoverMcpTools, invokeMcpTool } from "../worker/src/mcp.ts";
import type { AgentConfig } from "../worker/src/types.ts";
import { wagJwks } from "../worker/src/wag-issuer.ts";
import type { Env } from "../worker/src/types.ts";
import { CamelRun } from "../sdk/src/index.ts";

function keyPair(kid: string) {
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  return JSON.stringify({ ...jwk, kid });
}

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

const body = (req: IncomingMessage) => new Promise<string>((resolve) => {
  const chunks: Buffer[] = [];
  req.on("data", (c) => chunks.push(c as Buffer));
  req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
});
const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(value));
};

/** What the mock AS trusts and how it behaves. */
interface Registration {
  issuer: string;
  audTenant: string | null;
  resource: string;
  allowedScopes: string[];
  /** Keys: from the issuer's discovery document (`discovery`), or given. */
  keys: "discovery" | JWTVerifyGetKey;
}

/**
 * A mock MCP authorization server and MCP server on one port: `/as` is the AS (issuer `<base>/as`), `/mcp/<name>` an
 * MCP server whose protected resource metadata names the AS and that accepts only tokens the AS issued for it.
 */
class MockWorld {
  server!: Server;
  base = "";
  registrations = new Map<string, Registration>();
  /** Per resource: refuse (`invalid_grant`), be down (503), or issue. */
  mode = new Map<string, "issue" | "refuse" | "down">();
  expiresIn = 300;
  seenJti = new Set<string>();
  grants: Array<{ resource: string; header: Record<string, unknown>; claims: Record<string, unknown>; scope: string | null; outcome: string }> = [];
  issued = new Map<string, string>(); // token → resource
  revoked = new Set<string>();
  mcpRequests: Array<{ path: string; method: string; authorization: string | null }> = [];
  /** Every request path the world saw (method and path). */
  seen: string[] = [];
  /** Per path: a handler that answers instead of the default (redirects, stalls, oversize bodies, HTML pages). */
  overrides = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>();
  private count = 0;

  get asIssuer() { return `${this.base}/as`; }
  mcpUrl(name: string) { return `${this.base}/mcp/${name}`; }

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res).catch((err) => json(res, 500, { error: "server_error", error_description: String(err) })));
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.base);
    const p = url.pathname;
    this.seen.push(`${req.method} ${p}`);
    const override = this.overrides.get(p);
    if (override) return void (await override(req, res));
    const prm = /^\/\.well-known\/oauth-protected-resource\/mcp\/([a-z0-9-]+)$/.exec(p);
    if (prm) return json(res, 200, { resource: this.mcpUrl(prm[1]!), authorization_servers: [this.asIssuer] });
    if (p === "/.well-known/oauth-authorization-server/as") {
      return json(res, 200, {
        issuer: this.asIssuer, token_endpoint: `${this.base}/as/token`,
        grant_types_supported: [JWT_BEARER_GRANT], authorization_grant_profiles_supported: ["urn:ietf:params:oauth:grant-profile:wag"],
      });
    }
    if (p === "/as/token" && req.method === "POST") return this.token(new URLSearchParams(await body(req)), res, req.headers.authorization ?? null);
    const mcp = /^\/mcp\/([a-z0-9-]+)$/.exec(p);
    if (mcp) return this.mcp(req, res, this.mcpUrl(mcp[1]!), await body(req));
    json(res, 404, { error: "not_found" });
  }

  /** Anthropic's checks of a grant, in their order; any failure is a standard OAuth error. */
  private async token(form: URLSearchParams, res: ServerResponse, clientAuth: string | null): Promise<void> {
    const resource = form.get("resource") ?? "";
    const assertion = form.get("assertion") ?? "";
    const scope = form.get("scope");
    let header: Record<string, unknown> = {};
    let claims: Record<string, unknown> = {};
    try {
      header = decodeProtectedHeader(assertion) as Record<string, unknown>;
      claims = decodeJwt(assertion) as Record<string, unknown>;
    } catch {}
    const record = (outcome: string) => this.grants.push({ resource, header, claims, scope, outcome });
    const refuse = (error: string, why: string) => {
      record(`${error}: ${why}`);
      json(res, 400, { error, error_description: why });
    };
    const mode = this.mode.get(resource) ?? "issue";
    if (mode === "down") {
      record("down");
      return json(res, 503, { error: "temporarily_unavailable" });
    }
    if (form.get("grant_type") !== JWT_BEARER_GRANT) return refuse("unsupported_grant_type", "grant_type");
    if (form.has("client_id") || form.has("client_secret") || clientAuth !== null) return refuse("invalid_request", "no client authentication expected");
    // 1. Issuer: exactly a registered customer issuer.
    const reg = this.registrations.get(String(claims.iss));
    if (!reg) return refuse("invalid_grant", "unknown issuer");
    // 2-5. Signature with the issuer's key by kid (ES256 only), typ, aud, nbf/exp.
    let keys: JWTVerifyGetKey;
    if (reg.keys === "discovery") {
      const meta = await (await fetch(`${reg.issuer}/.well-known/openid-configuration`)).json() as { issuer?: string; jwks_uri?: string };
      if (meta.issuer !== reg.issuer || !meta.jwks_uri) return refuse("invalid_grant", "issuer metadata");
      keys = createRemoteJWKSet(new URL(meta.jwks_uri));
    } else keys = reg.keys;
    try {
      await jwtVerify(assertion, keys, { issuer: reg.issuer, audience: this.asIssuer, algorithms: ["ES256"], typ: "oauth-wag+jwt", requiredClaims: ["exp", "iat", "nbf", "jti", "sub"], clockTolerance: 5 });
    } catch (err) {
      return refuse("invalid_grant", `verification: ${(err as Error).message}`);
    }
    if (typeof claims.aud !== "string") return refuse("invalid_grant", "aud must be one value");
    if (Number(claims.exp) - Number(claims.iat) > 45) return refuse("invalid_grant", "lifetime over 45 s");
    // 6. Resource.
    if (resource !== reg.resource) return refuse("invalid_target", "resource");
    // 7. Our identifier.
    if (reg.audTenant !== null && claims.aud_tenant !== reg.audTenant) return refuse("invalid_grant", "aud_tenant");
    // 8. Caller: iss + sub (recorded); agent_id must agree with sub.
    if (!String(claims.sub).endsWith(`/agent/${String(claims.agent_id)}`)) return refuse("invalid_grant", "sub/agent_id");
    // 9. Scope: the request's, within what this customer may have.
    if (scope && scope.split(" ").some((s) => !reg.allowedScopes.includes(s))) return refuse("invalid_scope", "scope");
    if (scope !== (claims.scope ?? null)) return refuse("invalid_scope", "scope differs from the grant's");
    // 10. Replay.
    if (this.seenJti.has(String(claims.jti))) return refuse("invalid_grant", "jti replay");
    this.seenJti.add(String(claims.jti));
    if (mode === "refuse") return refuse("invalid_grant", "this customer may not use this server");
    const token = `wag-at-${++this.count}-${resource.slice(-6)}`;
    this.issued.set(token, resource);
    record("issued");
    json(res, 200, { access_token: token, token_type: "Bearer", expires_in: this.expiresIn, ...(scope ? { scope } : {}) });
  }

  private mcp(req: IncomingMessage, res: ServerResponse, resource: string, raw: string): void {
    let rpc: { id?: number | string; method?: string } = {};
    try {
      rpc = JSON.parse(raw || "{}");
    } catch {}
    const authorization = req.headers.authorization ?? null;
    this.mcpRequests.push({ path: new URL(req.url ?? "/", this.base).pathname, method: String(rpc.method ?? req.method), authorization });
    const token = authorization?.replace(/^Bearer /, "") ?? "";
    if (this.issued.get(token) !== resource || this.revoked.has(token)) {
      res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${this.base}/.well-known/oauth-protected-resource${new URL(resource).pathname}"` });
      return void res.end();
    }
    if (rpc.id === undefined) {
      res.writeHead(202);
      return void res.end();
    }
    const result = rpc.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "wag-mcp", version: "1" } }
      : rpc.method === "tools/list" ? { tools: [{ name: "tickets", description: "List tickets", inputSchema: { type: "object", properties: {} } }] } : {};
    json(res, 200, { jsonrpc: "2.0", id: rpc.id, result });
  }
}

describe("wag exchange: the broker against a mock authorization server", () => {
  const world = new MockWorld();
  const signer = keyPair("wag-unit");
  const ISSUER = "http://127.0.0.1:1/v2/issuers/iss_0123456789abcdefghijklmnop";
  let docs: Map<string, Record<string, unknown>>;
  let clock: number;
  const env = { WAG_SIGNING_PRIVATE_JWK: signer } as unknown as Env;
  const deps = () => ({ env, get: (ns: string, id: string) => docs.get(`${ns}/${id}`) ?? null, workspace: "wrkspc_tnt_unit", now: () => clock });
  const credential = (id: string, name: string, wag: { scope: string | null; aud_tenant: string | null }) => ({
    credential: {
      id, vault_id: "vlt_1", name: null, metadata: {}, auth_type: "wag", mcp_server_url: world.mcpUrl(name), url_key: world.mcpUrl(name),
      created_at: 1, updated_at: 1, archived_at: null, sealed: null, wag: { ...wag, issuer: ISSUER },
    },
  });
  const req = (credentialId: string, name: string, extra: Partial<VaultWagTokenRequest> = {}): VaultWagTokenRequest => ({
    facade: "cma", credentialId, tenantId: "tnt_unit", urlKey: world.mcpUrl(name),
    caller: { agentId: "agt_session", agentKey: "cma_sesn_01abc", definition: null, parentAgentId: null }, reason: "connect", ...extra,
  });

  before(async () => {
    await world.start();
    world.registrations.set(ISSUER, { issuer: ISSUER, audTenant: "acme", resource: world.mcpUrl("tickets"), allowedScopes: ["tickets:read", "tickets:write"], keys: createLocalJWKSet(wagJwks(env)) });
    clock = Date.now();
    docs = new Map<string, Record<string, unknown>>([
      ["cma.vault_credential/vcrd_t", credential("vcrd_t", "tickets", { scope: "tickets:read", aud_tenant: "acme" })],
      ["cma.vault_credential/vcrd_other", credential("vcrd_other", "other", { scope: null, aud_tenant: null })],
      ["cma.session/sesn_01abc", {
        camelKey: "cma_sesn_01abc", camelAgentId: "agt_session", session: { id: "sesn_01abc", agent: { id: "agent_01coord" } },
        vaults: { ids: ["vlt_1"] }, roster: [{ slug: "cma_sesn_01abc_a0", kind: "agent", agent: { id: "agent_01helper" } }],
      }],
    ]);
  });
  after(() => world.stop());

  it("discovers the resource, the authorization server and its token endpoint", async () => {
    const d = await discoverWag({}, world.mcpUrl("tickets"));
    assert.deepEqual(d, { ok: true, resource: world.mcpUrl("tickets"), asIssuer: world.asIssuer, tokenEndpoint: `${world.base}/as/token` });
  });

  it("exchanges a grant that passes every check, caches the token per agent, and renews after a 401", async () => {
    const broker = new WagTokenBroker();
    const first = await broker.token(deps(), req("vcrd_t", "tickets"));
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(world.grants.at(-1)!.outcome, "issued");
    const g = world.grants.at(-1)!;
    assert.equal(g.claims.agent_id, "agent_01coord", "the session's Managed Agents agent, not camelRun's per-session agent");
    assert.equal(g.claims.workspace, "wrkspc_tnt_unit");
    assert.equal(g.claims.tenant, "iss_0123456789abcdefghijklmnop");
    assert.equal(g.claims.scope, "tickets:read");
    assert.equal(g.scope, "tickets:read");
    assert.equal(g.claims.aud_tenant, "acme");
    // Cached: the same token, no new grant.
    const n = world.grants.length;
    assert.deepEqual(await broker.token(deps(), req("vcrd_t", "tickets")), first);
    assert.equal(world.grants.length, n);
    // A roster thread acts as its own agent: another grant, another token.
    // A roster thread the runtime made for this session (its key a rostered child's key, its parent the session's agent).
    const helper = await broker.token(deps(), req("vcrd_t", "tickets", { caller: { agentId: "agt_child", agentKey: rosterChildKey("cma_sesn_01abc_a0", "sub_0123456789abcdef"), definition: "cma_sesn_01abc_a0", parentAgentId: "agt_session" } }));
    assert.equal(helper.ok, true);
    assert.equal(world.grants.at(-1)!.claims.agent_id, "agent_01helper");
    assert.notEqual(helper.ok && helper.authorization, first.ok && first.authorization);
    // After a 401 with the cached token: a new grant (a new jti), a new token.
    const renewed = await broker.token(deps(), req("vcrd_t", "tickets", { reason: "unauthorized", staleAuthorization: first.ok ? first.authorization : "" }));
    assert.equal(renewed.ok, true);
    assert.notEqual(renewed.ok && renewed.authorization, first.ok && first.authorization);
    // A late 401 for the old token gets the renewed one without another grant.
    const m = world.grants.length;
    assert.deepEqual(await broker.token(deps(), req("vcrd_t", "tickets", { reason: "unauthorized", staleAuthorization: first.ok ? first.authorization : "" })), renewed);
    assert.equal(world.grants.length, m);
    // Shortly before expiry: renewed.
    clock += (world.expiresIn - 30) * 1000;
    const late = await broker.token(deps(), req("vcrd_t", "tickets"));
    assert.equal(world.grants.length, m + 1);
    assert.notEqual(late.ok && late.authorization, renewed.ok && renewed.authorization);
    assert.equal(new Set(world.grants.filter((x) => x.outcome === "issued").map((x) => x.claims.jti)).size, world.grants.filter((x) => x.outcome === "issued").length, "every grant has its own jti");
  });

  it("names a refusal mcp_authentication_failed_error and backs off; an unreachable AS is mcp_connection_failed_error", async () => {
    const broker = new WagTokenBroker();
    // Refused by the AS (an unknown issuer here: this credential's resource is not registered for it).
    world.mode.set(world.mcpUrl("other"), "refuse");
    const n = world.grants.length;
    const refused = await broker.token(deps(), req("vcrd_other", "other"));
    assert.deepEqual(refused.ok ? null : refused.code, "mcp_authentication_failed_error");
    assert.match(refused.ok ? "" : refused.message, /invalid_target|invalid_grant/);
    assert.equal(world.grants.length, n + 1);
    // In the backoff: no grant is sent, the same name.
    const again = await broker.token(deps(), req("vcrd_other", "other"));
    assert.equal(again.ok ? null : again.code, "mcp_authentication_failed_error");
    assert.match(again.ok ? "" : again.message, /no new grant is sent until/);
    assert.equal(world.grants.length, n + 1);
    // After the backoff: one more try, refused again, a longer pause.
    clock += BACKOFF_BASE_MS + 1;
    await broker.token(deps(), req("vcrd_other", "other"));
    assert.equal(world.grants.length, n + 2);
    clock += BACKOFF_BASE_MS + 1;
    await broker.token(deps(), req("vcrd_other", "other"));
    assert.equal(world.grants.length, n + 2, "the second pause is twice as long");
    // Down (503): connection failed, and no backoff.
    world.mode.set(world.mcpUrl("tickets"), "down");
    const down = await broker.token(deps(), req("vcrd_t", "tickets"));
    assert.equal(down.ok ? null : down.code, "mcp_connection_failed_error");
    const k = world.grants.length;
    await broker.token(deps(), req("vcrd_t", "tickets"));
    assert.equal(world.grants.length, k + 1);
    world.mode.set(world.mcpUrl("tickets"), "issue");
    // Unreachable metadata: connection failed.
    docs.set("cma.vault_credential/vcrd_gone", { credential: { ...(credential("vcrd_gone", "x", { scope: null, aud_tenant: null }).credential), mcp_server_url: "http://127.0.0.1:9/mcp", url_key: "http://127.0.0.1:9/mcp" } });
    const gone = await broker.token(deps(), { ...req("vcrd_gone", "x"), urlKey: "http://127.0.0.1:9/mcp" });
    assert.equal(gone.ok ? null : gone.code, "mcp_connection_failed_error");
  });

  it("refuses any agent that names a session's roster definition without being the runtime's child of that session (impersonation)", async () => {
    const broker = new WagTokenBroker();
    const n = world.grants.length;
    const childKey = rosterChildKey("cma_sesn_01abc_a0", "sub_0123456789abcdef");
    const impostors: Array<VaultWagTokenRequest["caller"]> = [
      // A native agent a user put with the roster definition (PUT /v2/agents/any { definition }): no parent.
      { agentId: "agt_evil", agentKey: "any-key", definition: "cma_sesn_01abc_a0", parentAgentId: null },
      // The same, under a key shaped like the session's (keys are the user's to choose).
      { agentId: "agt_evil", agentKey: "cma_sesn_01abc_mine", definition: "cma_sesn_01abc_a0", parentAgentId: null },
      // A user-chosen key shaped like a rostered child's, still without a parent (the public API cannot set one).
      { agentId: "agt_evil", agentKey: childKey, definition: "cma_sesn_01abc_a0", parentAgentId: null },
      // A child another agent delegated to the definition: its parent is not the session's agent.
      { agentId: "agt_kid", agentKey: childKey, definition: "cma_sesn_01abc_a0", parentAgentId: "agt_some_other_agent" },
      // The session's agent as parent, but a key that is not a child of that definition.
      { agentId: "agt_kid", agentKey: "cma_sesn_01abc_a0", definition: "cma_sesn_01abc_a0", parentAgentId: "agt_session" },
      { agentId: "agt_kid", agentKey: rosterChildKey("cma_sesn_01abc_a9", "sub_0123456789abcdef"), definition: "cma_sesn_01abc_a0", parentAgentId: "agt_session" },
      // A definition the session's roster does not have.
      { agentId: "agt_kid", agentKey: rosterChildKey("cma_sesn_01abc_a9", "sub_0123456789abcdef"), definition: "cma_sesn_01abc_a9", parentAgentId: "agt_session" },
      // The session's key with a parent: not the session's own agent.
      { agentId: "agt_session", agentKey: "cma_sesn_01abc", definition: null, parentAgentId: "agt_x" },
    ];
    for (const caller of impostors) {
      const res = await broker.token(deps(), req("vcrd_t", "tickets", { caller }));
      assert.equal(res.ok ? null : res.code, "mcp_authentication_failed_error", JSON.stringify(caller));
    }
    assert.equal(world.grants.length, n, "no grant was signed or sent for an impostor");
  });

  it("signs only for agents of a session that uses the credential's vault, and only for the credential's URL", async () => {
    const broker = new WagTokenBroker();
    const n = world.grants.length;
    const bad = [
      req("vcrd_t", "tickets", { caller: { agentId: "agt_other", agentKey: "cma_sesn_01abc", definition: null, parentAgentId: null } }),
      req("vcrd_t", "tickets", { caller: { agentId: "agt_x", agentKey: "plain-agent", definition: null, parentAgentId: null } }),
      req("vcrd_t", "tickets", { caller: { agentId: "agt_x", agentKey: "cma_sesn_01zzz", definition: null, parentAgentId: null } }),
      req("vcrd_t", "other"),
      req("vcrd_missing", "tickets"),
    ];
    for (const r of bad) {
      const res = await broker.token(deps(), r);
      assert.equal(res.ok ? null : res.code, "mcp_authentication_failed_error", JSON.stringify(r.caller));
    }
    assert.equal(world.grants.length, n, "no grant was signed or sent");
  });
});

describe("wag exchange: hardening (timeouts, size caps, SSRF, redirects, discovery fallbacks, both MCP clients)", () => {
  const world = new MockWorld();
  const signer = keyPair("wag-hard");
  const ISSUER = "http://127.0.0.1:1/v2/issuers/iss_hardhardhardhardhardhardha";
  const env = { WAG_SIGNING_PRIVATE_JWK: signer } as unknown as Env;
  let docs: Map<string, Record<string, unknown>>;
  let clock: number;
  const deps = (over: Partial<{ env: Env }> = {}) => ({ env: over.env ?? env, get: (ns: string, id: string) => docs.get(`${ns}/${id}`) ?? null, workspace: "wrkspc_tnt_h", now: () => clock });
  /** A wag credential (and its registration at the AS) for MCP server `name`. */
  const add = (name: string, opts: { url?: string; expiresIn?: number } = {}) => {
    const url = opts.url ?? world.mcpUrl(name);
    docs.set(`cma.vault_credential/vcrd_${name}`, { credential: {
      id: `vcrd_${name}`, vault_id: "vlt_h", name: null, metadata: {}, auth_type: "wag", mcp_server_url: url, url_key: url.replace(/\/+$/, ""),
      created_at: 1, updated_at: 1, archived_at: null, sealed: null, wag: { scope: null, aud_tenant: null, issuer: ISSUER },
    } });
    return url;
  };
  const caller = { agentId: "agt_h", agentKey: "cma_sesn_01hard", definition: null, parentAgentId: null };
  const req = (name: string, url = world.mcpUrl(name)): VaultWagTokenRequest => ({
    facade: "cma", credentialId: `vcrd_${name}`, tenantId: "tnt_h", urlKey: url.replace(/\/+$/, ""), caller, reason: "connect",
  });
  const codeOf = (r: { ok: boolean; code?: string }) => (r.ok ? "ok" : r.code);
  const grantsFor = (name: string) => world.grants.filter((g) => g.resource === world.mcpUrl(name)).length;
  /** PRM for `name` naming the authorization server `asPath` (default the world's). */
  const prm = (name: string, value: Record<string, unknown>) =>
    world.overrides.set(`/.well-known/oauth-protected-resource/mcp/${name}`, (_q, r) => json(r, 200, value));
  const asMeta = (path: string, meta: Record<string, unknown>) => world.overrides.set(path, (_q, r) => json(r, 200, meta));
  const big = (status: number) => (_q: IncomingMessage, r: ServerResponse) => {
    r.writeHead(status, { "content-type": "text/html" });
    r.end("x".repeat(100 * 1024));
  };
  const redirect = (status: number) => (_q: IncomingMessage, r: ServerResponse) => {
    r.writeHead(status, { location: "https://example.com/elsewhere" });
    r.end();
  };

  before(async () => {
    await world.start();
    world.registrations.set(ISSUER, { issuer: ISSUER, audTenant: null, resource: "", allowedScopes: [], keys: createLocalJWKSet(wagJwks(env)) });
    clock = Date.now();
    docs = new Map([["cma.session/sesn_01hard", { camelKey: "cma_sesn_01hard", camelAgentId: "agt_h", session: { id: "sesn_01hard", agent: { id: "agent_01hard" } }, vaults: { ids: ["vlt_h"] } }]]);
  });
  after(() => world.stop());
  /** The mock AS accepts this credential's resource. */
  const accept = (resource: string) => world.registrations.set(ISSUER, { ...world.registrations.get(ISSUER)!, resource });

  it("a stalled body, a dropped connection or an oversized 5xx is transient; an oversized 200 is a refusal", async () => {
    const d = { resource: world.mcpUrl("t"), asIssuer: world.asIssuer, tokenEndpoint: `${world.base}/stall` };
    world.overrides.set("/stall", (_q, r) => {
      r.writeHead(200, { "content-type": "application/json" });
      r.write('{"access_token":"');
      // …and nothing more: the body never ends.
    });
    const t0 = Date.now();
    const stalled = await exchangeWagGrant({}, d, "g", null, { budget: AbortSignal.timeout(400) });
    assert.equal(stalled.ok ? "ok" : stalled.kind, "transient", JSON.stringify(stalled));
    assert.ok(Date.now() - t0 < 5000, "the body read obeys the deadline");
    world.overrides.set("/drop", (_q, r) => {
      r.writeHead(200, { "content-type": "application/json" });
      r.write('{"access_token":"');
      setTimeout(() => r.socket?.destroy(), 20);
    });
    const dropped = await exchangeWagGrant({}, { ...d, tokenEndpoint: `${world.base}/drop` }, "g", null);
    assert.equal(dropped.ok ? "ok" : dropped.kind, "transient", JSON.stringify(dropped));
    for (const status of [502, 503, 429]) {
      world.overrides.set(`/big${status}`, big(status));
      const r = await exchangeWagGrant({}, { ...d, tokenEndpoint: `${world.base}/big${status}` }, "g", null);
      assert.equal(r.ok ? "ok" : r.kind, "transient", `${status}`);
    }
    world.overrides.set("/big200", big(200));
    const huge = await exchangeWagGrant({}, { ...d, tokenEndpoint: `${world.base}/big200` }, "g", null);
    assert.equal(huge.ok ? "ok" : huge.kind, "refused");
    assert.match(huge.ok ? "" : huge.reason, /larger than 65536 bytes/);
  });

  it("an oversized 503 from the token endpoint is mcp_connection_failed_error with no backoff", async () => {
    const url = add("bigdown");
    accept(url);
    world.overrides.set("/as/token", big(503));
    const broker = new WagTokenBroker();
    const first = await broker.token(deps(), req("bigdown"));
    assert.equal(codeOf(first), "mcp_connection_failed_error");
    const before = world.seen.filter((x) => x === "POST /as/token").length;
    assert.equal(codeOf(await broker.token(deps(), req("bigdown"))), "mcp_connection_failed_error");
    assert.equal(world.seen.filter((x) => x === "POST /as/token").length, before + 1, "the next connect tries again");
    world.overrides.delete("/as/token");
  });

  it("refuses unsafe URLs at every step: the MCP URL, the resource, the authorization server, the token endpoint", async () => {
    const seen = world.seen.length;
    const prod = { CAMELFS_BACKEND: "cloudflare" };
    const r1 = await discoverWag(prod, world.mcpUrl("ssrf"));
    assert.match(r1.ok ? "" : r1.reason, /not allowed/);
    assert.equal(world.seen.length, seen, "no request to a URL the guard refuses");
    for (const [name, resource] of [
      ["frag", `${world.mcpUrl("frag")}#x`], ["ui", world.mcpUrl("ui").replace("http://", "http://u:p@")], ["sp", ` ${world.mcpUrl("sp")}`],
      ["tab", `${world.mcpUrl("tab")}\t`], ["ctl", world.mcpUrl("ctl").replace("/mcp/", "/mc\np/")], ["eui", world.mcpUrl("eui").replace("http://", "http://@")],
      ["slash", world.mcpUrl("slash").replace("http://", "http:/")], ["bs", world.mcpUrl("bs").replace("http://", "http:\\\\")],
    ] as const) {
      prm(name, { resource, authorization_servers: [world.asIssuer] });
      const r = await discoverWag({}, world.mcpUrl(name));
      assert.match(r.ok ? "" : r.reason, /resource (has a fragment|has userinfo|has surrounding spaces|has control characters|does not start with http)/, name);
    }
    for (const [name, as, re] of [
      ["as10", "https://10.0.0.1/as", /issuer is not allowed/],
      ["asmeta", "http://169.254.169.254/latest", /issuer is not allowed/],
      ["asui", world.asIssuer.replace("http://", "http://u:p@"), /issuer has userinfo/],
      ["asq", `${world.asIssuer}?`, /issuer has a query/],
      ["ash", `${world.asIssuer}#`, /issuer has a fragment/],
    ] as const) {
      prm(name, { resource: world.mcpUrl(name), authorization_servers: [as] });
      const n = world.seen.length;
      const r = await discoverWag({}, world.mcpUrl(name));
      assert.match(r.ok ? "" : r.reason, re, name);
      assert.ok(world.seen.slice(n).every((x) => !x.includes("/.well-known/oauth-authorization-server") && !x.includes("openid-configuration")), `${name}: no metadata request`);
    }
    // A token endpoint the guard refuses: discovery fails, so no grant is signed.
    const url = add("tokssrf");
    prm("tokssrf", { resource: url, authorization_servers: [`${world.base}/as3`] });
    asMeta("/.well-known/oauth-authorization-server/as3", { issuer: `${world.base}/as3`, token_endpoint: "https://10.1.2.3/token", grant_types_supported: [JWT_BEARER_GRANT] });
    const g = world.grants.length;
    const res = await new WagTokenBroker().token(deps(), req("tokssrf"));
    assert.equal(codeOf(res), "mcp_authentication_failed_error");
    assert.match(res.ok ? "" : res.message, /token_endpoint is not allowed/);
    assert.equal(world.grants.length, g);
  });

  it("follows no redirect (metadata or token endpoint) and caps metadata at 64 KB", async () => {
    prm("redir", { resource: world.mcpUrl("redir"), authorization_servers: [`${world.base}/as4`] });
    for (const p of ["/.well-known/oauth-authorization-server/as4", "/.well-known/openid-configuration/as4", "/as4/.well-known/openid-configuration"]) world.overrides.set(p, redirect(302));
    const r = await discoverWag({}, world.mcpUrl("redir"));
    assert.match(r.ok ? "" : r.reason, /redirect, which is not followed/);
    for (const status of [301, 302, 307, 308]) {
      world.overrides.set(`/tok${status}`, redirect(status));
      const t = await exchangeWagGrant({}, { resource: "x", asIssuer: "y", tokenEndpoint: `${world.base}/tok${status}` }, "g", null);
      assert.match(t.ok ? "" : t.reason, /redirect, which is not followed/, `${status}`);
    }
    prm("bigmeta", { resource: world.mcpUrl("bigmeta"), authorization_servers: [`${world.base}/as5`] });
    for (const p of ["/.well-known/oauth-authorization-server/as5", "/.well-known/openid-configuration/as5", "/as5/.well-known/openid-configuration"]) world.overrides.set(p, big(200));
    const b = await discoverWag({}, world.mcpUrl("bigmeta"));
    assert.match(b.ok ? "" : b.reason, /larger than 65536 bytes/);
  });

  it("discovery falls back past HTML pages to the root document, the 401's resource_metadata and OIDC metadata", async () => {
    // Inserted PRM is an HTML 200 page; the root document describes the origin.
    world.overrides.set("/.well-known/oauth-protected-resource/mcp/fb1", (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<html>hi</html>"); });
    world.overrides.set("/.well-known/oauth-protected-resource", (_q, r) => json(r, 200, { resource: world.base, authorization_servers: [world.asIssuer] }));
    const root = await discoverWag({}, world.mcpUrl("fb1"));
    assert.deepEqual(root.ok && root.resource, world.base);
    world.overrides.delete("/.well-known/oauth-protected-resource");
    // No well-known document at all: the MCP server's 401 names it (and a suffixed parameter name does not count).
    world.overrides.set("/.well-known/oauth-protected-resource/mcp/fb2", (_q, r) => json(r, 404, {}));
    world.overrides.set("/mcp/fb2", (_q, r) => { r.writeHead(401, { "www-authenticate": `Bearer x_resource_metadata="${world.base}/nope"` }); r.end(); });
    const none = await discoverWag({}, world.mcpUrl("fb2"));
    assert.match(none.ok ? "" : none.reason, /publishes no protected resource metadata/);
    world.overrides.set("/mcp/fb2", (_q, r) => { r.writeHead(401, { "www-authenticate": `Bearer realm="x", resource_metadata="${world.base}/prm-fb2"` }); r.end(); });
    world.overrides.set("/prm-fb2", (_q, r) => json(r, 200, { resource: world.mcpUrl("fb2"), authorization_servers: [world.asIssuer] }));
    const viaHeader = await discoverWag({}, world.mcpUrl("fb2"));
    assert.deepEqual(viaHeader.ok && viaHeader.resource, world.mcpUrl("fb2"));
    // The AS: RFC 8414 missing, OIDC inserted an HTML page, OIDC appended is the document.
    prm("fb3", { resource: world.mcpUrl("fb3"), authorization_servers: [`${world.base}/as6`] });
    world.overrides.set("/.well-known/openid-configuration/as6", (_q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<html/>"); });
    asMeta("/as6/.well-known/openid-configuration", { issuer: `${world.base}/as6`, token_endpoint: `${world.base}/as/token`, grant_types_supported: [JWT_BEARER_GRANT] });
    const oidc = await discoverWag({}, world.mcpUrl("fb3"));
    assert.deepEqual(oidc.ok && oidc.asIssuer, `${world.base}/as6`);
    // Refused: another issuer in every document, or no jwt-bearer grant type.
    prm("fb4", { resource: world.mcpUrl("fb4"), authorization_servers: [`${world.base}/as7`] });
    asMeta("/.well-known/oauth-authorization-server/as7", { issuer: `${world.base}/other`, token_endpoint: `${world.base}/as/token`, grant_types_supported: [JWT_BEARER_GRANT] });
    const other = await discoverWag({}, world.mcpUrl("fb4"));
    assert.match(other.ok ? "" : other.reason, /names another issuer/);
    prm("fb5", { resource: world.mcpUrl("fb5"), authorization_servers: [`${world.base}/as8`] });
    asMeta("/.well-known/oauth-authorization-server/as8", { issuer: `${world.base}/as8`, token_endpoint: `${world.base}/as/token`, grant_types_supported: ["authorization_code"] });
    const noJwt = await discoverWag({}, world.mcpUrl("fb5"));
    assert.match(noJwt.ok ? "" : noJwt.reason, /jwt-bearer/);
    // A root-path MCP URL asks for the root document once.
    const n = world.seen.length;
    await discoverWag({}, `${world.base}/`);
    assert.equal(world.seen.slice(n).filter((x) => x === "GET /.well-known/oauth-protected-resource").length, 1);
  });

  it("refuses a token response without a bearer access_token; an expires_in of 0 is not reused", async () => {
    const d = { resource: "r", asIssuer: "a", tokenEndpoint: `${world.base}/tokx` };
    for (const [bodyOut, re] of [[{ access_token: "t", token_type: "mac" }, /not a bearer token/], [{ token_type: "Bearer" }, /no access_token/], [{ access_token: "x".repeat(9000), token_type: "Bearer" }, /no access_token/]] as const) {
      world.overrides.set("/tokx", (_q, r) => json(r, 200, bodyOut));
      const res = await exchangeWagGrant({}, d, "g", null);
      assert.match(res.ok ? "" : res.reason, re);
    }
    const url = add("zero");
    accept(url);
    const prior = world.expiresIn;
    world.expiresIn = 0;
    const broker = new WagTokenBroker();
    const g = grantsFor("zero");
    assert.equal(codeOf(await broker.token(deps(), req("zero"))), "ok");
    assert.equal(codeOf(await broker.token(deps(), req("zero"))), "ok");
    assert.equal(grantsFor("zero"), g + 2, "an already expired token is not served from the cache");
    world.expiresIn = prior;
  });

  it("one exchange at a time per agent and credential; an archived credential's cached token is not served; no key, no grant", async () => {
    const url = add("flight");
    accept(url);
    const broker = new WagTokenBroker();
    const g = grantsFor("flight");
    const [a, b] = await Promise.all([broker.token(deps(), req("flight")), broker.token(deps(), req("flight"))]);
    assert.deepEqual(a, b);
    assert.equal(grantsFor("flight"), g + 1, "single flight");
    const doc = docs.get("cma.vault_credential/vcrd_flight")!;
    docs.set("cma.vault_credential/vcrd_flight", { credential: { ...(doc.credential as object), archived_at: Date.now() } });
    assert.equal(codeOf(await broker.token(deps(), req("flight"))), "mcp_authentication_failed_error");
    docs.set("cma.vault_credential/vcrd_flight", doc);
    // Without a signing key: a connection failure (camelRun's, not the AS's), no backoff, nothing sent.
    const nokey = add("nokey");
    accept(nokey);
    const keyless = new WagTokenBroker();
    const n = world.grants.length;
    const r1 = await keyless.token(deps({ env: {} as Env }), req("nokey"));
    assert.equal(codeOf(r1), "mcp_connection_failed_error");
    assert.match(r1.ok ? "" : r1.message, /cannot sign grants/);
    assert.equal(codeOf(await keyless.token(deps({ env: {} as Env }), req("nokey"))), "mcp_connection_failed_error");
    assert.equal(world.grants.length, n);
  });

  /** An account object stub over a real broker, for the agent-side MCP clients. */
  const tenantDo = (broker: WagTokenBroker) => ({
    TENANT_DO: { idFromName: (n: string) => n, get: () => ({ vaultWagToken: (r: VaultWagTokenRequest) => broker.token(deps(), r) }) },
  }) as unknown as Env;
  const agentWith = (name: string) => ({
    id: "agt_h", key: "cma_sesn_01hard", tenantId: "tnt_h", definition: null,
    mcpServers: [{ name, url: world.mcpUrl(name), vaultWag: { facade: "cma", credentialId: `vcrd_${name}` } }],
  }) as unknown as AgentConfig;

  it("the stateless MCP client reports a wag failure by name, and renews after a 401 on a tool call", async () => {
    // Refused: discovery's named error comes out of discoverMcpTools instead of an empty tool list.
    const locked = add("slocked");
    world.registrations.set(ISSUER, { ...world.registrations.get(ISSUER)!, resource: "nothing-matches" });
    await assert.rejects(discoverMcpTools(tenantDo(new WagTokenBroker()), agentWith("slocked")), (err: unknown) => (err as { code?: string }).code === "mcp_authentication_failed_error");
    assert.ok(locked);
    // Works, then the server revokes the token: the tool call renews and succeeds.
    const url = add("stools");
    accept(url);
    const broker = new WagTokenBroker();
    const env2 = tenantDo(broker);
    const agent = agentWith("stools");
    const tools = await discoverMcpTools(env2, agent);
    assert.deepEqual(tools.map((t) => t.remoteName), ["tickets"]);
    const before = world.mcpRequests.filter((r) => r.path === "/mcp/stools").map((r) => r.authorization);
    world.revoked.add(String(before.at(-1)).replace(/^Bearer /, ""));
    await invokeMcpTool(tools[0]!, {}, { env: env2, agent });
    const calls = world.mcpRequests.filter((r) => r.path === "/mcp/stools" && r.method === "tools/call");
    assert.equal(calls.length, 2, "one 401, one retry");
    assert.notEqual(calls[1]!.authorization, calls[0]!.authorization);
  });
});

describe("wag exchange: a Managed Agents session end to end", () => {
  const ADMIN_SECRET = "test-admin-secret-wag-exchange";
  const world = new MockWorld();
  const signer = keyPair("wag-e2e");
  let tempDir: string;
  let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
  let workerUrl: string;
  let client: Anthropic;
  let apiKey: string;
  const logs: string[] = [];
  const realStdout = process.stdout.write.bind(process.stdout);
  const realStderr = process.stderr.write.bind(process.stderr);

  before(async () => {
    await world.start();
    for (const [stream, real] of [[process.stdout, realStdout], [process.stderr, realStderr]] as const) {
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
        return (real as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write;
    }
    const port = await getFreePort();
    workerUrl = `http://127.0.0.1:${port}`;
    tempDir = mkdtempSync(join(tmpdir(), "camelrun-wag-exchange-"));
    const configPath = join(tempDir, "wrangler.json");
    writeFileSync(configPath, JSON.stringify({
      name: "camelrun-wag-exchange-test",
      main: fileURLToPath(new URL("../worker/src/index.ts", import.meta.url)),
      compatibility_date: "2026-11-05",
      compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
      vars: {
        ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", CAMELFS_URL: "http://127.0.0.1:9", DEFAULT_MODEL: "mock/default",
        WAG_ISSUER_BASE_URL: `${workerUrl}/v2`, WAG_SIGNING_PRIVATE_JWK: signer,
      },
      durable_objects: { bindings: [{ name: "TENANT_DO", class_name: "TenantDO" }, { name: "AGENT_DO", class_name: "AgentDO" }, { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] }, { tag: "v2", new_sqlite_classes: ["VoiceCallDO"] }],
    }));
    worker = await unstable_startWorker({ config: configPath, dev: { persist: false, server: { hostname: "127.0.0.1", port }, logLevel: "none" } });
    for (let i = 0; i < 150 && !(await fetch(`${workerUrl}/healthz`).catch(() => null))?.ok; i++) await new Promise((r) => setTimeout(r, 100));
    apiKey = (await CamelRun.createTenant({ baseUrl: workerUrl, adminKey: ADMIN_SECRET, name: "wag-e2e", initialCreditsUsd: 5 })).apiKey;
    client = new Anthropic({ baseURL: `${workerUrl}/anthropic`, apiKey, maxRetries: 0 });
  });

  after(async () => {
    process.stdout.write = realStdout;
    process.stderr.write = realStderr;
    await worker?.dispose();
    await world.stop();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 20_000): Promise<T> {
    const until = Date.now() + ms;
    for (;;) {
      const v = await probe();
      if (v !== undefined) return v;
      if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** One turn; returns the Authorization headers the MCP server `name` saw during it. */
  async function turn(sessionId: string, name: string, opts: { reaches: boolean } = { reaches: true }): Promise<Array<string | null>> {
    const from = world.mcpRequests.length;
    const grantsFrom = world.grants.length;
    await client.beta.sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
    // The turn has reached the server (its `initialize` answered) or, when it cannot, has asked or been held back.
    if (opts.reaches) {
      try {
        await waitFor("the MCP server's initialize", () => (world.mcpRequests.slice(from).some((r) => r.path === `/mcp/${name}` && r.method === "initialize" && r.authorization) ? true : undefined), 15_000);
      } catch (err) {
        const evs = await (await fetch(`${workerUrl}/v2/agents/cma_${sessionId}/events`, { headers: { authorization: `Bearer ${apiKey}` } })).text();
        assert.fail(`${(err as Error).message}; MCP saw (from=${from}) ${JSON.stringify(world.mcpRequests.map((r) => [r.path, r.method, r.authorization ? r.authorization.slice(0, 12) : null]))}; grants ${JSON.stringify(world.grants.map((g) => g.outcome))}; events ${evs.replace(/wag-at-[\w-]+/g, "[token]").slice(0, 3000)}`);
      }
    } else {
      await waitFor("the run to start", async () => ((await warnings(sessionId)).length > 0 || world.grants.length > grantsFrom ? true : undefined), 30_000);
    }
    await waitFor("the session to be idle", async () => ((await client.beta.sessions.retrieve(sessionId)).status === "idle" ? true : undefined), 30_000);
    return world.mcpRequests.slice(from).filter((r) => r.path === `/mcp/${name}`).map((r) => r.authorization);
  }

  async function warnings(sessionId: string): Promise<Array<{ code?: string; servers?: string[]; message?: string }>> {
    const res = await fetch(`${workerUrl}/v2/agents/cma_${sessionId}/events`, { headers: { authorization: `Bearer ${apiKey}` } });
    const out: Array<{ code?: string; servers?: string[]; message?: string }> = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        if (o.type === "run_warning") out.push((o.data ?? o) as never);
        else Object.values(o).forEach(walk);
      }
    };
    walk(await res.json());
    return out;
  }

  it("connects with a token the authorization server issued for a grant camelRun signed, discovered via the issuer", async () => {
    const vault = await client.beta.vaults.create({ display_name: "wag" });
    const cred = await client.beta.vaults.credentials.create(vault.id, {
      display_name: "Tickets", auth: { type: "wag", mcp_server_url: world.mcpUrl("tickets"), scope: "tickets:read", aud_tenant: "acme" },
    } as never);
    const issuer = (cred.auth as unknown as { issuer: string }).issuer;
    assert.match(issuer, new RegExp(`^${workerUrl}/v2/issuers/iss_[a-z0-9]{26}$`));
    // The customer registers camelRun's issuer at the AS: its keys come from discovery on the Worker.
    world.registrations.set(issuer, { issuer, audTenant: "acme", resource: world.mcpUrl("tickets"), allowedScopes: ["tickets:read"], keys: "discovery" });
    const agent = await client.beta.agents.create({
      name: "ticketer", model: "mock/echo",
      mcp_servers: [{ type: "url", name: "tickets", url: world.mcpUrl("tickets") }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "tickets" }],
    });
    const env = await client.beta.environments.create({ name: "open", config: { type: "cloud" } });
    // A session's agent connects (discovery runs as the session starts) with the AS's token.
    const connect = async (): Promise<{ id: string; auth: Array<string | null> }> => {
      const from = world.mcpRequests.length;
      const sess = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id, vault_ids: [vault.id] });
      await client.beta.sessions.events.send(sess.id, { events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }] });
      const auth = await waitFor("the MCP server's tools/list", () => {
        const seen = world.mcpRequests.slice(from).filter((r) => r.path === "/mcp/tickets");
        return seen.some((r) => r.method === "tools/list" && r.authorization) ? seen.map((r) => r.authorization) : undefined;
      }, 30_000);
      return { id: sess.id, auth };
    };
    const session = await connect();
    const issuedGrants = world.grants.filter((g) => g.outcome === "issued");
    assert.equal(issuedGrants.length, 1, JSON.stringify(world.grants.map((g) => g.outcome)));
    const g = issuedGrants[0]!;
    assert.equal(g.claims.iss, issuer);
    assert.equal(g.claims.agent_id, agent.id, "the grant names the Managed Agents agent");
    assert.equal(g.claims.sub, `wimse://${new URL(issuer).host}${new URL(issuer).pathname}/agent/${agent.id}`);
    assert.equal(g.header.typ, "oauth-wag+jwt");
    assert.ok(session.auth.length > 0 && session.auth.every((a) => a === "Bearer wag-at-1-ickets"), JSON.stringify(session.auth));

    // Another session of the same agent shares the token (Anthropic: one token per agent and credential): no new grant.
    const second = await connect();
    assert.ok(second.auth.every((a) => a === "Bearer wag-at-1-ickets"), JSON.stringify(second.auth));
    assert.equal(world.grants.length, 1);

    // The MCP server revokes the token: the client renews after the 401 and goes on with the new one.
    world.revoked.add("wag-at-1-ickets");
    const third = await connect();
    assert.deepEqual(third.auth.filter((a) => a !== "Bearer wag-at-1-ickets").every((a) => a === "Bearer wag-at-2-ickets"), true, JSON.stringify(third.auth));
    assert.ok(third.auth.includes("Bearer wag-at-2-ickets"), JSON.stringify(third.auth));
    assert.equal(world.grants.filter((x) => x.outcome === "issued").length, 2);
    assert.equal((await warnings(third.id)).filter((w) => w.code?.startsWith("mcp_")).length, 0);

    // The native agent shows the reference, never a token.
    const native = await (await fetch(`${workerUrl}/v2/agents/cma_${third.id}`, { headers: { authorization: `Bearer ${apiKey}` } })).text();
    assert.ok(!native.includes("wag-at-"), "a token appeared on the agent");
    assert.match(native, /"vaultWag":\{"facade":"cma","credentialId":"vcrd_/);
  });

  it("a refused grant is a named warning and the server's tools are skipped; a backoff holds new grants back", async () => {
    const vault = await client.beta.vaults.create({ display_name: "refused" });
    const cred = await client.beta.vaults.credentials.create(vault.id, { auth: { type: "wag", mcp_server_url: world.mcpUrl("locked") } } as never);
    const issuer = (cred.auth as unknown as { issuer: string }).issuer;
    world.registrations.set(issuer, { issuer, audTenant: null, resource: world.mcpUrl("tickets"), allowedScopes: [], keys: "discovery" });
    const agent = await client.beta.agents.create({
      name: "locked", model: "mock/echo",
      mcp_servers: [{ type: "url", name: "locked", url: world.mcpUrl("locked") }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "locked" }],
    });
    const env = await client.beta.environments.create({ name: "open2", config: { type: "cloud" } });
    const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id, vault_ids: [vault.id] });
    const before = world.grants.length;
    const seen = await turn(session.id, "locked", { reaches: false });
    assert.equal(seen.filter((a) => a !== null).length, 0, "no token reached the server");
    assert.equal(world.grants.length, before + 1);
    assert.match(world.grants.at(-1)!.outcome, /^invalid_target/);
    const w = await waitFor("the warning", async () => (await warnings(session.id)).find((x) => x.code === "mcp_authentication_failed_error"));
    assert.deepEqual(w.servers, ["locked"]);
    assert.match(String(w.message), /invalid_target/);
    // The next turn is in the backoff: no new grant, the same name.
    const warned = (await warnings(session.id)).filter((x) => x.code === "mcp_authentication_failed_error").length;
    await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "again" }] }] });
    const held = await waitFor("the second warning", async () => {
      const list = (await warnings(session.id)).filter((x) => x.code === "mcp_authentication_failed_error");
      return list.length > warned ? list.at(-1) : undefined;
    }, 30_000);
    assert.match(String(held.message), /no new grant is sent until/);
    assert.equal(world.grants.length, before + 1);
  });

  it("never logs a grant, a token or the signing key", () => {
    const all = logs.join("");
    assert.ok(!all.includes("wag-at-"), "a log line held an access token");
    assert.ok(!/eyJ[A-Za-z0-9_-]{10,}\.eyJ/.test(all), "a log line held a JWT");
    assert.ok(!all.includes(JSON.parse(signer).d), "a log line held the signing key");
  });
});
