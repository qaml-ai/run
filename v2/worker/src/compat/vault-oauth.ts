/**
 * `mcp_oauth` vault credentials (both facades): an OAuth access token for one MCP server URL, optionally with a refresh
 * token that camelRun exchanges at the credential's token endpoint for a new access token.
 *
 * Who refreshes: the account's TenantDO, the object that stores the credential (`compat_docs`). Every refresh of a
 * credential goes through `TenantDO.vaultOAuthToken`, which runs at most one exchange per credential at a time (others
 * wait for it and get its result), so a rotating refresh token is never spent twice. The write back is compare-and-set
 * on the credential's `updated_at`: a credential the caller rotated, archived or deleted meanwhile keeps the caller's
 * values.
 *
 * When: before a turn, when the access token expires within `REFRESH_MARGIN_MS` (the facade re-resolves a session's
 * credentials before each turn, `compat/vaults.ts`), and when the MCP server answers 401 to a request that carried the
 * vault's token (the agent's MCP client, `VaultOAuthProvider`, then retries the request once with the new token).
 *
 * The exchange (RFC 6749 section 6): `POST token_endpoint`, `grant_type=refresh_token`, the client authenticated as the
 * credential says (`none`: `client_id` in the body; `client_secret_basic`: HTTP Basic; `client_secret_post`:
 * `client_id` and `client_secret` in the body), plus `scope` and `resource` (RFC 8707) when set. The token endpoint is
 * checked by the SSRF guard (`assertSafeWebhookUrl`: https, public host, no credentials) on every call, no redirect is
 * followed, the call has a deadline and the response is read up to 64 KB. A new `refresh_token` in the response
 * replaces the stored one (rotation); `expires_in` sets the new expiry (none: unknown).
 *
 * Failure, named, never silent:
 * - the token endpoint refused (a 4xx, or a 2xx without an access token): the credential is marked as needing
 *   re-authorization (`reauth_required_at`) and the MCP call fails with `mcp_oauth_reauth_required`. A marked
 *   credential is not refreshed again until its owner updates its access token, refresh token or client secret (or a
 *   Managed Agents `mcp_oauth_validate` refreshes it).
 * - a transient failure (a 5xx, a 429, a network error or the deadline): the MCP call fails with
 *   `mcp_oauth_refresh_failed`; the credential is not marked and the next call tries again.
 * - a 401 with no refresh configured: `mcp_oauth_reauth_required` (the server rejected the only token there is).
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { legacy, runLegacy } from "../api/support.ts";
import { openSecretBound, sealSecretBound, vaultSecret } from "../crypto.ts";
import { ProviderError, UnauthorizedError } from "../effect/errors.ts";
import { EGRESS_DEADLINES, readResponseBytesBoundedEffect, withDeadline } from "../lib/egress.ts";
import { fetchWithoutRedirects, type Fetcher } from "../lib/no-redirect.ts";
import { assertSafeWebhookUrlEffect, type WebhookUrlEnv } from "../lib/webhook-url.ts";
import type { Env } from "../types.ts";

/** An access token that expires within this is refreshed before a turn. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
/** The most of a token endpoint's (or an MCP probe's) response read. */
export const TOKEN_RESPONSE_MAX_BYTES = 64 * 1024;
/** What a captured HTTP response keeps of its body (`http_response.body`). */
export const CAPTURED_BODY_CHARS = 2048;
const decodeResponseObject = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const isOAuthRef = Schema.is(Schema.Struct({
  facade: Schema.Literals(["cma", "oai"]),
  credentialId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/)),
}));

export type TokenEndpointAuthType = "none" | "client_secret_basic" | "client_secret_post";

/** The refresh configuration as stored (no secret). */
export interface OAuthRefreshConfig {
  client_id: string;
  token_endpoint: string;
  token_endpoint_auth: TokenEndpointAuthType;
  scope: string | null;
  resource: string | null;
}

/** What an `mcp_oauth` credential stores besides its sealed access token (`CredentialRecord.sealed`). */
export interface OAuthState {
  /** Unix ms; null when unknown. */
  expires_at: number | null;
  refresh: OAuthRefreshConfig | null;
  /** The refresh token, sealed (AAD `<credential aad>:refresh`); null when there is none or once archived. */
  sealed_refresh: string | null;
  /** The client secret, sealed (AAD `<credential aad>:client_secret`); null for `none` or once archived. */
  sealed_client_secret: string | null;
  /** Set when the token endpoint refused a refresh (or a 401 came with no refresh configured); cleared by an update. */
  reauth_required_at: number | null;
  /** The last refresh attempt, for diagnostics (no secret). */
  last_refresh: { at: number; status: "succeeded" | "failed" | "connect_error"; http_status: number | null } | null;
}

/** A captured HTTP response (`BetaManagedAgentsRefreshHTTPResponse`), its body scrubbed and truncated. */
export interface CapturedResponse {
  body: string;
  body_truncated: boolean;
  content_type: string;
  status_code: number;
}

/** Which facade's credential an MCP server of a camelRun agent uses, so its MCP client can ask for a refresh. */
export interface VaultOAuthRef {
  facade: "cma" | "oai";
  credentialId: string;
}

export const refreshAad = (credentialAad: string) => `${credentialAad}:refresh`;
export const clientSecretAad = (credentialAad: string) => `${credentialAad}:client_secret`;

/** True when a refresh should run before a turn: refresh configured, not marked, and the token expires soon. */
export function needsRefreshSoon(oauth: OAuthState | undefined, now = Date.now()): boolean {
  return Boolean(oauth?.refresh && oauth.sealed_refresh && !oauth.reauth_required_at && oauth.expires_at !== null && oauth.expires_at - now <= REFRESH_MARGIN_MS);
}

// ---- The exchange ----

export type ExchangeResult =
  | { ok: true; accessToken: string; refreshToken: string | null; expiresAt: number | null }
  | { ok: false; kind: "refused" | "transient"; status: "failed" | "connect_error"; http: CapturedResponse | null; reason: string };

/** Removes secrets from a captured body: JSON members whose names say token or secret, and the given values. */
export function scrubBody(text: string, secrets: string[]): string {
  let out = text;
  try {
    const parsed = JSON.parse(text) as unknown;
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        return Object.fromEntries(
          Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, /token|secret|password|assertion|code_verifier/i.test(k) && typeof x === "string" ? "[redacted]" : walk(x)]),
        );
      }
      return v;
    };
    out = JSON.stringify(walk(parsed));
  } catch {
    // Not JSON: only the known values are removed.
  }
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join("[redacted]");
  return out;
}

export async function captureResponse(res: Response, secrets: string[]): Promise<CapturedResponse> {
  return Effect.runPromise(captureResponseEffect(res, secrets));
}

function captured(res: Response, text: string, secrets: string[]): CapturedResponse {
  const scrubbed = scrubBody(text, secrets);
  return {
    body: scrubbed.slice(0, CAPTURED_BODY_CHARS),
    body_truncated: scrubbed.length > CAPTURED_BODY_CHARS,
    content_type: res.headers.get("content-type") ?? "",
    status_code: res.status,
  };
}

const readResponseText = (res: Response) => readResponseBytesBoundedEffect(res, TOKEN_RESPONSE_MAX_BYTES).pipe(
  Effect.map((bytes) => new TextDecoder().decode(bytes)),
);

export const captureResponseEffect = Effect.fn("VaultOAuth.captureResponse")(function*(res: Response, secrets: string[]) {
  const text = yield* readResponseText(res).pipe(Effect.orElseSucceed(() => ""));
  return captured(res, text, secrets);
});

const fetchVaultResponse = Effect.fn("VaultOAuth.fetchResponse")(function*(
  request: HttpClientRequest.HttpClientRequest, fetcher: Fetcher, timeoutMs: number, callerSignal?: AbortSignal,
) {
  const client = yield* HttpClient.HttpClient;
  const fetchSafe: typeof globalThis.fetch = (input, init) => {
    const signal = init?.signal && callerSignal ? AbortSignal.any([init.signal, callerSignal]) : init?.signal ?? callerSignal;
    return fetchWithoutRedirects(fetcher, String(input), { ...init, signal: withDeadline(timeoutMs, signal) });
  };
  const response = yield* HttpClient.withScope(client).execute(request).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetchSafe),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.mapError((error) => error.cause ?? error),
  );
  const web = Option.getOrUndefined(HttpClientResponse.toWeb(response));
  if (!web) return yield* new ProviderError({ code: "upstream_error", message: "Upstream request failed" });
  return web;
});

/** Basic credentials per RFC 6749 section 2.3.1: each part form-urlencoded first. */
function basicAuth(clientId: string, secret: string): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
  const raw = `${enc(clientId)}:${enc(secret)}`;
  const bytes = new TextEncoder().encode(raw);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

/** One refresh-token exchange at `config.token_endpoint`. Never throws; never logs a secret. */
export async function exchangeRefreshToken(
  env: WebhookUrlEnv,
  config: OAuthRefreshConfig,
  secrets: { refreshToken: string; clientSecret: string | null },
  opts: { fetcher?: Fetcher; now?: () => number; signal?: AbortSignal } = {},
): Promise<ExchangeResult> {
  return Effect.runPromise(exchangeRefreshTokenEffect(env, config, secrets, opts).pipe(
    Effect.provide(FetchHttpClient.layer),
  ));
}

export const exchangeRefreshTokenEffect = Effect.fn("VaultOAuth.exchangeRefreshToken")(function*(
  env: WebhookUrlEnv,
  config: OAuthRefreshConfig,
  secrets: { refreshToken: string; clientSecret: string | null },
  opts: { fetcher?: Fetcher; now?: () => number; signal?: AbortSignal } = {},
): Effect.fn.Return<ExchangeResult, never, HttpClient.HttpClient | Scope.Scope> {
  const fetcher = opts.fetcher ?? (yield* FetchHttpClient.Fetch);
  const safe = yield* Effect.result(assertSafeWebhookUrlEffect(config.token_endpoint, env));
  if (Result.isFailure(safe)) {
    return { ok: false, kind: "refused", status: "connect_error", http: null, reason: `the token endpoint is not allowed (${safe.failure.message})` };
  }
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: secrets.refreshToken });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (config.token_endpoint_auth === "client_secret_basic") {
    if (!secrets.clientSecret) return { ok: false, kind: "refused", status: "failed", http: null, reason: "the credential has no client secret" };
    headers.Authorization = basicAuth(config.client_id, secrets.clientSecret);
  } else {
    form.set("client_id", config.client_id);
    if (config.token_endpoint_auth === "client_secret_post") {
      if (!secrets.clientSecret) return { ok: false, kind: "refused", status: "failed", http: null, reason: "the credential has no client secret" };
      form.set("client_secret", secrets.clientSecret);
    }
  }
  if (config.scope) form.set("scope", config.scope);
  if (config.resource) form.set("resource", config.resource);
  const known = [secrets.refreshToken, secrets.clientSecret ?? ""];
  const request = HttpClientRequest.post(safe.success, { headers }).pipe(
    HttpClientRequest.setBody(HttpBody.raw(form.toString(), { contentType: "application/x-www-form-urlencoded" })),
  );
  const sent = yield* Effect.result(fetchVaultResponse(request, fetcher, EGRESS_DEADLINES.webhookMs, opts.signal));
  if (Result.isFailure(sent)) {
    const err = sent.failure;
    const redirect = err instanceof TypeError && /redirect/i.test(String((err as { cause?: unknown }).cause ?? ""));
    return {
      ok: false,
      kind: redirect ? "refused" : "transient",
      status: "connect_error",
      http: null,
      reason: redirect ? "the token endpoint answered with a redirect, which is not followed" : `the token endpoint could not be reached (${err instanceof Error ? err.name : "error"})`,
    };
  }
  const res = sent.success;
  if (!res.ok) {
    const http = yield* captureResponseEffect(res, known);
    const transient = res.status >= 500 || res.status === 429;
    let reason = `the token endpoint answered HTTP ${res.status}`;
    try {
      const e = JSON.parse(http.body) as { error?: unknown };
      if (typeof e.error === "string" && /^[\x20-\x7e]{1,64}$/.test(e.error)) reason += ` (${e.error})`;
    } catch {}
    return { ok: false, kind: transient ? "transient" : "refused", status: "failed", http, reason };
  }
  const read = yield* Effect.result(readResponseText(res));
  if (Result.isFailure(read)) {
    return { ok: false, kind: "refused", status: "failed", http: null, reason: `the token endpoint's response is larger than ${TOKEN_RESPONSE_MAX_BYTES} bytes` };
  }
  const raw = read.success;
  const body = yield* decodeResponseObject(raw).pipe(Effect.orElseSucceed((): Record<string, unknown> => ({})));
  const access = body.access_token;
  const http = captured(res, raw, known);
  if (typeof access !== "string" || !access || access.length > 8192 || /[\r\n\0]/.test(access)) {
    const err = typeof body.error === "string" && /^[\x20-\x7e]{1,64}$/.test(body.error) ? ` (${body.error})` : "";
    return { ok: false, kind: "refused", status: "failed", http, reason: `the token endpoint's response has no access_token${err}` };
  }
  if (body.token_type !== undefined && (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer")) {
    return { ok: false, kind: "refused", status: "failed", http, reason: "the token endpoint issued a token that is not a bearer token" };
  }
  const rotated = typeof body.refresh_token === "string" && body.refresh_token && body.refresh_token.length <= 8192 && !/[\r\n\0]/.test(body.refresh_token) ? body.refresh_token : null;
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : typeof body.expires_in === "string" && /^\d+$/.test(body.expires_in) ? Number(body.expires_in) : null;
  const expiresAt = expiresIn !== null && expiresIn > 0 ? (opts.now ? opts.now() : yield* Clock.currentTimeMillis) + expiresIn * 1000 : null;
  return { ok: true, accessToken: access, refreshToken: rotated, expiresAt };
}, Effect.scoped);

// ---- The refresh (runs in the TenantDO) ----

/** A request to the TenantDO for a credential's current (or refreshed) access token. */
export interface VaultOAuthTokenRequest {
  facade: "cma" | "oai";
  credentialId: string;
  /** The tenant (the AAD of its secrets). */
  tenantId: string;
  /** `mcpUrlKey` of the MCP server the token is for: it must be the credential's. Absent: the facade itself asks. */
  urlKey?: string;
  /**
   * - `expiring`: refresh when the token expires within the margin, else return it;
   * - `unauthorized`: the MCP server answered 401 to `staleAuthorization`; a different current token is returned as is
   *   (another request refreshed it), else it is refreshed;
   * - `validate`: refresh now, even when the credential is marked (Managed Agents `mcp_oauth_validate`).
   */
  reason: "expiring" | "unauthorized" | "validate";
  /** The `Authorization` value the rejected request carried. */
  staleAuthorization?: string;
}

export type VaultOAuthTokenResult =
  | { ok: true; authorization: string; expiresAt: number | null; refreshed: boolean }
  | {
    ok: false;
    code: "mcp_oauth_refresh_failed" | "mcp_oauth_reauth_required";
    message: string;
    /** The refresh attempt, when one ran or was due (for `mcp_oauth_validate`). */
    refresh?: { status: "failed" | "connect_error" | "no_refresh_token"; http_response: CapturedResponse | null };
  };

/** What the refresh needs of the TenantDO: its documents, compare-and-set, the secret, and the egress fetch. */
export interface RefreshDeps {
  env: Env;
  get(namespace: string, id: string): Record<string, unknown> | null;
  /** Writes `credential` when the stored one still has `expectedUpdatedAt`; false otherwise. */
  cas(namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>): boolean;
  fetcher?: Fetcher;
  now?: () => number;
}

/** The minimal credential shape this module reads and writes (the full record is `CredentialRecord`). */
interface StoredOAuthCredential {
  id: string;
  vault_id: string;
  auth_type: string;
  url_key: string;
  mcp_server_url: string;
  updated_at: number;
  archived_at: number | null;
  sealed: string | null;
  oauth?: OAuthState;
  [k: string]: unknown;
}

export const credentialNamespace = (facade: "cma" | "oai") => `${facade}.vault_credential`;
export const credentialAad = (tenantId: string, facade: "cma" | "oai", credentialId: string) => `vault-credential:${tenantId}:${facade}:${credentialId}`;

function fail(code: "mcp_oauth_refresh_failed" | "mcp_oauth_reauth_required", credentialId: string, detail: string, refresh?: { status: "failed" | "connect_error" | "no_refresh_token"; http_response: CapturedResponse | null }): VaultOAuthTokenResult {
  const message = code === "mcp_oauth_reauth_required"
    ? `mcp_oauth_reauth_required: vault credential '${credentialId}' needs re-authorization: ${detail}. Update the credential with a new access token (or refresh token)`
    : `mcp_oauth_refresh_failed: vault credential '${credentialId}' could not be refreshed: ${detail}. The next call tries again`;
  return { ok: false, code, message, ...(refresh ? { refresh } : {}) };
}

/** Returns the credential's access token, refreshed first when the request calls for it. Runs inside the TenantDO. */
export async function refreshVaultCredential(deps: RefreshDeps, req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> {
  return runLegacy(refreshVaultCredentialEffect(deps, req).pipe(Effect.provide(FetchHttpClient.layer)));
}

export const refreshVaultCredentialEffect = Effect.fn("VaultOAuth.refreshCredential")(function*(deps: RefreshDeps, req: VaultOAuthTokenRequest) {
  const clock = yield* Clock.Clock;
  const now = deps.now ?? (() => clock.currentTimeMillisUnsafe());
  const ns = credentialNamespace(req.facade);
  const doc = deps.get(ns, req.credentialId);
  const cred = (doc?.credential ?? null) as StoredOAuthCredential | null;
  if (!cred || cred.archived_at || !cred.sealed) return fail("mcp_oauth_refresh_failed", req.credentialId, "it was archived or deleted");
  if (cred.auth_type !== "mcp_oauth" || !cred.oauth) return fail("mcp_oauth_refresh_failed", req.credentialId, "it is not an mcp_oauth credential");
  if (req.urlKey !== undefined && req.urlKey !== cred.url_key) return fail("mcp_oauth_refresh_failed", req.credentialId, "it is bound to another MCP server URL");
  const secret = yield* legacy(() => vaultSecret(deps.env));
  const aad = credentialAad(req.tenantId, req.facade, cred.id);
  const current = yield* legacy(() => openSecretBound(cred.sealed!, secret, aad));
  const oauth = cred.oauth;
  const currentResult: VaultOAuthTokenResult = { ok: true, authorization: `Bearer ${current}`, expiresAt: oauth.expires_at, refreshed: false };
  if (req.reason === "expiring" && !needsRefreshSoon(oauth, now())) return currentResult;
  if (req.reason === "unauthorized" && req.staleAuthorization !== undefined && req.staleAuthorization !== `Bearer ${current}`) return currentResult;
  if (!oauth.refresh || !oauth.sealed_refresh) {
    if (req.reason === "unauthorized" && !oauth.reauth_required_at) {
      const next = { ...cred, oauth: { ...oauth, reauth_required_at: now() }, updated_at: Math.max(now(), cred.updated_at + 1) };
      deps.cas(ns, cred.id, cred.updated_at, next);
    }
    return fail("mcp_oauth_reauth_required", cred.id, "the MCP server rejected the access token and the credential has no refresh token", { status: "no_refresh_token", http_response: null });
  }
  if (oauth.reauth_required_at && req.reason !== "validate") {
    return fail("mcp_oauth_reauth_required", cred.id, "an earlier refresh was refused by the token endpoint");
  }
  const refreshToken = yield* legacy(() => openSecretBound(oauth.sealed_refresh!, secret, refreshAad(aad)));
  const clientSecret = oauth.sealed_client_secret ? yield* legacy(() => openSecretBound(oauth.sealed_client_secret!, secret, clientSecretAad(aad))) : null;
  const result = yield* exchangeRefreshTokenEffect(deps.env, oauth.refresh, { refreshToken, clientSecret }, { fetcher: deps.fetcher, now });
  // The stored credential may have changed while the exchange ran (an update, an archive): the caller's values win.
  const latest = (deps.get(ns, cred.id)?.credential ?? null) as StoredOAuthCredential | null;
  const unchanged = latest !== null && latest.updated_at === cred.updated_at;
  const at = now();
  if (result.ok) {
    const next: StoredOAuthCredential = {
      ...cred,
      sealed: yield* legacy(() => sealSecretBound(result.accessToken, secret, aad)),
      oauth: {
        ...oauth,
        expires_at: result.expiresAt,
        sealed_refresh: result.refreshToken ? yield* legacy(() => sealSecretBound(result.refreshToken!, secret, refreshAad(aad))) : oauth.sealed_refresh,
        reauth_required_at: null,
        last_refresh: { at, status: "succeeded", http_status: 200 },
      },
      updated_at: Math.max(at, cred.updated_at + 1),
    };
    if (unchanged && deps.cas(ns, cred.id, cred.updated_at, next)) {
      console.log(JSON.stringify({ event: "vault_oauth_refreshed", facade: req.facade, credentialId: cred.id, reason: req.reason, rotated: Boolean(result.refreshToken), expiresInS: result.expiresAt ? Math.round((result.expiresAt - at) / 1000) : null }));
      return { ok: true, authorization: `Bearer ${result.accessToken}`, expiresAt: result.expiresAt, refreshed: true } satisfies VaultOAuthTokenResult;
    }
    // Rotated or archived meanwhile: what is stored now is the credential.
    const stored = (deps.get(ns, cred.id)?.credential ?? null) as StoredOAuthCredential | null;
    if (!stored || stored.archived_at || !stored.sealed) return fail("mcp_oauth_refresh_failed", cred.id, "it was archived or deleted during the refresh");
    const token = yield* legacy(() => openSecretBound(stored.sealed!, secret, aad));
    return { ok: true, authorization: `Bearer ${token}`, expiresAt: stored.oauth?.expires_at ?? null, refreshed: false } satisfies VaultOAuthTokenResult;
  }
  const refused = result.kind === "refused";
  console.warn(JSON.stringify({ event: "vault_oauth_refresh_failed", facade: req.facade, credentialId: cred.id, reason: req.reason, refused, httpStatus: result.http?.status_code ?? null }));
  if (unchanged) {
    const next: StoredOAuthCredential = {
      ...cred,
      oauth: { ...oauth, ...(refused ? { reauth_required_at: at } : {}), last_refresh: { at, status: result.status, http_status: result.http?.status_code ?? null } },
      updated_at: Math.max(at, cred.updated_at + 1),
    };
    deps.cas(ns, cred.id, cred.updated_at, next);
  }
  return fail(refused ? "mcp_oauth_reauth_required" : "mcp_oauth_refresh_failed", cred.id, result.reason, { status: result.status, http_response: result.http });
});

// ---- Asking the TenantDO (from the facade or an agent's MCP client) ----

type TenantOAuthStub = { vaultOAuthToken(req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> };

export function tenantOAuthStub(env: Pick<Env, "TENANT_DO">, tenantId: string): TenantOAuthStub {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as TenantOAuthStub;
}

/** The TenantDO's answer, or a named failure when its code is from before vault OAuth (deferred updates, 24 h). */
export async function askVaultOAuthToken(stub: TenantOAuthStub, req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> {
  return Effect.runPromise(askVaultOAuthTokenEffect(stub, req));
}

export const askVaultOAuthTokenEffect = Effect.fn("VaultOAuth.askTenant")(function*(stub: TenantOAuthStub, req: VaultOAuthTokenRequest) {
  const result = yield* Effect.result(Effect.tryPromise({ try: () => stub.vaultOAuthToken(req), catch: (err) => err }));
  if (Result.isFailure(result)) {
    const msg = result.failure instanceof Error ? result.failure.message : String(result.failure);
    return fail(
      "mcp_oauth_refresh_failed",
      req.credentialId,
      /vaultOAuthToken|not a function|does not exist|no such method/i.test(msg)
        ? "the account's object runs code from before vault OAuth refresh (a rollout is in progress)"
        : `the account's object failed (${msg.slice(0, 120)})`,
    );
  }
  return result.success;
});

/** The `Authorization` value to use after a 401, or a thrown `ApiError` named by the failure. */
export async function authorizationAfter401(
  env: Pick<Env, "TENANT_DO">,
  tenantId: string,
  ref: VaultOAuthRef,
  urlKey: string,
  staleAuthorization: string | undefined,
): Promise<string> {
  return runLegacy(authorizationAfter401Effect(env, tenantId, ref, urlKey, staleAuthorization));
}

export const authorizationAfter401Effect = Effect.fn("VaultOAuth.authorizationAfter401")(function*(
  env: Pick<Env, "TENANT_DO">,
  tenantId: string,
  ref: VaultOAuthRef,
  urlKey: string,
  staleAuthorization: string | undefined,
) {
  const res = yield* askVaultOAuthTokenEffect(tenantOAuthStub(env, tenantId), {
    facade: ref.facade,
    credentialId: ref.credentialId,
    tenantId,
    urlKey,
    reason: "unauthorized",
    ...(staleAuthorization !== undefined ? { staleAuthorization } : {}),
  });
  if (res.ok) return res.authorization;
  const fields = { code: res.code, message: res.message };
  if (res.code === "mcp_oauth_reauth_required") return yield* new UnauthorizedError(fields);
  return yield* new ProviderError(fields);
});

/** A valid `vaultOAuth` reference on an MCP server spec, or null. */
export function vaultOAuthRefOf(raw: unknown): VaultOAuthRef | null {
  if (!isOAuthRef(raw)) return null;
  return { facade: raw.facade, credentialId: raw.credentialId };
}

/**
 * The bearer token an MCP transport sends for a vault `mcp_oauth` server, refreshed after a 401 (pi-mcp's
 * `AuthProvider`: the transport retries the request once with the token this leaves behind). One provider is shared by
 * a server's discovery and its tool calls, so a refreshed token is used by the requests after it.
 */
export class VaultOAuthProvider {
  private current: string | undefined;
  private readonly env: Pick<Env, "TENANT_DO">;
  private readonly tenantId: string;
  private readonly ref: VaultOAuthRef;
  private readonly urlKey: string;
  constructor(env: Pick<Env, "TENANT_DO">, tenantId: string, ref: VaultOAuthRef, urlKey: string, initialAuthorization: string | undefined) {
    this.env = env;
    this.tenantId = tenantId;
    this.ref = ref;
    this.urlKey = urlKey;
    const m = initialAuthorization ? /^bearer\s+(.+)$/i.exec(initialAuthorization) : null;
    this.current = m ? m[1] : undefined;
  }

  async token(): Promise<string | undefined> {
    return this.current;
  }

  async onUnauthorized(ctx: { token?: string }): Promise<void> {
    const stale = ctx.token ?? this.current;
    const auth = await authorizationAfter401(this.env, this.tenantId, this.ref, this.urlKey, stale !== undefined ? `Bearer ${stale}` : undefined);
    this.current = auth.replace(/^bearer\s+/i, "");
  }
}

/** The header map without its `Authorization` (any casing), and that header's value. */
export function splitAuthorization(headers: Record<string, string> | undefined): { rest: Record<string, string> | undefined; authorization: string | undefined } {
  if (!headers) return { rest: undefined, authorization: undefined };
  let authorization: string | undefined;
  const rest: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization") authorization = v;
    else rest[k] = v;
  }
  return { rest, authorization };
}

// ---- Probing an MCP server (Managed Agents `mcp_oauth_validate`) ----

export type ProbeResult =
  | { ok: true }
  | { ok: false; unauthorized: boolean; http: CapturedResponse | null };

/** One MCP `initialize` with `authorization`: SSRF-checked, no redirect, a deadline, a bounded and scrubbed body. */
export async function probeMcpServer(env: WebhookUrlEnv, url: string, authorization: string, fetcher: Fetcher = fetch): Promise<ProbeResult> {
  return Effect.runPromise(probeMcpServerEffect(env, url, authorization, fetcher).pipe(
    Effect.provide(FetchHttpClient.layer),
  ));
}

export const probeMcpServerEffect = Effect.fn("VaultOAuth.probeMcpServer")(function*(
  env: WebhookUrlEnv, url: string, authorization: string, fetcher?: Fetcher,
): Effect.fn.Return<ProbeResult, never, HttpClient.HttpClient | Scope.Scope> {
  const safe = yield* Effect.result(assertSafeWebhookUrlEffect(url, env));
  if (Result.isFailure(safe)) return { ok: false, unauthorized: false, http: null };
  const outgoing = HttpClientRequest.post(safe.success, {
    headers: { Accept: "application/json, text/event-stream", Authorization: authorization },
  });
  const request = HttpClientRequest.bodyJsonUnsafe(outgoing, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "camelrun-v2", version: "2.0.0" } },
  });
  const sent = yield* Effect.result(fetchVaultResponse(request, fetcher ?? (yield* FetchHttpClient.Fetch), EGRESS_DEADLINES.mcpDiscoveryMs));
  if (Result.isFailure(sent)) return { ok: false, unauthorized: false, http: null };
  const res = sent.success;
  if (res.ok) {
    if (res.body) yield* Effect.tryPromise(() => res.body!.cancel()).pipe(Effect.ignore);
    return { ok: true };
  }
  const token = authorization.replace(/^bearer\s+/i, "");
  const insufficientScope = res.status === 403 && /(?:^|[\s,])error="?insufficient_scope"?/i.test(res.headers.get("www-authenticate") ?? "");
  return { ok: false, unauthorized: res.status === 401 || insufficientScope, http: yield* captureResponseEffect(res, [token]) };
}, Effect.scoped);
