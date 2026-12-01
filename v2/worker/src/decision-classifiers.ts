/**
 * TypeSafe's Jev decision models, served by OpenRouter's System One API (`POST /api/v1/systemone`), not chat
 * completions. v1 ran `/v1/decisions` on them; v2 takes them when a decision names one.
 *
 * Price (OpenRouter's list, 2026-12-01, `GET /api/v1/models?output_modalities=all`): $0.042 per million input tokens,
 * $0 output. A decision is billed what OpenRouter reports charging, else its input tokens at that price.
 *
 * Only pinned versions are offered, so answers do not shift under a caller's thresholds. `typesafe/jev-1.14` is
 * shorthand for `openrouter/typesafe/jev-1.14`: the call always goes through OpenRouter, with the tenant's
 * OpenRouter key (or its key scope's), else the platform's.
 */
import type { ClassifierModel, ClassifierQuestion, ClassifierResult, JsonObject } from "@earendil-works/pi-ai";
import * as systemOne from "@earendil-works/pi-ai/api/typesafe-system-one";
import type { ModelCostSpec } from "./model-catalog-data.ts";

const JEV_VERSIONS = ["typesafe/jev-1.14", "typesafe/jev-1.13"] as const;
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export const JEV_COST: ModelCostSpec = { input: 0.042, output: 0 };

/** The canonical `openrouter/typesafe/jev-1.x` id for a Jev model name, or null when `raw` is not one. */
export function canonicalJevModel(raw: string): string | null {
  const id = raw.trim().replace(/^openrouter\//, "");
  return (JEV_VERSIONS as readonly string[]).includes(id) ? `openrouter/${id}` : null;
}

/** Price of a Jev model (canonical or short id), for modelPriceStatus and calculatePiCostUsd. */
export function lookupJevCost(raw: string): ModelCostSpec | undefined {
  return canonicalJevModel(raw) ? JEV_COST : undefined;
}

function classifierModel(canonical: string, baseUrl: string | undefined): ClassifierModel<"typesafe-system-one"> {
  const id = canonical.slice("openrouter/".length);
  return {
    id,
    name: id,
    api: "typesafe-system-one",
    provider: "openrouter",
    baseUrl: (baseUrl || OPENROUTER_BASE_URL).replace(/\/+$/, ""),
    compat: { imageInput: "state-image-urls", sendImageOptInHeader: false },
    input: ["text", "image"],
    cost: { input: JEV_COST.input, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 262_144,
    maxTokens: 0,
  } as unknown as ClassifierModel<"typesafe-system-one">;
}

export type JevQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

export type JevAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  | { type: "score"; score: number; confidence: number };

export interface JevResult {
  answers: Record<string, JevAnswer>;
  inputTokens: number;
  outputTokens: number;
  /** OpenRouter's reported charge when present, else input tokens x JEV_COST. */
  costUsd: number;
}

/** One Jev classification. Throws the provider's error (the caller maps it to `model_error`). */
export async function classifyWithJev(params: {
  canonicalModel: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  state: unknown;
  questions: Record<string, JevQuestion>;
  signal?: AbortSignal;
}): Promise<JevResult> {
  const model = classifierModel(params.canonicalModel, params.baseUrl);
  const questions: Record<string, ClassifierQuestion> = {};
  for (const [id, q] of Object.entries(params.questions)) {
    // The public `bool` type is System One's `noul` on the wire; pi-ai maps it back.
    questions[id] = (q.type === "noul" ? { ...q, type: "bool" } : q) as ClassifierQuestion;
  }
  const result: ClassifierResult = await systemOne.classify(
    model,
    { state: params.state as JsonObject, questions },
    {
      apiKey: params.apiKey,
      ...(params.headers ? { headers: params.headers } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    },
  );
  if (result.stopReason !== "stop") {
    if (params.signal?.aborted) {
      throw params.signal.reason instanceof Error ? params.signal.reason : new DOMException("Aborted", "AbortError");
    }
    throw new Error(result.errorMessage || "System One API returned an error");
  }
  const answers: Record<string, JevAnswer> = {};
  for (const [id, a] of Object.entries(result.answers)) {
    answers[id] =
      a.type === "bool"
        ? { type: "noul", noul: a.probability }
        : a.type === "choice"
          ? { type: "choice", choice: a.choice, confidence: a.confidence, probabilities: a.probabilities }
          : { type: "score", score: a.score, confidence: a.confidence };
  }
  const inputTokens = (result.usage?.input ?? 0) + (result.usage?.cacheRead ?? 0);
  const outputTokens = result.usage?.output ?? 0;
  const costUsd = result.usage?.cost?.totalFromProvider
    ? result.usage.cost.total
    : Number(((inputTokens * JEV_COST.input + outputTokens * JEV_COST.output) / 1_000_000).toFixed(8));
  return { answers, inputTokens, outputTokens, costUsd };
}
