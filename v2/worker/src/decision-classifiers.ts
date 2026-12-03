/**
 * Decision (System One) models and the host each one runs on. The model id names the host, so a decision always runs
 * exactly where it says, at that host's price:
 *
 * - `openrouter/typesafe/jev-1.14` (the default) and `openrouter/typesafe/jev-1.13`: TypeSafe Jev on OpenRouter's
 *   System One API (`POST /api/v1/systemone`), with the tenant's (or key scope's) OpenRouter key, else the platform's.
 *   $0.042 per million input tokens, $0 output (OpenRouter's list, 2026-12-01). `typesafe/jev-1.x` is short for these.
 * - `cloudflare/typesafe/jev-1.14.0`: Jev on Cloudflare Workers AI (zero data retention; same price), and
 *   `cloudflare/clef`, `cloudflare/clef-omni`, `cloudflare/clef-flash`: Cloudflare's own Clef family ($0.24, $0.15 and
 *   $0.038 per million input tokens, pi-ai's catalog). These go through the Worker's `AI` binding (`env.AI.run`); a
 *   deployment without it (plain workerd) answers `decision_model_unavailable`. Workers AI reports no cost, so they bill
 *   their input tokens at the list price. The unpinned `typesafe/jev` is not offered (it moves under thresholds): the
 *   pinned id is checked against the `model` the binding reports and a mismatch fails (`decision_model_mismatch`).
 *
 * No AI Gateway model aliases are used: the binding is called with the exact model id.
 */
import type { ClassifierModel, ClassifierQuestion, ClassifierResult, JsonObject } from "@earendil-works/pi-ai";
import * as workersAiSystemOne from "@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one";
import * as systemOne from "@earendil-works/pi-ai/api/typesafe-system-one";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { domainFailure } from "./api/support.ts";
import type { ModelCostSpec } from "./model-catalog-data.ts";
import { ApiError, type Env } from "./types.ts";

export type DecisionHost = "openrouter" | "cloudflare";

export interface DecisionModelSpec {
  host: DecisionHost;
  api: "typesafe-system-one" | "cloudflare-workers-ai-system-one";
  /** The id sent to the host. */
  wireId: string;
  cost: ModelCostSpec;
  contextWindow: number;
  imageInput: "state-image-urls" | "assets" | "images";
  /** The `model` the host must report for a pinned id (Workers AI reports e.g. `jev-1.13.0`). */
  reportedModel?: string;
}

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
/** Never contacted: Workers AI calls are answered by the binding through the fetch below. */
const WORKERS_AI_BINDING_BASE_URL = "https://workers-ai.binding.invalid/accounts/binding/ai";

const JEV_PRICE: ModelCostSpec = { input: 0.042, output: 0 };

/** Canonical id → host and price. */
export const DECISION_MODELS: Readonly<Record<string, DecisionModelSpec>> = Object.freeze({
  "openrouter/typesafe/jev-1.14": { host: "openrouter", api: "typesafe-system-one", wireId: "typesafe/jev-1.14", cost: JEV_PRICE, contextWindow: 262_144, imageInput: "state-image-urls" },
  "openrouter/typesafe/jev-1.13": { host: "openrouter", api: "typesafe-system-one", wireId: "typesafe/jev-1.13", cost: JEV_PRICE, contextWindow: 262_144, imageInput: "state-image-urls" },
  "cloudflare/typesafe/jev-1.14.0": { host: "cloudflare", api: "cloudflare-workers-ai-system-one", wireId: "typesafe/jev-1.14.0", cost: JEV_PRICE, contextWindow: 32_000, imageInput: "assets", reportedModel: "jev-1.14.0" },
  "cloudflare/clef": { host: "cloudflare", api: "cloudflare-workers-ai-system-one", wireId: "@cf/cloudflare/clef", cost: { input: 0.24, output: 0 }, contextWindow: 65_536, imageInput: "images" },
  "cloudflare/clef-omni": { host: "cloudflare", api: "cloudflare-workers-ai-system-one", wireId: "@cf/cloudflare/clef-omni", cost: { input: 0.15, output: 0 }, contextWindow: 64_000, imageInput: "images" },
  "cloudflare/clef-flash": { host: "cloudflare", api: "cloudflare-workers-ai-system-one", wireId: "@cf/cloudflare/clef-flash", cost: { input: 0.038, output: 0 }, contextWindow: 24_576, imageInput: "images" },
});

/** Explicit short ids: the same model on the same host, nothing else. */
const SHORT_IDS: Readonly<Record<string, string>> = Object.freeze({
  "typesafe/jev-1.14": "openrouter/typesafe/jev-1.14",
  "typesafe/jev-1.13": "openrouter/typesafe/jev-1.13",
});

/** The canonical decision-model id for `raw`, or null when it is not a decision (System One) model. */
export function canonicalDecisionModel(raw: string): string | null {
  const id = raw.trim();
  if (Object.hasOwn(DECISION_MODELS, id)) return id;
  return SHORT_IDS[id] ?? null;
}

/** @deprecated name kept for callers: canonicalDecisionModel. */
export const canonicalJevModel = canonicalDecisionModel;

/** The host and price of a decision model (canonical or short id). */
export function decisionModelSpec(raw: string): DecisionModelSpec | undefined {
  const canonical = canonicalDecisionModel(raw);
  return canonical ? DECISION_MODELS[canonical] : undefined;
}

/** Price of a decision model, for modelPriceStatus and calculatePiCostUsd. */
export function lookupJevCost(raw: string): ModelCostSpec | undefined {
  return decisionModelSpec(raw)?.cost;
}

function classifierModel(spec: DecisionModelSpec, baseUrl: string): ClassifierModel<DecisionModelSpec["api"]> {
  return {
    id: spec.wireId,
    name: spec.wireId,
    api: spec.api,
    provider: spec.host === "openrouter" ? "openrouter" : "cloudflare-workers-ai",
    baseUrl: baseUrl.replace(/\/+$/, ""),
    compat: { imageInput: spec.imageInput, sendImageOptInHeader: false },
    input: ["text", "image"],
    cost: { input: spec.cost.input, output: spec.cost.output, cacheRead: 0, cacheWrite: 0 },
    contextWindow: spec.contextWindow,
    maxTokens: 0,
  } as unknown as ClassifierModel<DecisionModelSpec["api"]>;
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
  /** The host's reported charge when present (OpenRouter), else tokens x the model's list price. */
  costUsd: number;
}

const hostIo = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: async () => run(), catch: (cause) => cause });

const runWorkersAiRequest = Effect.fn("DecisionClassifiers.runWorkersAi")(function*(
  env: Pick<Env, "AI">, model: string, input: unknown,
) {
  const ai = (env as { AI?: Partial<Env["AI"]> }).AI;
  // A self-host shim that implements only websearch has no `run`: unavailable, never another model.
  if (!ai || typeof ai.run !== "function") {
    return yield* Effect.fail(new ApiError(503, "decision_model_unavailable", `${model}: this deployment's Workers AI binding does not run models`));
  }
  return yield* hostIo(() => ai.run!(model as never, input as never));
});

/**
 * The one place decisions call Workers AI: `env.AI.run(model, input)` with the exact model id. `AI` is always bound
 * (on plain workerd a shim binding implements this call); a deployment that lacks it anyway answers
 * decision_model_unavailable rather than another model.
 */
export async function runWorkersAi(env: Pick<Env, "AI">, model: string, input: unknown): Promise<unknown> {
  return Effect.runPromise(runWorkersAiRequest(env, model, input));
}

const decodeBindingBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/**
 * A fetch that answers pi-ai's Workers AI REST call from the `AI` binding: `{model, input}` is run with the exact
 * model id and the output wrapped in Cloudflare's API envelope. A pinned model must report its own version.
 */
function bindingFetch(env: Pick<Env, "AI">, spec: DecisionModelSpec): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = decodeBindingBody(String(init?.body ?? "{}")) as { model?: string; input?: unknown };
    if (body.model !== spec.wireId) throw new Error(`unexpected Workers AI model ${String(body.model)}`);
    const output = await runWorkersAi(env, spec.wireId, body.input);
    const reported = output && typeof output === "object" ? (output as { model?: unknown }).model : undefined;
    if (spec.reportedModel && typeof reported === "string" && reported !== spec.reportedModel) {
      throw new ApiError(
        502,
        "decision_model_mismatch",
        `Workers AI answered ${spec.wireId} with ${reported}, not ${spec.reportedModel}: the pinned version is not served`,
      );
    }
    return Response.json({ success: true, result: output });
  }) as typeof fetch;
}

interface JevParams {
  canonicalModel: string;
  /** OpenRouter models: the key and the tenant's endpoint overrides. */
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  /** Cloudflare models: the Worker's env, for its `AI` binding (runWorkersAi). */
  env?: Pick<Env, "AI">;
  state: unknown;
  questions: Record<string, JevQuestion>;
  signal?: AbortSignal;
}

/** One classification on the model's own host. Throws the host's error (the caller maps it to `model_error`). */
export async function classifyWithJev(params: JevParams): Promise<JevResult> {
  return Effect.runPromise(classify(params));
}

export function classifyWithJevEffect(params: JevParams) {
  return classify(params).pipe(Effect.mapError(domainFailure));
}

const classify = Effect.fn("DecisionClassifiers.classifyWithJev")(function*(
  params: JevParams,
): Effect.fn.Return<JevResult, unknown> {
  const spec = DECISION_MODELS[params.canonicalModel];
  if (!spec) return yield* Effect.fail(new ApiError(400, "decision_model_unavailable", `'${params.canonicalModel}' is not a decision model`));
  const questions: Record<string, ClassifierQuestion> = {};
  for (const [id, q] of Object.entries(params.questions)) {
    // The public `bool` type is System One's `noul` on the wire; pi-ai maps it back.
    questions[id] = (q.type === "noul" ? { ...q, type: "bool" } : q) as ClassifierQuestion;
  }
  const context = { state: params.state as JsonObject, questions };
  let mismatch: unknown;
  let result: ClassifierResult;
  if (spec.host === "cloudflare") {
    const fetchImpl = bindingFetch(params.env ?? {} as Pick<Env, "AI">, spec);
    result = yield* hostIo(() => workersAiSystemOne.classify(classifierModel(spec, WORKERS_AI_BINDING_BASE_URL), context, {
      apiKey: "workers-ai-binding",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        try {
          return await fetchImpl(input, init);
        } catch (error) {
          if (error instanceof ApiError) mismatch = error;
          throw error;
        }
      }) as typeof fetch,
      maxRetries: 0,
      ...(params.signal ? { signal: params.signal } : {}),
    }));
  } else {
    result = yield* hostIo(() => systemOne.classify(classifierModel(spec, params.baseUrl || OPENROUTER_BASE_URL), context, {
      apiKey: params.apiKey ?? "",
      ...(params.headers ? { headers: params.headers } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    }));
  }
  if (mismatch) return yield* Effect.fail(mismatch);
  if (result.stopReason !== "stop") {
    if (params.signal?.aborted) {
      return yield* Effect.fail(params.signal.reason instanceof Error ? params.signal.reason : new DOMException("Aborted", "AbortError"));
    }
    return yield* Effect.fail(new Error(result.errorMessage || "System One API returned an error"));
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
    : Number(((inputTokens * spec.cost.input + outputTokens * spec.cost.output) / 1_000_000).toFixed(8));
  return { answers, inputTokens, outputTokens, costUsd };
});
