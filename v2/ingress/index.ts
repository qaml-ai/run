import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { FindMyWay, HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SCAN_LOGIN_PATH, scanLoginNotFound } from "../shared/scan-login.ts";
import { publicHostnames, type PublicHostsEnv } from "../shared/public-hosts.ts";
import { clearSessionCookies, consoleRoute, readConsoleSessionFromRequest, secret, type ConsoleEnv } from "./console.ts";
import { appendCookies, isReadRequest, noStore, pathUnder } from "./http.ts";
import { authorizeOperatorIdentity, opsRoute, type OpsEnv } from "./ops.ts";
import { handleScanLoginMcpRequest, SCAN_LOGIN_MCP_PATH, type ScanLoginMcpEnv } from "./scan-login-mcp.ts";

export interface Env extends ConsoleEnv, OpsEnv, ScanLoginMcpEnv, PublicHostsEnv {
  V2: { fetch(request: Request): Promise<Response> };
  AGENT_OPENAI_APPS_CHALLENGE?: string;
}

class IngressRequest extends Context.Service<IngressRequest, { env: Env; forwarded?: Response }>()("camelrun/IngressRequest") {}

const config = Config.all({
  hosts: Config.String("PUBLIC_HOSTNAMES").pipe(Config.withDefault(""),
    Config.map((PUBLIC_HOSTNAMES) => publicHostnames({ PUBLIC_HOSTNAMES }))),
  challenge: Config.String("AGENT_OPENAI_APPS_CHALLENGE").pipe(Config.withDefault(""), Config.map((value) => value.trim())),
});
const adminSecret = secret("ADMIN_SECRET");
const json = "application/json";

const migrationGuide = "https://camelai.com/docs/camelrun/v1-to-v2";
const v2PathPrefixes = ["/v2", "/anthropic/v1", "/openai/v1", "/agentcore"];

function isV2Path(pathname: string): boolean {
  return v2PathPrefixes.some((prefix) => pathUnder(pathname, prefix));
}

function parseTenantIdFromApiKey(apiKey: string | undefined): string | undefined {
  if (!apiKey || !apiKey.startsWith("cr_live_")) return undefined;
  const rest = apiKey.slice("cr_live_".length);
  const dot = rest.indexOf(".");
  return dot > 0 ? rest.slice(0, dot) : undefined;
}

function isOAuthDiscoveryPath(pathname: string): boolean {
  return pathname === "/.well-known/oauth-authorization-server" || pathUnder(pathname, "/.well-known/oauth-protected-resource");
}

function isRetiredApiPath(path: string): boolean {
  try {
    path = decodeURIComponent(path);
  } catch {
    // Match the original path if percent-encoding is invalid.
  }
  return /^\/(?:v1|clients)(?:\/|$)/i.test(path);
}

function legacyRetired(): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.jsonUnsafe(
    {
      error: `The legacy API is retired. Migrate to camelRun v2 using ${migrationGuide}.`,
      code: "V1_OPERATION_RETIRED",
      migration_guide: migrationGuide,
      docs: "https://camelai.com/docs/camelrun/overview",
      api: "https://run.camelai.com/v2",
      skill: "https://run.camelai.com/SKILL.md",
    },
    { status: 410, headers: noStore, contentType: json },
  );
}

// V2-L8: Wrangler packages the repository documents as Worker text modules.
const onboardingDocument = Effect.fn("Ingress.onboardingDocument")(function*(pathname: string, method: string) {
  const skill = pathname === "/SKILL.md";
  const contentType = skill ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8";
  const headers = { "Content-Type": contentType, "Cache-Control": "public, max-age=300" };
  if (method === "HEAD") return HttpServerResponse.empty({ status: 200, headers });
  const document = yield* Effect.promise(() => skill ? import("../../docs/SKILL.md") : import("../../docs/llms-full.txt"));
  return HttpServerResponse.text(document.default, { headers, contentType });
});

async function forwardOAuthToV2(request: Request, env: Env, pathname: string, secret: Redacted.Redacted<string> | undefined): Promise<Response> {
  const forwarded = new Request(request.url, request);
  // Never trust client-supplied internal auth/session headers
  forwarded.headers.delete("x-admin-key");
  forwarded.headers.delete("x-oauth-session");

  if (pathname === "/oauth/authorize" && secret && Redacted.value(secret)) {
    const session = await readConsoleSessionFromRequest(request, env);
    const tenantId = session?.tenantId || parseTenantIdFromApiKey(session?.apiKey);
    if (session && tenantId) {
      const operator = session.identityVerified === true ? authorizeOperatorIdentity(session, env, "console_session") : null;
      forwarded.headers.set("X-Admin-Key", Redacted.value(secret));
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
    const headers = appendCookies(new Headers(response.headers), clearSessionCookies(new URL(request.url)));
    return new Response(response.body, { status: response.status, headers });
  }
  return response;
}

const dispatch = Effect.fn("Ingress.dispatch")(function*(httpRequest: HttpServerRequest.HttpServerRequest) {
  const context = yield* IngressRequest;
  const { env } = context;
  const request = httpRequest.source as Request;
  const { hostname, pathname } = new URL(request.url);
  const isRead = isReadRequest(request);
  // PUBLIC_HOSTNAMES: the hostnames this deployment answers on, the first one primary. No default.
  const { hosts, challenge } = yield* config;
  if (hosts.length === 0) {
    return HttpServerResponse.jsonUnsafe(
      { error: { code: "public_hostnames_not_configured", message: "PUBLIC_HOSTNAMES is not set on the ingress Worker" } },
      { status: 503, headers: noStore, contentType: json },
    );
  }

  // The Fetch handler must hand through binding responses and Workers-only WebSocket upgrades unchanged.
  const passthrough = (response: Response) => {
    context.forwarded = response;
    return HttpServerResponse.empty();
  };
  const forward = (send: () => Promise<Response>) => Effect.map(Effect.promise(send), passthrough);
  if (!hosts.includes(hostname)) {
    // On a Workers Route this sends the original request to the hostname's
    // configured origin. Preserve redirects, streams, and WebSocket upgrades.
    return yield* forward(() => fetch(request, { redirect: "manual" }));
  }

  // Scan redemption is available only through the dedicated edge Worker.
  if (pathname.startsWith(SCAN_LOGIN_PATH)) return HttpServerResponse.fromWeb(scanLoginNotFound());
  if (hostname === hosts[0] && pathname === SCAN_LOGIN_MCP_PATH) {
    return HttpServerResponse.fromWeb(yield* Effect.promise(() => handleScanLoginMcpRequest(request, env)));
  }

  // The v2 API and its compatibility APIs (Claude Managed Agents, OpenAI Agents, AWS Bedrock AgentCore) on every
  // public hostname. Forward unchanged, including the host and path of SigV4-signed AgentCore requests.
  // V2-L1: keep existing external webhook URLs usable after migration.
  const isWebhook = request.method === "POST" && /^\/channels\/webhook\/[^/]+$/.test(pathname);
  const isMcp = pathname === "/mcp" && !request.headers.has("upgrade");
  if (isV2Path(pathname) || isWebhook || isMcp || isOAuthDiscoveryPath(pathname)) {
    return yield* forward(() => env.V2.fetch(request));
  }
  if (pathname === "/.well-known/openai-apps-challenge" && isRead) {
    if (!challenge) return HttpServerResponse.empty({ status: 404, headers: noStore });
    const headers = { ...noStore, "Content-Type": "text/plain; charset=utf-8" };
    return request.method === "HEAD"
      ? HttpServerResponse.empty({ status: 200, headers })
      : HttpServerResponse.text(challenge, { headers });
  }
  if (pathUnder(pathname, "/oauth")) {
    const secret = yield* adminSecret;
    return yield* forward(() => forwardOAuthToV2(request, env, pathname, secret));
  }

  const routed = (yield* opsRoute(httpRequest, env)) ?? (yield* consoleRoute(httpRequest, env));
  if (routed) return routed instanceof Response ? passthrough(routed) : routed;

  if (isRetiredApiPath(pathname)) return legacyRetired();
  if (isRead) {
    if (pathname === "/") return HttpServerResponse.redirect("https://camelai.com/run");
    if (pathname === "/docs" || pathname.startsWith("/docs/")) return HttpServerResponse.redirect("https://camelai.com/docs/camelrun/overview");
    if (pathname === "/llms.txt") return HttpServerResponse.redirect("https://camelai.com/docs/llms.txt");
    if (pathname === "/SKILL.md" || pathname === "/llms-full.txt") return yield* onboardingDocument(pathname, request.method);
    if (pathname === "/robots.txt") return HttpServerResponse.text("User-agent: *\nAllow: /\n", { headers: { "Cache-Control": "public, max-age=3600" } });
    if (pathname === "/health" || pathname === "/healthz") {
      return yield* forward(() => env.V2.fetch(new Request(new URL("/v2/health", request.url), request)));
    }
  }
  return HttpServerResponse.jsonUnsafe(
    { error: "Not found", api: "/v2", docs: "https://camelai.com/docs/camelrun/overview" },
    { status: 404, headers: noStore, contentType: json },
  );
});

const requestConfig = HttpRouter.middleware((next) => Effect.flatMap(IngressRequest, ({ env }) => next.pipe(
  // A wildcard parameter with an invalid escape cannot match. The ingress path checks still need the original URL.
  Effect.catchIf(
    (error) => HttpServerError.isHttpServerError(error) && error.reason._tag === "RouteNotFound",
    () => Effect.flatMap(HttpServerRequest.HttpServerRequest, dispatch),
  ),
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env, { preserveEmptyStrings: true })),
)), { global: true });

const routes = Layer.merge(HttpRouter.add("*", "/*", dispatch), requestConfig);
const { handler } = HttpRouter.toWebHandler<
  Layer.Success<typeof routes>, Layer.Error<typeof routes>, Layer.Services<typeof routes>, never, IngressRequest, IngressRequest
>(routes, {
  disableLogger: true,
  routerConfig: { ...FindMyWay.strictConfig, maxParamLength: Infinity },
});

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const context: IngressRequest["Service"] = { env };
    const response = await handler(request, Context.make(IngressRequest, context));
    return context.forwarded ?? response;
  },
};
