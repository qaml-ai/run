/**
 * OpenRouter's own record of what one generation cost: `GET /api/v1/generation?id=<generation id>`
 * (https://openrouter.ai/docs/api-reference/get-a-generation). Used when a response for a 0-priced or variable-priced
 * model (`cost_reported`, see modelPriceStatus) carried no `usage.cost`: the exact charge is read afterwards and
 * settled, never guessed. The record can lag the response by a few seconds, so callers retry.
 */

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";
import { BadRequestError } from "../effect/errors.ts";

const GENERATION_URL = "https://openrouter.ai/api/v1/generation";
const TIMEOUT_MS = 8_000;

const GenerationBody = Schema.fromJsonString(Schema.Struct({
  data: Schema.Struct({ total_cost: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)) }),
}));

export const fetchOpenRouterGenerationCostEffect = Effect.fn("OpenRouter.fetchGenerationCost")(function*(
  apiKey: string,
  generationId: string,
) {
  const encodedId = yield* Effect.try({
    try: () => encodeURIComponent(generationId),
    catch: () => new BadRequestError({ code: "invalid_generation_id", message: "Invalid OpenRouter generation id" }),
  });
  const client = yield* EgressHttpClient;
  const request = HttpClientRequest.get(`${GENERATION_URL}?id=${encodedId}`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
  });
  const { response, bytes } = yield* client.fetchWithPolicy(request, {
    attemptTimeoutMs: TIMEOUT_MS,
    totalTimeoutMs: TIMEOUT_MS,
    maxResponseBytes: Infinity,
  }).pipe(Effect.withTracerEnabled(false));
  if (response.status < 200 || response.status >= 300) return null;
  return yield* Schema.decodeUnknownEffect(GenerationBody)(new TextDecoder().decode(bytes)).pipe(
    Effect.map((body) => body.data.total_cost),
    Effect.orElseSucceed(() => null),
  );
});

/** The generation's `total_cost` in USD, or null when OpenRouter has no (complete) record yet or cannot be reached. */
export function fetchOpenRouterGenerationCost(
  apiKey: string,
  generationId: string,
  fetchImpl?: typeof fetch,
): Promise<number | null> {
  const layer = fetchImpl
    ? EgressHttpClient.testLayer((input, init) => fetchImpl(input instanceof URL ? input.toString() : input, init))
    : EgressHttpClient.layer;
  return Effect.runPromise(fetchOpenRouterGenerationCostEffect(apiKey, generationId).pipe(
    Effect.provide(layer),
    Effect.orElseSucceed(() => null),
  ));
}
