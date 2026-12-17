/**
 * CamelRun v2 OAuth 2.1 Authorization Server backed by `env.MEDIA_BUCKET` R2.
 *
 * Implements:
 * - RFC 8414 Authorization Server Metadata (`/.well-known/oauth-authorization-server`)
 * - RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource*`)
 * - RFC 7591 Dynamic Client Registration (`POST /oauth/register`)
 * - OAuth 2.1 Authorization Code + PKCE S256 (`GET/POST /oauth/authorize`, `POST /oauth/token`)
 * - Single-use authorization codes and rotating refresh tokens, each consumed with an R2 conditional write
 *   (etag compare-and-swap), so exactly one request redeems a code or rotates a refresh token
 * - Rotating refresh tokens with 10-second concurrent retry grace window
 * - RFC 7009 Token Revocation (`POST /oauth/revoke`)
 *
 * Tenant membership and suspension are checked before a grant can be issued, refreshed or used.
 */

import { normalizeHostedOrigin, publicHostnames, type PublicHostsEnv } from "../../shared/public-hosts.ts";

export { normalizeHostedOrigin };
import type { Context, Hono } from "hono";
import { verifyAdminHeader } from "./auth.ts";
import { consoleKeyCurrent } from "./console-key.ts";
import {
  bytesToHex,
  constantTimeEqual,
  fromBase64Url,
  sha256Hex,
  toBase64Url,
  vaultKeys,
  sealingSecret,
  verifyWithVaultKeys,
} from "./crypto.ts";
import {
  MCP_CLIENT_KINDS,
  MCP_CLIENT_LABELS,
  mcpClientKind,
  type McpClientKind,
} from "./mcp-client-kind.ts";
import {
  isLegacyV1ClientId,
  LEGACY_V1_OAUTH_ISSUER,
  resolveOAuthAuthorizeIssuer,
} from "./oauth-issuer.ts";
import { logEvent, mapWithConcurrency, readStreamBounded, StreamTooLargeError, withTimeout } from "./lib/reliable.ts";
import { CREDENTIAL_SCOPES } from "./lib/scopes.ts";
import { recordOAuthTokenIssued } from "./funnel-analytics.ts";
import { configuredScanLoginTenant } from "./scan-login.ts";
import { teamRpc, teamsEnabled, type OAuthAccess, type OAuthCutoffs } from "./teams.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";

export {
  isLegacyV1ClientId,
  LEGACY_V1_OAUTH_ISSUER,
  MCP_CLIENT_KINDS,
  MCP_CLIENT_LABELS,
  mcpClientKind,
  resolveOAuthAuthorizeIssuer,
  type McpClientKind,
};

export const OAUTH_ACCESS_PREFIX = "aro_";
export const OAUTH_REFRESH_PREFIX = "arr_";
export const OAUTH_CODE_PREFIX = "arc_";

export const ACCESS_TOKEN_MS = 3600_000; // 1 hour
export const REFRESH_TOKEN_MS = 30 * 86_400_000; // 30 days
export const REFRESH_GRACE_MS = 10_000; // 10 seconds
export const AUTH_CODE_MS = 600_000; // 10 minutes
export const CSRF_TTL_MS = 15 * 60_000; // 15 minutes
export const USED_AT_THROTTLE_MS = 5 * 60_000; // 5 minutes

const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
const OAUTH_SCOPES = ["agents", "mcp", ...CREDENTIAL_SCOPES];
export type OAuthAuthMethod = (typeof AUTH_METHODS)[number];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Allow both v2 random hex IDs (`mcp_<32hex>`) and migrated v1 stateless signed client IDs (`mcp_<b64url>.<sig>`).
const CLIENT_ID_RE = /^mcp_[A-Za-z0-9._-]{8,512}$/;
const CSRF_COOKIE_NAME = "cr_oauth_csrf";
const MAX_FORM_BYTES = 64 * 1024;
const MAX_REGISTER_BYTES = 32 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const OAUTH_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Cache-Control": "no-store",
};

const PAGE_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "Referrer-Policy": "same-origin",
};

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: OAuthAuthMethod;
  clientSecretHash: string | null;
  grantTypes: string[];
  responseTypes: string[];
  clientKind: McpClientKind;
  createdAt: number;
}

interface OAuthCodeRecord {
  codeHash: string;
  /** Hosted MCP only. The first selected team owns the shared grant record. */
  teamIds?: string[];
  chatgptProfileId?: string;
  tenantId: string;
  accountId?: string;
  email: string | null;
  login: string | null;
  provider?: OAuthUserSession["provider"];
  resource?: string | null;
  clientId: string;
  clientName: string;
  clientKind: McpClientKind;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  createdAt: number;
  expiresAt: number;
  /** Set when the code is redeemed; the record stays until expiry so a second redemption is recognised. */
  consumedAt?: number | null;
  /** The grant minted by the redemption, revoked if the code is presented again. */
  grantId?: string | null;
}

export interface OAuthGrantRecord {
  grantId: string;
  /** Hosted MCP only. The first selected team owns the shared grant record. */
  teamIds?: string[];
  chatgptProfileId?: string;
  tenantId: string;
  accountId?: string;
  clientId: string;
  clientName: string;
  clientKind: McpClientKind;
  scope: string;
  email: string | null;
  login: string | null;
  provider?: OAuthUserSession["provider"];
  resource?: string | null;
  createdAt: number;
  usedAt: number | null;
  revokedAt: number | null;
}

interface OAuthTokenRecord {
  kind: "access" | "refresh";
  tokenHash: string;
  tenantId: string;
  grantId: string;
  clientId: string;
  clientKind: McpClientKind;
  scope: string;
  resource?: string | null;
  createdAt: number;
  expiresAt: number;
  usedAt?: number | null;
  revokedAt?: number | null;
  successor?: string | null;
}

export interface OAuthUserSession {
  tenantId: string;
  accountId?: string;
  apiKeyHash?: string;
  email?: string | null;
  login?: string | null;
  name?: string | null;
  provider?: "github" | "google" | "password" | null;
  /** Ingress checked its operator allowlist against the verified sign-in identity. */
  opsAuthorized?: boolean;
}

export interface ResolvedOAuthToken {
  /** Hosted MCP only. The first selected team owns the shared grant record. */
  teamIds?: string[];
  chatgptProfileId?: string;
  tenantId: string;
  /** The team member who granted it (teams); absent on a grant from before teams, which is the account founder's. */
  accountId?: string;
  grantId: string;
  clientId: string;
  clientName: string;
  clientKind: McpClientKind;
  scopes: string[];
  resource: string | null;
  email: string | null;
  login: string | null;
  provider: OAuthUserSession["provider"];
}

class OAuthError extends Error {
  readonly code: string;
  readonly status: 400 | 401;
  redirect?: { redirectUri: string; state?: string; clientId?: string };

  constructor(code: string, description: string, status: 400 | 401 = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

function clientKey(clientId: string): string {
  return `oauth/clients/${clientId}.json`;
}

function codeKey(codeHash: string): string {
  return `oauth/codes/${codeHash}.json`;
}

function tokenKey(tokenHash: string): string {
  return `oauth/tokens/${tokenHash}.json`;
}

function teamGrantIndex(tenantId: string, grantId: string) {
  return `oauth/team-index/${tenantId}/${grantId}.json`;
}

function grantKey(tenantId: string, grantId: string): string {
  return `oauth/grants/${tenantId}/${grantId}.json`;
}

function requireMediaBucket(env: Env): R2Bucket {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  return env.MEDIA_BUCKET;
}

async function storeGetJson<T>(env: Env, key: string): Promise<T | null> {
  const obj = await requireMediaBucket(env).get(key);
  if (!obj) return null;
  try {
    return (await obj.json()) as T;
  } catch {
    return null;
  }
}

async function storeGetJsonVersioned<T>(env: Env, key: string): Promise<{ value: T; etag: string } | null> {
  const obj = await requireMediaBucket(env).get(key);
  if (!obj) return null;
  try {
    return { value: (await obj.json()) as T, etag: obj.etag };
  } catch {
    return null;
  }
}

async function storePutJson(env: Env, key: string, value: unknown): Promise<void> {
  await requireMediaBucket(env).put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

/**
 * Writes `value` only if the object still has `etag` (R2 conditional put). Returns false when another writer changed
 * it first. This is the compare-and-swap that makes code redemption and refresh rotation single-use.
 */
async function storePutJsonIfMatch(env: Env, key: string, value: unknown, etag: string): Promise<boolean> {
  const written = await requireMediaBucket(env).put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    onlyIf: { etagMatches: etag },
  });
  return written != null;
}

/** One opaque profile per authenticated person and selected team, independent of grants and display names. */
async function getChatgptProfileId(env: Env, accountId: string, tenantId: string): Promise<string> {
  const pair = await sha256Hex(JSON.stringify([accountId, tenantId]));
  const key = `oauth/chatgpt-profiles/${pair}.json`;
  const bucket = requireMediaBucket(env);
  const readId = async () => {
    const value = await storeGetJson<{ id: string }>(env, key);
    return typeof value?.id === "string" && /^prf_[a-f0-9]{32}$/.test(value.id) ? value.id : undefined;
  };
  const existing = await readId();
  if (existing) return existing;
  const id = `prf_${randomHex(16)}`;
  // A simultaneous connect/refresh must use the same stored identity.
  if (await bucket.put(key, JSON.stringify({ id }), { onlyIf: { etagDoesNotMatch: "*" } })) return id;
  const winner = await readId();
  if (!winner) throw new Error("ChatGPT profile ID unavailable");
  return winner;
}

async function storeDelete(env: Env, key: string): Promise<void> {
  await requireMediaBucket(env).delete(key);
}

async function storeListKeys(env: Env, prefix: string): Promise<string[]> {
  const bucket = requireMediaBucket(env);
  const keys: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of page.objects) keys.push(obj.key);
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  return keys;
}

function randomBase64Url(byteLength: number): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

function randomHex(byteLength: number): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return bytesToHex(buf);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return toBase64Url(new Uint8Array(digest));
}

async function hmacBase64Url(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

async function deriveSuccessorKey(refreshToken: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`oauth-successor:${refreshToken}`));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function sealSuccessor(refreshToken: string, value: Record<string, unknown>): Promise<string> {
  const key = await deriveSuccessorKey(refreshToken);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(JSON.stringify(value)),
  );
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

async function unsealSuccessor(refreshToken: string, sealed: string): Promise<Record<string, unknown> | null> {
  try {
    const [ivB64, cipherB64] = sealed.split(".");
    if (!ivB64 || !cipherB64) return null;
    const key = await deriveSuccessorKey(refreshToken);
    const iv = fromBase64Url(ivB64);
    const cipher = fromBase64Url(cipherB64);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      cipher as BufferSource,
    );
    return JSON.parse(decoder.decode(plain)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function parseCookies(header: string | null): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) out[name] = val;
  }
  return out;
}

function validRedirect(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || uri.includes("#")) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return (
    /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) &&
    !["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"].includes(url.protocol)
  );
}

function redirectMatches(registered: string, given: string): boolean {
  if (registered === given) return true;
  try {
    const a = new URL(registered);
    const b = new URL(given);
    return (
      a.protocol === "http:" &&
      b.protocol === "http:" &&
      LOOPBACK_HOSTS.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

function destinationOf(uri: string): string {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:") return `${url.protocol}//${url.host}`;
  const shown = `${url.protocol}${uri.slice(url.protocol.length).split("?")[0]}`;
  return shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
}

function renderHtmlPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · camelRun</title><style>
:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--card:#fff;--line:#e7e5e4;--accent:#1c1917;--on:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--fg:#f5f5f4;--muted:#a8a29e;--card:#1c1917;--line:#292524;--accent:#f5f5f4;--on:#0c0a09}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;padding:16px;box-sizing:border-box}
main{box-sizing:border-box;min-width:0;max-width:440px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 12px}.muted{color:var(--muted);font-size:13px}code{font-size:13px}
button,.button{display:inline-block;border:1px solid var(--accent);background:var(--accent);color:var(--on);border-radius:8px;padding:8px 16px;font:inherit;cursor:pointer;text-decoration:none}
.secondary{background:transparent;color:var(--fg)}.brand{font-weight:600;margin-bottom:16px}
.destination{border:1px solid var(--line);border-radius:8px;padding:10px 12px;word-break:break-all}.destination code{font-size:15px}
.scopes{display:flex;gap:6px;flex-wrap:wrap;margin:10px 0}.scope{border:1px solid var(--line);border-radius:6px;padding:2px 8px;font-size:12px}
fieldset{min-width:0;border:1px solid var(--line);border-radius:8px}legend{font-weight:600}
label{display:block;padding:6px;overflow-wrap:anywhere;cursor:pointer}
.choices{max-height:30vh;overflow:auto;border-top:1px solid var(--line)}
fieldset:has([name=all_teams]:checked) .choices label{pointer-events:none;cursor:default}
fieldset:has([name=all_teams]:checked) .choices input{display:none}
fieldset:has([name=all_teams]:checked) .choices label:before{content:"✓ "}
.actions{display:flex;gap:8px;margin-top:16px}</style></head><body><main><div class="brand">camelRun</div>${body}</main></body></html>`;
}

/** Public OAuth issuer origin (respecting `VOICE_PUBLIC_URL` when configured). */
export function oauthIssuerFor(request: Request, env: Env): string {
  const configured = env.VOICE_PUBLIC_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(request.url).origin;
}

/**
 * Issuer returned in the RFC 9207 `iss` authorization-response parameter.
 */
export function oauthAuthorizeIssuerFor(
  request: Request,
  env: Env,
  clientId: string | undefined,
): string {
  return resolveOAuthAuthorizeIssuer(oauthResourceOriginFor(request, env), clientId);
}

/** Reached resource origin for RFC 9728 protected-resource metadata. */
export function oauthResourceOriginFor(request: Request, env: Env): string {
  const url = new URL(request.url);
  const configured = env.VOICE_PUBLIC_URL?.trim()?.replace(/\/+$/, "");
  if (configured) {
    try {
      const cfgUrl = new URL(configured);
      if (url.host === cfgUrl.host || LOOPBACK_HOSTS.has(url.hostname)) {
        return configured;
      }
      if (url.protocol === "http:" && cfgUrl.protocol === "https:") {
        return `https://${url.host}`;
      }
    } catch {
      // Ignore malformed VOICE_PUBLIC_URL
    }
  }
  return url.origin;
}

export function oauthAuthorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    scopes_supported: OAUTH_SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: [...AUTH_METHODS],
    revocation_endpoint_auth_methods_supported: [...AUTH_METHODS],
    authorization_response_iss_parameter_supported: true,
  };
}

export function oauthProtectedResourceDocument(
  resourceUrl: string,
  issuerOrigin: string,
  tenantMcp: boolean,
) {
  return {
    resource: resourceUrl,
    authorization_servers: [issuerOrigin],
    bearer_methods_supported: ["header"],
    scopes_supported: tenantMcp ? ["agents", ...CREDENTIAL_SCOPES] : ["agents"],
    resource_name: "camelRun",
    resource_documentation: "https://camelai.com/docs/camelrun/overview",
  };
}

type CsrfBinding = {
  offeredTeams?: string[];
  tenantId: string;
  accountId?: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | null;
  scope?: string;
};

function csrfHmac(secret: string, nonce: string, expStr: string, binding: CsrfBinding): Promise<string> {
  return hmacBase64Url(
    secret,
    `oauth-csrf:${nonce}:${expStr}:${binding.tenantId}:${binding.clientId}:${binding.redirectUri}:${binding.codeChallenge}:${binding.resource ?? ""}${binding.accountId ? ":" + binding.accountId : ""}` +
      (binding.offeredTeams ? ":" + JSON.stringify(binding.offeredTeams) : "") +
      (binding.scope ? "\0" + binding.scope : ""),
  );
}

export async function mintCsrfToken(env: Env, binding: CsrfBinding): Promise<{ token: string; nonce: string }> {
  const nonce = randomBase64Url(18);
  const exp = String(Date.now() + CSRF_TTL_MS);
  return { token: `${nonce}.${exp}.${await csrfHmac(sealingSecret(vaultKeys(env)), nonce, exp, binding)}`, nonce };
}

export async function verifyCsrfToken(
  env: Env,
  token: string | null,
  cookieNonce: string | undefined,
  binding: CsrfBinding,
): Promise<boolean> {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [nonce, expStr, providedMac] = parts;
  const exp = Number(expStr);
  if (!nonce || !expStr || !providedMac || !Number.isFinite(exp) || exp <= Date.now()) return false;
  if (cookieNonce !== undefined && !constantTimeEqual(cookieNonce, nonce)) return false;
  return verifyWithVaultKeys(vaultKeys(env), providedMac, secret => csrfHmac(secret, nonce, expStr, binding));
}

function normalizeScope(raw: string | null | undefined): string {
  if (!raw) return "agents";
  const parts = raw
    .trim()
    .split(/\s+/)
    .filter((s) => OAUTH_SCOPES.includes(s));
  return parts.length > 0 ? [...new Set(parts)].join(" ") : "agents";
}

function getVerifiedConsoleSession(env: Env, request: Request): OAuthUserSession | null {
  if (!verifyAdminHeader(env, request)) return null;
  const raw = request.headers.get("x-oauth-session");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OAuthUserSession>;
    if (typeof parsed.tenantId !== "string" || !parsed.tenantId.trim()) return null;
    return {
      tenantId: parsed.tenantId.trim(),
      apiKeyHash: typeof parsed.apiKeyHash === "string" && /^[0-9a-f]{64}$/.test(parsed.apiKeyHash) ? parsed.apiKeyHash : undefined,
      accountId: typeof parsed.accountId === "string" && parsed.accountId.trim() ? parsed.accountId.trim() : undefined,
      email: typeof parsed.email === "string" ? parsed.email : null,
      login: typeof parsed.login === "string" ? parsed.login : null,
      name: typeof parsed.name === "string" ? parsed.name : null,
      provider: parsed.provider === "github" || parsed.provider === "google" || parsed.provider === "password"
        ? parsed.provider
        : null,
      opsAuthorized: parsed.opsAuthorized === true,
    };
  } catch {
    return null;
  }
}

async function readLimitedText(request: Request, maxBytes: number): Promise<string> {
  try {
    const bytes = await readStreamBounded(request.body, request.headers.get("content-length"), maxBytes);
    return decoder.decode(bytes);
  } catch (err) {
    if (err instanceof StreamTooLargeError) {
      throw new OAuthError("invalid_request", `Request body exceeds ${maxBytes} bytes`);
    }
    throw err;
  }
}

async function readFormOrJsonParams(request: Request): Promise<URLSearchParams> {
  const text = await readLimitedText(request, MAX_FORM_BYTES);
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new OAuthError("invalid_request", "Malformed JSON body");
    }
    if (!parsed || typeof parsed !== "object") {
      throw new OAuthError("invalid_request", "Expected JSON object");
    }
    const entries: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") entries.push([k, v]);
    }
    return new URLSearchParams(entries);
  }
  return new URLSearchParams(text);
}

async function loadClient(env: Env, clientId: string | null | undefined): Promise<OAuthClientRecord | null> {
  if (!clientId || !CLIENT_ID_RE.test(clientId) || clientId.includes("..")) return null;
  return storeGetJson<OAuthClientRecord>(env, clientKey(clientId));
}

async function authenticateOAuthClient(
  env: Env,
  request: Request,
  form: URLSearchParams,
): Promise<OAuthClientRecord> {
  let clientId = form.get("client_id") ?? undefined;
  let secret = form.get("client_secret") ?? undefined;

  const authHeader = request.headers.get("authorization") ?? "";
  const basicMatch = /^Basic\s+(.+)$/i.exec(authHeader);
  if (basicMatch?.[1]) {
    let decoded: string;
    try {
      decoded = atob(basicMatch[1].trim());
    } catch {
      throw new OAuthError("invalid_client", "Malformed Basic credentials", 401);
    }
    const colon = decoded.indexOf(":");
    if (colon < 0) throw new OAuthError("invalid_client", "Malformed Basic credentials", 401);
    clientId = decodeURIComponent(decoded.slice(0, colon));
    secret = decodeURIComponent(decoded.slice(colon + 1));
  }

  const client = await loadClient(env, clientId);
  if (!client) {
    throw new OAuthError("invalid_client", "Unknown client", 401);
  }
  if (client.tokenEndpointAuthMethod !== "none") {
    if (!secret || !client.clientSecretHash) {
      throw new OAuthError("invalid_client", "Wrong or missing client secret", 401);
    }
    const secretHash = await sha256Hex(secret);
    if (!constantTimeEqual(secretHash, client.clientSecretHash)) {
      throw new OAuthError("invalid_client", "Wrong or missing client secret", 401);
    }
  }
  return client;
}

async function validateAuthorizationParams(
  env: Env,
  request: Request,
  params: URLSearchParams,
): Promise<{
  client: OAuthClientRecord;
  redirectUri: string;
  state: string | undefined;
  codeChallenge: string;
  scope: string;
  resource: string | null;
}> {
  const client = await loadClient(env, params.get("client_id"));
  if (!client) {
    throw new OAuthError(
      "invalid_client",
      "This application is not registered here (unknown client_id). Try connecting it again.",
    );
  }
  const redirectUri =
    params.get("redirect_uri") ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
  if (!redirectUri || !client.redirectUris.some((reg) => redirectMatches(reg, redirectUri))) {
    throw new OAuthError("invalid_request", "The redirect URI is not one this application registered.");
  }

  const state = params.get("state") ?? undefined;
  const fail = (code: string, description: string) => {
    const err = new OAuthError(code, description);
    err.redirect = { redirectUri, state, clientId: client.clientId };
    return err;
  };

  if (params.get("response_type") !== "code") {
    throw fail("unsupported_response_type", "response_type must be code");
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeChallenge)) {
    throw fail("invalid_request", "PKCE is required: code_challenge with code_challenge_method S256");
  }
  if ((state?.length ?? 0) > 2000) {
    throw fail("invalid_request", "state is too long");
  }

  if (params.getAll("resource").length > 1) {
    throw fail("invalid_target", "Only one resource target is supported");
  }
  const resourceParam = params.get("resource");
  if (resourceParam !== null && resourceParam.trim() !== "") {
    const issuerOrigin = oauthIssuerFor(request, env);
    const reachedOrigin = oauthResourceOriginFor(request, env);
    const origins = new Set([issuerOrigin, reachedOrigin, ...publicHostnames(env).map((h) => `https://${h}`)]);
    const validResource = [...origins].some(
      (orig) =>
        resourceParam === orig ||
        resourceParam === `${orig}/` ||
        resourceParam === `${orig}/mcp` ||
        resourceParam === `${orig}/mcp/` ||
        resourceParam === `${orig}/v2/mcp` ||
        resourceParam === `${orig}/v2/mcp/` ||
        resourceParam === `${orig}/v3/mcp` ||
        resourceParam === `${orig}/v3/mcp/` ||
        resourceParam === `${orig}/ops/mcp` ||
        (resourceParam.startsWith(`${orig}/v2/agents/`) && /^\/v2\/agents\/[^/]+\/mcp\/?$/.test(resourceParam.slice(orig.length))),
    );
    if (!validResource) {
      throw fail("invalid_target", `Unsupported resource target: ${resourceParam.slice(0, 120)}`);
    }
  }

  const scope = normalizeScope(params.get("scope"));
  if (scope.includes("credential:") && resourceParam?.trim() && parseOAuthResourceTarget(resourceParam, env).kind !== "tenant") {
    throw fail("invalid_scope", "Credential scopes require tenant access");
  }
  return { client, redirectUri, state, codeChallenge, scope, resource: resourceParam?.trim() ? resourceParam : null };
}

function redirectWithOAuthParams(
  c: Context,
  to: { redirectUri: string; state?: string },
  issuer: string,
  params: Record<string, string>,
): Response {
  const url = new URL(to.redirectUri);
  for (const [k, v] of Object.entries({
    ...params,
    ...(to.state !== undefined ? { state: to.state } : {}),
    iss: issuer,
  })) {
    url.searchParams.set(k, v);
  }
  return c.redirect(url.href, 302);
}

type IssuedTokens = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

async function issueTokensForGrant(
  env: Env,
  grant: OAuthGrantRecord,
  grantEtag?: string,
): Promise<{ tokens: IssuedTokens; tokenKeys: [string, string] }> {
  if (grant.clientKind === "chatgpt" && grant.accountId && !grant.teamIds && !grant.chatgptProfileId &&
    parseOAuthResourceTarget(grant.resource, env).kind === "tenant") {
    try {
      grant = { ...grant, chatgptProfileId: await getChatgptProfileId(env, grant.accountId, grant.tenantId) };
    } catch {
      // The profile labels are optional. OAuth and existing tools must still work.
      logEvent("chatgpt_profile_unavailable", {});
    }
  }
  const now = Date.now();
  const accessToken = `${OAUTH_ACCESS_PREFIX}${randomBase64Url(32)}`;
  const refreshToken = `${OAUTH_REFRESH_PREFIX}${randomBase64Url(32)}`;
  const [accessHash, refreshHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
  const shared = {
    tenantId: grant.tenantId,
    grantId: grant.grantId,
    clientId: grant.clientId,
    clientKind: grant.clientKind,
    scope: grant.scope,
    resource: grant.resource ?? null,
    createdAt: now,
    revokedAt: null,
  };
  const accessRecord: OAuthTokenRecord = { ...shared, kind: "access", tokenHash: accessHash, expiresAt: now + ACCESS_TOKEN_MS };
  const refreshRecord: OAuthTokenRecord = { ...shared, kind: "refresh", tokenHash: refreshHash, expiresAt: now + REFRESH_TOKEN_MS, usedAt: null, successor: null };

  await Promise.all([
    storePutJson(env, tokenKey(accessHash), accessRecord),
    storePutJson(env, tokenKey(refreshHash), refreshRecord),
    grantEtag === undefined
      ? storePutJson(env, grantKey(grant.tenantId, grant.grantId), { ...grant, usedAt: now })
      : storePutJsonIfMatch(env, grantKey(grant.tenantId, grant.grantId), { ...grant, usedAt: now }, grantEtag),
  ]);

  return {
    tokens: {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_MS / 1000),
      refresh_token: refreshToken,
      scope: grant.scope,
    },
    tokenKeys: [tokenKey(accessHash), tokenKey(refreshHash)],
  };
}

export type OAuthResourceTarget =
  | { kind: "unbound" }
  | { kind: "tenant"; origin: string }
  | { kind: "agent"; origin: string; agentRef: string }
  | { kind: "ops"; origin: string }
  | { kind: "unknown" };

export type OAuthExpectedAudience =
  | { kind: "tenant"; origin?: string }
  | {
      kind: "agent";
      origin?: string;
      matchesAgent: (tenantId: string, agentRef: string) => Promise<boolean> | boolean;
    };

// V3 tools dispatch to tenant REST endpoints. A bearer must identify one team.
function isV3McpResource(resource: string | null): boolean {
  try {
    return !!resource && /^\/v3\/mcp\/*$/.test(new URL(resource).pathname);
  } catch {
    return false;
  }
}

function isOpsMcpResource(resource: string | null | undefined): boolean {
  if (!resource) return false;
  try {
    return (new URL(resource).pathname.replace(/\/+$/, "") || "/") === "/ops/mcp";
  } catch {
    return false;
  }
}

export function parseOAuthResourceTarget(resource: string | null | undefined, env: PublicHostsEnv): OAuthResourceTarget {
  if (resource == null || resource === "") return { kind: "unbound" };
  try {
    const url = new URL(resource);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const origin = normalizeHostedOrigin(url.origin, env);
    if (path === "/ops/mcp") return { kind: "ops", origin };
    if (path === "/" || path === "/mcp" || path === "/v2/mcp" || path === "/v3/mcp") return { kind: "tenant", origin };
    const agentMatch = /^\/v2\/agents\/([^/]+)\/mcp$/.exec(path);
    if (agentMatch?.[1]) {
      return { kind: "agent", origin, agentRef: decodeURIComponent(agentMatch[1]) };
    }
    return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

function normalizeHostedResource(resource: string | null | undefined, env: PublicHostsEnv): string | null {
  if (!resource) return null;
  try {
    const url = new URL(resource);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return `${normalizeHostedOrigin(url.origin, env)}${path}`;
  } catch {
    return resource;
  }
}

function requireGrantResource(params: URLSearchParams, resource: string | null | undefined, env: PublicHostsEnv): void {
  const requested = params.get("resource");
  if (params.getAll("resource").length > 1) {
    throw new OAuthError("invalid_target", "The resource differs from the authorization grant");
  }
  if (requested === null || requested === resource) return;
  // Ops grants strictly require an exact origin+path match; non-ops grants can never upgrade to ops.
  if (isOpsMcpResource(resource) || isOpsMcpResource(requested)) {
    throw new OAuthError("invalid_target", "The resource differs from the authorization grant");
  }
  // Legacy unbound grants and hosted MCP alias/trailing-slash equivalents (the PUBLIC_HOSTNAMES aliases).
  if (resource == null) return;
  if (normalizeHostedResource(requested, env) !== normalizeHostedResource(resource, env)) {
    throw new OAuthError("invalid_target", "The resource differs from the authorization grant");
  }
}

/** During Deploy 1 an older tenant only knows the suspension check. A flag rollback still uses stored cutoffs. */
export async function checkOAuthAccess(env: Env, tenantId: string, access: OAuthAccess): Promise<boolean> {
  const tenant = getTenantStub(env, tenantId);
  if (teamsEnabled(env)) return teamRpc(() => tenant.checkOAuthAccess(access));
  try {
    return await tenant.checkOAuthAccess(access);
  } catch (error) {
    if (!isMissingRpcMethod(error, "checkOAuthAccess")) throw error;
    const [profile] = await Promise.all([tenant.getProfile(), tenant.assertAccountAccess()]);
    return !!profile;
  }
}

// A legacy grant belongs to the founder. checkOAuthAccess applies its cutoff on demotion.
async function mayGrantCredentials(env: Env, tenantId: string, accountId?: string) {
  return !accountId || teamRpc(async () => getTenantStub(env, tenantId).oauthGrantMayUseCredentials(accountId));
}

async function grantAccess(env: Env, record: OAuthGrantRecord | OAuthCodeRecord) {
  const access = { accountId: record.accountId, issuedAt: record.createdAt };
  // Scopes are shared by every selected team. Recheck each team's role on use, refresh and workflow wake.
  const check = async (id: string) => await checkOAuthAccess(env, id, access) &&
    (!record.scope.includes("credential:") || await mayGrantCredentials(env, id, record.accountId));
  if (!record.teamIds) return check(record.tenantId);
  if (!record.accountId || !teamsEnabled(env)) return false;
  const checks = await mapWithConcurrency(record.teamIds, 6, check);
  return checks.every(Boolean);
}

/** Inspect whether an OAuth grant is active and return its current scopes (used on workflow wake). */
export async function inspectOAuthGrant(
  env: Env,
  tenantId: string,
  grantId: string,
): Promise<{ active: boolean; scopes?: string[] }> {
  // Workflows remember the executing team. Follow its index back to the one
  // authoritative grant so revocation and refresh never need to update copies.
  let grant = await storeGetJson<OAuthGrantRecord>(env, grantKey(tenantId, grantId));
  if (!grant) {
    const owner = await storeGetJson<string>(env, teamGrantIndex(tenantId, grantId));
    if (!owner) return { active: false };
    grant = await storeGetJson<OAuthGrantRecord>(env, grantKey(owner, grantId));
    if (!grant?.teamIds?.includes(tenantId)) return { active: false };
  }
  if (grant.revokedAt != null) return { active: false };
  if (!(await grantAccess(env, grant))) return { active: false };
  return {
    active: true,
    scopes: grant.scope.split(/\s+/).filter(Boolean),
  };
}

/**
 * Verifies an opaque `aro_...` OAuth access token from R2, returning the bound tenant/grant
 * and updating `grant.usedAt` at most once every 5 minutes so R2 writes stay tiny.
 */
export async function resolveOAuthAccessToken(
  env: Env,
  token: string,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  expectedResource?: string | OAuthExpectedAudience,
): Promise<ResolvedOAuthToken | null> {
  if (!token.startsWith(OAUTH_ACCESS_PREFIX)) return null;
  const hash = await sha256Hex(token);
  const record = await storeGetJson<OAuthTokenRecord>(env, tokenKey(hash));
  const now = Date.now();
  if (!record || record.kind !== "access" || record.revokedAt != null || record.expiresAt <= now) {
    return null;
  }

  const stored = await storeGetJsonVersioned<OAuthGrantRecord>(env, grantKey(record.tenantId, record.grantId));
  const grant = stored?.value;
  if (!stored || !grant || grant.revokedAt != null) {
    return null;
  }
  if (typeof expectedResource === "string") {
    // Ops requires an explicitly bound token. Legacy unbound tokens cannot authorize it.
    if (record.resource !== expectedResource || grant.resource !== expectedResource) return null;
  } else {
    if ((record.resource ?? null) !== (grant.resource ?? null)) return null;
    const target = parseOAuthResourceTarget(grant.resource, env);
    if (target.kind === "ops" || target.kind === "unknown") {
      // An ops or unrecognized grant must not authorize hosted MCP or tenant APIs.
      return null;
    }
    const expectedOrigin = expectedResource?.origin ? normalizeHostedOrigin(expectedResource.origin, env) : null;
    if (!expectedResource || expectedResource.kind === "tenant") {
      // Tenant-wide routes (REST API and tenant MCP catalogs) reject per-agent OAuth tokens.
      if (target.kind === "agent") return null;
      if (target.kind === "tenant" && expectedOrigin && target.origin !== expectedOrigin) return null;
    } else if (expectedResource.kind === "agent") {
      if (target.kind === "tenant") {
        if (expectedOrigin && target.origin !== expectedOrigin) return null;
      } else if (target.kind === "agent") {
        if (expectedOrigin && target.origin !== expectedOrigin) return null;
        if (!(await expectedResource.matchesAgent(grant.tenantId, target.agentRef))) return null;
      }
    }
  }

  // A multi-team connection requires explicit routing through hosted MCP.
  if (grant.teamIds && (typeof expectedResource !== "object" || expectedResource.kind !== "tenant")) return null;
  if (!await grantAccess(env, grant)) return null;

  // Throttled usedAt update (at most once per 5 minutes)
  if (!grant.usedAt || now - grant.usedAt >= USED_AT_THROTTLE_MS) {
    const touchPromise = storePutJsonIfMatch(env, grantKey(grant.tenantId, grant.grantId), {
      ...grant,
      usedAt: now,
    }, stored.etag).catch(() => {});
    if (ctx) ctx.waitUntil(touchPromise);
    else await touchPromise;
  }

  return {
    tenantId: grant.tenantId,
    teamIds: grant.teamIds,
    chatgptProfileId: grant.chatgptProfileId,
    ...(grant.accountId ? { accountId: grant.accountId } : {}),
    grantId: grant.grantId,
    clientId: grant.clientId,
    clientName: grant.clientName,
    clientKind: grant.clientKind,
    scopes: grant.scope.split(/\s+/).filter(Boolean),
    resource: grant.resource ?? null,
    email: grant.email,
    login: grant.login,
    provider: grant.provider ?? null,
  };
}

async function listOAuthGrantsByPrefix(env: Env, prefix: string): Promise<OAuthGrantRecord[]> {
  const keys = await storeListKeys(env, prefix);
  if (keys.length === 0) return [];
  const items = await mapWithConcurrency(keys, 20, (key) => storeGetJson<OAuthGrantRecord>(env, key));
  return items.filter((g): g is OAuthGrantRecord => g !== null && typeof g.grantId === "string");
}

/** Lists all OAuth grant records stored in R2 (for ops MCP & acquisition aggregation). */
export function listAllOAuthGrants(env: Env): Promise<OAuthGrantRecord[]> {
  return listOAuthGrantsByPrefix(env, "oauth/grants/");
}

/** Lists OAuth grant records for a single tenant from R2. */
export function listTenantOAuthGrants(env: Env, tenantId: string): Promise<OAuthGrantRecord[]> {
  return listOAuthGrantsByPrefix(env, `oauth/grants/${tenantId}/`);
}

/** Best-effort reporting cleanup. Tenant cutoffs also cover racing writes and grants beyond this page. */
export async function sweepTeamOAuthGrants(env: Env, tenantId: string, accountId: string, cutoffs: OAuthCutoffs) {
  if (!cutoffs.removedGrantCutoff && !cutoffs.legacyGrantCutoff) return;
  const fields = { tenantId, accountId };
  try {
    await withTimeout(async signal => {
      const page = await requireMediaBucket(env).list({ prefix: `oauth/grants/${tenantId}/`, limit: 100 });
      let revoked = 0;
      let conflicts = 0;
      await mapWithConcurrency(page.objects, 4, async ({ key }) => {
        signal.throwIfAborted();
        const stored = await storeGetJsonVersioned<OAuthGrantRecord>(env, key);
        if (!stored || stored.value.revokedAt != null) return;
        const grant = stored.value;
        if (grant.accountId && grant.accountId !== accountId) return;
        const cutoff = grant.accountId ? cutoffs.removedGrantCutoff : cutoffs.legacyGrantCutoff;
        if (!cutoff || grant.createdAt > cutoff) return;
        if (await storePutJsonIfMatch(env, key, { ...grant, revokedAt: Date.now() }, stored.etag)) revoked++;
        else conflicts++;
      });
      logEvent("team_oauth_grants_swept", { ...fields, revoked, conflicts, truncated: page.truncated });
    }, 3_000, "sweep team OAuth grants");
  } catch {
    logEvent("team_oauth_grant_sweep_failed", fields);
  }
}

function oauthRoute(
  fn: (c: Context<{ Bindings: Env }>) => Response | Promise<Response>,
) {
  return async (c: Context<{ Bindings: Env }>) => {
    try {
      return await fn(c);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      return c.json(
        { error: err.code, error_description: err.message },
        err.status,
        { ...OAUTH_CORS, ...(err.status === 401 ? { "WWW-Authenticate": 'Basic realm="oauth"' } : {}) },
      );
    }
  };
}

/** Registers OAuth 2.1 metadata, DCR, authorize, token, and revoke routes on the v2 Worker Hono app. */
export function registerOAuthRoutes(app: Hono<{ Bindings: Env }>): void {
  const preflight = (c: Context) =>
    c.body(null, 204, { ...OAUTH_CORS, "Access-Control-Max-Age": "86400" });
  const postOnlyNotAllowed = (c: Context) => {
    const headers = { ...OAUTH_CORS, Allow: "POST, OPTIONS" };
    return c.req.method === "HEAD"
      ? c.body(null, 405, headers)
      : c.json({ error: "invalid_request", error_description: `Method ${c.req.method} not allowed; use POST` }, 405, headers);
  };
  const oauthPost = (path: string, fn: (c: Context<{ Bindings: Env }>) => Response | Promise<Response>) => {
    app.options(path, preflight);
    app.post(path, oauthRoute(fn));
    app.all(path, postOnlyNotAllowed);
  };
  const tokenJson = (c: Context, body: Record<string, unknown>) =>
    c.json(body, 200, { ...OAUTH_CORS, Pragma: "no-cache" });
  const revokeGrant = (env: Env, grant: OAuthGrantRecord, revokedAt: number) =>
    storePutJson(env, grantKey(grant.tenantId, grant.grantId), { ...grant, revokedAt });

  // 1. RFC 8414 Authorization Server Metadata
  app.options("/.well-known/oauth-authorization-server", preflight);
  app.get("/.well-known/oauth-authorization-server", (c) =>
    c.json(oauthAuthorizationServerMetadata(oauthResourceOriginFor(c.req.raw, c.env)), 200, {
      ...OAUTH_CORS,
      "Cache-Control": "public, max-age=300",
    }),
  );

  // 2. RFC 9728 Protected Resource Metadata for root `/mcp`
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    app.options(path, preflight);
    app.get(path, (c) =>
      c.json(
        oauthProtectedResourceDocument(`${oauthResourceOriginFor(c.req.raw, c.env)}/mcp`, oauthIssuerFor(c.req.raw, c.env), true),
        200,
        { ...OAUTH_CORS, "Cache-Control": "public, max-age=300" },
      ),
    );
  }

  // 3. RFC 7591 Dynamic Client Registration
  oauthPost("/oauth/register", async (c) => {
    const text = await readLimitedText(c.req.raw, MAX_REGISTER_BYTES);
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not object");
      body = parsed as Record<string, unknown>;
    } catch {
      throw new OAuthError("invalid_client_metadata", "Send the client's metadata as JSON");
    }

    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris is a list of 1 to 10 URIs");
    }
    for (const uri of uris) {
      if (!validRedirect(uri)) {
        throw new OAuthError(
          "invalid_redirect_uri",
          `Not a redirect URI this server accepts: ${String(uri).slice(0, 200)} (https, http on a loopback address, or an app's own scheme; no fragment)`,
        );
      }
    }

    const method = (body.token_endpoint_auth_method ?? "none") as OAuthAuthMethod;
    if (!AUTH_METHODS.includes(method)) {
      throw new OAuthError("invalid_client_metadata", `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}`);
    }

    const grantTypes = Array.isArray(body.grant_types) ? (body.grant_types as unknown[]) : ["authorization_code", "refresh_token"];
    if (grantTypes.some((t) => t !== "authorization_code" && t !== "refresh_token")) {
      throw new OAuthError("invalid_client_metadata", "grant_types are authorization_code and refresh_token");
    }
    if (body.response_types !== undefined && (!Array.isArray(body.response_types) || body.response_types.some((t) => t !== "code"))) {
      throw new OAuthError("invalid_client_metadata", 'response_types must be ["code"]');
    }

    const clientName =
      typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 100) : "An MCP client";
    const clientId = `mcp_${randomHex(16)}`;
    const clientSecret = method === "none" ? undefined : `mcs_${randomBase64Url(32)}`;
    const now = Date.now();
    const record: OAuthClientRecord = {
      clientId,
      clientName,
      redirectUris: uris,
      tokenEndpointAuthMethod: method,
      clientSecretHash: clientSecret ? await sha256Hex(clientSecret) : null,
      grantTypes: grantTypes as string[],
      responseTypes: ["code"],
      clientKind: mcpClientKind(clientName, uris),
      createdAt: now,
    };
    await storePutJson(c.env, clientKey(clientId), record);

    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(now / 1000),
        client_name: clientName,
        redirect_uris: uris,
        grant_types: grantTypes,
        response_types: ["code"],
        token_endpoint_auth_method: method,
        scope: "agents",
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      },
      201,
      OAUTH_CORS,
    );
  });

  // 4. OAuth 2.1 Authorization & Consent Screen
  // V2-L4: apply the ingress operator policy before either showing consent or
  // issuing a code. An ineligible account needs an explicit way to sign in again.
  const prepareAuthorize = async (c: Context<{ Bindings: Env }>, params: URLSearchParams) => {
    let authReq: Awaited<ReturnType<typeof validateAuthorizationParams>>;
    try {
      authReq = await validateAuthorizationParams(c.env, c.req.raw, params);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      if (err.redirect) {
        return redirectWithOAuthParams(
          c,
          err.redirect,
          oauthAuthorizeIssuerFor(c.req.raw, c.env, err.redirect.clientId),
          { error: err.code, error_description: err.message },
        );
      }
      return c.html(
        renderHtmlPage("Cannot connect", `<h1>Cannot connect this application</h1><p>${escapeHtml(err.message)}</p>`),
        400,
        PAGE_HEADERS,
      );
    }

    const session = getVerifiedConsoleSession(c.env, c.req.raw);
    const signIn = `/console/sign-in?next=${encodeURIComponent(`/oauth/authorize?${params.toString()}`)}`;
    const ops = isOpsMcpResource(authReq.resource);
    const issuedAt = Date.now();
    const signedOut = () => new Response(null, { status: 302, headers: { Location: signIn, "Cache-Control": "no-store" } });
    if (!session || (ops && !session.provider)) return signedOut();
    // A header without the digest comes from an older ingress during a deploy.
    if (session.apiKeyHash && !await consoleKeyCurrent(c.env, session)) return signedOut();
    if (teamsEnabled(c.env) && !session.accountId && session.tenantId !== configuredScanLoginTenant(c.env)) return signedOut();
    if (session.accountId && !await checkOAuthAccess(c.env, session.tenantId, { accountId: session.accountId, issuedAt })) {
      return signedOut();
    }
    if (ops && !session.opsAuthorized) {
      return c.html(
        renderHtmlPage("Operator sign-in required", `<h1>Operator sign-in required</h1>
<p>The ops connector needs a Google or GitHub sign-in with an email, domain or GitHub login your administrator allowlisted.</p>
<p class="muted">This signed-in account does not have operator access. Password sign-ins cannot connect to ops.</p>
<a class="button" href="${escapeHtml(signIn)}">Sign in with another account</a>`),
        403,
        PAGE_HEADERS,
      );
    }
    // Bind the roster shown at consent to the form. A new membership must never
    // silently expand "all" between rendering and approval.
    const target = parseOAuthResourceTarget(authReq.resource, c.env);
    let offeredTeams: string[] | undefined;
    if (teamsEnabled(c.env) && session.accountId && (target.kind === "tenant" || target.kind === "unbound")) {
      const accountId = session.accountId;
      const rows = await teamRpc(() => getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).listMemberships(accountId));
      if (!rows.some(row => row.tenantId === session.tenantId)) return signedOut();
      if (rows.length > 1) offeredTeams = rows.map(row => row.tenantId);
    }
    // A client can request all discovered scopes. Preserve ordinary consent even for non-admins.
    const baseScope = authReq.scope.split(" ").filter(s => !s.startsWith("credential:")).join(" ");
    const credentialTeams = new Set<string>();
    if (baseScope !== authReq.scope) {
      const candidates = offeredTeams ?? [session.tenantId];
      const eligible = await mapWithConcurrency(candidates, 6, id => mayGrantCredentials(c.env, id, session.accountId));
      candidates.forEach((id, i) => { if (eligible[i]) credentialTeams.add(id); });
      if (!credentialTeams.size) {
        if (!baseScope) return c.html(renderHtmlPage("Forbidden", "<h1>Only team admins can grant credential access</h1>"), 403, PAGE_HEADERS);
        authReq.scope = baseScope;
      }
    }
    const csrfBinding: CsrfBinding = {
      offeredTeams,
      tenantId: session.tenantId,
      accountId: session.accountId,
      clientId: authReq.client.clientId,
      redirectUri: authReq.redirectUri,
      codeChallenge: authReq.codeChallenge,
      resource: authReq.resource,
      scope: authReq.scope,
    };
    return { authReq, session, csrfBinding, signIn, issuedAt, baseScope, credentialTeams };
  };

  app.get("/oauth/authorize", async (c) => {
    const url = new URL(c.req.url);
    const params = url.searchParams;
    // Client query parameters cannot supply consent form controls.
    for (const key of ["decision", "csrf_token", "team_id", "all_teams", "allow_credentials"]) params.delete(key);
    const prepared = await prepareAuthorize(c, params);
    if (prepared instanceof Response) return prepared;
    const { authReq, session, csrfBinding, signIn, baseScope, credentialTeams } = prepared;

    const csrf = await mintCsrfToken(c.env, csrfBinding);
    const destination = escapeHtml(destinationOf(authReq.redirectUri));
    const displayIdentity = session.email || session.login || session.name || session.tenantId;
    let teamName: string | null = null;
    let teamLines = "";
    if (teamsEnabled(c.env) && session.accountId) {
      const profile = await getTenantStub(c.env, session.tenantId).getProfile();
      if (!profile) return c.redirect(signIn, 302);
      teamName = [...profile.name].slice(0, 60).join("");
      if (csrfBinding.offeredTeams) {
        // The installed ChatGPT plugin and the v3 REST-backed tools have no teamId.
        const singleTeam = authReq.client.clientKind === "chatgpt" || isV3McpResource(authReq.resource);
        const inputType = singleTeam ? "radio" : "checkbox";
        const choices = await mapWithConcurrency(csrfBinding.offeredTeams, 6, async id => {
          const active = id === session.tenantId;
          const team = active ? profile : await getTenantStub(c.env, id).getProfile();
          if (!team) return null;
          const role = credentialTeams.size && !credentialTeams.has(id) ? " (member)" : "";
          return `<label><input type="${inputType}" name="team_id" value="${escapeHtml(id)}"${active ? " checked" : ""}> <bdi>${escapeHtml(team.name)}</bdi>${role}${active ? " (active in console)" : ""} <small class="muted">${escapeHtml(id)}</small></label>`;
        });
        if (choices.includes(null)) return c.redirect(signIn, 302);
        const allTeams = singleTeam ? "" : `<label><input type="checkbox" name="all_teams" value="yes"> All ${choices.length} teams listed below</label>`;
        const guidance = singleTeam
          ? `${isV3McpResource(authReq.resource) ? "camelRun v3" : "ChatGPT"} connects to one team at a time. Reconnect to switch teams.`
          : "Choose one or more teams. Switching teams in the console won’t change this connection. Reconnect to add a team or if you lose access to one you selected.";
        teamLines = `<fieldset><legend>${singleTeam ? "Team to connect" : "Teams to connect"}</legend>
${allTeams}
<div class="choices">${choices.join("")}</div>
<p class="muted">${guidance}</p></fieldset>`;
      }
    }
    const onTeam = teamName === null ? "" : ` on <strong>${escapeHtml(teamName)}</strong>`;
    const scopes = authReq.scope.split(/\s+/).filter(Boolean);
    const hiddenInputs = [...params.entries()]
      .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
      .join("");
    const isLocalHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
    const csrfCookie = [
      `${CSRF_COOKIE_NAME}=${csrf.nonce}`,
      "Path=/oauth/authorize",
      "HttpOnly",
      "SameSite=Lax",
      `Max-Age=${Math.floor(CSRF_TTL_MS / 1000)}`,
      ...(isLocalHttp ? [] : ["Secure"]),
    ].join("; ");
    const permission = isOpsMcpResource(authReq.resource)
      ? "read operational data across camelRun accounts using your operator access"
      : baseScope && isV3McpResource(authReq.resource) ? "manage your camelRun agents, sessions and MCP tools"
      : baseScope ? "manage your camelRun agents and MCP tools" : "access credentials as selected below";
    const credentialConsent = baseScope === authReq.scope ? "" :
      `<p><label><input type="checkbox" name="allow_credentials" value="yes"> Allow this app to read credential and vault metadata${scopes.includes("credential:write")
        ? ", manage vaults and create, rotate, attach, detach and delete credentials" : ""}. It cannot read stored secret values.${csrfBinding.offeredTeams ? " You must be an admin of every selected team." : ""}</label></p>`;
    const html = renderHtmlPage(
      "Connect",
      `<h1>Connect ${escapeHtml(authReq.client.clientName)}?</h1>
<p class="muted">Signed in as <strong>${escapeHtml(displayIdentity)}</strong>${onTeam} · <a href="${escapeHtml(signIn)}">Use another account</a></p>
<p class="destination">Access goes to<br><strong><code>${destination}</code></strong></p>
<div class="scopes">${scopes.map((s) => `<span class="scope">${escapeHtml(s)}</span>`).join("")}</div>
<p>An application calling itself <strong>${escapeHtml(authReq.client.clientName)}</strong> <span class="muted">(unverified)</span> is asking to ${permission}. It acts for this account until you revoke it.</p>
<p class="muted">Only approve if you trust <code>${destination}</code>.</p>
<form method="post" action="/oauth/authorize">
${hiddenInputs}
${teamLines}
<input type="hidden" name="csrf_token" value="${escapeHtml(csrf.token)}">
${credentialConsent}
<div class="actions">
<button type="submit" name="decision" value="allow">Approve</button>
<button type="submit" name="decision" value="deny" class="secondary">Deny</button>
</div>
</form>`,
    );

    return new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", ...PAGE_HEADERS, "Set-Cookie": csrfCookie },
    });
  });

  app.post("/oauth/authorize", async (c) => {
    const url = new URL(c.req.url);
    const originHeader = c.req.header("origin");
    if (
      originHeader &&
      originHeader !== url.origin &&
      originHeader !== oauthIssuerFor(c.req.raw, c.env) &&
      originHeader !== oauthResourceOriginFor(c.req.raw, c.env)
    ) {
      return c.html(
        renderHtmlPage("Forbidden", "<h1>Forbidden</h1><p>This form must be submitted from this site.</p>"),
        403,
        PAGE_HEADERS,
      );
    }

    const params = await readFormOrJsonParams(c.req.raw);
    const decision = params.get("decision");
    const csrfToken = params.get("csrf_token");
    const selected = params.getAll("team_id");
    const all = params.get("all_teams") === "yes";
    const allowCredentials = params.get("allow_credentials") === "yes";
    params.delete("allow_credentials");
    params.delete("team_id");
    params.delete("all_teams");
    params.delete("decision");
    params.delete("csrf_token");

    const prepared = await prepareAuthorize(c, params);
    if (prepared instanceof Response) return prepared;
    const { authReq, session, csrfBinding, issuedAt, baseScope, credentialTeams } = prepared;

    const cookies = parseCookies(c.req.header("cookie") ?? null);
    if (!(await verifyCsrfToken(c.env, csrfToken, cookies[CSRF_COOKIE_NAME], csrfBinding))) {
      return c.html(
        renderHtmlPage("Forbidden", "<h1>Invalid or expired consent form</h1><p>Please restart authorization from the application.</p>"),
        403,
        PAGE_HEADERS,
      );
    }

    const issuer = oauthAuthorizeIssuerFor(c.req.raw, c.env, authReq.client.clientId);
    const scope = allowCredentials ? authReq.scope : baseScope;
    if (!scope || (decision !== "allow" && decision !== "approve")) {
      return redirectWithOAuthParams(c, authReq, issuer, { error: "access_denied", error_description: "The user denied access" });
    }

    const offered = csrfBinding.offeredTeams;
    const teams = offered ? offered.filter(id => all || selected.includes(id)) : [session.tenantId];
    if (!teams.length || (all && !offered) || selected.some(id => !offered?.includes(id))) {
      return c.html(renderHtmlPage("Choose teams", "<h1>Choose at least one listed team</h1><p>Go back and check your selection.</p>"), 400, PAGE_HEADERS);
    }
    if (isV3McpResource(authReq.resource) && (all || teams.length !== 1)) {
      return c.html(renderHtmlPage("Choose one team", "<h1>Choose one team for camelRun v3</h1><p>Go back and select a single team.</p>"), 400, PAGE_HEADERS);
    }
    if (authReq.client.clientKind === "chatgpt" && (all || teams.length !== 1)) {
      return c.html(renderHtmlPage("Choose one team", "<h1>Choose one team for ChatGPT</h1><p>Go back and select a single team.</p>"), 400, PAGE_HEADERS);
    }
    if (scope !== baseScope && teams.some(id => !credentialTeams.has(id))) {
      return c.html(renderHtmlPage("Choose teams", "<h1>Credential access requires admin rights on every selected team</h1><p>Go back and choose teams you administer or uncheck credential access.</p>"), 403, PAGE_HEADERS);
    }
    if (teams.length > 1 && !baseScope) {
      return c.html(renderHtmlPage("Choose a team", "<h1>Choose one team</h1><p>Multiple teams require the agents or mcp scope.</p>"), 400, PAGE_HEADERS);
    }
    const access = { accountId: session.accountId, issuedAt };
    const valid = await mapWithConcurrency(teams, 6, id => id === session.tenantId
      ? Promise.resolve(true) : checkOAuthAccess(c.env, id, access));
    if (!valid.every(Boolean)) return c.redirect(prepared.signIn, 302);

    const code = `${OAUTH_CODE_PREFIX}${randomBase64Url(32)}`;
    const codeHash = await sha256Hex(code);
    const codeRecord: OAuthCodeRecord = {
      codeHash,
      tenantId: teams[0]!,
      teamIds: teams.length > 1 ? teams : undefined,
      accountId: session.accountId,
      email: session.email ?? null,
      login: session.login ?? null,
      provider: session.provider ?? null,
      resource: authReq.resource,
      clientId: authReq.client.clientId,
      clientName: authReq.client.clientName,
      clientKind: authReq.client.clientKind,
      redirectUri: authReq.redirectUri,
      codeChallenge: authReq.codeChallenge,
      scope,
      createdAt: issuedAt,
      expiresAt: issuedAt + AUTH_CODE_MS,
    };
    await storePutJson(c.env, codeKey(codeHash), codeRecord);
    return redirectWithOAuthParams(c, authReq, issuer, { code });
  });

  // 5. OAuth 2.1 Token Endpoint (authorization_code + refresh_token)
  oauthPost("/oauth/token", async (c) => {
    const form = await readFormOrJsonParams(c.req.raw);
    const client = await authenticateOAuthClient(c.env, c.req.raw, form);
    const grantType = form.get("grant_type");

    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      if (!code.startsWith(OAUTH_CODE_PREFIX)) {
        throw new OAuthError("invalid_grant", "The code is unknown, used or expired");
      }
      const hash = await sha256Hex(code);
      const stored = await storeGetJsonVersioned<OAuthCodeRecord>(c.env, codeKey(hash));
      const record = stored?.value;
      if (!stored || !record || record.expiresAt <= Date.now()) {
        if (record) await storeDelete(c.env, codeKey(hash));
        throw new OAuthError("invalid_grant", "The code is unknown, used or expired");
      }
      if (record.clientId !== client.clientId) {
        throw new OAuthError("invalid_grant", "The code was issued to another client");
      }
      requireGrantResource(form, record.resource, c.env);
      if ((form.get("redirect_uri") ?? record.redirectUri) !== record.redirectUri) {
        throw new OAuthError("invalid_grant", "redirect_uri differs from the authorization request");
      }
      const verifier = form.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !constantTimeEqual(await sha256Base64Url(verifier), record.codeChallenge)) {
        throw new OAuthError("invalid_grant", "The code_verifier does not match the code_challenge");
      }

      if (record.consumedAt != null) {
        // RFC 6749 §4.1.2: a code presented again revokes the tokens already issued from it.
        if (record.grantId) {
          const issuedGrant = await storeGetJson<OAuthGrantRecord>(c.env, grantKey(record.tenantId, record.grantId));
          if (issuedGrant && issuedGrant.revokedAt == null) await revokeGrant(c.env, issuedGrant, Date.now());
        }
        throw new OAuthError("invalid_grant", "The code is unknown, used or expired");
      }

      const now = Date.now();
      if (!await grantAccess(c.env, record)) throw new OAuthError("invalid_grant", "The account no longer has access");
      // Consume the code (single-use): only the request whose conditional write lands may mint tokens.
      const grantId = `grt_${randomHex(12)}`;
      if (!(await storePutJsonIfMatch(c.env, codeKey(hash), { ...record, consumedAt: now, grantId }, stored.etag))) {
        throw new OAuthError("invalid_grant", "The code is unknown, used or expired");
      }

      const grant: OAuthGrantRecord = {
        grantId,
        tenantId: record.tenantId,
        teamIds: record.teamIds,
        accountId: record.accountId,
        clientId: client.clientId,
        clientName: client.clientName,
        clientKind: client.clientKind,
        scope: record.scope,
        email: record.email,
        login: record.login,
        provider: record.provider ?? null,
        resource: record.resource ?? null,
        // A cutoff can reach the tenant after exchange. It applies to the original authorization.
        createdAt: record.createdAt,
        usedAt: now,
        revokedAt: null,
      };
      if (grant.teamIds) {
        await mapWithConcurrency(grant.teamIds.slice(1), 6, id =>
          storePutJson(c.env, teamGrantIndex(id, grantId), grant.tenantId));
      }
      const { tokens } = await issueTokensForGrant(c.env, grant);
      recordOAuthTokenIssued(c.env, { tenantId: grant.tenantId, grantId: grant.grantId, clientKind: grant.clientKind, grantType: "authorization_code" });
      return tokenJson(c, tokens);
    }

    if (grantType === "refresh_token") {
      const presented = form.get("refresh_token") ?? "";
      if (!presented.startsWith(OAUTH_REFRESH_PREFIX)) {
        throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
      }
      const hash = await sha256Hex(presented);
      const storedToken = await storeGetJsonVersioned<OAuthTokenRecord>(c.env, tokenKey(hash));
      const tokenRec = storedToken?.value;
      if (!storedToken || !tokenRec || tokenRec.kind !== "refresh" || tokenRec.revokedAt != null) {
        throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
      }
      if (tokenRec.clientId !== client.clientId) {
        throw new OAuthError("invalid_grant", "The refresh token was issued to another client");
      }
      const now = Date.now();
      if (tokenRec.expiresAt <= now) {
        throw new OAuthError("invalid_grant", "The refresh token expired; connect again");
      }

      const storedGrant = await storeGetJsonVersioned<OAuthGrantRecord>(c.env, grantKey(tokenRec.tenantId, tokenRec.grantId));
      const grant = storedGrant?.value;
      if (!storedGrant || !grant || grant.revokedAt != null || !await grantAccess(c.env, grant)) {
        throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
      }
      requireGrantResource(form, grant.resource, c.env);

      /** A refresh token already rotated: within the grace window return the same successor, else revoke the grant. */
      const replayRotated = async (rec: OAuthTokenRecord): Promise<Response> => {
        if (rec.revokedAt == null && rec.successor && rec.usedAt != null && Date.now() - rec.usedAt <= REFRESH_GRACE_MS) {
          const unsealed = await unsealSuccessor(presented, rec.successor);
          if (unsealed) return tokenJson(c, unsealed);
        }
        // Past grace window: refresh token reuse revokes the grant
        await revokeGrant(c.env, grant, Date.now());
        throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
      };

      if (tokenRec.usedAt != null) return replayRotated(tokenRec);

      // Rotate: only the request whose conditional write marks the old token used keeps its new tokens. A concurrent
      // loser deletes what it minted and answers with the winner's successor (the grace-window behaviour).
      const { tokens, tokenKeys } = await issueTokensForGrant(c.env, grant, storedGrant.etag);
      const rotated = { ...tokenRec, usedAt: now, successor: await sealSuccessor(presented, tokens) };
      if (!(await storePutJsonIfMatch(c.env, tokenKey(hash), rotated, storedToken.etag))) {
        await Promise.all(tokenKeys.map((key) => storeDelete(c.env, key)));
        const current = await storeGetJson<OAuthTokenRecord>(c.env, tokenKey(hash));
        if (!current || current.usedAt == null) {
          throw new OAuthError("invalid_grant", "The refresh token is unknown, used or revoked");
        }
        return replayRotated(current);
      }
      recordOAuthTokenIssued(c.env, { tenantId: grant.tenantId, grantId: grant.grantId, clientKind: grant.clientKind, grantType: "refresh_token" });
      return tokenJson(c, tokens);
    }

    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token");
  });

  // 6. RFC 7009 Token Revocation
  oauthPost("/oauth/revoke", async (c) => {
    const form = await readFormOrJsonParams(c.req.raw);
    const hasClientCreds = Boolean(form.get("client_id")) || /^Basic\s+/i.test(c.req.header("authorization") ?? "");
    const authedClient = hasClientCreds ? await authenticateOAuthClient(c.env, c.req.raw, form) : null;

    const token = form.get("token") ?? "";
    if (token.startsWith(OAUTH_ACCESS_PREFIX) || token.startsWith(OAUTH_REFRESH_PREFIX)) {
      const hash = await sha256Hex(token);
      const tokenRec = await storeGetJson<OAuthTokenRecord>(c.env, tokenKey(hash));
      if (tokenRec) {
        // If client credentials were provided, verify client ownership; if omitted, only allow revoking public-client tokens.
        const allowed = authedClient
          ? tokenRec.clientId === authedClient.clientId
          : (await loadClient(c.env, tokenRec.clientId))?.tokenEndpointAuthMethod === "none";
        if (allowed) {
          const now = Date.now();
          await storePutJson(c.env, tokenKey(hash), { ...tokenRec, revokedAt: now });
          const grant = await storeGetJson<OAuthGrantRecord>(c.env, grantKey(tokenRec.tenantId, tokenRec.grantId));
          if (grant && grant.revokedAt == null) await revokeGrant(c.env, grant, now);
        }
      }
    }

    return c.body(null, 200, OAUTH_CORS);
  });
}
