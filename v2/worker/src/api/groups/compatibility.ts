import * as Layer from "effect/Layer";
import { createAnthropicCompatHandler, type InternalFetch } from "../../compat/anthropic/routes.ts";
import { createOpenAICompatHandler } from "../../compat/openai/routes.ts";
import { upsertKeyedAgent } from "../agent-upsert.ts";
import { route } from "../routes.ts";

export function compatibilityRoutes(internal: InternalFetch) {
  const direct = { upsertKeyedAgent };
  const anthropic = createAnthropicCompatHandler(internal, direct);
  const openai = createOpenAICompatHandler(internal, direct);

  return Layer.mergeAll(
    // Claude Managed Agents compatibility API: `new Anthropic({ baseURL: "<origin>/anthropic" })`.
    route("*", "/anthropic/*", ({ request, env, executionCtx }) => anthropic(request, env, executionCtx)),
    // OpenAI Agents API compatibility: `new OpenAI({ baseURL: "<origin>/openai/v1", apiKey: "<camelRun key>" })`.
    route("*", "/openai/v1/*", ({ request, env, executionCtx }) => openai(request, env, executionCtx)),
  );
}
