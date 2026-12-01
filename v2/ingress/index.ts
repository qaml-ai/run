import { clearSessionCookies, handleConsoleRequest, readConsoleSessionFromRequest, type ConsoleEnv } from "./console.ts";
import { authorizeOperatorIdentity, handleOpsRequest, type OpsEnv } from "./ops.ts";
import { handleScanLoginMcpRequest, SCAN_LOGIN_MCP_PATH, type ScanLoginMcpEnv } from "./scan-login-mcp.ts";
import { SCAN_LOGIN_HOST, SCAN_LOGIN_PATH, scanLoginNotFound } from "../shared/scan-login.ts";

export interface Env extends ConsoleEnv, OpsEnv, ScanLoginMcpEnv {
  V2: { fetch(request: Request): Promise<Response> };
  AGENT_OPENAI_APPS_CHALLENGE?: string;
}

const isApiHost = (hostname: string) => hostname === "run.camelai.com" || hostname === "agents.camelai.dev";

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
    pathname.startsWith("/.well-known/oauth-protected-resource/")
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
    { error: "This operation is unavailable on the legacy API. Use CamelRun v2.", code: "V1_OPERATION_RETIRED" },
    { status: 410, headers: { "Cache-Control": "no-store" } },
  );
}

async function forwardOAuthToV2(request: Request, env: Env, pathname: string): Promise<Response> {
  const forwarded = new Request(request.url, request);
  // Never trust client-supplied internal auth/session headers
  forwarded.headers.delete("x-admin-key");
  forwarded.headers.delete("x-oauth-session");

  if (pathname === "/oauth/authorize" && env.ADMIN_SECRET) {
    const session = await readConsoleSessionFromRequest(request, env);
    const tenantId = session?.tenantId || parseTenantIdFromApiKey(session?.apiKey);
    if (session && tenantId) {
      const operator = session.identityVerified === true ? authorizeOperatorIdentity(session, env, "console_session") : null;
      forwarded.headers.set("X-Admin-Key", env.ADMIN_SECRET);
      forwarded.headers.set(
        "X-OAuth-Session",
        JSON.stringify({
          tenantId,
          email: operator?.ok ? operator.viewer : session.email ?? null,
          login: session.login ?? null,
          name: session.name ?? null,
          // Older cookies may contain stored account emails, not the identity
          // verified by the sign-in provider. Ops consent must reauthenticate.
          provider: session.identityVerified || session.provider === "password" ? session.provider ?? null : null,
          opsAuthorized: operator?.ok === true,
        }),
      );
    }
  }

  const response = await env.V2.fetch(forwarded);
  if (pathname === "/oauth/authorize" && response.status === 302 && response.headers.get("location")?.startsWith("/console/sign-in?")) {
    // V2-L4: every reauthentication must clear both current and legacy cookie
    // paths, including verified cookies whose provider was never stored.
    const headers = new Headers(response.headers);
    for (const cookie of clearSessionCookies(new URL(request.url))) headers.append("Set-Cookie", cookie);
    return new Response(response.body, { status: response.status, headers });
  }
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    // Scan redemption is available only through the dedicated edge Worker.
    if (isApiHost(hostname) && pathname.startsWith(SCAN_LOGIN_PATH)) return scanLoginNotFound();
    if (hostname === SCAN_LOGIN_HOST && pathname === SCAN_LOGIN_MCP_PATH) {
      return handleScanLoginMcpRequest(request, env);
    }
    if (hostname === "run.camelai.com" && (pathname === "/v2" || pathname.startsWith("/v2/"))) {
      return env.V2.fetch(request);
    }
    // Claude Managed Agents compatibility API (the Anthropic SDK with baseURL "https://run.camelai.com/anthropic").
    if (hostname === "run.camelai.com" && pathname.startsWith("/anthropic/v1/")) {
      return env.V2.fetch(request);
    }
    // OpenAI Agents API compatibility (the `openai` SDK with baseURL "https://run.camelai.com/openai/v1").
    if (hostname === "run.camelai.com" && pathname.startsWith("/openai/v1/")) {
      return env.V2.fetch(request);
    }
    // AWS Bedrock AgentCore compatibility (SigV4-signed: forward the request unchanged, host and path included).
    if (hostname === "run.camelai.com" && (pathname === "/agentcore" || pathname.startsWith("/agentcore/"))) {
      return env.V2.fetch(request);
    }
    // V2-L1: keep existing external webhook URLs usable after migration.
    if (isApiHost(hostname) && request.method === "POST" && /^\/channels\/webhook\/[^/]+$/.test(pathname)) {
      return env.V2.fetch(request);
    }
    if (isApiHost(hostname) && pathname === "/mcp" && !request.headers.has("upgrade")) {
      return env.V2.fetch(request);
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
      return env.V2.fetch(request);
    }
    if (isApiHost(hostname) && isOAuthPath(pathname)) {
      return forwardOAuthToV2(request, env, pathname);
    }

    if (isApiHost(hostname)) {
      const opsRes = await handleOpsRequest(request, env);
      if (opsRes) return opsRes;
      const consoleRes = await handleConsoleRequest(request, env);
      if (consoleRes) return consoleRes;

      if (isRetiredApiPath(pathname)) return legacyRetired();
      if (request.method === "GET" || request.method === "HEAD") {
        if (pathname === "/") return Response.redirect("https://camelai.com/run", 302);
        if (pathname === "/docs" || pathname.startsWith("/docs/")) return Response.redirect("https://camelai.com/docs/camelrun/overview", 302);
        if (pathname === "/llms.txt") return Response.redirect("https://camelai.com/docs/llms.txt", 302);
        if (pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
        if (pathname === "/health" || pathname === "/healthz") {
          return env.V2.fetch(new Request(new URL("/v2/health", request.url), request));
        }
      }
      return Response.json(
        { error: "Not found", api: "/v2", docs: "https://camelai.com/docs/camelrun/overview" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }

    // On a Workers Route this sends the original request to the hostname's
    // configured origin. Preserve redirects, streams, and WebSocket upgrades.
    return fetch(request, { redirect: "manual" });
  },
};
