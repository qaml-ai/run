/**
 * CamelRun v2 Console edge handler:
 * - Serves the built Vite SPA (`console/dist`) via Cloudflare Workers Static Assets (`env.ASSETS`) at `/console/*`
 * - Redirects `/` -> `/console/` on `run.camelai.com`
 * - Handles GitHub OAuth, Google (Gmail) OIDC (PKCE + nonce + RS256 JWKS via jose), and Email/Password sign-in/sign-up
 *   backed by the singleton `__console_accounts__` TenantDO on `env.V2` (zero Postgres)
 * - Stores an AES-256-GCM encrypted HttpOnly session cookie (`cr_console`) sealed with `CONSOLE_SESSION_SECRET`
 * - Proxies `/console/v2/*` -> `/v2/*` on `env.V2` with Bearer injection and CSRF protection (`X-Agent-Runtime-Console: 1` + same-origin)
 */

import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Cookies, FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse, HttpServerRequest, HttpServerResponse } from "effect/http";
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
}

const GITHUB_STATE_COOKIE = "cr_oauth_state";
const GOOGLE_STATE_COOKIE = "cr_google_oauth";
const NEXT_COOKIE = "cr_oauth_next";
const SOURCE_COOKIE = "cr_oauth_source";
const SIGNUP_COOKIE = "cr_oauth_signup";
const CONSOLE_HEADER = "x-agent-runtime-console";
const OAUTH_STATE_TTL_SECONDS = 600;
const GOOGLE_DEFAULT_ISSUER = "https://accounts.google.com";

export const secret = (name: string) => Config.Redacted(name).pipe(
  Config.option, Config.map(Option.getOrUndefined),
);
const consoleSecrets = Config.all({
  admin: secret("ADMIN_SECRET"),
  session: secret("CONSOLE_SESSION_SECRET"),
  github: secret("GITHUB_CLIENT_SECRET"),
  google: secret("GOOGLE_CLIENT_SECRET"),
  turnstile: secret("TURNSTILE_SECRET"),
});
const readConsoleJson = HttpServerRequest.schemaBodyJson(Schema.Record(Schema.String, Schema.Unknown));

type ConsoleResponse = HttpServerResponse.HttpServerResponse;

export function jsonResponse(body: unknown, init?: ResponseInit): ConsoleResponse {
  const headers = new Headers(init?.headers);
  const cookies = Cookies.fromSetCookie(headers.getSetCookie());
  headers.delete("set-cookie");
  return HttpServerResponse.jsonUnsafe(body, { ...init, headers, cookies, contentType: "application/json" });
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface OidcDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
const oidcCache = new Map<string, { value: OidcDiscovery; expiresAt: number }>();

const SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self' https://challenges.cloudflare.com",
    "frame-src 'self' https://challenges.cloudflare.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
};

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

const OAuthSignupContext = Schema.Struct({
  type: Schema.Literal("oauth_signup"),
  provider: Schema.Literals(["github", "google"]),
  state: Schema.String,
  inviteCode: Schema.optionalKey(Schema.String),
  /** "Link a previous camelRun account": the signed-in tenant the proven identity's v1 accounts migrate into. */
  link: Schema.optionalKey(Schema.Struct({ tenantId: Schema.String })),
  exp: Schema.Number,
});
type OAuthSignupContext = typeof OAuthSignupContext.Type;
const parseOAuthSignup = Schema.decodeUnknownSync(Schema.fromJsonString(OAuthSignupContext));

/** The signed-in tenant for a link start (POST only, so the same-origin check applies), or a refusal. */
async function v1LinkStart(request: Request, sessionSecret: string | undefined, input: Record<string, unknown>): Promise<{ tenantId: string } | ConsoleResponse | null> {
  if (input.link !== "v1") return null;
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "Start account linking from the console");
  const raw = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
  const session = raw && sessionSecret ? await openConsoleSession(raw, sessionSecret) : null;
  if (!session?.tenantId) return jsonError(401, "unauthorized", "Sign in before linking a previous account");
  return { tenantId: session.tenantId };
}

/** Finishes a link: runs the v1 claim into the still-signed-in tenant and returns to the account page. */
async function finishV1Link(
  env: ConsoleEnv,
  url: URL,
  request: Request,
  clear: string[],
  link: { tenantId: string },
  identity: { provider: "github" | "google"; externalId: string; verifiedEmails: string[] },
): Promise<ConsoleResponse> {
  const raw = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
  const session = raw ? await openConsoleSession(raw, env.CONSOLE_SESSION_SECRET!) : null;
  if (session?.tenantId !== link.tenantId) return failAuthRedirect("Your session changed while linking; sign in and try again", clear, "/console/account");
  const result = await callV2AdminAccount<{ matched: number; results: string[] }>(env, url.origin, "/v2/admin/console/v1-link", {
    tenantId: link.tenantId, ...identity,
  });
  const status = !result.ok
    ? "error"
    : result.data.results.some(r => r === "migrated" || r === "already" || r === "premigrated") ? "linked"
      : result.data.results.includes("elsewhere") ? "elsewhere"
        : "none";
  return redirectWithCookies(`/console/account?v1link=${status}`, clear);
}

async function sealOAuthSignup(context: OAuthSignupContext, secret: string): Promise<string> {
  const key = await deriveSessionKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(context)));
  return `v2.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

function clearOAuthCookies(name: string, url: URL): string[] {
  return [name, NEXT_COOKIE, SOURCE_COOKIE, SIGNUP_COOKIE].map((cookie) => buildCookie(cookie, "", url, 0, "/console/auth"));
}

async function oauthCookies(
  name: string, value: string, url: URL, source: KeptSignupSource, context: Omit<OAuthSignupContext, "type" | "exp">,
  secret: string, next: string | undefined,
): Promise<string[]> {
  const signup = await sealOAuthSignup({
    ...context, type: "oauth_signup", exp: Date.now() + OAUTH_STATE_TTL_SECONDS * 1000,
  }, secret);
  const cookies: [string, string][] = [[name, value], [SOURCE_COOKIE, encodeURIComponent(JSON.stringify(source))], [SIGNUP_COOKIE, signup]];
  if (next) cookies.push([NEXT_COOKIE, encodeURIComponent(next)]);
  return cookies.map(([key, val]) => buildCookie(key, val, url, OAUTH_STATE_TTL_SECONDS, "/console/auth"));
}

async function openOAuthSignup(raw: string | undefined, secret: string, provider: "github" | "google", state: string): Promise<OAuthSignupContext | null> {
  if (!raw) return null;
  try {
    const [version, iv, cipher] = raw.split(".");
    if (version !== "v2" || !iv || !cipher) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(iv) as BufferSource },
      await deriveSessionKey(secret), fromBase64Url(cipher) as BufferSource,
    );
    const context = parseOAuthSignup(decoder.decode(plain));
    if (context.type !== "oauth_signup" || context.provider !== provider || context.state !== state || context.exp <= Date.now()) return null;
    return context;
  } catch {
    return null;
  }
}

function authContext(request: Request, url: URL) {
  const cf = (request as Request & { cf?: { asn?: number } }).cf;
  return { ip: request.headers.get("cf-connecting-ip") ?? "unknown", asn: cf?.asn, hostname: url.hostname };
}

function readInput(request: HttpServerRequest.HttpServerRequest): Promise<Record<string, unknown>> {
  return Effect.runPromise(readConsoleJson.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request), Effect.orElseSucceed(() => ({})),
  ));
}

function oauthStartResponse(request: Request, location: string, cookies: string[]): ConsoleResponse {
  if (request.method === "GET") return redirectWithCookies(location, cookies);
  const headers = new Headers({ "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return jsonResponse({ url: location }, { headers });
}

export function parseCookies(header: string | null): Record<string, string> {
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

function decodeSourceCookie(raw: string | undefined): KeptSignupSource | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const obj = parsed as { ref?: unknown; referrer?: unknown; from?: unknown };
    return parseSignupSource({ ref: obj.ref, referrer: obj.referrer ?? obj.from }, false);
  } catch {
    return undefined;
  }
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

export function resolveSafeProxyTarget(
  rawTargetPath: string,
  allowedPrefix: string,
  search: string,
  origin: string,
): URL | null {
  if (!rawTargetPath.startsWith("/") || rawTargetPath.startsWith("//")) return null;
  if (rawTargetPath.includes("\\") || rawTargetPath.includes("\0") || /%(?:2f|5c|00)/i.test(rawTargetPath)) {
    return null;
  }
  for (const seg of rawTargetPath.split("/")) {
    if (seg === "." || seg === "..") return null;
    let decodedSeg: string;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      decodedSeg === "." ||
      decodedSeg === ".." ||
      decodedSeg.includes("/") ||
      decodedSeg.includes("\\") ||
      decodedSeg.includes("\0")
    ) {
      return null;
    }
    if (decodedSeg.includes("%")) {
      try {
        const twice = decodeURIComponent(decodedSeg);
        if (
          twice === "." ||
          twice === ".." ||
          twice.includes("/") ||
          twice.includes("\\") ||
          twice.includes("\0")
        ) {
          return null;
        }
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

export function isSameOriginMutation(request: Request, url: URL): boolean {
  if (request.headers.get(CONSOLE_HEADER) !== "1") return false;
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  const secFetchSite = request.headers.get("sec-fetch-site");
  return secFetchSite === "same-origin";
}

function jsonError(status: number, code: string, message: string, extraHeaders?: Record<string, string>): ConsoleResponse {
  return jsonResponse(
    { error: { code, message } },
    { status, headers: { "Cache-Control": "no-store", ...(extraHeaders ?? {}) } },
  );
}

function redirectWithCookies(location: string, setCookies: string[] = []): ConsoleResponse {
  return HttpServerResponse.redirect(location, {
    headers: { "Cache-Control": "no-store" }, cookies: Cookies.fromSetCookie(setCookies),
  });
}

function failAuthRedirect(message: string, setCookies: string[] = [], next?: string): ConsoleResponse {
  const query = new URLSearchParams({ error: message });
  if (next) query.set("next", next);
  return redirectWithCookies(`/console/sign-in?${query}`, setCookies);
}

class GitHubVerificationUnavailable extends Error {}

export function fetchIdentityProvider(url: string | URL, init: {
  method?: "GET" | "POST";
  headers?: HeadersInit;
  body?: string | URLSearchParams;
  signal?: AbortSignal;
  redirect?: RequestInit["redirect"];
} = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const request = HttpClientRequest.make(init.method ?? "GET")(url, {
    headers,
    body: init.body === undefined ? undefined : HttpBody.raw(init.body, { contentType: headers.get("content-type") ?? undefined }),
  });
  return Effect.runPromise(HttpClient.execute(request).pipe(
    Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
    Effect.mapError((error) => error.reason._tag === "TransportError" ? error.reason.cause ?? error : error),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: init.redirect }),
    Effect.provideService(FetchHttpClient.Fetch, (input, options) => fetch(input, {
      ...options,
      signal: init.signal && options?.signal ? AbortSignal.any([init.signal, options.signal]) : init.signal ?? options?.signal,
    })),
  ));
}

async function fetchGitHubJson<T>(url: string, headers: Record<string, string>, description: string): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchIdentityProvider(url, { headers, signal: AbortSignal.timeout(10_000) });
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
  const res = await fetchIdentityProvider(`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, {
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

async function callV2AdminAccount<T>(
  env: ConsoleEnv,
  origin: string,
  path: string,
  body: Record<string, unknown>,
): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; code: string; message: string }> {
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
    const errObj = parsed?.error as { code?: string; message?: string } | string | undefined;
    const message = typeof errObj === "string"
      ? errObj
      : typeof errObj?.message === "string"
        ? errObj.message
        : `Sign-in failed (HTTP ${res.status})`;
    const code = typeof errObj === "object" && typeof errObj?.code === "string" ? errObj.code : "auth_error";
    return { ok: false, status: res.status, code, message };
  }
  return { ok: true, status: res.status, data: parsed as T };
}

const STATIC_EXT = /\.(?:js|mjs|css|woff2?|ttf|otf|svg|ico|png|jpe?g|gif|webp|json|map|txt)$/i;
const ROOT_FAVICONS = new Set(["/favicon.svg", "/favicon.ico", "/apple-touch-icon.png"]);

function withSecurityHeaders(response: Response, cacheControl: string): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
  headers.set("Cache-Control", cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

interface AdminAccountResult {
  tenantId: string;
  apiKey: string;
  email: string | null;
  login: string | null;
  name: string | null;
  created?: boolean;
  existingByProvider?: boolean;
  previouslyVerifiedEmails?: string[];
}

export const consoleRoute = Effect.fn("IngressConsole.handle")(function*(request: HttpServerRequest.HttpServerRequest, env: ConsoleEnv) {
  const secrets = yield* consoleSecrets;
  return yield* Effect.promise(() => routeConsole(request, env, secrets));
});

export async function handleConsoleRequest(request: Request, env: ConsoleEnv): Promise<Response | null> {
  const response = await Effect.runPromise(consoleRoute(HttpServerRequest.fromWeb(request), env).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
  ));
  return HttpServerResponse.isHttpServerResponse(response) ? HttpServerResponse.toWeb(response) : response;
}

async function routeConsole(
  httpRequest: HttpServerRequest.HttpServerRequest, env: ConsoleEnv, secrets: Config.Success<typeof consoleSecrets>,
): Promise<Response | ConsoleResponse | null> {
  if (!env.ASSETS) return null;

  const request = httpRequest.source as Request;
  const sessionSecret = secrets.session && Redacted.value(secrets.session);
  const githubSecret = secrets.github && Redacted.value(secrets.github);
  const googleSecret = secrets.google && Redacted.value(secrets.google);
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

  const hasAuthBackend = Boolean(secrets.admin && Redacted.value(secrets.admin) && sessionSecret);

  // ---- 1. Console Auth endpoints (/console/auth/*) ----

  if (pathname === "/console/auth/methods" && request.method === "GET") {
    let signupMode: "open" | "oauth_only" | "invite" = env.SIGNUP_MODE === "oauth_only" || env.SIGNUP_MODE === "invite" ? env.SIGNUP_MODE : "open";
    let turnstileSiteKey: string | null = env.TURNSTILE_SITE_KEY && secrets.turnstile && Redacted.value(secrets.turnstile) ? env.TURNSTILE_SITE_KEY : null;
    if (hasAuthBackend) {
      try {
        const result = await callV2AdminAccount<{ signupMode?: string; turnstileSiteKey?: string | null }>(env, url.origin, "/v2/admin/console/auth-config", {});
        if (result.ok && result.data && ["open", "oauth_only", "invite"].includes(result.data.signupMode ?? "")) {
          signupMode = result.data.signupMode as typeof signupMode;
          turnstileSiteKey = typeof result.data.turnstileSiteKey === "string" ? result.data.turnstileSiteKey : null;
        }
      } catch {
        // Keep sign-in reachable while configuration is temporarily unavailable.
      }
    }
    return jsonResponse(
      {
        github: Boolean(hasAuthBackend && env.GITHUB_CLIENT_ID && githubSecret),
        google: Boolean(hasAuthBackend && env.GOOGLE_CLIENT_ID && googleSecret),
        password: hasAuthBackend,
        signup: hasAuthBackend && signupMode !== "oauth_only",
        signup_mode: signupMode,
        turnstile_site_key: turnstileSiteKey,
        open: signupMode === "open",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // GitHub OAuth start
  if (pathname === "/console/auth/github" && (request.method === "GET" || request.method === "POST")) {
    if (request.method === "POST" && !isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    const input = request.method === "POST" ? await readInput(httpRequest) : Object.fromEntries(url.searchParams);
    if (!hasAuthBackend || !env.GITHUB_CLIENT_ID || !githubSecret) {
      return failAuthRedirect("GitHub sign-in is not configured");
    }
    const link = await v1LinkStart(request, sessionSecret, input);
    if (HttpServerResponse.isHttpServerResponse(link)) return link;
    const state = randomBase64Url(24);
    const authorize = new URL("/login/oauth/authorize", env.GITHUB_WEB_URL ?? "https://github.com");
    authorize.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authorize.searchParams.set("redirect_uri", new URL("/console/auth/callback", url.origin).href);
    authorize.searchParams.set("scope", "read:user user:email");
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("allow_signup", "true");

    const next = safeNextPath(typeof input.next === "string" ? input.next : undefined);
    const source = parseSignupSource(
      { ref: input.ref, from: input.from },
      browserRefusedMeasurement(request),
    );
    const cookiesToSet = await oauthCookies(GITHUB_STATE_COOKIE, state, url, source, {
      provider: "github", state, ...(link ? { link } : {}),
      inviteCode: typeof input.inviteCode === "string" ? input.inviteCode.slice(0, 512) : undefined,
    }, sessionSecret!, next);
    return oauthStartResponse(request, authorize.href, cookiesToSet);
  }

  // GitHub OAuth callback
  if (pathname === "/console/auth/callback" && request.method === "GET") {
    const clear = clearOAuthCookies(GITHUB_STATE_COOKIE, url);
    if (!hasAuthBackend || !env.GITHUB_CLIENT_ID || !githubSecret) {
      return failAuthRedirect("GitHub sign-in is not configured", clear);
    }
    const reqCookies = parseCookies(request.headers.get("cookie"));
    const expected = reqCookies[GITHUB_STATE_COOKIE] ?? "";
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const next = decodeNextCookie(reqCookies[NEXT_COOKIE]);
    const signupSource = decodeSourceCookie(reqCookies[SOURCE_COOKIE]);
    const signupContext = await openOAuthSignup(reqCookies[SIGNUP_COOKIE], sessionSecret!, "github", state);

    if (!state || !expected || !constantTimeEqual(state, expected)) {
      return failAuthRedirect("Sign-in expired or was tampered with; try again", clear, next);
    }
    if (!code) {
      return failAuthRedirect("GitHub sign-in was cancelled", clear, next);
    }

    try {
      const webBase = env.GITHUB_WEB_URL ?? "https://github.com";
      const apiBase = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, "");
      const exchange = await fetchIdentityProvider(new URL("/login/oauth/access_token", webBase), {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: githubSecret,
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
        externalId: String(user.id),
        email: verifiedEmail,
        login: user.login,
        name: user.name ?? user.login,
        ...(signupSource !== undefined ? { signupSource } : {}),
      });
      if (!acct.ok) throw new Error(acct.message);

      if (emailVerificationUnavailable && acct.data.existingByProvider && reqCookies[COOKIE_NAME]) {
        const prior = await openConsoleSession(reqCookies[COOKIE_NAME]!, sessionSecret!);
        if (prior?.tenantId === acct.data.tenantId && prior.provider === "github" && prior.identityVerified === true) {
          // Keep the still-valid proof and its original expiry during the outage.
          return redirectWithCookies(next ?? "/console/", [...clear, buildCookie(COOKIE_NAME, reqCookies[COOKIE_NAME]!, url, Math.max(1, Math.floor((prior.exp - Date.now()) / 1000)), "/")]);
        }
      }
      const sessionVerifiedEmails = emailVerificationUnavailable && acct.data.existingByProvider
        ? acct.data.previouslyVerifiedEmails ?? []
        : verifiedEmails;
      const sessionEmail = verifiedEmail ?? sessionVerifiedEmails.find(email => email.toLowerCase() === acct.data.email?.toLowerCase()) ?? sessionVerifiedEmails[0] ?? null;
      const sessionCookie = await createConsoleSessionCookie(
        {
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
        sessionSecret!,
        url,
      );
      const nextUrl = next ? new URL(next, url.origin) : null;
      if (emailVerificationUnavailable && sessionVerifiedEmails.length === 0 && (nextUrl?.pathname.startsWith("/ops") || nextUrl?.searchParams.get("resource")?.endsWith("/ops/mcp"))) {
        return failAuthRedirect("Signed in to the console. GitHub email verification is temporarily unavailable; retry sign-in shortly for operator access.", [...clear, sessionCookie], next);
      }
      return redirectWithCookies(next ?? "/console/", [
        ...clear,
        sessionCookie,
      ]);
    } catch (caught) {
      return failAuthRedirect(caught instanceof Error ? caught.message : "GitHub sign-in failed", clear, next);
    }
  }

  // Google (Gmail) OIDC start
  if (pathname === "/console/auth/google" && (request.method === "GET" || request.method === "POST")) {
    if (request.method === "POST" && !isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    const input = request.method === "POST" ? await readInput(httpRequest) : Object.fromEntries(url.searchParams);
    if (!hasAuthBackend || !env.GOOGLE_CLIENT_ID || !googleSecret) {
      return failAuthRedirect("Google sign-in is not configured");
    }
    const link = await v1LinkStart(request, sessionSecret, input);
    if (HttpServerResponse.isHttpServerResponse(link)) return link;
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

      const next = safeNextPath(typeof input.next === "string" ? input.next : undefined);
      const source = parseSignupSource(
        { ref: input.ref, from: input.from },
        browserRefusedMeasurement(request),
      );
      const cookiesToSet = await oauthCookies(GOOGLE_STATE_COOKIE, `${state}.${nonce}.${verifier}`, url, source, {
        provider: "google", state, ...(link ? { link } : {}),
        inviteCode: typeof input.inviteCode === "string" ? input.inviteCode.slice(0, 512) : undefined,
      }, sessionSecret!, next);
      return oauthStartResponse(request, authorize.href, cookiesToSet);
    } catch (caught) {
      return failAuthRedirect(caught instanceof Error ? caught.message : "Google sign-in failed");
    }
  }

  // Google (Gmail) OIDC callback
  if (pathname === "/console/auth/google/callback" && request.method === "GET") {
    const clear = clearOAuthCookies(GOOGLE_STATE_COOKIE, url);
    if (!hasAuthBackend || !env.GOOGLE_CLIENT_ID || !googleSecret) {
      return failAuthRedirect("Google sign-in is not configured", clear);
    }
    const reqCookies = parseCookies(request.headers.get("cookie"));
    const [expected = "", nonce = "", verifier = ""] = (reqCookies[GOOGLE_STATE_COOKIE] ?? "").split(".");
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const next = decodeNextCookie(reqCookies[NEXT_COOKIE]);
    const signupSource = decodeSourceCookie(reqCookies[SOURCE_COOKIE]);
    const signupContext = await openOAuthSignup(reqCookies[SIGNUP_COOKIE], sessionSecret!, "google", state);

    if (!state || !expected || !nonce || !verifier || !constantTimeEqual(state, expected)) {
      return failAuthRedirect("Sign-in expired or was tampered with; try again", clear, next);
    }
    if (!code) {
      return failAuthRedirect("Google sign-in was cancelled", clear, next);
    }

    try {
      const issuer = env.GOOGLE_ISSUER ?? GOOGLE_DEFAULT_ISSUER;
      const oidc = await discoverGoogleOidc(issuer);
      const exchange = await fetchIdentityProvider(oidc.token_endpoint, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: googleSecret,
          redirect_uri: new URL("/console/auth/google/callback", url.origin).href,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const tokenBody = (await exchange.json().catch(() => ({}))) as { id_token?: string };
      if (!exchange.ok || typeof tokenBody.id_token !== "string") {
        throw new Error("Google did not complete sign-in; try again");
      }

      const jwksRes = await fetchIdentityProvider(oidc.jwks_uri, { signal: AbortSignal.timeout(10_000) });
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
        externalId: claims.sub,
        email: claims.email,
        login: claims.email,
        name: typeof claims.name === "string" ? claims.name : claims.email,
        ...(signupSource !== undefined ? { signupSource } : {}),
      });
      if (!acct.ok) throw new Error(acct.message);

      const sessionCookie = await createConsoleSessionCookie(
        {
          tenantId: acct.data.tenantId,
          apiKey: acct.data.apiKey,
          email: claims.email,
          login: claims.email,
          name: acct.data.name ?? (typeof claims.name === "string" ? claims.name : claims.email),
          provider: "google",
          identityVerified: true,
        },
        sessionSecret!,
        url,
      );
      return redirectWithCookies(next ?? "/console/", [
        ...clear,
        sessionCookie,
      ]);
    } catch (caught) {
      return failAuthRedirect(caught instanceof Error ? caught.message : "Google sign-in failed", clear, next);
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
    const body = await readInput(httpRequest);
    const acct = await callV2AdminAccount<AdminAccountResult>(env, url.origin, "/v2/admin/console/password-login", {
      email: body.email,
      password: body.password,
      turnstileToken: body.turnstileToken,
      authContext: authContext(request, url),
    });
    if (!acct.ok) {
      return jsonError(acct.status === 401 ? 401 : acct.status, acct.code, acct.message);
    }
    const next = typeof body.next === "string" ? safeNextPath(body.next) : undefined;
    const sessionCookie = await createConsoleSessionCookie(
      {
        tenantId: acct.data.tenantId,
        apiKey: acct.data.apiKey,
        email: acct.data.email,
        login: acct.data.login ?? acct.data.email,
        name: acct.data.name,
        provider: "password",
      },
      sessionSecret!,
      url,
    );
    return jsonResponse(
      { ok: true, tenant: acct.data.tenantId, ...(next ? { next } : {}) },
      {
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": sessionCookie,
        },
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
    const body = await readInput(httpRequest);
    const signupSource = parseSignupSource(
      { ref: body.ref, from: body.from },
      browserRefusedMeasurement(request),
    );
    const acct = await callV2AdminAccount<AdminAccountResult>(env, url.origin, "/v2/admin/console/password-signup", {
      email: body.email,
      password: body.password,
      name: body.name,
      signupSource,
      turnstileToken: body.turnstileToken,
      inviteCode: body.inviteCode,
      authContext: authContext(request, url),
    });
    if (!acct.ok) {
      return jsonError(acct.status, acct.code, acct.message);
    }
    const next = typeof body.next === "string" ? safeNextPath(body.next) : undefined;
    const sessionCookie = await createConsoleSessionCookie(
      {
        tenantId: acct.data.tenantId,
        apiKey: acct.data.apiKey,
        email: acct.data.email,
        login: acct.data.login ?? acct.data.email,
        name: acct.data.name,
        provider: "password",
      },
      sessionSecret!,
      url,
    );
    return jsonResponse(
      { ok: true, tenant: acct.data.tenantId, ...(next ? { next } : {}) },
      {
        status: 201,
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie": sessionCookie,
        },
      },
    );
  }

  // Sign out
  if (pathname === "/console/auth/logout" && request.method === "POST") {
    if (!isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }
    const headers = new Headers({ "Cache-Control": "no-store" });
    for (const c of clearSessionCookies(url)) headers.append("Set-Cookie", c);
    return jsonResponse({ ok: true }, { headers });
  }

  // ---- 2. Authenticated v2 API proxy (/console/v2/* -> env.V2 /v2/*) ----
  const isV2Proxy =
    pathname === "/console/v2" ||
    pathname.startsWith("/console/v2/") ||
    rawPathname === "/console/v2" ||
    rawPathname.startsWith("/console/v2/");
  if (isV2Proxy) {
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (!isRead && !isSameOriginMutation(request, url)) {
      return jsonError(403, "forbidden", "Cross-origin console mutation rejected");
    }

    let session: SessionPayload | null = null;
    let bearerToken: string | null = null;
    const rawCookie = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
    if (rawCookie && sessionSecret) {
      session = await openConsoleSession(rawCookie, sessionSecret);
      if (session) bearerToken = session.apiKey;
    }
    if (!bearerToken) {
      const authHeader = request.headers.get("authorization");
      const match = authHeader?.match(/^Bearer\s+(.+)$/i);
      if (match?.[1]) bearerToken = match[1].trim();
    }
    if (!bearerToken) {
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (rawCookie) {
        for (const c of clearSessionCookies(url)) headers.append("Set-Cookie", c);
      }
      return jsonResponse({ error: { code: "unauthorized", message: "Not signed in" } }, { status: 401, headers });
    }

    const rawTargetPath =
      rawPathname === "/console/v2" || rawPathname.startsWith("/console/v2/")
        ? rawPathname.slice("/console".length)
        : pathname.slice("/console".length);
    const targetPath =
      pathname === "/console/v2" || pathname.startsWith("/console/v2/")
        ? pathname.slice("/console".length)
        : rawTargetPath;
    const rawTargetUrl = resolveSafeProxyTarget(rawTargetPath, "/v2", search, url.origin);
    const targetUrl = resolveSafeProxyTarget(targetPath, "/v2", search, url.origin);
    if (!rawTargetUrl || !targetUrl) {
      return jsonError(400, "invalid_path", "Invalid request path");
    }
    const forwardHeaders = new Headers();
    forwardHeaders.set("Authorization", `Bearer ${bearerToken}`);
    for (const name of ["accept", "content-type", "last-event-id", "idempotency-key"]) {
      const val = request.headers.get(name);
      if (val) forwardHeaders.set(name, val);
    }
    const ifNoneMatch = request.headers.get("if-none-match");
    if (!isRead && ifNoneMatch !== null) forwardHeaders.set("if-none-match", ifNoneMatch);

    const upstream = await env.V2.fetch(
      new Request(targetUrl, {
        method: request.method,
        headers: forwardHeaders,
        body: isRead ? undefined : request.body,
      }),
    );

    // Augment /console/v2/me with the signed-in person's profile from the encrypted session cookie
    if (targetPath === "/v2/me" && request.method === "GET" && upstream.ok && session) {
      const me = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
      if (me && typeof me === "object") {
        return jsonResponse(
          {
            ...me,
            ...(session.email ? { email: session.email } : {}),
            ...(session.login ? { login: session.login } : {}),
            ...(session.name ? { name: session.name } : {}),
            ...(session.provider ? { signIn: session.provider } : {}),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
    }

    const isSse = (upstream.headers.get("content-type") ?? "").includes("text/event-stream");
    if (isSse) return upstream;

    const outHeaders = new Headers(upstream.headers);
    outHeaders.set("Cache-Control", "no-store");
    if (session && request.method === "GET" && targetPath === "/v2/me" && upstream.status === 401) {
      for (const cookie of clearSessionCookies(url)) outHeaders.append("Set-Cookie", cookie);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  }

  // ---- 3. Static assets & SPA fallback (/console/*) ----
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError(405, "method_not_allowed", "Method not allowed");
  }

  const rawSubPath = rawPathname.startsWith("/console/") ? rawPathname.slice("/console".length) || "/" : "/";
  const subPath = pathname.startsWith("/console/") ? pathname.slice("/console".length) || "/" : rawSubPath;
  const looksLikeAsset =
    subPath.startsWith("/assets/") ||
    rawSubPath.startsWith("/assets/") ||
    STATIC_EXT.test(subPath) ||
    STATIC_EXT.test(rawSubPath);

  if (looksLikeAsset) {
    const rawAssetTarget = resolveSafeProxyTarget(rawSubPath, "", "", url.origin);
    const assetTarget = resolveSafeProxyTarget(subPath, "", "", url.origin);
    if (!rawAssetTarget || !assetTarget) {
      return jsonError(400, "invalid_path", "Invalid request path");
    }
    const assetRes = await env.ASSETS.fetch(new Request(assetTarget, { method: request.method }));
    if (!assetRes.ok) return assetRes;
    const cache = subPath.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=86400";
    return withSecurityHeaders(assetRes, cache);
  }

  const indexRes = await env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), { method: request.method }));
  if (!indexRes.ok) {
    return jsonError(503, "console_unavailable", "Console assets are unavailable");
  }
  return withSecurityHeaders(indexRes, "no-cache");
}
