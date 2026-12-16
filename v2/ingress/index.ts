import {
  clearPendingAuthorizeCookie, clearSessionCookies, handleConsoleRequest, pendingAuthorizeCookie, loadConsoleSession, noteConsoleTeams,
  type ConsoleEnv,
} from "./console.ts";
import { authorizeConsoleSessionOperator, handleOpsRequest, type OpsEnv } from "./ops.ts";
import { handleScanLoginMcpRequest, SCAN_LOGIN_MCP_PATH, type ScanLoginMcpEnv } from "./scan-login-mcp.ts";
import { SCAN_LOGIN_PATH, scanLoginNotFound } from "../shared/scan-login.ts";
import { isWorkersDevHostname, publicHostnames, type PublicHostsEnv } from "../shared/public-hosts.ts";
import { sha256Hex } from "../shared/sha256.ts";

export interface Env extends ConsoleEnv, OpsEnv, ScanLoginMcpEnv, PublicHostsEnv {
  V2: { fetch(request: Request): Promise<Response> };
  AGENT_OPENAI_APPS_CHALLENGE?: string;
  /** Optional redirect target for `GET /` (default: `https://camelai.com/run`; `npm run byo:deploy` sets `/console/`). */
  INGRESS_ROOT_REDIRECT_URL?: string;
  /** Optional redirect target for `GET /docs` and `/docs/*` (default: `https://camelai.com/docs/camelrun/overview`). */
  INGRESS_DOCS_REDIRECT_URL?: string;
}

const DEFAULT_ROOT_REDIRECT = "https://camelai.com/run";
const DEFAULT_DOCS_REDIRECT = "https://camelai.com/docs/camelrun/overview";
const migrationGuide = "https://camelai.com/docs/camelrun/v1-to-v2";

function resolveRedirectTarget(configured: string | undefined, requestUrl: string, fallback: string): string {
  const trimmed = configured?.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    try {
      return new URL(trimmed, requestUrl).toString();
    } catch {
      return fallback;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.toString();
  } catch {
    // Fall back when the configured redirect URL is malformed.
  }
  return fallback;
}
const v2PathPrefixes = ["/v2", "/anthropic/v1", "/openai/v1", "/agentcore"];

function isV2Path(pathname: string): boolean {
  return v2PathPrefixes.some((prefix) => pathname === prefix || pathname.startsWith(prefix + "/"));
}

function parseTenantIdFromApiKey(apiKey: string | undefined): string | undefined {
  if (!apiKey || !apiKey.startsWith("cr_live_")) return undefined;
  const rest = apiKey.slice("cr_live_".length);
  const dot = rest.indexOf(".");
  return dot > 0 ? rest.slice(0, dot) : undefined;
}

function isOAuthDiscoveryPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname === "/.well-known/oauth-protected-resource" ||
    pathname.startsWith("/.well-known/oauth-protected-resource/") ||
    // Workload authorization grant issuers' metadata at its RFC 8414 §3 location (worker/src/wag-issuer.ts).
    pathname.startsWith("/.well-known/openid-configuration/v2/issuers/") ||
    pathname.startsWith("/.well-known/oauth-authorization-server/v2/issuers/")
  );
}

function isOAuthPath(pathname: string): boolean {
  return pathname === "/oauth" || pathname.startsWith("/oauth/");
}

function isRetiredApiPath(path: string): boolean {
  try {
    path = decodeURIComponent(path);
  } catch {
    // Match the original path if percent-encoding is invalid.
  }
  return /^\/(?:v1|clients)(?:\/|$)/i.test(path);
}

function legacyRetired(): Response {
  return Response.json(
    {
      error: `The legacy API is retired. Migrate to camelRun v2 using ${migrationGuide}.`,
      code: "V1_OPERATION_RETIRED",
      migration_guide: migrationGuide,
      docs: "https://camelai.com/docs/camelrun/overview",
      api: "https://run.camelai.com/v2",
      skill: "https://run.camelai.com/SKILL.md",
    },
    { status: 410, headers: { "Cache-Control": "no-store" } },
  );
}

// V2-L8: the repository documents docs/SKILL.md, docs/llms.txt and docs/llms-full.txt. `npm run build:console` copies them into
// console/dist (console/vite.config.ts), so they ship as static assets instead of text modules in this bundle.
async function onboardingDocument(request: Request, env: Env, pathname: string): Promise<Response> {
  const skill = pathname === "/SKILL.md";
  const asset = env.ASSETS
    ? await env.ASSETS.fetch(new Request(new URL(pathname, request.url), { method: request.method }))
    : null;
  if (!asset?.ok) {
    // A console build without the documents is a broken deploy, not a missing page.
    return Response.json(
      { error: { code: "onboarding_document_unavailable", message: `${pathname} is not in the ingress assets (npm run build:console)` } },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  return new Response(request.method === "HEAD" ? null : asset.body, {
    headers: {
      "Content-Type": skill ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}

/**
 * Headers only the ingress itself sets toward the API Worker: the admin key and what rides on it (the impersonated
 * tenant, the console's OAuth session, the ops viewer), plus any future `x-internal-*`. A public request's copies are
 * dropped on every path the ingress forwards (security review R1), so admin access reaches the API Worker only where
 * the ingress injects it after its own checks (console, /ops, OAuth consent).
 */
const INTERNAL_HEADERS = new Set(["x-admin-key", "x-tenant-id", "x-oauth-session", "x-ops-viewer"]);

const isInternalHeader = (name: string) => INTERNAL_HEADERS.has(name) || name.startsWith("x-internal-");

export function withoutInternalHeaders(request: Request): Request {
  // Ordinary traffic (no internal header) is forwarded as the very same request: streams and upgrades untouched.
  if (![...request.headers.keys()].some(isInternalHeader)) return request;
  const forwarded = new Request(request.url, request);
  for (const name of [...forwarded.headers.keys()]) {
    if (isInternalHeader(name)) forwarded.headers.delete(name);
  }
  return forwarded;
}

async function forwardOAuthToV2(request: Request, env: Env, pathname: string): Promise<Response> {
  // A fresh copy: the consent path below sets the ingress's own headers on it.
  const forwarded = withoutInternalHeaders(new Request(request.url, request));

  let sessionCookie: string | undefined;
  if (pathname === "/oauth/authorize" && env.ADMIN_SECRET) {
    const loaded = await loadConsoleSession(request, env);
    if (loaded instanceof Response && loaded.status !== 401) return loaded;
    // A refused legacy cookie resumes the normal signed-out OAuth flow, including the pending request cookie.
    const { session, cookie } = loaded instanceof Response ? { session: null, cookie: undefined } : loaded;
    sessionCookie = cookie;
    const tenantId = session?.tenantId || parseTenantIdFromApiKey(session?.apiKey);
    if (session && tenantId) {
      let operator: Awaited<ReturnType<typeof authorizeConsoleSessionOperator>> | null = null;
      if (session.identityVerified === true && (session.provider === "google" || session.provider === "github")) {
        try {
          operator = await authorizeConsoleSessionOperator(request, env, session);
        } catch {
          // The account lookup is unavailable: no ops grant this time (the consent page says so); other grants proceed.
          console.warn({ code: "oauth_operator_lookup_unavailable" });
        }
      }
      forwarded.headers.set("X-Admin-Key", env.ADMIN_SECRET);
      forwarded.headers.set("X-OAuth-Session", JSON.stringify({
        apiKeyHash: await sha256Hex(session.apiKey),
        tenantId, accountId: session.accountId, email: operator?.ok ? operator.viewer : session.email ?? null,
        login: session.login ?? null, name: session.name ?? null,
        provider: session.identityVerified || session.provider === "password" ? session.provider ?? null : null,
        opsAuthorized: operator?.ok === true,
      }));
    }
  }

  const response = await env.V2.fetch(forwarded);
  if (pathname !== "/oauth/authorize") return response;
  const url = new URL(request.url);
  if (response.status < 400) noteConsoleTeams(url.origin, response.headers.get("X-Console-Teams") === "on");
  const headers = new Headers(response.headers);
  const location = response.headers.get("location");
  if (response.status === 302 && location?.startsWith("/console/sign-in?")) {
    // V2-L4: every reauthentication must clear both current and legacy cookie
    // paths, including verified cookies whose provider was never stored.
    for (const cookie of clearSessionCookies(url)) headers.append("Set-Cookie", cookie);
    // Remember this authorize request so any sign-in in this browser resumes consent, even one started after the
    // sign-in page (and its `next`) was left: a fresh tab, another Google account, sign out and in again.
    const pending = await pendingAuthorizeCookie(new URL(location, url).searchParams.get("next"), env, url);
    if (pending) headers.append("Set-Cookie", pending);
  } else {
    if (sessionCookie) headers.append("Set-Cookie", sessionCookie);
    // Consent shown, decided, or refused: nothing is pending any more.
    headers.append("Set-Cookie", clearPendingAuthorizeCookie(url));
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    // PUBLIC_HOSTNAMES: the hostnames this deployment answers on, the first one primary. No default.
    const hosts = publicHostnames(env);
    if (hosts.length === 0) {
      return Response.json(
        { error: { code: "public_hostnames_not_configured", message: "PUBLIC_HOSTNAMES is not set on the ingress Worker" } },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
    const primary = hosts[0]!;
    const isApiHost = (h: string) => hosts.includes(h);
    // Scan redemption is available only through the dedicated edge Worker.
    if (isApiHost(hostname) && pathname.startsWith(SCAN_LOGIN_PATH)) return scanLoginNotFound();
    if (hostname === primary && pathname === SCAN_LOGIN_MCP_PATH) {
      return handleScanLoginMcpRequest(request, env);
    }
    // The v2 API and its compatibility APIs (Claude Managed Agents, OpenAI Agents, AWS Bedrock AgentCore) on every
    // public hostname. Forward with the host, path and body unchanged (SigV4-signed AgentCore requests keep verifying),
    // minus the internal headers only the ingress may set.
    if (isApiHost(hostname) && isV2Path(pathname)) {
      if (pathname === "/v2/previews/browser" || pathname === "/v2/previews/redeem") {
        const edge = new Request(withoutInternalHeaders(request));
        const ip = request.headers.get("cf-connecting-ip");
        if (ip) edge.headers.set("x-internal-preview-ip", ip);
        return env.V2.fetch(edge);
      }
      return env.V2.fetch(withoutInternalHeaders(request));
    }
    // V2-L1: keep existing external webhook URLs usable after migration.
    if (isApiHost(hostname) && request.method === "POST" && /^\/channels\/webhook\/[^/]+$/.test(pathname)) {
      return env.V2.fetch(withoutInternalHeaders(request));
    }
    if (isApiHost(hostname) && pathname === "/mcp" && !request.headers.has("upgrade")) {
      return env.V2.fetch(withoutInternalHeaders(request));
    }
    if (isApiHost(hostname) && pathname === "/.well-known/openai-apps-challenge" && (request.method === "GET" || request.method === "HEAD")) {
      const challenge = env.AGENT_OPENAI_APPS_CHALLENGE?.trim();
      if (!challenge) return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
      return new Response(request.method === "HEAD" ? null : challenge, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (isApiHost(hostname) && isOAuthDiscoveryPath(pathname)) {
      return env.V2.fetch(withoutInternalHeaders(request));
    }
    if (isApiHost(hostname) && isOAuthPath(pathname)) {
      return forwardOAuthToV2(request, env, pathname);
    }

    if (isApiHost(hostname)) {
      if ((request.method === "GET" || request.method === "HEAD") && pathname === "/" && env.INGRESS_ROOT_REDIRECT_URL?.trim()) {
        return Response.redirect(resolveRedirectTarget(env.INGRESS_ROOT_REDIRECT_URL, request.url, DEFAULT_ROOT_REDIRECT), 302);
      }
      const opsRes = await handleOpsRequest(request, env);
      if (opsRes) return opsRes;
      const consoleRes = await handleConsoleRequest(request, env);
      if (consoleRes) return consoleRes;

      if (isRetiredApiPath(pathname)) return legacyRetired();
      const docsUrl = resolveRedirectTarget(env.INGRESS_DOCS_REDIRECT_URL, request.url, DEFAULT_DOCS_REDIRECT);
      if (request.method === "GET" || request.method === "HEAD") {
        if (pathname === "/") return Response.redirect(DEFAULT_ROOT_REDIRECT, 302);
        if (pathname === "/docs" || pathname.startsWith("/docs/")) return Response.redirect(docsUrl, 302);
        if (pathname === "/SKILL.md" || pathname === "/llms.txt" || pathname === "/llms-full.txt") return onboardingDocument(request, env, pathname);
        if (pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
        if (pathname === "/health" || pathname === "/healthz") {
          return env.V2.fetch(withoutInternalHeaders(new Request(new URL("/v2/health", request.url), request)));
        }
      }
      return Response.json(
        { error: "Not found", api: "/v2", docs: docsUrl },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }

    // A `*.workers.dev` host has no origin behind a Workers Route; refuse unlisted ones explicitly.
    if (isWorkersDevHostname(hostname)) {
      return Response.json(
        { error: { code: "host_not_allowed", message: "Host is not in PUBLIC_HOSTNAMES" } },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      );
    }

    // On a Workers Route this sends the original request to the hostname's
    // configured origin. Preserve redirects, streams, and WebSocket upgrades.
    return fetch(request, { redirect: "manual" });
  },
};
