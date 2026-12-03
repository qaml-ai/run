import * as Layer from "effect/Layer";
import { mcpProtectedResourceMetadata, serveHostedTenantMcp, servePerAgentMcp } from "../../hosted-mcp.ts";
import { route } from "../routes.ts";

// The root OAuth metadata routes live with the authorization server.
export const hostedMcpRoutes = Layer.mergeAll(
  route("*", "/v2/mcp", ({ request, env, executionCtx }) => serveHostedTenantMcp(request, env, executionCtx)),
  route("*", "/mcp", ({ request, env, executionCtx }) => serveHostedTenantMcp(request, env, executionCtx)),
  route("*", "/v2/agents/:idOrKey/mcp", ({ request, env, executionCtx, params }) =>
    servePerAgentMcp(request, env, executionCtx, params.idOrKey)),
  ...(["GET", "OPTIONS"] as const).flatMap((method) => [
    route(method, "/.well-known/oauth-protected-resource/ops/mcp", ({ request, env }) =>
      mcpProtectedResourceMetadata(request, env, "/ops/mcp")),
    route(method, "/.well-known/oauth-protected-resource/v2/mcp", ({ request, env }) =>
      mcpProtectedResourceMetadata(request, env, "/v2/mcp")),
    route(method, "/.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp", ({ request, env, params }) =>
      mcpProtectedResourceMetadata(request, env, `/v2/agents/${encodeURIComponent(params.idOrKey)}/mcp`)),
    route(method, "/v2/.well-known/oauth-protected-resource/mcp", ({ request, env }) =>
      mcpProtectedResourceMetadata(request, env, "/v2/mcp")),
    route(method, "/v2/.well-known/oauth-protected-resource/agents/:idOrKey/mcp", ({ request, env, params }) =>
      mcpProtectedResourceMetadata(request, env, `/v2/agents/${encodeURIComponent(params.idOrKey)}/mcp`)),
  ]),
);
