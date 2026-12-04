/**
 * OpenRouter's own record of what one generation cost: `GET /api/v1/generation?id=<generation id>`
 * (https://openrouter.ai/docs/api-reference/get-a-generation). Used when a response for a 0-priced or variable-priced
 * model (`cost_reported`, see modelPriceStatus) carried no `usage.cost`: the exact charge is read afterwards and
 * settled, never guessed. The record can lag the response by a few seconds, so callers retry.
 */

import { fetchChecked } from "../lib/reliable.ts";

const GENERATION_URL = "https://openrouter.ai/api/v1/generation";
const TIMEOUT_MS = 8_000;
/** A generation record is a few KB; anything far larger is not one. */
const MAX_BYTES = 256 * 1024;

/**
 * The generation's `total_cost` in USD, or null when OpenRouter has no (complete) record yet or cannot be reached.
 * The status is checked before the body is read, an error body is read only briefly and small, and the whole call
 * (body included) has one deadline.
 */
export async function fetchOpenRouterGenerationCost(
  apiKey: string,
  generationId: string,
  fetchImpl?: typeof fetch,
): Promise<number | null> {
  try {
    const res = await fetchChecked(`${GENERATION_URL}?id=${encodeURIComponent(generationId)}`, {
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      label: "openrouter generation",
      init: { headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" } },
      fetch: fetchImpl,
    });
    const body = res.json<{ data?: { total_cost?: unknown } }>();
    const cost = body?.data?.total_cost;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
  } catch {
    return null;
  }
}
