/**
 * CamelRun v2 Ops dashboard edge handler (`/ops`, `/ops/*`, `/ops/api/*`):
 * - Serves the restored Vite `admin.html` SPA via `env.ASSETS` with `<meta name="admin-base" content="/ops">`
 * - Proxies `/ops/api/*` -> `/v2/admin/ops/*` on `env.V2`, injecting `X-Admin-Key: env.ADMIN_SECRET`
 *   and `X-Ops-Viewer: <operator>`
 * - Serves reports and explicit abuse-control actions over stateless MCP at `/ops/mcp`: authorized here, then
 *   handed to camelrun-v2-ops-mcp over the `OPS_MCP` service binding (ops-mcp/rpc.ts)
 * - Enforces STRICT operator access control (NEVER public):
 *   1. Valid Cloudflare Access RS256 JWT (`Cf-Access-Jwt-Assertion` verified against
 *      `AGENT_ADMIN_ACCESS_TEAM` + `AGENT_ADMIN_ACCESS_AUD`, matching `Cf-Access-Authenticated-User-Email`), OR
 *   2. Valid signed-in `cr_console` session cookie whose account (looked up server-side from the cookie's API key,
 *      never from identity fields in the cookie) has a provider-verified email in `OPS_ALLOWED_EMAIL_DOMAINS`
 *      (or matching `OPS_ALLOWED_EMAILS` / `AGENT_ADMIN_EMAILS`), or a bound GitHub login in `OPS_ALLOWED_GITHUB`, OR
 *   3. Direct `X-Admin-Key` matching `env.ADMIN_SECRET` (for operator API calls / scripts), OR
 *   4. Only at `/ops/mcp`, a resource-bound v2 OAuth token with the same verified operator identity.
 */

import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  clearSessionCookies,
  extractRawPathname,
  openConsoleSession,
  resolveSafeProxyTarget,
  type ConsoleEnv,
} from "./console.ts";
import type { OpsMcpService } from "../ops-mcp/rpc.ts";

export interface OpsEnv extends ConsoleEnv {
  OPS_ALLOWED_EMAILS?: string;
  OPS_ALLOWED_GITHUB?: string;
  AGENT_ADMIN_EMAILS?: string;
  /** Email domains whose verified Google/GitHub accounts may use /ops, comma-separated. No default. */
  OPS_ALLOWED_EMAIL_DOMAINS?: string;
  AGENT_ADMIN_ACCESS_TEAM?: string;
  AGENT_ADMIN_ACCESS_AUD?: string;
  /** Explicit self-host opt-in (`on`) to allow `X-Admin-Key` on `/ops/v2/*` when Cloudflare Access is unset. Default off; never set in production. */
  OPS_ADMIN_KEY_DOOR?: string;
  /** Service binding to camelrun-v2-ops-mcp, which serves the MCP protocol for `/ops/mcp`. */
  OPS_MCP?: OpsMcpService;
}

const COOKIE_NAME = "cr_console";
const CONSOLE_HEADER = "x-agent-runtime-console";
const encoder = new TextEncoder();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

const OPS_SECURITY_HEADERS: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; "),
};

function constantTimeEqual(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < len; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

function parseCsvLower(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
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

function isSameOriginMutation(request: Request, url: URL): boolean {
  if (request.headers.get(CONSOLE_HEADER) !== "1") return false;
  const origin = request.headers.get("origin");
  if (origin) return origin === url.origin;
  return request.headers.get("sec-fetch-site") === "same-origin";
}

function isAllowedEmail(email: string, extraAllowedEmails: Set<string>, allowedDomains: Set<string>): boolean {
  const lower = email.trim().toLowerCase();
  if (!lower) return false;
  if (extraAllowedEmails.has(lower)) return true;
  const at = lower.lastIndexOf("@");
  if (at <= 0) return false;
  const domain = lower.slice(at + 1);
  return allowedDomains.has(domain);
}

type OpsAuthResult =
  | { ok: true; viewer: string; method: "admin_key" | "cloudflare_access" | "console_session" | "oauth" }
  | { ok: false; reason: "unauthenticated" | "forbidden"; viewer?: string; reauthenticate?: boolean };

export function authorizeOperatorIdentity(
  identity: { tenantId?: string; email?: string | null; login?: string | null; provider?: string | null; verifiedEmails?: string[] },
  env: OpsEnv,
  method: "console_session" | "oauth",
): OpsAuthResult {
  const allowedEmails = new Set([
    ...parseCsvLower(env.OPS_ALLOWED_EMAILS),
    ...parseCsvLower(env.AGENT_ADMIN_EMAILS),
  ]);
  const allowedGithub = parseCsvLower(env.OPS_ALLOWED_GITHUB);
  const allowedDomains = new Set(parseCsvLower(env.OPS_ALLOWED_EMAIL_DOMAINS));
  const isVerifiedOAuth = identity.provider === "github" || identity.provider === "google";
  if (isVerifiedOAuth && identity.email && isAllowedEmail(identity.email, allowedEmails, allowedDomains)) {
    return { ok: true, viewer: identity.email.toLowerCase(), method };
  }
  if (identity.provider === "github") {
    const allowed = identity.verifiedEmails?.find(email => isAllowedEmail(email, allowedEmails, allowedDomains));
    if (allowed) return { ok: true, viewer: allowed.toLowerCase(), method };
  }
  if (identity.provider === "github" && identity.login && allowedGithub.has(identity.login.toLowerCase())) {
    return { ok: true, viewer: identity.email || identity.login, method };
  }
  return {
    ok: false,
    reason: "forbidden",
    viewer: identity.email || identity.login || identity.tenantId || "signed-in user",
  };
}

/** The account behind a console session, as the API Worker's directory holds it (`/v2/admin/ops/console-identity`). */
type ConsoleAccountIdentity = { tenantId: string; accountId: string; verifiedEmails: string[]; githubLogin: string | null };

/**
 * Security review R6: a console cookie authorizes /ops (and ops OAuth grants) only through the account behind its API
 * key, which the API Worker looks up server-side: the key must be live, bound to an account, and issued after that
 * account's last sign-out-everywhere; the emails and GitHub login checked against the allowlist come from the
 * account's bound provider identities. The identity fields sealed inside the cookie are not trusted, so a cookie forged
 * with a leaked CONSOLE_SESSION_SECRET authorizes nothing without a live key of an operator's own account.
 * Throws when the lookup is unavailable (an outage is not a refusal).
 */
export async function authorizeConsoleSessionOperator(
  request: Request,
  env: OpsEnv,
  session: { apiKey: string; iat?: number },
): Promise<OpsAuthResult> {
  if (!env.ADMIN_SECRET) return { ok: false, reason: "unauthenticated" };
  const response = await env.V2.fetch(new Request(new URL("/v2/admin/ops/console-identity", request.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Admin-Key": env.ADMIN_SECRET },
    body: JSON.stringify({ apiKey: session.apiKey, issuedAt: session.iat ?? 0 }),
  }));
  if (response.status === 401) return { ok: false, reason: "unauthenticated", reauthenticate: true };
  if (!response.ok) throw new Error("Unable to validate the console session");
  const identity = await response.json() as ConsoleAccountIdentity;
  const allowedEmails = new Set([...parseCsvLower(env.OPS_ALLOWED_EMAILS), ...parseCsvLower(env.AGENT_ADMIN_EMAILS)]);
  const allowedDomains = new Set(parseCsvLower(env.OPS_ALLOWED_EMAIL_DOMAINS));
  const verifiedEmails = Array.isArray(identity.verifiedEmails) ? identity.verifiedEmails.filter(e => typeof e === "string") : [];
  const email = verifiedEmails.find(value => isAllowedEmail(value, allowedEmails, allowedDomains));
  if (email) return { ok: true, viewer: email.toLowerCase(), method: "console_session" };
  const login = typeof identity.githubLogin === "string" ? identity.githubLogin : null;
  if (login && parseCsvLower(env.OPS_ALLOWED_GITHUB).has(login.toLowerCase())) {
    return { ok: true, viewer: login, method: "console_session" };
  }
  return { ok: false, reason: "forbidden", viewer: verifiedEmails[0] || login || identity.tenantId || "signed-in user" };
}

export function resolveCloudflareAccessIssuer(rawTeam: string | undefined): URL | null {
  const team = rawTeam?.trim();
  if (!team) return null;

  let candidate: string;
  if (team.includes("://")) {
    candidate = team;
  } else if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(team)) {
    candidate = `https://${team.toLowerCase()}.cloudflareaccess.com`;
  } else if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/i.test(team)) {
    candidate = `https://${team.toLowerCase()}`;
  } else {
    return null;
  }

  let issuer: URL;
  try {
    issuer = new URL(candidate);
  } catch {
    return null;
  }
  if (issuer.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(issuer.hostname)) {
    return null;
  }
  return issuer;
}

async function verifyCloudflareAccess(request: Request, env: OpsEnv): Promise<OpsAuthResult | null> {
  const issuer = resolveCloudflareAccessIssuer(env.AGENT_ADMIN_ACCESS_TEAM);
  const audience = env.AGENT_ADMIN_ACCESS_AUD?.trim();
  if (!issuer || !audience) return null;

  const token =
    request.headers.get("cf-access-jwt-assertion")?.trim() ||
    parseCookies(request.headers.get("cookie"))["CF_Authorization"]?.trim();
  if (!token) return null;

  let verifiedEmail: string | undefined;
  let serviceToken: string | undefined;
  try {
    let jwks = jwksCache.get(issuer.origin);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
      jwksCache.set(issuer.origin, jwks);
    }
    const { payload } = await jwtVerify(token, jwks, {
      issuer: issuer.origin,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    if (typeof payload.email === "string" && payload.email.trim()) {
      verifiedEmail = payload.email.trim().toLowerCase();
    } else if (typeof payload.common_name === "string" && payload.common_name.trim()) {
      // An Access service token (CF-Access-Client-Id/Secret, for operator scripts): the Access policy admitted it.
      serviceToken = payload.common_name.trim();
    }
  } catch {
    return null;
  }

  if (serviceToken) return { ok: true, viewer: `access-service-token:${serviceToken}`, method: "cloudflare_access" };
  if (!verifiedEmail) return null;

  const headerEmail = request.headers.get("cf-access-authenticated-user-email")?.trim().toLowerCase();
  if (headerEmail && headerEmail !== verifiedEmail) {
    return { ok: false, reason: "forbidden", viewer: verifiedEmail };
  }

  const explicitAdmins = new Set([
    ...parseCsvLower(env.OPS_ALLOWED_EMAILS),
    ...parseCsvLower(env.AGENT_ADMIN_EMAILS),
  ]);
  if (explicitAdmins.size > 0 && !explicitAdmins.has(verifiedEmail)) {
    return { ok: false, reason: "forbidden", viewer: verifiedEmail };
  }

  return { ok: true, viewer: verifiedEmail, method: "cloudflare_access" };
}

export async function authorizeOpsRequest(request: Request, env: OpsEnv): Promise<OpsAuthResult> {
  // 1. Direct X-Admin-Key matching env.ADMIN_SECRET (for operator API calls & scripts)
  const providedAdminKey = request.headers.get("x-admin-key");
  if (providedAdminKey && env.ADMIN_SECRET && constantTimeEqual(providedAdminKey, env.ADMIN_SECRET)) {
    const viewer = request.headers.get("x-ops-viewer")?.trim() || "admin";
    return { ok: true, viewer, method: "admin_key" };
  }

  // 2. Cryptographically verified Cloudflare Access JWT
  const accessResult = await verifyCloudflareAccess(request, env);
  if (accessResult) return accessResult;

  // 3. Valid signed-in `cr_console` session cookie (verified OAuth/OIDC email or allowed GitHub login)
  const rawCookie = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
  if (rawCookie && env.CONSOLE_SESSION_SECRET) {
    const session = await openConsoleSession(rawCookie, env.CONSOLE_SESSION_SECRET);
    if (session) {
      // V2-L3: legacy cookies can contain stored account metadata rather than
      // provider-verified identity. Require fresh sign-in on every ops route.
      // Password sign-ins never reach /ops, whatever the account's linked identities prove.
      if (session.provider === "password") return { ok: false, reason: "forbidden", viewer: session.email ?? undefined };
      if (session.identityVerified !== true || (session.provider !== "google" && session.provider !== "github")) {
        return { ok: false, reason: "unauthenticated", reauthenticate: true };
      }
      return authorizeConsoleSessionOperator(request, env, session);
    }
  }

  // V2-L3: only the MCP resource accepts OAuth. Validate in the worker that owns
  // the existing token store, then apply exactly the console identity policy.
  if (new URL(request.url).pathname === "/ops/mcp" && env.ADMIN_SECRET) {
    const authorization = request.headers.get("authorization");
    if (/^Bearer\s+aro_/i.test(authorization ?? "")) {
      const response = await env.V2.fetch(new Request(new URL("/v2/admin/ops/oauth-identity", request.url), {
        headers: { Authorization: authorization!, "X-Admin-Key": env.ADMIN_SECRET },
      }));
      if (response.ok) {
        const identity = await response.json() as {
          tenantId: string; email: string | null; login: string | null; provider: string | null;
        };
        return authorizeOperatorIdentity(identity, env, "oauth");
      }
      if (response.status !== 401) {
        throw new Error("Unable to validate ops OAuth credentials");
      }
    }
  }

  return { ok: false, reason: "unauthenticated" };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function forbiddenHtmlResponse(viewer?: string): Response {
  const who = viewer ? `Signed in as <code>${escapeHtml(viewer)}</code>.` : "Your account is not authorized.";
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="robots" content="noindex" />
    <title>403 Forbidden · camelRun ops</title>
    <style>
      body { font-family: ui-sans-serif, system-ui, sans-serif; background: #f6f4ee; color: #111113; margin: 0; display: grid; place-items: center; min-height: 100dvh; padding: 24px; }
      @media (prefers-color-scheme: dark) { body { background: #0b0b0c; color: #f4f2ea; } main { background: #101013; border-color: #232329; } a { color: #5aa7ff; } }
      main { max-width: 440px; width: 100%; background: #efede6; border: 1px solid #d5d2c9; padding: 24px; }
      h1 { font-size: 16px; margin: 0 0 8px; }
      p { font-size: 13px; line-height: 1.5; margin: 0 0 12px; opacity: 0.85; }
      a { color: #111113; font-size: 13px; }
    </style>
  </head>
  <body>
    <main>
      <h1>403 Forbidden — Operator access required</h1>
      <p>This dashboard is restricted to CamelAI operators. ${who}</p>
      <p><a href="/console/">Return to CamelRun Console</a></p>
    </main>
  </body>
</html>`;
  return new Response(html, {
    status: 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...OPS_SECURITY_HEADERS,
    },
  });
}

function injectAdminBase(html: string, base: string): string {
  const meta = `<meta name="admin-base" content="${base}" />`;
  if (html.includes('name="admin-base"')) return html;
  if (html.includes("</head>")) return html.replace("</head>", `    ${meta}\n  </head>`);
  return `${meta}\n${html}`;
}

/** `/ops/v2/<path>` reaches these API Worker routes, and only these. */
const OPS_ADMIN_PASSTHROUGH = /^\/v2\/(?:admin\/.+|tenants|billing\/credits|health\/deep)$/;

/**
 * Operator scripts' door to the admin API now that the API Worker has no public route (security review R1):
 * `/ops/v2/<path>` -> `/v2/<path>` for the paths above, with the ingress's `X-Admin-Key` and the operator identity as
 * `X-Ops-Viewer`. By default (and always when Cloudflare Access is configured via `AGENT_ADMIN_ACCESS_TEAM` or
 * `AGENT_ADMIN_ACCESS_AUD`), the ONLY credential it accepts is a Cloudflare Access JWT for the ops Access application
 * (signature against the team's JWKS, issuer, audience, expiry), e.g. an Access service token
 * (`CF-Access-Client-Id`/`CF-Access-Client-Secret`), and it marks the request with `X-Internal-Ops-Door: access`.
 * On a self-hosted deployment with no Cloudflare Access configured and explicit opt-in `OPS_ADMIN_KEY_DOOR=on`, direct
 * `X-Admin-Key` matching `env.ADMIN_SECRET` is accepted without setting `X-Internal-Ops-Door`. Without Access and
 * without `OPS_ADMIN_KEY_DOOR=on`, every request is refused (fail-closed). Browser-shaped cross-site requests are
 * refused, and writes must be JSON, so a browser's cookie cannot be ridden cross-site.
 */
async function handleOpsAdminPassthrough(request: Request, env: OpsEnv, url: URL, rawPathname: string): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const accessConfigured = Boolean(env.AGENT_ADMIN_ACCESS_TEAM?.trim() || env.AGENT_ADMIN_ACCESS_AUD?.trim());
  const adminKeyDoorEnabled = !accessConfigured && env.OPS_ADMIN_KEY_DOOR?.trim().toLowerCase() === "on";
  let viewer: string;
  let viaAccess = false;
  if (adminKeyDoorEnabled) {
    if (!env.ADMIN_SECRET) return Response.json({ error: "ops_unconfigured" }, { status: 503, headers });
    const providedAdminKey = request.headers.get("x-admin-key");
    if (!providedAdminKey || !constantTimeEqual(providedAdminKey, env.ADMIN_SECRET)) {
      return Response.json({ error: "admin_key_required" }, { status: 401, headers });
    }
    viewer = "admin";
  } else {
    const auth = await verifyCloudflareAccess(request, env).catch(() => null);
    if (!auth) return Response.json({ error: "cloudflare_access_required" }, { status: 401, headers });
    if (!auth.ok) return Response.json({ error: "admin_required" }, { status: 403, headers });
    if (!env.ADMIN_SECRET) return Response.json({ error: "ops_unconfigured" }, { status: 503, headers });
    viewer = auth.viewer;
    viaAccess = true;
  }
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const isRead = request.method === "GET" || request.method === "HEAD";
  if ((origin !== null && origin !== url.origin) || (site && site !== "same-origin" && site !== "none") ||
      (!isRead && !(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json"))) {
    return Response.json({ error: "cross_site" }, { status: 403, headers });
  }
  const target = resolveSafeProxyTarget(rawPathname.slice("/ops".length), "/v2", url.search, url.origin);
  const decoded = resolveSafeProxyTarget(url.pathname.slice("/ops".length), "/v2", url.search, url.origin);
  if (!target || !decoded || !OPS_ADMIN_PASSTHROUGH.test(target.pathname) || !OPS_ADMIN_PASSTHROUGH.test(decoded.pathname)) {
    return Response.json({ error: "invalid_path" }, { status: 400, headers });
  }
  // `X-Internal-Ops-Door: access` marks the Access door: credential management (`ops-tenant-credentials.ts`) requires a
  // door mark. The console-cookie `/ops/api/*` proxy and non-Access admin-key calls never set one; the ops MCP sets its
  // own (`mcp`) only on its credential tools, for a signed-in operator allowed to mutate (never a bare admin-key caller).
  const forwardHeaders = new Headers({
    "X-Admin-Key": env.ADMIN_SECRET,
    "X-Ops-Viewer": viewer,
    ...(viaAccess ? { "X-Internal-Ops-Door": "access" } : {}),
  });
  for (const name of ["accept", "content-type", "idempotency-key"]) {
    const value = request.headers.get(name);
    if (value) forwardHeaders.set(name, value);
  }
  const upstream = await env.V2.fetch(new Request(decoded, {
    method: request.method, headers: forwardHeaders, body: isRead ? undefined : await request.arrayBuffer(),
  }));
  const out = new Headers(upstream.headers);
  out.set("Cache-Control", "no-store");
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}

export async function handleOpsRequest(request: Request, env: OpsEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname, search } = url;
  const rawPathname = extractRawPathname(request.url) ?? pathname;

  // Serve ops favicon publicly if requested at root or under /ops/
  if ((pathname === "/ops-favicon.svg" || pathname === "/ops/ops-favicon.svg") && (request.method === "GET" || request.method === "HEAD")) {
    if (!env.ASSETS) return null;
    const asset = await env.ASSETS.fetch(new Request(new URL("/ops-favicon.svg", url.origin), { method: request.method }));
    if (asset.ok) {
      const headers = new Headers(asset.headers);
      headers.set("Cache-Control", "public, max-age=86400");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(asset.body, { status: asset.status, headers });
    }
    return asset;
  }

  if (
    pathname !== "/ops" &&
    !pathname.startsWith("/ops/") &&
    rawPathname !== "/ops" &&
    !rawPathname.startsWith("/ops/")
  ) {
    return null;
  }

  if (pathname.startsWith("/ops/v2/") || rawPathname.startsWith("/ops/v2/")) {
    return handleOpsAdminPassthrough(request, env, url, rawPathname);
  }

  const isApi =
    pathname === "/ops/api" ||
    pathname.startsWith("/ops/api/") ||
    rawPathname === "/ops/api" ||
    rawPathname.startsWith("/ops/api/");
  const isMcp = pathname === "/ops/mcp";
  let auth: OpsAuthResult;
  try {
    auth = await authorizeOpsRequest(request, env);
  } catch {
    // A provider/backend outage is not an invalid identity. Keep the session and
    // explain the retry instead of redirecting an operator through sign-in again.
    const headers = { "Cache-Control": "no-store", "Retry-After": "5" };
    const message = "Operator verification is temporarily unavailable. Your session is unchanged; retry this page shortly.";
    if (isApi || isMcp) return Response.json({ error: "operator_verification_unavailable", message }, { status: 503, headers });
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Retry operator verification</title><p>${message}</p><a href="${escapeHtml(url.pathname + url.search)}">Retry</a></html>`, {
      status: 503, headers: { ...headers, ...OPS_SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (!auth.ok) {
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (auth.reauthenticate) {
      for (const cookie of clearSessionCookies(url)) headers.append("Set-Cookie", cookie);
    }
    if (isApi || isMcp) {
      if (isMcp && auth.reason === "unauthenticated") {
        headers.set("WWW-Authenticate", `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/ops/mcp"`);
      }
      return Response.json(
        { error: auth.reason === "forbidden" ? "admin_required" : "sign_in_required" },
        {
          status: auth.reason === "forbidden" ? 403 : 401,
          headers,
        },
      );
    }
    if (auth.reason === "forbidden") {
      return forbiddenHtmlResponse(auth.viewer);
    }
    const targetNext = pathname === "/ops" ? `/ops/${search}` : `${pathname}${search}`;
    headers.set("Location", `${auth.reauthenticate ? "/console/sign-in" : "/console/"}?next=${encodeURIComponent(targetNext)}`);
    return new Response(null, {
      status: 302,
      headers,
    });
  }

  // Canonical trailing slash for the SPA root
  if (pathname === "/ops" && (request.method === "GET" || request.method === "HEAD")) {
    return new Response(null, {
      status: 308,
      headers: { Location: `/ops/${search}`, "Cache-Control": "no-store" },
    });
  }

  // ---- 1. Ops API proxy (/ops/api/* -> env.V2 /v2/admin/ops/*) ----
  if (isApi || isMcp) {
    if (!env.ADMIN_SECRET) {
      return Response.json(
        { error: "ops_unconfigured" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    const secFetchSite = request.headers.get("sec-fetch-site");
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return Response.json({ error: "cross_site" }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    // Reading MCP reports remains available without a browser CSRF header. Tools which
    // change state separately check this capability before dispatching any mutation.
    if (isMcp) {
      const requestOrigin = request.headers.get("Origin");
      if (requestOrigin !== null && requestOrigin !== url.origin) {
        return Response.json({ error: "cross_site" }, { status: 403, headers: { "Cache-Control": "no-store" } });
      }
      if (request.method !== "POST") {
        return Response.json({ error: "method_not_allowed" }, {
          status: 405,
          headers: { Allow: "POST", "Cache-Control": "no-store" },
        });
      }
      if (!env.OPS_MCP) {
        return Response.json({ error: "ops_mcp_unconfigured" }, { status: 503, headers: { "Cache-Control": "no-store" } });
      }
      try {
        return await env.OPS_MCP.opsMcp(request, {
          viewer: auth.viewer,
          canMutate: auth.method === "admin_key" || auth.method === "oauth" || isSameOriginMutation(request, url),
          verifiedOperator: auth.method !== "admin_key",
          adminKey: env.ADMIN_SECRET,
        });
      } catch {
        // The binding failed (not deployed, or an exception in the MCP Worker). Its message may carry credentials.
        return Response.json({ error: "ops_mcp_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "5" } });
      }
    }
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (!isRead && auth.method !== "admin_key" && !isSameOriginMutation(request, url)) {
      return Response.json(
        { error: "forbidden", message: "Cross-origin ops mutation rejected" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }

    const rawTail =
      rawPathname === "/ops/api" || rawPathname.startsWith("/ops/api/")
        ? rawPathname.slice("/ops/api".length)
        : pathname.slice("/ops/api".length);
    const tail =
      pathname === "/ops/api" || pathname.startsWith("/ops/api/")
        ? pathname.slice("/ops/api".length)
        : rawTail;
    const rawTarget = resolveSafeProxyTarget(`/v2/admin/ops${rawTail}`, "/v2/admin/ops", search, url.origin);
    const targetUrl = resolveSafeProxyTarget(`/v2/admin/ops${tail}`, "/v2/admin/ops", search, url.origin);
    if (!rawTarget || !targetUrl) {
      return Response.json({ error: "invalid_path" }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    const forwardHeaders = new Headers();
    forwardHeaders.set("X-Admin-Key", env.ADMIN_SECRET);
    forwardHeaders.set("X-Ops-Viewer", auth.viewer);
    for (const name of ["accept", "content-type"]) {
      const value = request.headers.get(name);
      if (value) forwardHeaders.set(name, value);
    }

    const upstream = await env.V2.fetch(
      new Request(targetUrl, {
        method: request.method,
        headers: forwardHeaders,
        body: isRead ? undefined : await request.arrayBuffer(),
      }),
    );

    const outHeaders = new Headers(upstream.headers);
    outHeaders.set("Cache-Control", "no-store");
    outHeaders.set("X-Content-Type-Options", "nosniff");
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  }

  // ---- 2. Ops SPA HTML (/ops/ and /ops/*) ----
  if (request.method !== "GET" && request.method !== "HEAD") {
    return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { "Cache-Control": "no-store" } });
  }
  if (!env.ASSETS) {
    return Response.json({ error: "ops_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }

  const assetRes = await env.ASSETS.fetch(new Request(new URL("/admin.html", url.origin), { method: "GET" }));
  if (!assetRes.ok) {
    return Response.json({ error: "ops_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }

  const html = injectAdminBase(await assetRes.text(), "/ops");
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...OPS_SECURITY_HEADERS,
  });
  return new Response(request.method === "HEAD" ? null : html, { status: 200, headers });
}
