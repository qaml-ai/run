import * as Layer from "effect/Layer";
import { createAnthropicCompatHandler, type InternalFetch } from "../../compat/anthropic/routes.ts";
import { createOpenAICompatHandler } from "../../compat/openai/routes.ts";
import { mcpProtectedResourceMetadata, serveHostedTenantMcp, servePerAgentMcp } from "../../hosted-mcp.ts";
import type { Env } from "../../types.ts";
import { upsertKeyedAgent } from "../agent-upsert.ts";
import { route } from "../routes.ts";

const tenantMcp = ({ request, env, executionCtx }: { request: Request; env: Env; executionCtx: ExecutionContext }) =>
  serveHostedTenantMcp(request, env, executionCtx);
const agentMcpPath = (idOrKey: string) => `/v2/agents/${encodeURIComponent(idOrKey)}/mcp`;
const resourceMetadata = "/.well-known/oauth-protected-resource";
const staticMetadata = [
  [`${resourceMetadata}/ops/mcp`, "/ops/mcp"],
  [`${resourceMetadata}/v2/mcp`, "/v2/mcp"],
  [`/v2${resourceMetadata}/mcp`, "/v2/mcp"],
] as const;
const agentMetadata = [`${resourceMetadata}/v2/agents/:idOrKey/mcp`, `/v2${resourceMetadata}/agents/:idOrKey/mcp`] as const;

// The root metadata routes live with the authorization server.
const hostedMcp = Layer.mergeAll(
  route("*", "/v2/mcp", tenantMcp),
  route("*", "/mcp", tenantMcp),
  route("*", "/v2/agents/:idOrKey/mcp", ({ request, env, executionCtx, params }) =>
    servePerAgentMcp(request, env, executionCtx, params.idOrKey)),
  ...(["GET", "OPTIONS"] as const).flatMap((method) => [
    ...staticMetadata.map(([path, resource]) => route(method, path, ({ request, env }) =>
      mcpProtectedResourceMetadata(request, env, resource))),
    ...agentMetadata.map((path) => route(method, path, ({ request, env, params }) =>
      mcpProtectedResourceMetadata(request, env, agentMcpPath(params.idOrKey)))),
  ]),
);

export function compatibilityRoutes(internal: InternalFetch) {
  const direct = { upsertKeyedAgent };
  // Each facade's router is built on its first request (memoised), not with the Worker's router.
  let anthropicHandler: ReturnType<typeof createAnthropicCompatHandler> | undefined;
  let openaiHandler: ReturnType<typeof createOpenAICompatHandler> | undefined;
  const anthropic: ReturnType<typeof createAnthropicCompatHandler> = (...args) =>
    (anthropicHandler ??= createAnthropicCompatHandler(internal, direct))(...args);
  const openai: ReturnType<typeof createOpenAICompatHandler> = (...args) =>
    (openaiHandler ??= createOpenAICompatHandler(internal, direct))(...args);

  return Layer.mergeAll(
    // Claude Managed Agents compatibility API: `new Anthropic({ baseURL: "<origin>/anthropic" })`.
    route("*", "/anthropic/*", ({ request, env, executionCtx }) => anthropic(request, env, executionCtx)),
    // OpenAI Agents API compatibility: `new OpenAI({ baseURL: "<origin>/openai/v1", apiKey: "<camelRun key>" })`.
    route("*", "/openai/v1/*", ({ request, env, executionCtx }) => openai(request, env, executionCtx)),
    hostedMcp,
  );
}
