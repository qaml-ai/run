/**
 * Using a `wag` credential (credentials/wag.ts) at MCP connect time: find the MCP server's authorization server, sign
 * a grant for the connecting agent (wag-issuer.ts) and exchange it there for an access token (RFC 7523 jwt-bearer, as
 * draft-carleton-workload-authz-grant-02 §5 profiles it). Runs in the account's TenantDO, which owns the credential,
 * caches the token per (credential, agent) and backs off after a refusal; the agent's MCP client asks it over RPC
 * (`VaultWagTokenRequest`) and never sees a grant.
 *
 * Discovery, as MCP authorization does it:
 * 1. Protected resource metadata (RFC 9728) of the MCP URL: `/.well-known/oauth-protected-resource` inserted before
 *    the URL's path, then at the root, then the `resource_metadata` of an unauthenticated request's 401. Its
 *    `resource` must be the MCP URL (or, from the root document, its origin): that value is the `resource` sent.
 * 2. The first of its `authorization_servers`, and that issuer's metadata (RFC 8414 §3 `oauth-authorization-server`
 *    inserted, then `openid-configuration` inserted and appended). Its `issuer` must equal the identifier exactly
 *    (RFC 8414 §3.3); `grant_types_supported` must include jwt-bearer; the grant's `aud` is that issuer.
 * Every request: the SSRF guard (`assertSafeWebhookUrl`), no redirect followed, a deadline, at most 64 KB read
 * (the same plumbing as the `mcp_oauth` refresh, compat/vault-oauth.ts).
 *
 * The exchange: `POST token_endpoint` with `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion`,
 * `resource` and the credential's `scope` when set; no client authentication (draft §5).
 *
 * Failures are named (Anthropic's session error types), never silent:
 * - `mcp_authentication_failed_error`: the authorization server refused the grant or issued no usable token, or the
 *   server's metadata does not offer jwt-bearer grants. A refusal starts a backoff (`BACKOFF_*`): until it ends, no
 *   grant is sent for that (credential, agent), even from a new session.
 * - `mcp_connection_failed_error`: the metadata or token endpoint could not be reached (network, deadline, 5xx, 429).
 *   No backoff: the next connect tries again.
 */
import { EGRESS_DEADLINES, withDeadline } from "../lib/egress.ts";
import { readResponseTextBounded } from "../lib/exec-output.ts";
import { fetchWithoutRedirects, type Fetcher } from "../lib/no-redirect.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../lib/webhook-url.ts";
import { TOKEN_RESPONSE_MAX_BYTES } from "../compat/vault-oauth.ts";
import { mcpUrlKey } from "../compat/vaults.ts";
import { signWagGrant, wagSubject } from "../wag-issuer.ts";
import { ApiError, type AgentConfig, type Env } from "../types.ts";
import type { CredentialRecord } from "./store.ts";

export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
export type WagErrorCode = "mcp_authentication_failed_error" | "mcp_connection_failed_error";

/**
 * A cached token is renewed when less than this is left (or half its life, for a shorter-lived one), so a request
 * never leaves with a token about to expire. A 401 renews it at once.
 */
export const RENEW_MARGIN_MS = 60_000;
/**
 * After a refusal, no grant goes to that authorization server for the (credential, agent) for 30 s, doubling with each
 * refusal in a row up to 15 min. Our reason: a refusal repeats until someone changes the AS's or the credential's
 * configuration, and without a pause every turn of every session would sign and send another grant (and an AS may
 * rate-limit or alert on them). Replacing the credential starts over at once (a new credential id).
 */
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 15 * 60_000;

type Failure = { ok: false; kind: "refused" | "transient"; reason: string; httpStatus?: number };

export interface WagDiscovery {
  /** The protected resource's identifier, sent as `resource`. */
  resource: string;
  /** The authorization server's issuer identifier: the grant's `aud`. */
  asIssuer: string;
  tokenEndpoint: string;
}

const refused = (reason: string, httpStatus?: number): Failure => ({ ok: false, kind: "refused", reason, ...(httpStatus ? { httpStatus } : {}) });
const transient = (reason: string, httpStatus?: number): Failure => ({ ok: false, kind: "transient", reason, ...(httpStatus ? { httpStatus } : {}) });

type Fetched = { ok: true; status: number; json: Record<string, unknown> | null; headers: Headers } | Failure;

/** One guarded request: SSRF check, no redirect, deadline, bounded body. Never throws. */
async function guardedFetch(env: WebhookUrlEnv, fetcher: Fetcher, url: string, init: RequestInit, what: string): Promise<Fetched> {
  let safe: URL;
  try {
    safe = assertSafeWebhookUrl(url, env);
  } catch (err) {
    return refused(`${what} is not an allowed URL (${err instanceof Error ? err.message.replace(/^Webhook URLs?/, "The URL") : "invalid"})`);
  }
  let res: Response;
  try {
    res = await fetchWithoutRedirects(fetcher, safe.toString(), { ...init, signal: withDeadline(EGRESS_DEADLINES.webhookMs, init.signal ?? undefined) });
  } catch (err) {
    const redirect = err instanceof TypeError && /redirect/i.test(String((err as { cause?: unknown }).cause ?? ""));
    return redirect ? refused(`${what} answered with a redirect, which is not followed`) : transient(`${what} could not be reached (${err instanceof Error ? err.name : "error"})`);
  }
  let text = "";
  try {
    text = await readResponseTextBounded(res, TOKEN_RESPONSE_MAX_BYTES);
  } catch {
    return refused(`${what}'s response is larger than ${TOKEN_RESPONSE_MAX_BYTES} bytes`, res.status);
  }
  let json: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {}
  return { ok: true, status: res.status, json, headers: res.headers };
}

const isTransientStatus = (s: number) => s >= 500 || s === 429;
const getJson = (env: WebhookUrlEnv, fetcher: Fetcher, url: string, what: string) => guardedFetch(env, fetcher, url, { method: "GET", headers: { Accept: "application/json" } }, what);

/** `/.well-known/<suffix>` inserted between an URL's host and its path (RFC 8414 §3, RFC 9728 §3.1). */
function inserted(url: URL, suffix: string): string {
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}/.well-known/${suffix}${path}`;
}

/** The protected resource metadata of `mcpUrl` (RFC 9728), checked against the URL it describes. */
async function protectedResource(env: WebhookUrlEnv, fetcher: Fetcher, mcpUrl: URL): Promise<{ ok: true; resource: string; asIssuer: string } | Failure> {
  const key = mcpUrlKey(mcpUrl.toString());
  const accept = (json: Record<string, unknown> | null, allowOrigin: boolean): { ok: true; resource: string; asIssuer: string } | Failure => {
    const resource = json?.resource;
    const servers = json?.authorization_servers;
    if (typeof resource !== "string" || !resource) return refused("the MCP server's protected resource metadata has no resource");
    const rk = mcpUrlKey(resource);
    if (rk !== key && !(allowOrigin && rk === mcpUrlKey(mcpUrl.origin))) {
      return refused("the MCP server's protected resource metadata names another resource");
    }
    if (!Array.isArray(servers) || typeof servers[0] !== "string" || !servers[0]) return refused("the MCP server's protected resource metadata names no authorization server");
    // Anthropic: with several, the first.
    return { ok: true, resource, asIssuer: servers[0] };
  };
  let firstFailure: Failure | null = null;
  for (const [url, allowOrigin] of [[inserted(mcpUrl, "oauth-protected-resource"), false], [`${mcpUrl.origin}/.well-known/oauth-protected-resource`, true]] as const) {
    const res = await getJson(env, fetcher, url, "the MCP server's protected resource metadata");
    if (!res.ok) {
      if (res.kind === "transient") return res;
      firstFailure ??= res;
      continue;
    }
    if (res.status === 200) return accept(res.json, allowOrigin);
    if (isTransientStatus(res.status)) return transient(`the MCP server's protected resource metadata answered HTTP ${res.status}`, res.status);
  }
  // No well-known document: an unauthenticated MCP request's 401 may name it (`WWW-Authenticate: Bearer resource_metadata=…`).
  const probe = await guardedFetch(env, fetcher, mcpUrl.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "camelrun-v2", version: "2.0.0" } } }),
  }, "the MCP server");
  if (!probe.ok) return probe.kind === "transient" ? probe : (firstFailure ?? probe);
  if (isTransientStatus(probe.status)) return transient(`the MCP server answered HTTP ${probe.status}`, probe.status);
  const named = /resource_metadata="([^"]+)"/i.exec(probe.headers.get("www-authenticate") ?? "")?.[1];
  if (probe.status !== 401 || !named) return firstFailure ?? refused("the MCP server publishes no protected resource metadata (RFC 9728), so its authorization server is unknown");
  const res = await getJson(env, fetcher, named, "the MCP server's protected resource metadata");
  if (!res.ok) return res;
  if (res.status !== 200) return isTransientStatus(res.status) ? transient(`the MCP server's protected resource metadata answered HTTP ${res.status}`, res.status) : refused(`the MCP server's protected resource metadata answered HTTP ${res.status}`, res.status);
  return accept(res.json, true);
}

/** The authorization server's metadata (RFC 8414, or OpenID Connect Discovery), its issuer checked exactly. */
async function authorizationServer(env: WebhookUrlEnv, fetcher: Fetcher, asIssuer: string): Promise<{ ok: true; tokenEndpoint: string } | Failure> {
  let issuerUrl: URL;
  try {
    issuerUrl = new URL(asIssuer);
  } catch {
    return refused("the MCP server names an authorization server that is not a URL");
  }
  if (issuerUrl.search || issuerUrl.hash) return refused("the authorization server's issuer has a query or fragment");
  const candidates = [
    inserted(issuerUrl, "oauth-authorization-server"),
    inserted(issuerUrl, "openid-configuration"),
    `${asIssuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
  ];
  let lastStatus: number | undefined;
  for (const url of [...new Set(candidates)]) {
    const res = await getJson(env, fetcher, url, "the authorization server's metadata");
    if (!res.ok) {
      if (res.kind === "transient") return res;
      continue;
    }
    if (isTransientStatus(res.status)) return transient(`the authorization server's metadata answered HTTP ${res.status}`, res.status);
    if (res.status !== 200) {
      lastStatus = res.status;
      continue;
    }
    const meta = res.json ?? {};
    if (meta.issuer !== asIssuer) return refused("the authorization server's metadata names another issuer");
    const grants = meta.grant_types_supported;
    if (!Array.isArray(grants) || !grants.includes(JWT_BEARER_GRANT)) {
      return refused("the authorization server does not list the jwt-bearer grant type (grant_types_supported), so it does not accept workload authorization grants");
    }
    if (typeof meta.token_endpoint !== "string" || !meta.token_endpoint) return refused("the authorization server's metadata has no token_endpoint");
    return { ok: true, tokenEndpoint: meta.token_endpoint };
  }
  return refused(`the authorization server publishes no metadata${lastStatus ? ` (HTTP ${lastStatus})` : ""}`, lastStatus);
}

/** The resource, authorization server and token endpoint of an MCP server. Never throws. */
export async function discoverWag(env: WebhookUrlEnv, mcpServerUrl: string, fetcher: Fetcher = fetch): Promise<({ ok: true } & WagDiscovery) | Failure> {
  let url: URL;
  try {
    url = assertSafeWebhookUrl(mcpServerUrl, env);
  } catch {
    return refused("the MCP server URL is not allowed");
  }
  const pr = await protectedResource(env, fetcher, url);
  if (!pr.ok) return pr;
  const as = await authorizationServer(env, fetcher, pr.asIssuer);
  if (!as.ok) return as;
  return { ok: true, resource: pr.resource, asIssuer: pr.asIssuer, tokenEndpoint: as.tokenEndpoint };
}

export type ExchangeOutcome = { ok: true; accessToken: string; expiresAt: number | null } | Failure;

/** The jwt-bearer token request (no client authentication). Never throws; never returns or logs the grant. */
export async function exchangeWagGrant(
  env: WebhookUrlEnv,
  d: WagDiscovery,
  grant: string,
  scope: string | null,
  opts: { fetcher?: Fetcher; now?: () => number } = {},
): Promise<ExchangeOutcome> {
  const now = opts.now ?? Date.now;
  const form = new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion: grant, resource: d.resource });
  if (scope) form.set("scope", scope);
  const res = await guardedFetch(env, opts.fetcher ?? fetch, d.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  }, "the token endpoint");
  if (!res.ok) return res;
  const body = res.json ?? {};
  const oauthError = typeof body.error === "string" && /^[\x20-\x7e]{1,64}$/.test(body.error) ? body.error : null;
  if (res.status !== 200) {
    const why = `the token endpoint answered HTTP ${res.status}${oauthError ? ` (${oauthError})` : ""}`;
    return isTransientStatus(res.status) ? transient(why, res.status) : refused(why, res.status);
  }
  const access = body.access_token;
  if (typeof access !== "string" || !access || access.length > 8192 || /[\r\n\0]/.test(access)) {
    return refused(`the token endpoint's response has no access_token${oauthError ? ` (${oauthError})` : ""}`, res.status);
  }
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
    return refused("the token endpoint issued a token that is not a bearer token", res.status);
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : typeof body.expires_in === "string" && /^\d+$/.test(body.expires_in) ? Number(body.expires_in) : null;
  // No expires_in: kept until the MCP server answers 401 (Anthropic asks servers to always send it).
  return { ok: true, accessToken: access, expiresAt: expiresIn !== null && expiresIn > 0 ? now() + expiresIn * 1000 : null };
}

// ---- Asking for a token (agent → TenantDO) ----

/** Which facade's `wag` credential an MCP server of a camelRun agent uses (set by the facade's vault binding). */
export interface VaultWagRef {
  facade: "cma";
  credentialId: string;
}

export function vaultWagRefOf(raw: unknown): VaultWagRef | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.facade !== "cma" || typeof r.credentialId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(r.credentialId)) return null;
  return { facade: r.facade, credentialId: r.credentialId };
}

export interface VaultWagTokenRequest {
  facade: "cma";
  credentialId: string;
  tenantId: string;
  /** `mcpUrlKey` of the MCP server the token is for: it must be the credential's. */
  urlKey: string;
  /** The connecting camelRun agent, from its own state (never from an MCP server spec): who the grant is for. */
  caller: { agentId: string; agentKey: string; definition: string | null };
  reason: "connect" | "unauthorized";
  /** `unauthorized`: the `Authorization` value the MCP server rejected. */
  staleAuthorization?: string;
}

export type VaultWagTokenResult =
  | { ok: true; authorization: string; expiresAt: number | null }
  | { ok: false; code: WagErrorCode; message: string };

/** What the broker needs of the TenantDO. */
export interface WagBrokerDeps {
  env: Env;
  get(namespace: string, id: string): Record<string, unknown> | null;
  /** The workspace claim of the tenant's agents (Managed Agents: `wrkspc_<tenant>`). */
  workspace: string;
  fetcher?: Fetcher;
  now?: () => number;
}

const CMA_CREDENTIAL_NS = "cma.vault_credential";
const CMA_SESSION_NS = "cma.session";
const SESSION_RE = /^cma_(sesn_[0-9A-Za-z]+)(?:_|$)/;

/**
 * The Managed Agents agent id a camelRun agent acts as: the session's agent for the session's own camelRun agent, or
 * a roster entry's agent for a thread running that roster definition. The credential's vault must be one of the
 * session's. Null when the caller is not part of a session that uses the credential.
 */
export function cmaCallerAgentId(get: WagBrokerDeps["get"], cred: CredentialRecord, caller: VaultWagTokenRequest["caller"]): string | null {
  const sesn = SESSION_RE.exec(caller.agentKey)?.[1] ?? (caller.definition ? SESSION_RE.exec(caller.definition)?.[1] : undefined);
  if (!sesn) return null;
  const doc = get(CMA_SESSION_NS, sesn) as {
    camelKey?: string; camelAgentId?: string; session?: { agent?: { id?: unknown } };
    vaults?: { ids?: string[] }; roster?: Array<{ slug: string; kind: string; agent?: { id?: unknown } }>; workflowRoster?: Array<{ slug: string; kind: string; agent?: { id?: unknown } }>;
  } | null;
  if (!doc || doc.camelKey !== `cma_${sesn}` || !doc.vaults?.ids?.includes(cred.vault_id)) return null;
  const sessionAgent = typeof doc.session?.agent?.id === "string" ? doc.session.agent.id : null;
  if (caller.definition) {
    const entry = [...(doc.roster ?? []), ...(doc.workflowRoster ?? [])].find((e) => e.slug === caller.definition);
    if (entry) return entry.kind === "agent" && typeof entry.agent?.id === "string" ? entry.agent.id : sessionAgent;
  }
  return caller.agentKey === doc.camelKey && caller.agentId === doc.camelAgentId ? sessionAgent : null;
}

const fail = (code: WagErrorCode, credentialId: string, detail: string): VaultWagTokenResult => ({
  ok: false,
  code,
  message: `${code}: vault credential '${credentialId}' (wag): ${detail}`,
});

/**
 * The tokens of one TenantDO: one per (credential, agent), renewed shortly before expiry or after a 401; one exchange
 * per (credential, agent) at a time; a backoff after a refusal. Held in memory only: an evicted object signs a new
 * grant on the next connect, and no access token is ever written to storage.
 */
export class WagTokenBroker {
  private readonly tokens = new Map<string, { authorization: string; expiresAt: number | null; obtainedAt: number }>();
  private readonly backoff = new Map<string, { until: number; failures: number; detail: string }>();
  private readonly inFlight = new Map<string, Promise<VaultWagTokenResult>>();

  async token(deps: WagBrokerDeps, req: VaultWagTokenRequest): Promise<VaultWagTokenResult> {
    const now = deps.now ?? Date.now;
    const doc = deps.get(CMA_CREDENTIAL_NS, req.credentialId);
    const cred = (doc?.credential ?? null) as CredentialRecord | null;
    if (!cred || cred.archived_at || cred.auth_type !== "wag" || !cred.wag?.issuer) return fail("mcp_authentication_failed_error", req.credentialId, "it was archived or deleted, or is not a wag credential");
    if (cred.url_key !== req.urlKey) return fail("mcp_authentication_failed_error", req.credentialId, "it is bound to another MCP server URL");
    const agentId = cmaCallerAgentId(deps.get, cred, req.caller);
    if (!agentId) return fail("mcp_authentication_failed_error", req.credentialId, "the connecting agent is not part of a session that uses this credential's vault");
    const key = `${cred.id} ${agentId}`;
    const cached = this.tokens.get(key);
    if (cached) {
      const fresh = cached.expiresAt === null || cached.expiresAt - now() > Math.min(RENEW_MARGIN_MS, (cached.expiresAt - cached.obtainedAt) / 2);
      // After a 401, the token the server rejected is dropped; another one (a request renewed it meanwhile) is used.
      const rejected = req.reason === "unauthorized" && (req.staleAuthorization === undefined || req.staleAuthorization === cached.authorization);
      if (fresh && !rejected) return { ok: true, authorization: cached.authorization, expiresAt: cached.expiresAt };
      this.tokens.delete(key);
    }
    const pause = this.backoff.get(key);
    if (pause && pause.until > now()) {
      return fail("mcp_authentication_failed_error", cred.id, `${pause.detail}; no new grant is sent until ${new Date(pause.until).toISOString()} (replace the credential to retry at once)`);
    }
    const running = this.inFlight.get(key);
    if (running) return running;
    const task = this.obtain(deps, cred, agentId, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  private async obtain(deps: WagBrokerDeps, cred: CredentialRecord, agentId: string, key: string): Promise<VaultWagTokenResult> {
    const now = deps.now ?? Date.now;
    const outcome = await this.exchange(deps, cred, agentId);
    if (outcome.ok) {
      const authorization = `Bearer ${outcome.accessToken}`;
      this.tokens.set(key, { authorization, expiresAt: outcome.expiresAt, obtainedAt: now() });
      this.backoff.delete(key);
      console.log(JSON.stringify({ event: "wag_token_issued", credentialId: cred.id, agentId, expiresInS: outcome.expiresAt ? Math.round((outcome.expiresAt - now()) / 1000) : null }));
      return { ok: true, authorization, expiresAt: outcome.expiresAt };
    }
    console.warn(JSON.stringify({ event: "wag_token_failed", credentialId: cred.id, agentId, kind: outcome.kind, httpStatus: outcome.httpStatus ?? null }));
    if (outcome.kind === "transient") return fail("mcp_connection_failed_error", cred.id, outcome.reason);
    const failures = (this.backoff.get(key)?.failures ?? 0) + 1;
    const wait = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
    this.backoff.set(key, { until: now() + wait, failures, detail: outcome.reason });
    return fail("mcp_authentication_failed_error", cred.id, outcome.reason);
  }

  private async exchange(deps: WagBrokerDeps, cred: CredentialRecord, agentId: string): Promise<ExchangeOutcome> {
    const d = await discoverWag(deps.env, cred.mcp_server_url, deps.fetcher);
    if (!d.ok) return d;
    let grant: string;
    try {
      grant = await signWagGrant(deps.env, {
        issuer: cred.wag!.issuer!,
        audience: d.asIssuer,
        subject: wagSubject(cred.wag!.issuer!, agentId),
        workspace: deps.workspace,
        agentId,
        scope: cred.wag!.scope,
        audTenant: cred.wag!.aud_tenant,
      }); // Signed at the real time: the authorization server checks nbf/exp against its own clock.
    } catch (err) {
      // `wag_unavailable`: this deployment cannot sign (no or a broken key). Named; not the AS's refusal, no backoff.
      return transient(`camelRun cannot sign grants (${err instanceof Error ? err.message : "signing failed"})`);
    }
    return exchangeWagGrant(deps.env, d, grant, cred.wag!.scope, { fetcher: deps.fetcher, now: deps.now });
  }
}

// ---- The agent's MCP client ----

type TenantWagStub = { vaultWagToken(req: VaultWagTokenRequest): Promise<VaultWagTokenResult> };

/** Who connects: the agent's own state. */
export type WagCaller = Pick<AgentConfig, "id" | "key" | "tenantId" | "definition">;

/** The `Authorization` value for a `wag` server, or a thrown `ApiError` with the failure's name. Never log the result. */
export async function wagAuthorization(
  env: Pick<Env, "TENANT_DO">,
  agent: WagCaller,
  ref: VaultWagRef,
  urlKey: string,
  /** After a 401: the `Authorization` value the server rejected (undefined when unknown). */
  after401?: { stale: string | undefined },
): Promise<string> {
  const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(agent.tenantId)) as unknown as TenantWagStub;
  let res: VaultWagTokenResult;
  try {
    res = await stub.vaultWagToken({
      facade: ref.facade,
      credentialId: ref.credentialId,
      tenantId: agent.tenantId,
      urlKey,
      caller: { agentId: agent.id, agentKey: agent.key, definition: agent.definition ?? null },
      reason: after401 ? "unauthorized" : "connect",
      ...(after401?.stale !== undefined ? { staleAuthorization: after401.stale } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res = { ok: false, code: "mcp_connection_failed_error", message: `mcp_connection_failed_error: vault credential '${ref.credentialId}' (wag): the account's object failed (${msg.slice(0, 120)})` };
  }
  if (res.ok) return res.authorization;
  throw new ApiError(res.code === "mcp_authentication_failed_error" ? 401 : 502, res.code, res.message);
}

/**
 * The bearer token an MCP transport sends for a `wag` server (pi-mcp's `AuthProvider`): asked for at the first
 * request, and renewed after a 401 (the transport retries once with the new one). One provider is shared by a
 * server's discovery and its tool calls.
 */
export class VaultWagProvider {
  private current: string | undefined;
  private readonly env: Pick<Env, "TENANT_DO">;
  private readonly agent: WagCaller;
  private readonly ref: VaultWagRef;
  private readonly urlKey: string;
  constructor(env: Pick<Env, "TENANT_DO">, agent: WagCaller, ref: VaultWagRef, urlKey: string) {
    this.env = env;
    this.agent = agent;
    this.ref = ref;
    this.urlKey = urlKey;
  }

  async token(): Promise<string | undefined> {
    // Asked each time: the account's object returns its cached token, or a renewed one shortly before expiry.
    this.current = (await wagAuthorization(this.env, this.agent, this.ref, this.urlKey)).replace(/^bearer\s+/i, "");
    return this.current;
  }

  async onUnauthorized(ctx: { token?: string }): Promise<void> {
    const stale = ctx.token ?? this.current;
    const auth = await wagAuthorization(this.env, this.agent, this.ref, this.urlKey, { stale: stale !== undefined ? `Bearer ${stale}` : undefined });
    this.current = auth.replace(/^bearer\s+/i, "");
  }
}
