/**
 * OpenRouter's own record of what one generation cost: `GET /api/v1/generation?id=<generation id>`
 * (https://openrouter.ai/docs/api-reference/get-a-generation). Used when a response for a 0-priced or variable-priced
 * model (`cost_reported`, see modelPriceStatus) carried no `usage.cost`: the exact charge is read afterwards and
 * settled, never guessed. The record can lag the response by a few seconds, so callers retry.
 */

const GENERATION_URL = "https://openrouter.ai/api/v1/generation";
const TIMEOUT_MS = 8_000;

/** The generation's `total_cost` in USD, or null when OpenRouter has no (complete) record yet or cannot be reached. */
export async function fetchOpenRouterGenerationCost(
  apiKey: string,
  generationId: string,
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<number | null> {
  try {
    const res = await fetchImpl(`${GENERATION_URL}?id=${encodeURIComponent(generationId)}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { total_cost?: unknown } };
    const cost = body?.data?.total_cost;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
  } catch {
    return null;
  }
}
