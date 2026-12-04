import * as Effect from "effect/Effect";
import { HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";

const TIMEOUT_MS = 8_000;

/** OpenRouter metadata queries share one transport policy. */
export function fetchOpenRouterMetadata(path: "/models" | `/generation?id=${string}`, apiKey?: string) {
  return Effect.flatMap(EgressHttpClient, client => client.fetchWithPolicy(
    HttpClientRequest.get(`https://openrouter.ai/api/v1${path}`, {
      headers: { accept: "application/json", ...(apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {}) },
    }),
    { attemptTimeoutMs: TIMEOUT_MS, totalTimeoutMs: TIMEOUT_MS, maxResponseBytes: Infinity },
  )).pipe(Effect.withTracerEnabled(false));
}
