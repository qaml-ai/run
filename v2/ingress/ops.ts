/**
 * CamelRun v2 Ops dashboard edge handler (`/ops`, `/ops/*`, `/ops/api/*`):
 * - Serves the restored Vite `admin.html` SPA via `env.ASSETS` with `<meta name="admin-base" content="/ops">`
 * - Proxies `/ops/api/*` -> `/v2/admin/ops/*` on `env.V2`, injecting `X-Admin-Key: env.ADMIN_SECRET`
 *   and `X-Ops-Viewer: <operator>`
 * - Serves reports and explicit abuse-control actions over stateless MCP at `/ops/mcp`
 * - Enforces STRICT operator access control (NEVER public):
 *   1. Valid Cloudflare Access RS256 JWT (`Cf-Access-Jwt-Assertion` verified against
 *      `AGENT_ADMIN_ACCESS_TEAM` + `AGENT_ADMIN_ACCESS_AUD`, matching `Cf-Access-Authenticated-User-Email`), OR
 *   2. Valid signed-in `cr_console` session cookie whose verified OAuth/OIDC email ends in
 *      is in `OPS_ALLOWED_EMAIL_DOMAINS` (or matches `OPS_ALLOWED_EMAILS` / `AGENT_ADMIN_EMAILS`),
 *      or GitHub login matches `OPS_ALLOWED_GITHUB`, OR
 *   3. Direct `X-Admin-Key` matching `env.ADMIN_SECRET` (for operator API calls / scripts), OR
 *   4. Only at `/ops/mcp`, a resource-bound v2 OAuth token with the same verified operator identity.
 */

import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { Cookies, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import {
  clearSessionCookies,
  constantTimeEqual,
  extractRawPathname,
  fetchIdentityProvider,
  isSameOriginMutation,
  jsonResponse,
  openConsoleSession,
  parseCookies,
  resolveSafeProxyTarget,
  secret,
  type ConsoleEnv,
} from "./console.ts";
import { handleOpsMcpRequest } from "./ops-mcp.ts";

export interface OpsEnv extends ConsoleEnv {
  OPS_ALLOWED_EMAILS?: string;
  OPS_ALLOWED_GITHUB?: string;
  AGENT_ADMIN_EMAILS?: string;
  /** Email domains whose verified Google/GitHub accounts may use /ops, comma-separated. No default. */
  OPS_ALLOWED_EMAIL_DOMAINS?: string;
  AGENT_ADMIN_ACCESS_TEAM?: string;
  AGENT_ADMIN_ACCESS_AUD?: string;
}

const COOKIE_NAME = "cr_console";
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const opsSecrets = Config.all({
  admin: secret("ADMIN_SECRET"),
  session: secret("CONSOLE_SESSION_SECRET"),
});
const decodeOAuthIdentity = Schema.decodeUnknownSync(Schema.Struct({
  tenantId: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.NullOr(Schema.String)),
  login: Schema.optionalKey(Schema.NullOr(Schema.String)),
  provider: Schema.optionalKey(Schema.NullOr(Schema.String)),
}));

type OpsResponse = HttpServerResponse.HttpServerResponse;
type OpsSecrets = Config.Success<typeof opsSecrets>;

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

function parseCsvLower(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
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
  try {
    let jwks = jwksCache.get(issuer.origin);
    if (!jwks) {
      jwks = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), { [customFetch]: fetchIdentityProvider });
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
    }
  } catch {
    return null;
  }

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

export function authorizeOpsRequest(request: Request, env: OpsEnv): Promise<OpsAuthResult> {
  return Effect.runPromise(Effect.flatMap(opsSecrets, (secrets) => Effect.promise(() => authorize(request, env, secrets))).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
  ));
}

async function authorize(request: Request, env: OpsEnv, secrets: OpsSecrets): Promise<OpsAuthResult> {
  const adminSecret = secrets.admin && Redacted.value(secrets.admin);
  const sessionSecret = secrets.session && Redacted.value(secrets.session);
  // 1. Direct X-Admin-Key matching env.ADMIN_SECRET (for operator API calls & scripts)
  const providedAdminKey = request.headers.get("x-admin-key");
  if (providedAdminKey && adminSecret && constantTimeEqual(providedAdminKey, adminSecret)) {
    const viewer = request.headers.get("x-ops-viewer")?.trim() || "admin";
    return { ok: true, viewer, method: "admin_key" };
  }

  // 2. Cryptographically verified Cloudflare Access JWT
  const accessResult = await verifyCloudflareAccess(request, env);
  if (accessResult) return accessResult;

  // 3. Valid signed-in `cr_console` session cookie (verified OAuth/OIDC email or allowed GitHub login)
  const rawCookie = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
  if (rawCookie && sessionSecret) {
    const session = await openConsoleSession(rawCookie, sessionSecret);
    if (session) {
      // V2-L3: legacy cookies can contain stored account metadata rather than
      // provider-verified identity. Require fresh sign-in on every ops route.
      if (session.identityVerified !== true && session.provider !== "password") {
        return { ok: false, reason: "unauthenticated", reauthenticate: true };
      }
      return authorizeOperatorIdentity(session, env, "console_session");
    }
  }

  // V2-L3: only the MCP resource accepts OAuth. Validate in the worker that owns
  // the existing token store, then apply exactly the console identity policy.
  if (new URL(request.url).pathname === "/ops/mcp" && adminSecret) {
    const authorization = request.headers.get("authorization");
    if (/^Bearer\s+aro_/i.test(authorization ?? "")) {
      const response = await env.V2.fetch(new Request(new URL("/v2/admin/ops/oauth-identity", request.url), {
        headers: { Authorization: authorization!, "X-Admin-Key": adminSecret },
      }));
      if (response.ok) {
        const identity = decodeOAuthIdentity(await response.json());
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

function forbiddenHtmlResponse(viewer?: string): OpsResponse {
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
  return HttpServerResponse.text(html, {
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

export const opsRoute = Effect.fn("IngressOps.handle")(function*(request: HttpServerRequest.HttpServerRequest, env: OpsEnv) {
  const secrets = yield* opsSecrets;
  return yield* Effect.promise(() => routeOps(request, env, secrets));
});

export async function handleOpsRequest(request: Request, env: OpsEnv): Promise<Response | null> {
  const response = await Effect.runPromise(opsRoute(HttpServerRequest.fromWeb(request), env).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
  ));
  return HttpServerResponse.isHttpServerResponse(response) ? HttpServerResponse.toWeb(response) : response;
}

async function routeOps(
  httpRequest: HttpServerRequest.HttpServerRequest, env: OpsEnv, secrets: OpsSecrets,
): Promise<Response | OpsResponse | null> {
  const request = httpRequest.source as Request;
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

  const isApi =
    pathname === "/ops/api" ||
    pathname.startsWith("/ops/api/") ||
    rawPathname === "/ops/api" ||
    rawPathname.startsWith("/ops/api/");
  const isMcp = pathname === "/ops/mcp";
  let auth: OpsAuthResult;
  try {
    auth = await authorize(request, env, secrets);
  } catch {
    // A provider/backend outage is not an invalid identity. Keep the session and
    // explain the retry instead of redirecting an operator through sign-in again.
    const headers = { "Cache-Control": "no-store", "Retry-After": "5" };
    const message = "Operator verification is temporarily unavailable. Your session is unchanged; retry this page shortly.";
    if (isApi || isMcp) return jsonResponse({ error: "operator_verification_unavailable", message }, { status: 503, headers });
    return HttpServerResponse.text(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Retry operator verification</title><p>${message}</p><a href="${escapeHtml(url.pathname + url.search)}">Retry</a></html>`, {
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
      return jsonResponse(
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
    return HttpServerResponse.redirect(`${auth.reauthenticate ? "/console/sign-in" : "/console/"}?next=${encodeURIComponent(targetNext)}`, {
      headers: { "Cache-Control": "no-store" }, cookies: Cookies.fromSetCookie(headers.getSetCookie()),
    });
  }

  // Canonical trailing slash for the SPA root
  if (pathname === "/ops" && (request.method === "GET" || request.method === "HEAD")) {
    return HttpServerResponse.redirect(`/ops/${search}`, {
      status: 308,
      headers: { "Cache-Control": "no-store" },
    });
  }

  // ---- 1. Ops API proxy (/ops/api/* -> env.V2 /v2/admin/ops/*) ----
  if (isApi || isMcp) {
    const adminSecret = secrets.admin && Redacted.value(secrets.admin);
    if (!adminSecret) {
      return jsonResponse(
        { error: "ops_unconfigured" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    const secFetchSite = request.headers.get("sec-fetch-site");
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return jsonResponse({ error: "cross_site" }, { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    // Reading MCP reports remains available without a browser CSRF header. Tools which
    // change state separately check this capability before dispatching any mutation.
    if (isMcp) return handleOpsMcpRequest(request, env, auth.viewer,
      auth.method === "admin_key" || auth.method === "oauth" || isSameOriginMutation(request, url));
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (!isRead && auth.method !== "admin_key" && !isSameOriginMutation(request, url)) {
      return jsonResponse(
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
      return jsonResponse({ error: "invalid_path" }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    const forwardHeaders = new Headers();
    forwardHeaders.set("X-Admin-Key", adminSecret);
    forwardHeaders.set("X-Ops-Viewer", auth.viewer);
    for (const name of ["accept", "content-type"]) {
      const value = request.headers.get(name);
      if (value) forwardHeaders.set(name, value);
    }

    const upstream = await env.V2.fetch(
      new Request(targetUrl, {
        method: request.method,
        headers: forwardHeaders,
        body: isRead ? undefined : await Effect.runPromise(httpRequest.arrayBuffer),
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
    return jsonResponse({ error: "method_not_allowed" }, { status: 405, headers: { "Cache-Control": "no-store" } });
  }
  if (!env.ASSETS) {
    return jsonResponse({ error: "ops_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }

  const assetRes = await env.ASSETS.fetch(new Request(new URL("/admin.html", url.origin), { method: "GET" }));
  if (!assetRes.ok) {
    return jsonResponse({ error: "ops_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }

  const html = injectAdminBase(await assetRes.text(), "/ops");
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...OPS_SECURITY_HEADERS,
  };
  return request.method === "HEAD"
    ? HttpServerResponse.empty({ status: 200, headers })
    : HttpServerResponse.text(html, { headers });
}
