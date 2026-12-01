/**
 * Every use of the `AI` binding (Workers AI) is here, and it is one method: Cloudflare Web Search,
 * `env.AI.websearch({ gatewayId, query, provider, limit })`, answering a `Response` whose JSON body is
 * `{ items: [{ title, url, description?, lastModifiedDate? }], metadata: { query, requestId, latencyMs } }`.
 *
 * camelRun always passes `provider` (`ceramic`, `exa` or `linkup`) and never `byokAlias` (no tenant key is stored in
 * camelRun's Cloudflare account). The API requires a gateway, so `CF_AI_GATEWAY_ID` must be set.
 *
 * That is the whole contract a stand-in has to meet: the self-host shim (`v2/self-host/shims.ts`, `AiShim`) implements
 * it with a direct provider the operator configured. A stand-in may add `metadata.answeredBy` to say what answered.
 */

/** Cloudflare's provider names, by camelRun's search provider id. */
export const CLOUDFLARE_SEARCH_PROVIDER = {
  "cloudflare-ceramic": "ceramic",
  "cloudflare-exa": "exa",
  "cloudflare-linkup": "linkup",
} as const;
export type CloudflareSearchProviderId = keyof typeof CLOUDFLARE_SEARCH_PROVIDER;

export interface AiWebSearchRequestSubset {
  gatewayId: string;
  query: string;
  provider: string;
  limit?: number;
}

/** The subset of the Workers AI binding camelRun uses. */
export interface AiSearchBinding {
  websearch(request: AiWebSearchRequestSubset): Promise<Response>;
}

/** Thrown when this deployment cannot run Cloudflare Web Search at all (no binding, no gateway id). */
export class AiSearchNotConfigured extends Error {
  readonly code = "search_not_configured";
}

export function cloudflareWebSearch(
  env: { AI?: unknown; CF_AI_GATEWAY_ID?: string },
  provider: CloudflareSearchProviderId,
  query: string,
  limit: number,
): Promise<Response> {
  const ai = env.AI as Partial<AiSearchBinding> | undefined;
  if (!ai || typeof ai.websearch !== "function") {
    // A guard, not a branch: the Worker is configured with AI bound (Workers AI, or the self-host AiShim).
    throw new AiSearchNotConfigured(
      `search_not_configured: ${provider} needs the AI binding (Workers AI, or the self-host AiShim); this deployment has none. Set WEB_SEARCH_DEFAULT_PROVIDER to exa, brave or parallel with its key instead`,
    );
  }
  const gatewayId = env.CF_AI_GATEWAY_ID?.trim();
  if (!gatewayId) {
    throw new AiSearchNotConfigured(
      `search_not_configured: ${provider} runs through an AI Gateway and CF_AI_GATEWAY_ID is not set (every account has a gateway named "default")`,
    );
  }
  return ai.websearch({ gatewayId, query, provider: CLOUDFLARE_SEARCH_PROVIDER[provider], limit });
}
