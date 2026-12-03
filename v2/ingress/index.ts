import { clearSessionCookies, handleConsoleRequest, readConsoleSessionFromRequest, type ConsoleEnv } from "./console.ts";
import { authorizeOperatorIdentity, handleOpsRequest, type OpsEnv } from "./ops.ts";
import { handleScanLoginMcpRequest, SCAN_LOGIN_MCP_PATH, type ScanLoginMcpEnv } from "./scan-login-mcp.ts";
import { SCAN_LOGIN_PATH, scanLoginNotFound } from "../shared/scan-login.ts";
import { publicHostnames, type PublicHostsEnv } from "../shared/public-hosts.ts";
import { SecretSourceError, withSecretSources, type StoreSecretsEnv } from "../shared/secret-sources.ts";

export interface Env extends ConsoleEnv, OpsEnv, ScanLoginMcpEnv, PublicHostsEnv, StoreSecretsEnv {
  V2: { fetch(request: Request): Promise<Response> };
  AGENT_OPENAI_APPS_CHALLENGE?: string;
}

const migrationGuide = "https://camelai.com/docs/camelrun/v1-to-v2";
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

// V2-L8: Wrangler packages the repository documents as Worker text modules.
async function onboardingDocument(pathname: string, method: string): Promise<Response> {
  const skill = pathname === "/SKILL.md";
  let body = null;
  if (method === "GET") {
    const document = skill ? await import("../../docs/SKILL.md") : await import("../../docs/llms-full.txt");
    body = document.default;
  }
  return new Response(body, {
    headers: {
      "Content-Type": skill ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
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

function secretSourceError(error: SecretSourceError): Response {
  return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      // A secret SECRET_SOURCES reads from Secrets Store that can't be read: named, on the request that needed it.
      if (error instanceof SecretSourceError) return secretSourceError(error);
      throw error;
    }
  },
};

async function route(request: Request, env: Env): Promise<Response> {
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
    return handleScanLoginMcpRequest(request, await withSecretSources(env));
  }
  // The v2 API and its compatibility APIs (Claude Managed Agents, OpenAI Agents, AWS Bedrock AgentCore) on every
  // public hostname. Forward unchanged, including the host and path of SigV4-signed AgentCore requests.
  if (isApiHost(hostname) && isV2Path(pathname)) {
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
    return forwardOAuthToV2(request, await withSecretSources(env), pathname);
  }

  if (isApiHost(hostname)) {
    // The console and /ops read ADMIN_SECRET, CONSOLE_SESSION_SECRET and the Turnstile keys. The forwarding paths
    // above need none, so they never wait for a Secrets Store read.
    env = await withSecretSources(env);
    const opsRes = await handleOpsRequest(request, env);
    if (opsRes) return opsRes;
    const consoleRes = await handleConsoleRequest(request, env);
    if (consoleRes) return consoleRes;

    if (isRetiredApiPath(pathname)) return legacyRetired();
    if (request.method === "GET" || request.method === "HEAD") {
      if (pathname === "/") return Response.redirect("https://camelai.com/run", 302);
      if (pathname === "/docs" || pathname.startsWith("/docs/")) return Response.redirect("https://camelai.com/docs/camelrun/overview", 302);
      if (pathname === "/llms.txt") return Response.redirect("https://camelai.com/docs/llms.txt", 302);
      if (pathname === "/SKILL.md" || pathname === "/llms-full.txt") return onboardingDocument(pathname, request.method);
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
}
