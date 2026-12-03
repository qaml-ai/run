/**
 * Every use of the `AI` binding's Cloudflare Web Search is here (the binding's other use is `run`, for
 * Cloudflare-hosted decision models, in `runWorkersAi` in `decision-classifiers.ts`):
 * `env.AI.websearch({ gatewayId, query, provider, limit })`, answering a `Response` whose JSON body is
 * `{ items: [{ title, url, description?, lastModifiedDate? }], metadata: { query, requestId, latencyMs } }`.
 *
 * camelRun always passes `provider` (`ceramic`, `exa` or `linkup`) and never `byokAlias` (no tenant key is stored in
 * camelRun's Cloudflare account). The API requires a gateway: `CF_AI_GATEWAY_ID` names one, and when it is unset the
 * search runs through `default`, the gateway every Cloudflare account has (a documented default, not a fallback: a
 * failing gateway is an error, never another gateway).
 *
 * That is the search contract a stand-in has to meet: the self-host shim (`v2/self-host/shims.ts`, `AiShim`) implements
 * it with a direct provider the operator configured. A stand-in may add `metadata.answeredBy` to say what answered.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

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

/** The AI Gateway a search runs through when `CF_AI_GATEWAY_ID` is unset: the one every Cloudflare account has. */
export const DEFAULT_AI_GATEWAY_ID = "default";

/** Thrown when this deployment cannot run Cloudflare Web Search at all (no AI binding). */
export class AiSearchNotConfigured extends Error {
  readonly code = "search_not_configured";
}

class AiSearchBindingError extends Schema.TaggedError<AiSearchBindingError>()("AiSearchBindingError", {
  cause: Schema.Defect(),
}) {}

export const cloudflareWebSearchEffect = Effect.fn("AiSearch.websearch")(
  (binding: AiSearchBinding, request: AiWebSearchRequestSubset) => Effect.tryPromise({
    try: () => binding.websearch(request),
    catch: (cause) => new AiSearchBindingError({ cause }),
  }),
);

export function cloudflareWebSearch(
  env: { AI?: unknown; CF_AI_GATEWAY_ID?: string },
  provider: CloudflareSearchProviderId,
  query: string,
  limit: number,
): Promise<Response> {
  const ai = env.AI as AiSearchBinding | undefined;
  if (!ai || typeof ai.websearch !== "function") {
    // A guard, not a branch: the Worker is configured with AI bound (Workers AI, or the self-host AiShim).
    throw new AiSearchNotConfigured(
      `search_not_configured: ${provider} needs the AI binding (Workers AI, or the self-host AiShim); this deployment has none. Set WEB_SEARCH_DEFAULT_PROVIDER to exa, brave or parallel with its key instead`,
    );
  }
  const gatewayId = env.CF_AI_GATEWAY_ID?.trim() || DEFAULT_AI_GATEWAY_ID;
  return Effect.runPromise(cloudflareWebSearchEffect(ai, {
    gatewayId, query, provider: CLOUDFLARE_SEARCH_PROVIDER[provider], limit,
  }).pipe(Effect.mapError((error) => error.cause)));
}
