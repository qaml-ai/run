/**
 * CamelRun v2 Console edge handler:
 * - Serves the built Vite SPA (`console/dist`) via Cloudflare Workers Static Assets (`env.ASSETS`) at `/console/*`
 * - Redirects `/` -> `/console/` on `run.camelai.com`
 * - Handles GitHub OAuth, Google (Gmail) OIDC (PKCE + nonce + RS256 JWKS via jose), and Email/Password sign-in/sign-up
 *   backed by the singleton `__console_accounts__` TenantDO on `env.V2` (zero Postgres)
 * - Stores an AES-256-GCM encrypted HttpOnly session cookie (`cr_console`) sealed with `CONSOLE_SESSION_SECRET`
 * - Proxies v2, selected v3 routes, and the two compatibility APIs' vault routes on `env.V2` with Bearer injection and CSRF protection (`X-Agent-Runtime-Console: 1` + same-origin)
 */

import { isUpdatingCode, updatingError } from "../shared/updating.ts";
import { normalizeConsoleEmail } from "../shared/console-email.ts";
import { sha256Hex } from "../shared/sha256.ts";
import { inviteErrorPath, isTeamInviteError } from "../shared/team-invites.ts";
import {
  FREEBUFF_CLICK_PARAM, FREEBUFF_ORIGIN, freebuffAllowedCountry, freebuffAllowedHost, freebuffClickId, freebuffTagHtml,
  freebuffTagId, requestCountry,
} from "../shared/freebuff.ts";
import { handleAccountEmail, isAccountEmailPage } from "./account-email.ts";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import {
  buildCookie, COOKIE_NAME, createConsoleSessionCookie, deriveSessionKey, fromBase64Url,
  openConsoleSession, toBase64Url, type SessionPayload,
} from "../shared/console-session.ts";

export { openConsoleSession, sealConsoleSession, type ConsoleProvider, type SessionPayload } from "../shared/console-session.ts";

export interface ConsoleEnv {
  ASSETS?: { fetch(request: Request): Promise<Response> };
  V2: { fetch(request: Request): Promise<Response> };
  CONSOLE_SESSION_SECRET?: string;
  ADMIN_SECRET?: string;
  SIGNUP_MODE?: "open" | "oauth_only" | "invite";
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Optional overrides for tests (defaults to github.com / api.github.com / accounts.google.com). */
  GITHUB_WEB_URL?: string;
  GITHUB_API_URL?: string;
  GOOGLE_ISSUER?: string;
  /**
   * Freebuff's tag id (shared/freebuff.ts). Set only in camelRun's own ingress config: on `run.camelai.com` only (never
   * `agents.camelai.dev`), the console entry pages carry Freebuff's tag and a new account keeps its ad click id, outside
   * the 43 restricted EU/EEA, UK and Swiss territories. Unset or other hosts: neither.
   */
  FREEBUFF_TAG_ID?: string;
}

const GITHUB_STATE_COOKIE = "cr_oauth_state";
const GOOGLE_STATE_COOKIE = "cr_google_oauth";
const NEXT_COOKIE = "cr_oauth_next";
const SOURCE_COOKIE = "cr_oauth_source";
const SIGNUP_COOKIE = "cr_oauth_signup";
/**
 * The MCP/OAuth authorize request that sent this browser to sign in. Any later sign-in in this browser (another
 * Google account, a fresh sign-in after leaving the page, email) resumes the consent screen instead of the dashboard.
 */
const PENDING_AUTHORIZE_COOKIE = "cr_oauth_pending";
// As long as a provider sign-in may take (OAUTH_STATE_TTL_SECONDS): a consent must outlive the sign-in it resumes.
const PENDING_AUTHORIZE_TTL_SECONDS = 30 * 60;
const PENDING_AUTHORIZE_PATH = "/console/auth";
/** Browsers drop cookies over ~4 KB; an authorize request too long to remember just keeps the old behaviour. */
const PENDING_AUTHORIZE_MAX_VALUE = 3800;
const CONSOLE_HEADER = "x-agent-runtime-console";
// Long enough to create a Google or GitHub account (and pass its 2FA) in the middle of a sign-in.
const OAUTH_STATE_TTL_SECONDS = 1800;
const GOOGLE_DEFAULT_ISSUER = "https://accounts.google.com";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
const oidcCache = new Map<string, { value: OidcDiscovery; expiresAt: number }>();

function securityHeaders(freebuff: boolean): Record<string, string> {
  // Freebuff's tag loads from and reports to its origin; allowed only where the tag can be served.
  const extra = freebuff ? ` ${FREEBUFF_ORIGIN}` : "";
  return {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": [
      "default-src 'self'",
      `script-src 'self' https://challenges.cloudflare.com${extra}`,
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self'",
      "img-src 'self' data: blob:",
      `connect-src 'self' https://challenges.cloudflare.com${extra}`,
      "frame-src 'self' https://challenges.cloudflare.com",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  };
}
const SECURITY_HEADERS = securityHeaders(false);
const SECURITY_HEADERS_FREEBUFF = securityHeaders(true);

/** Configured Freebuff tag id when the request arrived on an allowed host (`run.camelai.com`), else null. */
function freebuffTagForHost(url: URL, env: ConsoleEnv): string | null {
  return freebuffAllowedHost(url.hostname) ? freebuffTagId(env.FREEBUFF_TAG_ID) : null;
}

/**
 * The Freebuff click id to keep with a sign-up started by this request: the `bfcid` given with it (query or body),
 * else the `bfcid` cookie Freebuff's tag sets. None outside `run.camelai.com`, on a deployment without
 * `FREEBUFF_TAG_ID`, from a restricted or unknown country/territory, or from a browser that sends Global Privacy
 * Control.
 */
function freebuffSignupClickId(request: Request, url: URL, env: ConsoleEnv, given: unknown): string | undefined {
  if (!freebuffTagForHost(url, env) || browserRefusedMeasurement(request)) return undefined;
  if (!freebuffAllowedCountry(requestCountry(request))) return undefined;
  return freebuffClickId(given) ?? freebuffClickId(parseCookies(request.headers.get("cookie"))[FREEBUFF_CLICK_PARAM]) ?? undefined;
}

/** Browsers drop a cookie over about 4 KB, and with it `ref` and `referrer`: a click id that would get there is left out. */
const SOURCE_COOKIE_MAX_VALUE = 3000;

/** The sign-in source cookie's value, with the Freebuff click id beside `ref` and `referrer` (never sent as either). */
function sourceCookieValue(source: KeptSignupSource, clickId: string | undefined): string {
  const plain = encodeURIComponent(JSON.stringify(source));
  if (!clickId) return plain;
  const withClick = encodeURIComponent(JSON.stringify({ ...source, bfcid: clickId }));
  return withClick.length <= SOURCE_COOKIE_MAX_VALUE ? withClick : plain;
}

/** The console paths a signed-out visitor signs in or up on: the only pages Freebuff's tag is served on. */
const FREEBUFF_TAG_PATHS = new Set(["/", "/sign-in", "/signup"]);

function parseSourceCookie(
  raw: string | undefined,
  includeClickId = false,
): { source: KeptSignupSource; clickId?: string } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as { ref?: unknown; referrer?: unknown; from?: unknown; bfcid?: unknown };
    return {
      source: parseSignupSource({ ref: obj.ref, referrer: obj.referrer ?? obj.from }, false),
      ...(includeClickId ? { clickId: freebuffClickId(obj.bfcid) ?? undefined } : {}),
    };
  } catch {
    return undefined;
  }
}

function randomBase64Url(byteLength: number): string {
  const buf = new Uint8Array(byteLength);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return toBase64Url(new Uint8Array(digest));
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

interface OAuthSignupContext {
  type: "oauth_signup";
  provider: "github" | "google";
  state: string;
  inviteCode?: string;
  teamInvite?: string;
  /** "Link a previous camelRun account": the signed-in tenant the proven identity's v1 accounts migrate into. */
  link?: { tenantId: string; accountId?: string };
  exp: number;
}

/** The signed-in tenant for a link start (POST only, so the same-origin check applies), or a refusal. */
async function v1LinkStart(request: Request, env: ConsoleEnv, input: Record<string, unknown>, cookies: string[]): Promise<{ tenantId: string; accountId?: string } | Response | null> {
  if (input.link !== "v1") return null;
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "Start account linking from the console");
  const loaded = await loadConsoleSession(request, env);
  if (loaded instanceof Response) return loaded;
  const { session } = loaded;
  if (loaded.cookie) cookies.push(loaded.cookie);
  if (!session?.tenantId) return jsonError(401, "unauthorized", "Sign in before linking a previous account");
  return { tenantId: session.tenantId, accountId: session.accountId };
}

/** Finishes a link: runs the v1 claim into the still-signed-in tenant and returns to the account page. */
async function finishV1Link(
  env: ConsoleEnv,
  url: URL,
  request: Request,
  clear: string[],
  link: { tenantId: string; accountId?: string },
  identity: { provider: "github" | "google"; externalId: string; verifiedEmails: string[] },
): Promise<Response> {
  const loaded = await loadConsoleSession(request, env);
  if (loaded instanceof Response) return loaded;
  const { session, cookie } = loaded;
  if (cookie) clear.push(cookie);
  if (!session || session.tenantId !== link.tenantId || session.accountId !== link.accountId) {
    return failAuthRedirect("Your session changed while linking; sign in and try again", clear, "/console/account");
  }
  const result = await callV2AdminAccount<{ matched: number; results: string[] }>(env, url.origin, "/v2/admin/console/v1-link", {
    tenantId: link.tenantId, accountId: session.accountId, apiKeyHash: await sha256Hex(session.apiKey), ...identity,
  });
  const status = !result.ok
    ? "error"
    : result.data.results.some(r => r === "migrated" || r === "already" || r === "premigrated") ? "linked"
      : result.data.results.includes("elsewhere") ? "elsewhere"
        : "none";
  return redirectWithCookies(`/console/account?v1link=${status}`, clear);
}

async function sealCookieJson(value: unknown, secret: string): Promise<string> {
  const key = await deriveSessionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(value)));
  return `v2.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

async function openCookieJson<T>(raw: string | undefined, secret: string): Promise<T | null> {
  if (!raw) return null;
  try {
    const [version, iv, cipher] = raw.split(".");
    if (version !== "v2" || !iv || !cipher) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(iv) as BufferSource },
      await deriveSessionKey(secret), fromBase64Url(cipher) as BufferSource,
    );
    return JSON.parse(decoder.decode(plain)) as T;
  } catch {
    return null;
  }
}

function sealOAuthSignup(context: OAuthSignupContext, secret: string): Promise<string> {
  return sealCookieJson(context, secret);
}

/**
 * The browser that did a password signup: its verification link verifies here in one click. Anywhere else the link
 * asks for the account's password, so a stranger's signup with someone's address can't be verified by the owner's click.
 */
const signupCookie = "cr_signup";
const signupSeconds = 24 * 60 * 60;

function clearSignup(url: URL) {
  return buildCookie(signupCookie, "", url, 0, "/console/auth");
}

async function signupCookieHeader(url: URL, accountId: string, secret: string) {
  const sealed = await sealCookieJson({ type: "signup", accountId, exp: Date.now() + signupSeconds * 1000 }, secret);
  return buildCookie(signupCookie, sealed, url, signupSeconds, "/console/auth");
}

async function readSignup(request: Request, secret: string) {
  const raw = parseCookies(request.headers.get("cookie"))[signupCookie];
  const data = await openCookieJson<{ type: string; accountId: string; exp: number }>(raw, secret);
  return data?.type === "signup" && typeof data.accountId === "string" && data.accountId &&
    typeof data.exp === "number" && data.exp > Date.now() ? data.accountId : undefined;
}

async function openOAuthSignup(raw: string | undefined, secret: string, provider: "github" | "google"): Promise<OAuthSignupContext | null> {
  const context = await openCookieJson<OAuthSignupContext>(raw, secret);
  if (!context || context.type !== "oauth_signup" || context.provider !== provider || context.exp <= Date.now()) return null;
  return context;
}

interface PendingAuthorize {
  type: "oauth_pending_authorize";
  next: string;
  exp: number;
}

function authorizeNext(raw: string | undefined): string | undefined {
  const next = safeNextPath(raw);
  return next?.startsWith("/oauth/authorize?") ? next : undefined;
}

/**
 * Sealed (AES-GCM, so neither readable nor forgeable by a sibling host), HttpOnly, 30 minutes, and only ever an
 * `/oauth/authorize?…` path on this origin. `/oauth/authorize` validates the client, redirect URI and PKCE again and
 * still asks for consent, so resuming never grants anything by itself. Null when it cannot be stored.
 */
export async function pendingAuthorizeCookie(next: string | null | undefined, env: Pick<ConsoleEnv, "CONSOLE_SESSION_SECRET">, url: URL): Promise<string | null> {
  const resume = authorizeNext(next ?? undefined);
  if (!resume || !env.CONSOLE_SESSION_SECRET) return null;
  const pending: PendingAuthorize = { type: "oauth_pending_authorize", next: resume, exp: Date.now() + PENDING_AUTHORIZE_TTL_SECONDS * 1000 };
  const sealed = await sealCookieJson(pending, env.CONSOLE_SESSION_SECRET);
  if (sealed.length > PENDING_AUTHORIZE_MAX_VALUE) return null;
  return buildCookie(PENDING_AUTHORIZE_COOKIE, sealed, url, PENDING_AUTHORIZE_TTL_SECONDS, PENDING_AUTHORIZE_PATH);
}

export function clearPendingAuthorizeCookie(url: URL): string {
  return buildCookie(PENDING_AUTHORIZE_COOKIE, "", url, 0, PENDING_AUTHORIZE_PATH);
}

async function openPendingAuthorize(reqCookies: Record<string, string>, secret: string): Promise<string | undefined> {
  const pending = await openCookieJson<PendingAuthorize>(reqCookies[PENDING_AUTHORIZE_COOKIE], secret);
  if (!pending || pending.type !== "oauth_pending_authorize" || typeof pending.exp !== "number" || pending.exp <= Date.now()) return undefined;
  return authorizeNext(typeof pending.next === "string" ? pending.next : undefined);
}

function authContext(request: Request, url: URL) {
  const cf = (request as Request & { cf?: { asn?: number } }).cf;
  return { ip: request.headers.get("cf-connecting-ip") ?? "unknown", asn: cf?.asn, hostname: url.hostname };
}

async function oauthStartInput(request: Request, url: URL): Promise<Record<string, unknown>> {
  if (request.method === "POST") {
    const value: unknown = await request.json().catch(() => ({}));
    const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return { ...input, teamInvite: input.teamInvite ?? url.searchParams.get("teamInvite") };
  }
  return Object.fromEntries(url.searchParams.entries());
}

function oauthStartResponse(request: Request, location: string, cookies: string[]): Response {
  if (request.method === "GET") return redirectWithCookies(location, cookies);
  const headers = new Headers({ "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return Response.json({ url: location }, { headers });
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

export async function readConsoleSessionFromRequest(
  request: Request,
  env: Pick<ConsoleEnv, "CONSOLE_SESSION_SECRET">,
): Promise<SessionPayload | null> {
  if (!env.CONSOLE_SESSION_SECRET) return null;
  const raw = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
  if (!raw) return null;
  return openConsoleSession(raw, env.CONSOLE_SESSION_SECRET);
}

export function clearSessionCookies(url: URL): string[] {
  return [
    buildCookie(COOKIE_NAME, "", url, 0, "/"),
    buildCookie(COOKIE_NAME, "", url, 0, "/console"),
  ];
}

const SIGNUP_REF_RE = /^[a-z0-9][a-z0-9._/-]{0,63}$/;
const SIGNUP_HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

interface KeptSignupSource {
  ref?: string;
  referrer?: string;
}

function browserRefusedMeasurement(request: Request): boolean {
  return request.headers.get("sec-gpc") === "1";
}

function parseSignupSource(input: { ref?: unknown; from?: unknown; referrer?: unknown }, refused = false): KeptSignupSource {
  const ref = typeof input.ref === "string" ? input.ref.trim().toLowerCase() : "";
  const rawHost =
    typeof input.referrer === "string"
      ? input.referrer.trim().toLowerCase().replace(/^www\./, "")
      : typeof input.from === "string"
        ? input.from.trim().toLowerCase().replace(/^www\./, "")
        : "";
  return {
    ...(SIGNUP_REF_RE.test(ref) ? { ref } : {}),
    ...(!refused && SIGNUP_HOST_RE.test(rawHost) ? { referrer: rawHost } : {}),
  };
}

function decodeNextCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return safeNextPath(decodeURIComponent(raw));
  } catch {
    return undefined;
  }
}

export function extractRawPathname(rawUrl: string): string | null {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return null;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart < 0) return "/";
  const queryOrHash = rawUrl.search(/[?#]/);
  return queryOrHash >= pathStart ? rawUrl.slice(pathStart, queryOrHash) : rawUrl.slice(pathStart);
}

function isUnsafePathSegment(seg: string): boolean {
  return seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0");
}

export function resolveSafeProxyTarget(
  rawTargetPath: string,
  allowedPrefix: string,
  search: string,
  origin: string,
): URL | null {
  if (!rawTargetPath.startsWith("/") || rawTargetPath.startsWith("//")) return null;
  // A catalog ID is one encoded parameter. Validate each component while forwarding the original URL.
  const checkedPath = allowedPrefix === "/v3" && /^\/v3\/models\/[^/]+$/.test(rawTargetPath)
    ? rawTargetPath.replace(/%2f/gi, "/") : rawTargetPath;
  if (checkedPath.includes("\\") || checkedPath.includes("\0") || /%(?:2f|5c|00)/i.test(checkedPath)) {
    return null;
  }
  for (const seg of checkedPath.split("/")) {
    if (seg === "." || seg === "..") return null;
    let decodedSeg: string;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (isUnsafePathSegment(decodedSeg)) return null;
    if (decodedSeg.includes("%")) {
      try {
        if (isUnsafePathSegment(decodeURIComponent(decodedSeg))) return null;
      } catch {
        // A validly single-encoded literal '%' (e.g. '%25ZZ' -> '%ZZ') is permitted.
      }
    }
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawTargetPath);
  } catch {
    return null;
  }

  let normalizedDecoded: URL;
  let targetUrl: URL;
  try {
    normalizedDecoded = new URL(decodedPath, origin);
    targetUrl = new URL(`${rawTargetPath}${search}`, origin);
  } catch {
    return null;
  }

  const matchesPrefix = (p: string) =>
    allowedPrefix === ""
      ? p.startsWith("/")
      : p === allowedPrefix || p.startsWith(`${allowedPrefix}/`);

  if (
    normalizedDecoded.origin !== origin ||
    targetUrl.origin !== origin ||
    !matchesPrefix(normalizedDecoded.pathname) ||
    !matchesPrefix(targetUrl.pathname)
  ) {
    return null;
  }

  return targetUrl;
}

function safeNextPath(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  if (/^\/(?:console|ops)(?:\/[^\s]*)?$/.test(raw) && !raw.startsWith("/console//") && !raw.startsWith("/ops//")) {
    return raw;
  }
  if (raw.startsWith("/oauth/authorize?") && !/[\r\n\s]/.test(raw)) {
    return raw;
  }
  return undefined;
}

function isSameOriginMutation(request: Request, url: URL): boolean {
  if (request.headers.get(CONSOLE_HEADER) !== "1") return false;
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const secFetchSite = request.headers.get("sec-fetch-site");
  return secFetchSite === "same-origin";
}

// Keep the REST + MCP catalog out of the ingress bundle.
// SQL is a read with a body. Keep session-wide abort and stateless runs out of the console.
// DELETE is only the agent itself (the agent page's Delete agent); its sessions keep their snapshots.
// Replay is the run drawer's Replay from a turn; it needs a spend limit (budget.maxSpendUsd).
function isAllowedV3ConsoleRequest(method: string, path: string) {
  if (method === "PATCH") return /^\/v3\/(?:issues\/[^/]+|sessions\/[^/]+\/config)$/.test(path);
  if (method === "DELETE") return /^\/v3\/agents\/[^/]+$/.test(path);
  if (method === "POST") return path === "/v3/analytics/sql" || path === "/v3/sessions/reset-models" ||
    /^\/v3\/workflows(?:\/validate|\/[^/]+\/cancel)?$/.test(path) ||
    /^\/v3\/sessions\/[^/]+\/workflows(?:\/[^/]+\/(?:cancel|resume))?$/.test(path) ||
    /^\/v3\/(?:sessions\/[^/]+\/(?:files|messages|runs|inputs\/[^/]+|runs\/[^/]+\/(?:cancel|replay))|runs\/[^/]+\/cancel)$/.test(path);
  return (method === "GET" || method === "HEAD") &&
    /^\/v3\/(?:workflows|models|agents|sessions|runs|people|goals|events|admission-events|slots|me|limits|billing|usage|experiments|replays|webhooks|credentials|issues)(?:\/|$)/.test(path);
}

function jsonError(status: number, code: string, message: string,
  extra: { headers?: Record<string, string>; retryAfterSeconds?: number; legacyCode?: string } = {}): Response {
  const { headers, retryAfterSeconds } = extra;
  if (status === 503 && isUpdatingCode(code)) {
    const error = updatingError(extra.legacyCode ?? code, retryAfterSeconds);
    return Response.json({ error }, { status, headers: { "Cache-Control": "no-store", ...headers, "Retry-After": String(error.retryAfterSeconds) } });
  }
  return Response.json(
    { error: { code, message, ...(retryAfterSeconds !== undefined && { retryAfterSeconds }) } },
    { status, headers: { "Cache-Control": "no-store", ...(headers ?? {}) } },
  );
}

function signedInHeaders(sessionCookie: string, url: URL): Headers {
  const headers = new Headers({ "Cache-Control": "no-store" });
  headers.append("Set-Cookie", sessionCookie);
  headers.append("Set-Cookie", clearPendingAuthorizeCookie(url));
  return headers;
}

function signedOutHeaders(url: URL): Headers {
  const headers = new Headers({ "Cache-Control": "no-store" });
  for (const cookie of clearSessionCookies(url)) headers.append("Set-Cookie", cookie);
  return headers;
}

function redirectWithCookies(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const c of setCookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

function failAuthRedirect(message: string, setCookies: string[] = [], next?: string): Response {
  const query = new URLSearchParams({ error: message });
  if (next) query.set("next", next);
  return redirectWithCookies(`/console/sign-in?${query}`, setCookies);
}

/**
 * A provider callback whose `state` is not this browser's current flow: the back button, a second tab, an older
 * attempt finishing after a newer one started (re-running `codex mcp login`, double-clicking Continue with Google),
 * or a flow older than the state cookie. It must not touch the newer flow's cookies (provider state, `next`, signup,
 * and the pending MCP/OAuth consent), or that flow fails as well. A browser that is already signed in carries on to
 * where it was going instead of seeing a sign-in error; one that isn't keeps the consent it was on the way to.
 */
async function staleOAuthCallback(request: Request, env: ConsoleEnv, next: string | undefined): Promise<Response> {
  const resume = next ?? await openPendingAuthorize(parseCookies(request.headers.get("cookie")), env.CONSOLE_SESSION_SECRET!);
  const session = await readConsoleSessionFromRequest(request, env);
  if (session) return redirectWithCookies(resume ?? "/console/");
  return failAuthRedirect("Sign-in expired or was tampered with; try again", [], resume);
}

class GitHubVerificationUnavailable extends Error {}

async function fetchGitHubJson<T>(url: string, headers: Record<string, string>, description: string): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
      if (response.status >= 500 || response.status === 429) throw new Error("GitHub unavailable");
      if (!response.ok) throw new Error(`GitHub could not verify your ${description}. Check your GitHub authorization and try again.`);
      return await response.json() as T;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("GitHub could not verify")) throw error;
      if (attempt === 1) throw new GitHubVerificationUnavailable(`GitHub ${description} verification is temporarily unavailable. Your existing session is unchanged. Please retry sign-in shortly.`);
    }
  }
  throw new Error("GitHub verification is temporarily unavailable. Please retry sign-in shortly.");
}

async function discoverGoogleOidc(issuer: string): Promise<OidcDiscovery> {
  const now = Date.now();
  const cached = oidcCache.get(issuer);
  if (cached && cached.expiresAt > now) return cached.value;
  const res = await fetch(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error("Google sign-in discovery failed; try again");
  const doc = (await res.json()) as Partial<OidcDiscovery>;
  if (!doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) {
    throw new Error("Google sign-in metadata is incomplete");
  }
  const value: OidcDiscovery = {
    authorization_endpoint: doc.authorization_endpoint,
    token_endpoint: doc.token_endpoint,
    jwks_uri: doc.jwks_uri,
  };
  oidcCache.set(issuer, { value, expiresAt: now + 3600_000 });
  return value;
}

type AccountError = {
  ok: false; status: number; code: string; message: string; next?: string;
  retryAfterSeconds?: number; legacyCode?: string; signupAccountId?: string;
};

function accountError(result: AccountError) {
  return jsonError(result.status, result.code, result.message, result);
}

async function callV2AdminAccount<T>(
  env: ConsoleEnv,
  origin: string,
  path: string,
  body: Record<string, unknown>,
): Promise<{ ok: true; status: number; data: T } | AccountError> {
  const res = await env.V2.fetch(
    new Request(new URL(path, origin), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Admin-Key": env.ADMIN_SECRET ?? "",
      },
      body: JSON.stringify(body),
    }),
  );
  const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const errObj = parsed?.error as Partial<AccountError> | string | undefined;
    const message = typeof errObj === "string"
      ? errObj
      : typeof errObj?.message === "string"
        ? errObj.message
        : `Sign-in failed (HTTP ${res.status})`;
    const code = typeof errObj === "object" && typeof errObj?.code === "string" ? errObj.code : "auth_error";
    const retryAfterSeconds = typeof errObj === "object" && (res.status === 429 || isUpdatingCode(code)) ? errObj?.retryAfterSeconds : undefined;
    const signupAccountId = typeof parsed?.signupAccountId === "string" && parsed.signupAccountId ? parsed.signupAccountId : undefined;
    return { ok: false, status: res.status, code, message, next: typeof parsed?.next === "string" ? safeNextPath(parsed.next) : undefined,
      legacyCode: typeof errObj === "object" ? errObj?.legacyCode : undefined, retryAfterSeconds, signupAccountId };
  }
  // A successful sign-in also identifies the Worker version, before the new cookie's first request.
  if (parsed?.apiKey && (path.endsWith("/oauth-login") || path.endsWith("/password-login") || path.endsWith("/password-signup"))) {
    noteConsoleTeams(origin, typeof parsed.accountId === "string");
  }
  return { ok: true, status: res.status, data: parsed as T };
}

type MemberSession = { accountId: string; apiKey: string; tenantId: string; team: { id: string; name: string; role: string } };
type LoadedSession = { session: SessionPayload | null; cookie?: string };
const teamsOffUntil = new Map<string, number>();

export function noteConsoleTeams(origin: string, enabled: boolean) {
  if (enabled) teamsOffUntil.delete(origin);
  else teamsOffUntil.set(origin, Date.now() + 60_000);
}

const sessionPath = "/v2/admin/console/session";

async function teamsAvailable(env: ConsoleEnv, url: URL) {
  if (!env.ADMIN_SECRET || (teamsOffUntil.get(url.origin) ?? 0) > Date.now()) return false;
  const result = await callV2AdminAccount<{ teamsEnabled?: boolean }>(env, url.origin, sessionPath, { action: "status" });
  if (result.ok && result.data?.teamsEnabled === true) return true;
  if (!result.ok && (result.status >= 500 || result.code === "unauthorized" || result.code === "forbidden")) return accountError(result);
  noteConsoleTeams(url.origin, false);
  return false;
}

function sessionRefused(url: URL) {
  const res = jsonError(401, "unauthorized", "Sign in to a team to continue");
  for (const cookie of clearSessionCookies(url)) res.headers.append("Set-Cookie", cookie);
  return res;
}

async function replaceSession(env: ConsoleEnv, url: URL, session: SessionPayload, member: MemberSession) {
  if (!member?.apiKey || !member.accountId || !member.tenantId || (session.accountId && member.accountId !== session.accountId)) {
    return jsonError(503, "do_update_pending", "Session upgrade is temporarily unavailable");
  }
  // Same sign-in, another team: the session keeps its sign-in time, so a later password reset still ends it.
  const updated = { ...session, apiKey: member.apiKey, accountId: member.accountId, tenantId: member.tenantId, iat: issuedAt(session) };
  return { session: updated, cookie: await createConsoleSessionCookie(updated, env.CONSOLE_SESSION_SECRET!, url) };
}

/** When the browser signed in: routes that act on the account ID alone refuse sessions from before a password reset. */
function issuedAt(session: SessionPayload) {
  return session.iat ?? 0;
}

export async function loadConsoleSession(request: Request, env: ConsoleEnv): Promise<LoadedSession | Response> {
  const session = await readConsoleSessionFromRequest(request, env);
  const tenantId = session?.tenantId ?? session?.apiKey.match(/^cr_live_([^.]+)\./)?.[1];
  if (!session || session.accountId || tenantId?.startsWith("tnt_scan_")) return { session };
  const url = new URL(request.url);
  if (!env.ADMIN_SECRET || (teamsOffUntil.get(url.origin) ?? 0) > Date.now()) return { session };
  const result = await callV2AdminAccount<MemberSession>(env, url.origin, sessionPath,
    { ...session, tenantId, action: "upgrade", issuedAt: issuedAt(session) });
  if (!result.ok) {
    if (result.status === 401) return sessionRefused(url);
    if (result.status !== 404 || (result.code !== "not_found" && result.code !== "auth_error")) {
      return accountError(result);
    }
  }
  if (!result.ok || !result.data?.accountId) {
    // An older Worker can return a 404 or a generic success. The first rollout also explicitly answers off.
    noteConsoleTeams(url.origin, false);
    return { session };
  }
  return replaceSession(env, url, session, result.data);
}

function attachCookie(response: Response, cookie?: string) {
  if (!cookie) return response;
  const copy = new Response(response.body, response);
  copy.headers.append("Set-Cookie", cookie);
  return copy;
}

function lookupInviteStatus(env: ConsoleEnv, url: URL, request: Request, token?: string, session?: SessionPayload | null) {
  const accountId = session?.accountId;
  return callV2AdminAccount<Record<string, unknown>>(env, url.origin, "/v2/admin/console/invite-status",
    { token, accountId, ...(accountId && session && { issuedAt: issuedAt(session) }), ip: authContext(request, url).ip });
}

async function teamAuthRoute(request: Request, env: ConsoleEnv, url: URL, operation: "list" | "switch" | "status" | "accept", token?: string) {
  const enabled = await teamsAvailable(env, url);
  if (enabled instanceof Response) return enabled;
  if (!enabled) return operation === "status" ? jsonError(404, "teams_disabled", "Teams are disabled")
    : jsonError(404, "not_found", "Route not found");
  if (request.method === "POST" && !isSameOriginMutation(request, url)) return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
  const loaded = await loadConsoleSession(request, env);
  if (loaded instanceof Response) return loaded;
  const { session, cookie } = loaded;
  const accountId = session?.accountId;
  if (operation === "status") {
    const res = await lookupInviteStatus(env, url, request, token, session);
    if (!res.ok) return attachCookie(accountError(res), cookie);
    const signedIn = res.data.status === "valid" ? res.data.signedIn ?? null
      : accountId ? { name: session!.name, email: session!.email } : null;
    return attachCookie(Response.json({ ...res.data, signedIn },
      { headers: { "Cache-Control": "no-store" } }), cookie);
  }
  if (!session || !accountId) return jsonError(401, "unauthorized", "Sign in to continue");
  if (operation === "list") {
    const res = await callV2AdminAccount(env, url.origin, "/v2/admin/console/teams",
      { accountId, tenantId: session.tenantId, issuedAt: issuedAt(session) });
    return attachCookie(res.ok ? Response.json(res.data, { headers: { "Cache-Control": "no-store" } }) : accountError(res), cookie);
  }
  const teamId = operation === "switch" ? (await request.json().catch(() => null) as { teamId?: unknown } | null)?.teamId : undefined;
  const res = await callV2AdminAccount<MemberSession>(env, url.origin, operation === "switch" ? sessionPath : "/v2/admin/console/invite-accept",
    { accountId, issuedAt: issuedAt(session), action: operation, token, teamId });
  if (!res.ok) return attachCookie(accountError(res), cookie);
  const updated = await replaceSession(env, url, session, res.data);
  if (updated instanceof Response) return updated;
  return attachCookie(Response.json({ team: res.data.team }, { headers: { "Cache-Control": "no-store" } }), updated.cookie);
}

const STATIC_EXT = /\.(?:js|mjs|css|woff2?|ttf|otf|svg|ico|png|jpe?g|gif|webp|json|map|txt)$/i;
const ROOT_FAVICONS = new Set(["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png"]);

function withSecurityHeaders(response: Response, cacheControl: string, freebuff = false): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(freebuff ? SECURITY_HEADERS_FREEBUFF : SECURITY_HEADERS)) headers.set(k, v);
  headers.set("Cache-Control", cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function failedInvitePath(code: string | undefined, token: unknown) {
  return code && isTeamInviteError(code) && typeof token === "string" ? inviteErrorPath(token, code) : undefined;
}

function signInDestination(result: AdminAccountResult, token: unknown, next?: string, pending?: string) {
  const failed = failedInvitePath(result.inviteError, token);
  if (failed) return authorizeNext(next) ?? pending ?? failed;
  return next ?? pending ?? (result.joinedTeamId ? `/console/?joined=${encodeURIComponent(result.joinedTeamId)}` : undefined);
}

async function oauthCallbackContext(request: Request, env: ConsoleEnv, provider: "google" | "github") {
  const cookies = parseCookies(request.headers.get("cookie"));
  const next = decodeNextCookie(cookies[NEXT_COOKIE]);
  const secret = env.CONSOLE_SESSION_SECRET;
  const [signup, pending] = secret ? await Promise.all([
    openOAuthSignup(cookies[SIGNUP_COOKIE], secret, provider), openPendingAuthorize(cookies, secret),
  ]) : [null, undefined];
  // Even on a stale callback the sealed invite can select an error page. Only matching state can sign in.
  const failInvite = async (code: string, clear: string[]) => {
    if (!signup?.teamInvite) return undefined;
    // Preserve sign-in errors on deployments with Teams off. A Worker outage still returns to the invite.
    if (!isTeamInviteError(code) && await teamsAvailable(env, new URL(request.url)).catch(() => undefined) === false) return undefined;
    return redirectWithCookies(authorizeNext(next) ?? pending ?? inviteErrorPath(signup.teamInvite, code), clear);
  };
  const refusedSignIn = async (code: string, message: string, clear: string[]) => {
    const expired = isTeamInviteError(code) ? [...clear, ...clearSessionCookies(new URL(request.url))] : clear;
    return await failInvite(code, expired) ?? failAuthRedirect(isUpdatingCode(code) ? "updating" : message, expired, next);
  };
  return { cookies, next, pending, signup, failInvite, refusedSignIn };
}

interface AdminAccountResult {
  accountId?: string;
  /** A password signup's account, for the signup cookie only (never the session). */
  signupAccountId?: string;
  joinedTeamId?: string;
  inviteError?: string;
  tenantId: string;
  apiKey: string;
  email: string | null;
  login: string | null;
  name: string | null;
  created?: boolean;
  existingByProvider?: boolean;
  previouslyVerifiedEmails?: string[];
}

async function buildOAuthStartCookies(opts: {
  request: Request; env: ConsoleEnv; url: URL; provider: "github" | "google"; state: string;
  stateCookieName: string; stateCookieValue: string; input: Record<string, unknown>;
  link: { tenantId: string; accountId?: string } | null; linkCookies: string[]; teamInvite?: string;
}): Promise<string[]> {
  const { request, env, url, provider, state, stateCookieName, stateCookieValue, input, link, linkCookies, teamInvite } = opts;
  const next = safeNextPath(typeof input.next === "string" ? input.next : undefined);
  const source = parseSignupSource({ ref: input.ref, from: input.from }, browserRefusedMeasurement(request));
  const cookies = [
    ...linkCookies,
    buildCookie(stateCookieName, stateCookieValue, url, OAUTH_STATE_TTL_SECONDS, "/console/auth"),
    buildCookie(SOURCE_COOKIE, sourceCookieValue(source, freebuffSignupClickId(request, url, env, input.bfcid)), url, OAUTH_STATE_TTL_SECONDS, "/console/auth"),
    buildCookie(SIGNUP_COOKIE, await sealOAuthSignup({
      type: "oauth_signup", provider, state, ...(link ? { link } : {}), ...(teamInvite !== undefined ? { teamInvite } : {}),
      inviteCode: typeof input.inviteCode === "string" ? input.inviteCode.slice(0, 512) : undefined,
      exp: Date.now() + OAUTH_STATE_TTL_SECONDS * 1000,
    }, env.CONSOLE_SESSION_SECRET!), url, OAUTH_STATE_TTL_SECONDS, "/console/auth"),
  ];
  if (next) cookies.push(buildCookie(NEXT_COOKIE, encodeURIComponent(next), url, OAUTH_STATE_TTL_SECONDS, "/console/auth"));
  return cookies;
}

function clearOAuthCookies(url: URL, stateCookie: string): string[] {
  return [
    buildCookie(stateCookie, "", url, 0, "/console/auth"),
    buildCookie(NEXT_COOKIE, "", url, 0, "/console/auth"),
    buildCookie(SOURCE_COOKIE, "", url, 0, "/console/auth"),
    buildCookie(SIGNUP_COOKIE, "", url, 0, "/console/auth"),
  ];
}

function createPasswordSessionCookie(data: AdminAccountResult, secret: string, url: URL): Promise<string> {
  return createConsoleSessionCookie({
    accountId: data.accountId, tenantId: data.tenantId, apiKey: data.apiKey,
    email: data.email, login: data.login ?? data.email, name: data.name, provider: "password",
  }, secret, url);
}

const accountEmailHelpers = {
  readSignup, clearSignup,
  accountError, authContext, callV2AdminAccount, isSameOriginMutation, jsonError, readConsoleSessionFromRequest, safeNextPath, signedInHeaders,
  pendingAuthorize: (request: Request, secret: string) => openPendingAuthorize(parseCookies(request.headers.get("cookie")), secret),
};
export type AccountEmailHelpers = typeof accountEmailHelpers;

export async function handleConsoleRequest(request: Request, env: ConsoleEnv): Promise<Response | null> {
  if (!env.ASSETS) return null;

  const url = new URL(request.url);
  const { pathname, search } = url;
  const rawPathname = extractRawPathname(request.url) ?? pathname;

  // Root redirect on run.camelai.com / agents.camelai.dev -> /console/
  if (pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
    return redirectWithCookies(`/console/${search}`);
  }

  // Root favicon files referenced by console/web/index.html
  if (ROOT_FAVICONS.has(pathname) && (request.method === "GET" || request.method === "HEAD")) {
    const asset = await env.ASSETS.fetch(new Request(new URL(pathname, url.origin), { method: request.method }));
    if (asset.ok) return withSecurityHeaders(asset, "public, max-age=86400");
  }

  if (pathname === "/console") {
    return redirectWithCookies(`/console/${search}`);
  }

  if (!pathname.startsWith("/console/") && !rawPathname.startsWith("/console/")) return null;

  const hasAuthBackend = Boolean(env.ADMIN_SECRET && env.CONSOLE_SESSION_SECRET);

  // ---- 1. Console Auth endpoints (/console/auth/*) ----
  const emailResponse = await handleAccountEmail(request, url, env, hasAuthBackend, accountEmailHelpers);
  if (emailResponse) return emailResponse;

  if (pathname === "/console/auth/methods" && request.method === "GET") {
    let passwordReset = false;
    let signupMode: "open" | "oauth_only" | "invite" = env.SIGNUP_MODE === "oauth_only" || env.SIGNUP_MODE === "invite" ? env.SIGNUP_MODE : "open";
    let turnstileSiteKey: string | null = env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET ? env.TURNSTILE_SITE_KEY : null;
    if (hasAuthBackend) {
      try {
        const result = await callV2AdminAccount<{ passwordReset?: boolean; signupMode?: string; turnstileSiteKey?: string | null }>(env, url.origin, "/v2/admin/console/auth-config", {});
        if (result.ok && result.data && ["open", "oauth_only", "invite"].includes(result.data.signupMode ?? "")) {
          passwordReset = result.data.passwordReset === true;
          signupMode = result.data.signupMode as typeof signupMode;
          turnstileSiteKey = typeof result.data.turnstileSiteKey === "string" ? result.data.turnstileSiteKey : null;
        }
      } catch {
        // Keep sign-in reachable while configuration is temporarily unavailable.
      }
    }
    return Response.json(
      {
        github: Boolean(hasAuthBackend && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        google: Boolean(hasAuthBackend && env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
        password: hasAuthBackend,
        passwordReset,
        signup: hasAuthBackend && signupMode !== "oauth_only",
        signup_mode: signupMode,
        turnstile_site_key: turnstileSiteKey,
        open: signupMode === "open",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (pathname === "/console/auth/teams" && request.method === "GET") return teamAuthRoute(request, env, url, "list");
  if (pathname === "/console/auth/teams/switch" && request.method === "POST") return teamAuthRoute(request, env, url, "switch");
  const inviteRoute = /^\/console\/auth\/invites\/([^/]+)(\/accept)?$/.exec(pathname);
  if (inviteRoute && request.method === (inviteRoute[2] ? "POST" : "GET")) {
    return teamAuthRoute(request, env, url, inviteRoute[2] ? "accept" : "status", inviteRoute[1]);
  }

  // GitHub OAuth start
  if (pathname === "/console/auth/github" && (request.method === "GET" || request.method === "POST")) {
    if (request.method === "POST" && !isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    const input = await oauthStartInput(request, url);
    if (!hasAuthBackend || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return failAuthRedirect("GitHub sign-in is not configured");
    }
    const linkCookies: string[] = [];
    const link = await v1LinkStart(request, env, input, linkCookies);
    if (link instanceof Response) return link;
    const state = randomBase64Url(24);
    const authorize = new URL("/login/oauth/authorize", env.GITHUB_WEB_URL ?? "https://github.com");
    authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authorize.searchParams.set("redirect_uri", new URL("/console/auth/callback", url.origin).href);
    authorize.searchParams.set("scope", "read:user user:email");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("allow_signup", "true");

    const cookiesToSet = await buildOAuthStartCookies({
      request, env, url, provider: "github", state, stateCookieName: GITHUB_STATE_COOKIE, stateCookieValue: state,
      input, link, linkCookies, teamInvite: typeof input.teamInvite === "string" ? input.teamInvite.slice(0, 512) : undefined,
    });
    return oauthStartResponse(request, authorize.href, cookiesToSet);
  }

  // GitHub OAuth callback
  if (pathname === "/console/auth/callback" && request.method === "GET") {
    const clear = clearOAuthCookies(url, GITHUB_STATE_COOKIE);
    const { cookies: reqCookies, next, pending, signup, failInvite, refusedSignIn } = await oauthCallbackContext(request, env, "github");
    if (!hasAuthBackend || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      return await failInvite("provider_error", clear) ?? failAuthRedirect("GitHub sign-in is not configured", clear);
    }
    const expected = reqCookies[GITHUB_STATE_COOKIE] ?? "";
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const signupContext = signup?.state === state ? signup : null;
    const parsedSource = parseSourceCookie(reqCookies[SOURCE_COOKIE], Boolean(freebuffTagForHost(url, env)));
    const signupSource = parsedSource?.source;
    const freebuffClick = parsedSource?.clickId;

    if (!state || !expected || !constantTimeEqual(state, expected) || (signup?.teamInvite && !signupContext)) {
      return await failInvite("state_mismatch", []) ?? staleOAuthCallback(request, env, next);
    }
    if (!code || (signupContext?.teamInvite && url.searchParams.has("error"))) {
      const denied = !url.searchParams.has("error") || url.searchParams.get("error") === "access_denied";
      return await failInvite(denied ? "access_denied" : "provider_error", clear) ?? failAuthRedirect("GitHub sign-in was cancelled", clear, next);
    }
    // Where a successful sign-in goes: the explicit `next`, else a pending MCP/OAuth consent this browser started.
    const resume = next ?? pending;
    const signedIn = [...clear, clearPendingAuthorizeCookie(url)];

    try {
      const webBase = env.GITHUB_WEB_URL ?? "https://github.com";
      const apiBase = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
      const exchange = await fetch(new URL("/login/oauth/access_token", webBase), {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: new URL("/console/auth/callback", url.origin).href,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const tokenBody = (await exchange.json().catch(() => ({}))) as { access_token?: string };
      if (!exchange.ok || !tokenBody.access_token) {
        throw new Error("GitHub did not issue an access token");
      }

      const ghHeaders = {
        Authorization: `Bearer ${tokenBody.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "camelrun-console-v2",
      };
      const user = await fetchGitHubJson<{ id?: number; login?: string; name?: string | null; email?: string | null }>(`${apiBase}/user`, ghHeaders, "profile");
      if (!user.id || !user.login) throw new Error("GitHub account details are unavailable; try again");

      let emails: Array<{ email?: string; primary?: boolean; verified?: boolean }> = [];
      let emailVerificationUnavailable = false;
      try {
        emails = await fetchGitHubJson<typeof emails>(`${apiBase}/user/emails`, ghHeaders, "email");
        if (!Array.isArray(emails) || emails.some(email => !email || typeof email !== "object")) throw new Error("Invalid GitHub email response");
      } catch {
        emailVerificationUnavailable = true;
        emails = [];
        console.warn({ code: "github_email_verification_unavailable", message: "GitHub email verification unavailable; only existing stable identities may sign in" });
      }
      const primary = emails.find(e => e.primary === true && e.verified === true && typeof e.email === "string");
      const verifiedEmail = primary?.email ?? null;
      const verifiedEmails = emails.filter(e => e.verified === true && typeof e.email === "string").map(e => e.email!);
      if (signupContext?.link) {
        return await finishV1Link(env, url, request, clear, signupContext.link, { provider: "github", externalId: String(user.id), verifiedEmails });
      }

      const acct = await callV2AdminAccount<AdminAccountResult>(env, url.origin, "/v2/admin/console/oauth-login", {
        provider: "github",
        emailVerified: Boolean(verifiedEmail),
        emailVerificationUnavailable,
        verifiedEmails,
        authContext: authContext(request, url),
        inviteCode: signupContext?.inviteCode,
        teamInvite: signupContext?.teamInvite,
        externalId: String(user.id),
        email: verifiedEmail,
        login: user.login,
        name: user.name ?? user.login,
        // The API Worker reads the identity from GitHub with this token rather than trust the fields above (review R2).
        proof: { githubAccessToken: tokenBody.access_token },
        ...(signupSource !== undefined ? { signupSource } : {}),
        ...(freebuffClick ? { freebuffClickId: freebuffClick } : {}),
      });
      if (!acct.ok) return await refusedSignIn(acct.code, acct.message, clear);
      const destination = signInDestination(acct.data, signupContext?.teamInvite, next, pending) ?? "/console/";

      if (emailVerificationUnavailable && acct.data.existingByProvider && reqCookies[COOKIE_NAME]) {
        const prior = await openConsoleSession(reqCookies[COOKIE_NAME]!, env.CONSOLE_SESSION_SECRET!);
        if (prior?.tenantId === acct.data.tenantId && prior.provider === "github" && prior.accountId === acct.data.accountId
          && (!acct.data.accountId || prior.providerId === String(user.id)) && prior.identityVerified === true) {
          // Keep the still-valid proof and its original expiry during the outage.
          return redirectWithCookies(destination, [...signedIn, buildCookie(COOKIE_NAME, reqCookies[COOKIE_NAME]!, url, Math.max(1, Math.floor((prior.exp - Date.now()) / 1000)), "/")]);
        }
      }
      const sessionVerifiedEmails = emailVerificationUnavailable && acct.data.existingByProvider
        ? acct.data.previouslyVerifiedEmails ?? []
        : verifiedEmails;
      const sessionEmail = verifiedEmail ?? sessionVerifiedEmails.find(email => email.toLowerCase() === acct.data.email?.toLowerCase()) ?? sessionVerifiedEmails[0] ?? null;
      const sessionCookie = await createConsoleSessionCookie(
        {
          accountId: acct.data.accountId,
          tenantId: acct.data.tenantId,
          apiKey: acct.data.apiKey,
          email: sessionEmail,
          login: user.login,
          name: acct.data.name ?? user.name ?? user.login,
          provider: "github",
          identityVerified: sessionVerifiedEmails.length > 0,
          providerId: String(user.id),
          verifiedEmails: sessionVerifiedEmails,
        },
        env.CONSOLE_SESSION_SECRET!,
        url,
      );
      const nextUrl = resume ? new URL(resume, url.origin) : null;
      if (emailVerificationUnavailable && sessionVerifiedEmails.length === 0 && (nextUrl?.pathname.startsWith("/ops") || nextUrl?.searchParams.get("resource")?.endsWith("/ops/mcp"))) {
        const cookies = [...signedIn, sessionCookie];
        return await failInvite(acct.data.inviteError ?? "provider_verification_unavailable", cookies)
          ?? failAuthRedirect("Signed in to the console. GitHub email verification is temporarily unavailable; retry sign-in shortly for operator access.", cookies, resume);
      }
      return redirectWithCookies(destination, [
        ...signedIn,
        sessionCookie,
      ]);
    } catch (caught) {
      return await failInvite("provider_error", clear) ?? failAuthRedirect(caught instanceof Error ? caught.message : "GitHub sign-in failed", clear, next);
    }
  }

  // Google (Gmail) OIDC start
  if (pathname === "/console/auth/google" && (request.method === "GET" || request.method === "POST")) {
    if (request.method === "POST" && !isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    const input = await oauthStartInput(request, url);
    if (!hasAuthBackend || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return failAuthRedirect("Google sign-in is not configured");
    }
    const linkCookies: string[] = [];
    const link = await v1LinkStart(request, env, input, linkCookies);
    if (link instanceof Response) return link;
    try {
      const issuer = env.GOOGLE_ISSUER ?? GOOGLE_DEFAULT_ISSUER;
      const oidc = await discoverGoogleOidc(issuer);
      const state = randomBase64Url(24);
      const nonce = randomBase64Url(24);
      const verifier = randomBase64Url(32);
      const challenge = await sha256Base64Url(verifier);

      const authorize = new URL(oidc.authorization_endpoint);
      authorize.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
      authorize.searchParams.set("redirect_uri", new URL("/console/auth/google/callback", url.origin).href);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("scope", "openid email profile");
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("nonce", nonce);
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      authorize.searchParams.set("prompt", "select_account");

      const teamInvite = typeof input.teamInvite === "string" ? input.teamInvite.slice(0, 512) : undefined;
      if (teamInvite) {
        // The directory can suggest an address. Sign-in can still proceed if the lookup fails.
        const invite = await lookupInviteStatus(env, url, request, teamInvite).catch(() => null);
        const hint = invite?.ok && invite.data?.status === "valid" && normalizeConsoleEmail(invite.data.email);
        if (hint) authorize.searchParams.set("login_hint", hint);
      }

      const cookiesToSet = await buildOAuthStartCookies({
        request, env, url, provider: "google", state, stateCookieName: GOOGLE_STATE_COOKIE, stateCookieValue: `${state}.${nonce}.${verifier}`,
        input, link, linkCookies, teamInvite,
      });
      return oauthStartResponse(request, authorize.href, cookiesToSet);
    } catch (caught) {
      return failAuthRedirect(caught instanceof Error ? caught.message : "Google sign-in failed");
    }
  }

  // Google (Gmail) OIDC callback
  if (pathname === "/console/auth/google/callback" && request.method === "GET") {
    const clear = clearOAuthCookies(url, GOOGLE_STATE_COOKIE);
    const { cookies: reqCookies, next, pending, signup, failInvite, refusedSignIn } = await oauthCallbackContext(request, env, "google");
    if (!hasAuthBackend || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      return await failInvite("provider_error", clear) ?? failAuthRedirect("Google sign-in is not configured", clear);
    }
    const [expected = "", nonce = "", verifier = ""] = (reqCookies[GOOGLE_STATE_COOKIE] ?? "").split(".");
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const signupContext = signup?.state === state ? signup : null;
    const parsedSource = parseSourceCookie(reqCookies[SOURCE_COOKIE], Boolean(freebuffTagForHost(url, env)));
    const signupSource = parsedSource?.source;
    const freebuffClick = parsedSource?.clickId;

    if (!state || !expected || !nonce || !verifier || !constantTimeEqual(state, expected) || (signup?.teamInvite && !signupContext)) {
      return await failInvite("state_mismatch", []) ?? staleOAuthCallback(request, env, next);
    }
    if (!code || (signupContext?.teamInvite && url.searchParams.has("error"))) {
      const denied = !url.searchParams.has("error") || url.searchParams.get("error") === "access_denied";
      return await failInvite(denied ? "access_denied" : "provider_error", clear) ?? failAuthRedirect("Google sign-in was cancelled", clear, next);
    }

    try {
      const issuer = env.GOOGLE_ISSUER ?? GOOGLE_DEFAULT_ISSUER;
      const oidc = await discoverGoogleOidc(issuer);
      const exchange = await fetch(oidc.token_endpoint, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          redirect_uri: new URL("/console/auth/google/callback", url.origin).href,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const tokenBody = (await exchange.json().catch(() => ({}))) as { id_token?: string };
      if (!exchange.ok || typeof tokenBody.id_token !== "string") {
        throw new Error("Google did not complete sign-in; try again");
      }

      const jwksRes = await fetch(oidc.jwks_uri, { signal: AbortSignal.timeout(10_000) });
      if (!jwksRes.ok) throw new Error("Could not load Google signing keys");
      const jwks = (await jwksRes.json()) as JSONWebKeySet;

      let claims: Record<string, unknown>;
      try {
        const verified = await jwtVerify(tokenBody.id_token, createLocalJWKSet(jwks), {
          issuer: [issuer, issuer.replace(/^https?:\/\//, "")],
          audience: env.GOOGLE_CLIENT_ID,
          algorithms: ["RS256"],
        });
        claims = verified.payload as Record<string, unknown>;
      } catch {
        throw new Error("Google's sign-in token did not verify; try again");
      }

      if (
        typeof claims.nonce !== "string" ||
        !constantTimeEqual(claims.nonce, nonce) ||
        (claims.azp !== undefined && claims.azp !== env.GOOGLE_CLIENT_ID)
      ) {
        throw new Error("Google's sign-in token did not verify; try again");
      }
      if (claims.email_verified !== true || typeof claims.email !== "string" || typeof claims.sub !== "string") {
        throw new Error("Sign in with a Google account whose email address is verified");
      }
      if (signupContext?.link) {
        return await finishV1Link(env, url, request, clear, signupContext.link, { provider: "google", externalId: claims.sub, verifiedEmails: [claims.email] });
      }

      const acct = await callV2AdminAccount<AdminAccountResult>(env, url.origin, "/v2/admin/console/oauth-login", {
        provider: "google",
        emailVerified: true,
        authContext: authContext(request, url),
        inviteCode: signupContext?.inviteCode,
        teamInvite: signupContext?.teamInvite,
        externalId: claims.sub,
        email: claims.email,
        login: claims.email,
        name: typeof claims.name === "string" ? claims.name : claims.email,
        // The API Worker verifies Google's signed ID token itself rather than trust the fields above (review R2).
        proof: { googleIdToken: tokenBody.id_token },
        ...(signupSource !== undefined ? { signupSource } : {}),
        ...(freebuffClick ? { freebuffClickId: freebuffClick } : {}),
      });
      if (!acct.ok) return await refusedSignIn(acct.code, acct.message, clear);
      const destination = signInDestination(acct.data, signupContext?.teamInvite, next, pending) ?? "/console/";

      const sessionCookie = await createConsoleSessionCookie(
        {
          accountId: acct.data.accountId,
          tenantId: acct.data.tenantId,
          apiKey: acct.data.apiKey,
          email: claims.email,
          login: claims.email,
          name: acct.data.name ?? (typeof claims.name === "string" ? claims.name : claims.email),
          provider: "google",
          identityVerified: true,
        },
        env.CONSOLE_SESSION_SECRET!,
        url,
      );
      return redirectWithCookies(destination, [
        ...clear,
        clearPendingAuthorizeCookie(url),
        sessionCookie,
      ]);
    } catch (caught) {
      return await failInvite("provider_error", clear) ?? failAuthRedirect(caught instanceof Error ? caught.message : "Google sign-in failed", clear, next);
    }
  }

  // Email + Password Sign-in
  if (pathname === "/console/auth/password" && request.method === "POST") {
    if (!isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    if (!hasAuthBackend) {
      return jsonError(503, "console_auth_unconfigured", "Console authentication is not configured on this deployment.");
    }
    const body = (await request.json().catch(() => null)) as { email?: unknown; password?: unknown; next?: unknown; teamInvite?: unknown; inviteCode?: unknown; turnstileToken?: unknown } | null;
    const acct = await callV2AdminAccount<AdminAccountResult>(env, url.origin, "/v2/admin/console/password-login", {
      email: body?.email,
      password: body?.password,
      inviteCode: body?.inviteCode,
      teamInvite: body?.teamInvite,
      turnstileToken: body?.turnstileToken,
      authContext: authContext(request, url),
    });
    if (!acct.ok) {
      if (isTeamInviteError(acct.code) && acct.next) {
        const headers = signedOutHeaders(url);
        // The right password for an address still to confirm: like signing up here, the link then joins in this browser.
        if (acct.code === "team_invite_email_unverified" && acct.signupAccountId) {
          headers.append("Set-Cookie", await signupCookieHeader(url, acct.signupAccountId, env.CONSOLE_SESSION_SECRET!));
        }
        return Response.json({ error: { code: acct.code, message: acct.message }, next: acct.next },
          { status: acct.status, headers });
      }
      return accountError(acct);
    }
    const next = signInDestination(acct.data, body?.teamInvite, typeof body?.next === "string" ? safeNextPath(body.next) : undefined,
      await openPendingAuthorize(parseCookies(request.headers.get("cookie")), env.CONSOLE_SESSION_SECRET!));
    const sessionCookie = await createPasswordSessionCookie(acct.data, env.CONSOLE_SESSION_SECRET!, url);
    return Response.json(
      { ok: true, tenant: acct.data.tenantId, ...(next ? { next } : {}) },
      {
        headers: signedInHeaders(sessionCookie, url),
      },
    );
  }

  // Email + Password Sign-up
  if (pathname === "/console/auth/signup" && request.method === "POST") {
    if (!isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    if (!hasAuthBackend) {
      return jsonError(503, "console_auth_unconfigured", "Console authentication is not configured on this deployment.");
    }
    const body = (await request.json().catch(() => null)) as {
      email?: unknown;
      password?: unknown;
      name?: unknown;
      next?: unknown;
      ref?: unknown;
      from?: unknown;
      bfcid?: unknown;
      turnstileToken?: unknown;
      inviteCode?: unknown;
      teamInvite?: unknown;
    } | null;
    const signupSource = parseSignupSource(
      { ref: body?.ref, from: body?.from },
      browserRefusedMeasurement(request),
    );
    const freebuffClick = freebuffSignupClickId(request, url, env, body?.bfcid);
    const acct = await callV2AdminAccount<AdminAccountResult | { pendingVerification: true; next: string; signupAccountId?: string }>(env, url.origin, "/v2/admin/console/password-signup", {
      email: body?.email,
      password: body?.password,
      teamInvite: body?.teamInvite,
      name: body?.name,
      signupSource,
      ...(freebuffClick ? { freebuffClickId: freebuffClick } : {}),
      turnstileToken: body?.turnstileToken,
      inviteCode: body?.inviteCode,
      authContext: authContext(request, url),
    });
    if (!acct.ok) {
      const path = failedInvitePath(acct.code, body?.teamInvite);
      if (path) {
        const next = authorizeNext(typeof body?.next === "string" ? body.next : undefined)
          ?? await openPendingAuthorize(parseCookies(request.headers.get("cookie")), env.CONSOLE_SESSION_SECRET!) ?? path;
        return Response.json({ error: { code: acct.code, message: acct.message }, next },
          { status: acct.status, headers: { "Cache-Control": "no-store" } });
      }
      return accountError(acct);
    }
    if ("pendingVerification" in acct.data) {
      const headers = signedOutHeaders(url);
      headers.append("Set-Cookie", acct.data.signupAccountId
        ? await signupCookieHeader(url, acct.data.signupAccountId, env.CONSOLE_SESSION_SECRET!)
        : clearSignup(url));
      return Response.json({ next: acct.data.next, pendingVerification: true }, { status: 201, headers });
    }
    const next = signInDestination(acct.data, body?.teamInvite, typeof body?.next === "string" ? safeNextPath(body.next) : undefined,
      await openPendingAuthorize(parseCookies(request.headers.get("cookie")), env.CONSOLE_SESSION_SECRET!));
    const sessionCookie = await createPasswordSessionCookie(acct.data, env.CONSOLE_SESSION_SECRET!, url);
    const headers = signedInHeaders(sessionCookie, url);
    headers.append("Set-Cookie", acct.data.signupAccountId
      ? await signupCookieHeader(url, acct.data.signupAccountId, env.CONSOLE_SESSION_SECRET!)
      : clearSignup(url));
    return Response.json({ ok: true, tenant: acct.data.tenantId, ...(next ? { next } : {}) }, { status: 201, headers });
  }

  // Sign out
  if (pathname === "/console/auth/logout" && request.method === "POST") {
    if (!isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    const headers = signedOutHeaders(url);
    // Signing out abandons a half-finished MCP/OAuth connection too.
    headers.append("Set-Cookie", clearPendingAuthorizeCookie(url));
    return Response.json({ ok: true }, { headers });
  }

  // Only a user-activated, same-origin navigation may initiate linking. Never accept a caller's bearer here.
  if (pathname === "/console/auth/context/start" && request.method === "GET") {
    if (request.headers.get("sec-fetch-site") !== "same-origin" || request.headers.get("sec-fetch-user") !== "?1" ||
        request.headers.get("sec-fetch-dest") !== "document") return jsonError(403, "forbidden", "Connect from the Models page");
    const loaded = await loadConsoleSession(request, env);
    if (loaded instanceof Response) return loaded;
    if (!loaded.session || !env.ADMIN_SECRET) return jsonError(401, "unauthorized", "Not signed in");
    const response = await env.V2.fetch(new Request(new URL("/v2/providers/context/oauth/start", url.origin), {
      method: "POST", redirect: "manual",
      headers: { Authorization: "Bearer " + loaded.session.apiKey, "X-Admin-Key": env.ADMIN_SECRET },
    }));
    return attachCookie(response, loaded.cookie);
  }

  // ---- 2. Authenticated API proxy. Only vaults use the compatibility APIs. ----
  const apiPrefix = ["/v2", "/v3", "/anthropic/v1/vaults", "/openai/v1/vaults"].find(prefix =>
    [rawPathname, pathname].some(path => path === `/console${prefix}` || path.startsWith(`/console${prefix}/`)));
  if (apiPrefix) {
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (!isRead && !isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }

    const rawTargetPath = rawPathname.slice("/console".length);
    const targetPath = pathname.slice("/console".length);
    const rawTargetUrl = resolveSafeProxyTarget(rawTargetPath, apiPrefix, search, url.origin);
    const targetUrl = targetPath === rawTargetPath ? rawTargetUrl : resolveSafeProxyTarget(targetPath, apiPrefix, search, url.origin);
    if (!rawTargetUrl || !targetUrl) {
      return jsonError(400, "invalid_path", "Invalid request path");
    }
    if (apiPrefix === "/v3" && !isAllowedV3ConsoleRequest(request.method, targetUrl.pathname)) {
      return jsonError(405, "method_not_allowed", "This v3 operation is unavailable through the console");
    }
    const loaded = await loadConsoleSession(request, env);
    if (loaded instanceof Response) return loaded;
    let { session, cookie } = loaded;
    const canReland = !!session?.accountId && !cookie;
    let bearerToken: string | null = session?.apiKey ?? null;
    if (!bearerToken) {
      const authHeader = request.headers.get("authorization");
      const match = authHeader?.match(/^Bearer\s+(.+)$/i);
      if (match?.[1]) bearerToken = match[1].trim();
    }
    if (!bearerToken) {
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (parseCookies(request.headers.get("cookie"))[COOKIE_NAME]) {
        for (const c of clearSessionCookies(url)) headers.append("Set-Cookie", c);
      }
      return Response.json({ error: { code: "unauthorized", message: "Not signed in" } }, { status: 401, headers });
    }

    const forwardHeaders = new Headers();
    forwardHeaders.set("Authorization", `Bearer ${bearerToken}`);
    for (const name of ["accept", "content-type", "last-event-id", "idempotency-key", "traceparent"]) {
      const val = request.headers.get(name);
      if (val) forwardHeaders.set(name, val);
    }
    const ifNoneMatch = request.headers.get("if-none-match");
    if (!isRead && ifNoneMatch !== null) forwardHeaders.set("if-none-match", ifNoneMatch);

    let upstream = await env.V2.fetch(
      new Request(targetUrl, {
        method: request.method,
        headers: forwardHeaders,
        body: isRead ? undefined : request.body,
      }),
    );

    const readMe = request.method === "GET" && (targetPath === "/v2/me" || targetPath === "/v3/me");
    if (canReland && session && readMe && upstream.status === 401) {
      const landing = await callV2AdminAccount<MemberSession>(env, url.origin, sessionPath,
        { action: "landing", accountId: session.accountId, issuedAt: issuedAt(session) });
      if (!landing.ok && landing.status !== 401) return accountError(landing);
      if (landing.ok && landing.data?.accountId) {
        const updated = await replaceSession(env, url, session, landing.data);
        if (updated instanceof Response) return updated;
        ({ session, cookie } = updated);
        forwardHeaders.set("Authorization", `Bearer ${session.apiKey}`);
        upstream = await env.V2.fetch(new Request(targetUrl, { headers: forwardHeaders }));
      }
    }

    // Augment the profile with the signed-in person's details from the encrypted session cookie.
    if (readMe && upstream.ok && session) {
      const me = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
      if (me && typeof me === "object") {
        return attachCookie(Response.json(
          {
            ...me,
            ...(session.email ? { email: session.email } : {}),
            ...(session.login ? { login: session.login } : {}),
            ...(session.name ? { name: session.name } : {}),
            ...(session.provider ? { signIn: session.provider } : {}),
          },
          { headers: { "Cache-Control": "no-store" } },
        ), cookie);
      }
    }

    const isSse = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
    if (isSse) return attachCookie(upstream, cookie);

    const outHeaders = new Headers(upstream.headers);
    outHeaders.set("Cache-Control", "no-store");
    if (session && readMe && upstream.status === 401) {
      for (const clear of clearSessionCookies(url)) outHeaders.append("Set-Cookie", clear);
    } else if (cookie) outHeaders.append("Set-Cookie", cookie);
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  }

  // ---- 3. Static assets & SPA fallback (/console/*) ----
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method_not_allowed", "Method not allowed",
      pathname.startsWith("/console/invite/") ? { headers: { "Referrer-Policy": "no-referrer" } } : {});
  }

  const rawSubPath = rawPathname.startsWith("/console/") ? rawPathname.slice("/console".length) || "/" : "/";
  const subPath = pathname.startsWith("/console/") ? pathname.slice("/console".length) || "/" : rawSubPath;
  const invitePage = pathname.startsWith("/console/invite/");
  const looksLikeAsset = !invitePage && (
    subPath.startsWith("/assets/") ||
    rawSubPath.startsWith("/assets/") ||
    STATIC_EXT.test(subPath) ||
    STATIC_EXT.test(rawSubPath));

  const emailPage = isAccountEmailPage(pathname);
  if (looksLikeAsset && !emailPage) {
    const rawAssetTarget = resolveSafeProxyTarget(rawSubPath, "", "", url.origin);
    const assetTarget = subPath === rawSubPath ? rawAssetTarget : resolveSafeProxyTarget(subPath, "", "", url.origin);
    if (!rawAssetTarget || !assetTarget) {
      return jsonError(400, "invalid_path", "Invalid request path");
    }
    const assetRes = await env.ASSETS.fetch(new Request(assetTarget, { method: request.method }));
    if (!assetRes.ok) return assetRes;
    const cache = subPath.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=86400";
    return withSecurityHeaders(assetRes, cache);
  }

  const indexRes = await env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), { method: request.method }));
  // Freebuff's tag, per request, only on `run.camelai.com` (never `agents.camelai.dev`), only for a signed-out visitor
  // on the sign-in and sign-up entry pages: never in the signed-in console (no session cookie), on token pages, for a
  // restricted or unknown country/territory, or with Global Privacy Control. The console finishes a password sign-in with
  // a full page load, so the dashboard never runs it. The page then differs per request, so no shared cache may keep it.
  const tagId = freebuffTagForHost(url, env);
  const withTag = Boolean(tagId && indexRes.ok && !invitePage && !emailPage && FREEBUFF_TAG_PATHS.has(subPath)
    && !parseCookies(request.headers.get("cookie"))[COOKIE_NAME] && !browserRefusedMeasurement(request)
    && freebuffAllowedCountry(requestCountry(request)));
  const page = withTag ? await withFreebuffTag(indexRes, tagId!, request.method) : indexRes;
  const response = indexRes.ok ? withSecurityHeaders(page, emailPage ? "no-store" : tagId ? "private, no-cache" : "no-cache", withTag)
    : jsonError(503, "console_unavailable", "Console assets are unavailable");
  if (tagId && indexRes.ok) response.headers.append("Vary", "CF-IPCountry, Sec-GPC, Cookie");
  if (invitePage || emailPage) response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

/** The console page with Freebuff's tag at the end of its `<head>` (a page without one is returned unchanged). */
async function withFreebuffTag(page: Response, tagId: string, method: string): Promise<Response> {
  const headers = new Headers(page.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  if (method === "HEAD") return new Response(null, { status: page.status, statusText: page.statusText, headers });
  const html = await page.text();
  const at = html.search(/<\/head>/i);
  const body = at < 0 ? html : `${html.slice(0, at)}${freebuffTagHtml(tagId)}${html.slice(at)}`;
  return new Response(body, { status: page.status, statusText: page.statusText, headers });
}
