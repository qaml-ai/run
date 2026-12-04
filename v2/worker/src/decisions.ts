import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { assertPlatformFunds, isInternalBilling, requestsDefaultModel, type PlatformBilling } from "./starter-credit.ts";
import { withFundingReport } from "./funding-guard.ts";
import { runLegacy } from "./effect/errors.ts";
import { randomId } from "./crypto.ts";
import {
  calculateCostUsd,
  concreteModelId,
  isReasoningModel,
  parsePiModelRef,
  assertPlatformModelPriced,
  assertModelCostResolved,
  owePendingModelCost,
  resolveTenantByokProvider,
  streamPiModel,
  type MeteredResponse,
  type PiModelStreamChunk,
  type StreamPiModelRequest,
} from "./pi/models.ts";
import { canonicalDecisionModel, classifyWithJev, decisionModelSpec, type JevQuestion, type JevResult } from "./decision-classifiers.ts";
import { modelErrorFromProvider } from "./pi/provider-errors.ts";
import { assertMockModelAllowed } from "./lib/runtime-env.ts";
import { settleUsageNow } from "./settlement.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { assertByokInfraFunds, getTenantStub, platformCreditReserve } from "./tenant-do.ts";
import { ApiError, estimateTokens, extractApiError, type Env, type ProviderCredentials } from "./types.ts";

const decisionIo = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: async () => run(), catch: (cause) => cause });
const decisionValidation = <A>(run: () => A) => Effect.try({ try: run, catch: (cause) => cause });

/** TypeSafe Jev 1.14 on OpenRouter's System One API: the fixed default (see decision-classifiers.ts). */
export const DEFAULT_DECISION_MODEL_ID = "openrouter/typesafe/jev-1.14";
export const MAX_STATE_CHARS = 64_000;
export const MAX_QUESTIONS = 32;
export const MAX_BATCH_ITEMS = 100;
export const MAX_CHOICE_CRITERIA = 255;
export const MAX_SCORE_CRITERIA = 32;
const BATCH_CONCURRENCY = 5;

export interface DecisionRequest {
  input: string;
  choices: string[];
  instructions?: string;
  model?: string;
  keyScope?: string;
  context?: unknown;
  subject?: string;
  actor?: string;
  bucket?: string;
  maxUsd?: number;
}

/** Every decision response says which model answered, on which host, and what it cost. */
export interface DecisionServedBy {
  model: string;
  /** The model's host: `openrouter`, `cloudflare` (Workers AI), or the chat model's provider. */
  host: string;
  /** Present only when `fallbackModels` was given and an earlier model failed: what failed, in order. */
  fallbackFrom?: Array<{ model: string; code: string; message: string }>;
}

export interface DecisionResponse extends Partial<DecisionServedBy> {
  choice: string;
  confidence: number;
  scores: Record<string, number>;
  costUsd: number;
}

export type DecisionQuestion = JevQuestion;

export type DecisionState = string | Record<string, unknown> | unknown[];

export interface DecisionItem {
  state: DecisionState;
  questions: Record<string, DecisionQuestion>;
}

export type DecisionAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; confidence: number; probabilities: Record<string, number> }
  /** `probabilities` is absent on a Jev answer: System One reports the score and its confidence only. */
  | { type: "score"; score: number; confidence: number; probabilities?: number[] };

export interface DecisionCommonOptions {
  model?: string;
  /**
   * Opt-in: models to try, in order, when `model` (or the default) fails on its host (model_error,
   * decision_model_unavailable, decision_model_mismatch, missing_provider_key, model_cost_unresolved). Never used
   * unless given. Also accepted as `fallback_models`.
   */
  fallbackModels?: string[];
  fallback_models?: string[];
  keyScope?: string;
  context?: unknown;
  subject?: string;
  actor?: string;
  bucket?: string;
  maxUsd?: number;
  dataCollection?: string;
}

export interface StructuredDecisionRequest extends DecisionItem, DecisionCommonOptions {}

export interface StructuredDecisionBatchRequest extends DecisionCommonOptions {
  items: DecisionItem[];
}

export interface DecisionUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface StructuredDecisionResponse extends Partial<Omit<DecisionServedBy, "model">> {
  model: string;
  answers: Record<string, DecisionAnswer>;
  usage: DecisionUsage;
  costUsd: number;
  ms: number;
}

export type StructuredBatchItemResult =
  | { answers: Record<string, DecisionAnswer>; usage: DecisionUsage; costUsd: number }
  | { error: { code?: string; message: string } };

export interface StructuredDecisionBatchResponse extends Partial<Omit<DecisionServedBy, "model">> {
  model: string;
  results: StructuredBatchItemResult[];
  usage: DecisionUsage;
  costUsd: number;
  ms: number;
}

export type DecisionEndpointRequest =
  | DecisionRequest
  | StructuredDecisionRequest
  | StructuredDecisionBatchRequest;

export type DecisionEndpointResponse =
  | DecisionResponse
  | StructuredDecisionResponse
  | StructuredDecisionBatchResponse;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length > 1);
}

function normalizeProbabilitiesArray(rawValues: number[]): number[] {
  const n = rawValues.length;
  if (n === 0) return [];
  const cleaned = rawValues.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0));
  const total = cleaned.reduce((a, b) => a + b, 0);
  const probs = total <= 0 ? cleaned.map(() => 1 / n) : cleaned.map((v) => v / total);
  const scale = 1_000_000;
  const scaled = probs.map((p) => Math.floor(p * scale));
  const remainder = scale - scaled.reduce((a, b) => a + b, 0);
  const order = probs
    .map((p, idx) => ({ idx, frac: p * scale - scaled[idx]! }))
    .sort((a, b) => b.frac - a.frac);
  for (let i = 0; i < remainder && i < order.length; i++) {
    scaled[order[i]!.idx]! += 1;
  }
  return scaled.map((s) => s / scale);
}

function clamp01(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

function computeDeterministicScores(
  input: string,
  choices: string[],
  instructions?: string,
): Record<string, number> {
  const inputLower = `${input} ${instructions ?? ""}`.toLowerCase();
  const inputWords = new Set(tokenizeWords(inputLower));

  const logits: number[] = choices.map((choice, idx) => {
    const choiceLower = choice.toLowerCase();
    let logit = 0.1 - idx * 0.01;
    if (inputLower.includes(choiceLower)) {
      logit += 3.2;
    }
    const choiceTokens = tokenizeWords(choiceLower);
    for (const tok of choiceTokens) {
      if (inputWords.has(tok)) {
        logit += 2.0;
      } else {
        for (const iw of inputWords) {
          if (
            iw.length >= 4 &&
            tok.length >= 4 &&
            (iw.startsWith(tok.slice(0, 4)) || tok.startsWith(iw.slice(0, 4)))
          ) {
            logit += 1.1;
          }
        }
      }
    }
    return logit;
  });

  const maxLogit = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - maxLogit));
  const normalized = normalizeProbabilitiesArray(exps);

  const scores: Record<string, number> = {};
  for (let i = 0; i < choices.length; i++) {
    scores[choices[i]!] = normalized[i]!;
  }
  return scores;
}

function normalizeScoreMap(
  raw: Record<string, unknown>,
  choices: string[],
): Record<string, number> {
  const values = choices.map((c) => Number(raw[c] ?? 0));
  const normalized = normalizeProbabilitiesArray(values);
  const out: Record<string, number> = {};
  for (let i = 0; i < choices.length; i++) {
    out[choices[i]!] = normalized[i]!;
  }
  return out;
}

/**
 * The model a decision runs on: exactly the one named, else DEFAULT_DECISION_MODEL_ID (TypeSafe Jev 1.14), whatever
 * keys this runtime has (no OpenRouter key is a clear missing_provider_key error, never another model). A Jev short id
 * (`typesafe/jev-1.14`) is its canonical `openrouter/typesafe/jev-1.14`. The one exception is a test runtime whose
 * DEFAULT_MODEL is a `mock/*` model (mock models are refused in production): decisions use it there too.
 */
export function resolveDecisionModel(env: Env, rawModel?: unknown): string {
  if (rawModel !== undefined) {
    if (!isText(rawModel) || !rawModel.trim()) {
      throw new ApiError(400, "invalid_request", "`model` must be a non-empty string");
    }
    return canonicalDecisionModel(rawModel) ?? rawModel.trim();
  }
  const envDefault = env.DEFAULT_MODEL?.trim();
  if (envDefault && (envDefault === "mock" || envDefault.startsWith("mock/"))) {
    return envDefault;
  }
  return DEFAULT_DECISION_MODEL_ID;
}

/** One Jev classification with the tenant's (or scope's) OpenRouter key, else the platform's. */
async function runJev(
  env: Env,
  model: string,
  keyScope: string | null,
  prefetchedCredentials: Record<string, ProviderCredentials | null> | undefined,
  state: unknown,
  questions: Record<string, DecisionQuestion>,
  signal: AbortSignal | undefined,
): Promise<JevResult> {
  const canonicalModel = canonicalDecisionModel(model)!;
  const request = { canonicalModel, state, questions, ...(signal ? { signal } : {}) };
  if (decisionModelSpec(canonicalModel)?.host === "cloudflare") {
    return classifyDecisionHost({ ...request, env });
  }
  const byok = prefetchedCredentials?.openrouter ?? null;
  // A tenant record supplies its own key only; a key scope never falls back to the platform key.
  const apiKey = byok ? byok.apiKey || "" : keyScope ? "" : env.OPENROUTER_API_KEY || "";
  if (!apiKey) {
    throw new ApiError(
      keyScope ? 400 : 503,
      "missing_provider_key",
      `No API key configured for provider 'openrouter' (${model} runs on OpenRouter's System One API)`,
    );
  }
  return classifyDecisionHost({
    ...request,
    apiKey,
    ...(byok?.baseUrl ? { baseUrl: byok.baseUrl } : {}),
    ...(byok?.headers ? { headers: byok.headers } : {}),
  });
}

/** Map host errors using the scrubbed provider message. Keep unavailable and mismatch errors. */
async function classifyDecisionHost(request: Parameters<typeof classifyWithJev>[0]): Promise<JevResult> {
  try {
    return await Effect.runPromise(classifyWithJev(request));
  } catch (err) {
    if (request.signal?.aborted || err instanceof ApiError) throw err;
    const shape = modelErrorFromProvider(err instanceof Error ? err.message : String(err));
    throw new ApiError(502, shape.code, shape.message, shape.providerError ? { providerError: shape.providerError } : undefined);
  }
}

const isText = Schema.is(Schema.String);
const isNumber = Schema.is(Schema.Number);
const isBudget = Schema.is(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)));

function optionalText(value: unknown, field: string): string | undefined {
  if (value == null) return undefined;
  if (!isText(value)) throw new ApiError(400, "invalid_request", `\`${field}\` must be a string`);
  return value;
}

function validateCommonOptions(req: DecisionCommonOptions) {
  const keyScope = optionalText(req.keyScope, "keyScope")?.trim() || null;
  const actor = req.actor == null ? optionalText(req.subject, "subject") : optionalText(req.actor, "actor");
  optionalText(req.bucket, "bucket");
  const { maxUsd } = req;
  if (maxUsd !== undefined && !isBudget(maxUsd)) {
    throw new ApiError(400, "invalid_request", "`maxUsd` must be a non-negative finite number");
  }
  return { keyScope, actor: actor?.trim() || undefined, maxUsd };
}

interface ValidatedDecisionItem {
  stateText: string;
  stateForPrompt: DecisionState;
  questions: Record<string, DecisionQuestion>;
  questionIds: string[];
}

function validateState(rawState: unknown): { stateText: string; stateForPrompt: DecisionState } {
  if (rawState === undefined || rawState === null) {
    throw new ApiError(400, "invalid_request", "`state` is required");
  }
  let stateText: string;
  if (isText(rawState)) {
    if (!rawState.trim()) {
      throw new ApiError(400, "invalid_request", "`state` must be a non-empty string");
    }
    stateText = rawState;
  } else if (typeof rawState === "object") {
    try {
      stateText = JSON.stringify(rawState);
    } catch {
      throw new ApiError(400, "invalid_request", "`state` must be JSON-serializable");
    }
    if (!isText(stateText)) {
      throw new ApiError(400, "invalid_request", "`state` must be a non-empty string, object, or array");
    }
  } else {
    throw new ApiError(400, "invalid_request", "`state` must be a non-empty string, object, or array");
  }
  if (stateText.length > MAX_STATE_CHARS) {
    throw new ApiError(
      413,
      "decision_too_large",
      `\`state\` exceeds maximum length of ${MAX_STATE_CHARS} characters`,
    );
  }
  return { stateText, stateForPrompt: rawState as DecisionState };
}

function validateQuestions(rawQuestions: unknown): {
  questions: Record<string, DecisionQuestion>;
  questionIds: string[];
} {
  if (!isPlainObject(rawQuestions)) {
    throw new ApiError(400, "invalid_request", "`questions` must be a non-empty object");
  }
  const questionIds = Object.keys(rawQuestions);
  if (questionIds.length === 0) {
    throw new ApiError(400, "invalid_request", "`questions` must be a non-empty object");
  }
  if (questionIds.length > MAX_QUESTIONS) {
    throw new ApiError(
      400,
      "invalid_request",
      `\`questions\` may contain at most ${MAX_QUESTIONS} questions`,
    );
  }

  const normalized: Record<string, DecisionQuestion> = {};
  for (const qid of questionIds) {
    if (!qid.trim()) {
      throw new ApiError(400, "invalid_request", "Question IDs must be non-empty strings");
    }
    const raw = rawQuestions[qid];
    if (!isPlainObject(raw)) {
      throw new ApiError(400, "invalid_request", `Question '${qid}' must be an object`);
    }
    if (!isText(raw.instructions) || !raw.instructions.trim()) {
      throw new ApiError(
        400,
        "invalid_request",
        `Question '${qid}' must include non-empty string \`instructions\``,
      );
    }
    const instructions = raw.instructions.trim();

    if (raw.type === "noul") {
      let criteria: { true?: string; false?: string } | undefined;
      if (raw.criteria !== undefined) {
        if (!isPlainObject(raw.criteria)) {
          throw new ApiError(
            400,
            "invalid_request",
            `Question '${qid}' noul \`criteria\` must be an object with optional \`true\`/\`false\` strings`,
          );
        }
        criteria = {};
        for (const key of ["true", "false"] as const) {
          const value = raw.criteria[key];
          if (value === undefined) continue;
          if (!isText(value)) throw new ApiError(400, "invalid_request", `Question '${qid}' criteria.${key} must be a string`);
          criteria[key] = value;
        }
      }
      normalized[qid] = { type: "noul", instructions, ...(criteria ? { criteria } : {}) };
    } else if (raw.type === "choice") {
      if (!isPlainObject(raw.criteria)) {
        throw new ApiError(
          400,
          "invalid_request",
          `Question '${qid}' choice \`criteria\` must be an object mapping option keys to descriptions`,
        );
      }
      const optionKeys = Object.keys(raw.criteria);
      if (optionKeys.length < 2) {
        throw new ApiError(
          400,
          "invalid_request",
          `Question '${qid}' choice \`criteria\` must have at least 2 options`,
        );
      }
      if (optionKeys.length > MAX_CHOICE_CRITERIA) {
        throw new ApiError(
          400,
          "invalid_request",
          `Question '${qid}' choice \`criteria\` may have at most ${MAX_CHOICE_CRITERIA} options`,
        );
      }
      const criteria: Record<string, string> = {};
      for (const opt of optionKeys) {
        if (!opt.trim()) {
          throw new ApiError(
            400,
            "invalid_request",
            `Question '${qid}' choice option keys must be non-empty strings`,
          );
        }
        const desc = raw.criteria[opt];
        if (!isText(desc)) {
          throw new ApiError(
            400,
            "invalid_request",
            `Question '${qid}' choice option '${opt}' description must be a string`,
          );
        }
        criteria[opt] = desc;
      }
      normalized[qid] = { type: "choice", instructions, criteria };
    } else if (raw.type === "score") {
      if (!Array.isArray(raw.criteria) || raw.criteria.length < 2) {
        throw new ApiError(
          400,
          "invalid_request",
          `Question '${qid}' score \`criteria\` must be an array of at least 2 strings`,
        );
      }
      if (raw.criteria.length > MAX_SCORE_CRITERIA) {
        throw new ApiError(
          400,
          "invalid_request",
          `Question '${qid}' score \`criteria\` may have at most ${MAX_SCORE_CRITERIA} levels`,
        );
      }
      const criteria: string[] = [];
      for (let i = 0; i < raw.criteria.length; i++) {
        const description: unknown = raw.criteria[i];
        if (!isText(description)) {
          throw new ApiError(
            400,
            "invalid_request",
            `Question '${qid}' score criteria[${i}] must be a string`,
          );
        }
        criteria.push(description);
      }
      normalized[qid] = { type: "score", instructions, criteria };
    } else {
      throw new ApiError(
        400,
        "invalid_request",
        `Question '${qid}' has invalid type; expected 'noul', 'choice', or 'score'`,
      );
    }
  }

  return { questions: normalized, questionIds };
}

function validateDecisionItem(rawItem: unknown): ValidatedDecisionItem {
  if (!isPlainObject(rawItem)) {
    throw new ApiError(400, "invalid_request", "Each decision item must be an object with `state` and `questions`");
  }
  const { stateText, stateForPrompt } = validateState(rawItem.state);
  const { questions, questionIds } = validateQuestions(rawItem.questions);
  return { stateText, stateForPrompt, questions, questionIds };
}

function estimateStructuredItemTokens(item: ValidatedDecisionItem): {
  inputTokens: number;
  outputTokens: number;
} {
  let promptOverhead = 140;
  let outputTokens = 16;
  for (const qid of item.questionIds) {
    const q = item.questions[qid]!;
    promptOverhead += estimateTokens(q.instructions) + 32;
    if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      promptOverhead += keys.reduce((acc, k) => acc + estimateTokens(k) + estimateTokens(q.criteria[k]!) + 6, 0);
      outputTokens += keys.length * 10 + 12;
    } else if (q.type === "score") {
      promptOverhead += q.criteria.reduce((acc, c) => acc + estimateTokens(c) + 6, 0);
      outputTokens += q.criteria.length * 8 + 12;
    } else {
      if (q.criteria?.true) promptOverhead += estimateTokens(q.criteria.true);
      if (q.criteria?.false) promptOverhead += estimateTokens(q.criteria.false);
      outputTokens += 12;
    }
  }
  return {
    inputTokens: estimateTokens(item.stateText) + promptOverhead,
    outputTokens,
  };
}

function choiceAnswer(keys: string[], weights: number[]): Extract<DecisionAnswer, { type: "choice" }> {
  const normalized = normalizeProbabilitiesArray(weights);
  const probabilities: Record<string, number> = {};
  let choice = keys[0]!;
  let confidence = -1;
  for (const [i, key] of keys.entries()) {
    const p = normalized[i]!;
    probabilities[key] = p;
    if (p > confidence) {
      confidence = p;
      choice = key;
    }
  }
  return { type: "choice", choice, confidence, probabilities };
}

function scoreAnswer(weights: number[]): Extract<DecisionAnswer, { type: "score" }> {
  const probabilities = normalizeProbabilitiesArray(weights);
  const score = Number(probabilities.reduce((sum, p, i) => sum + i * p, 0).toFixed(6));
  return { type: "score", score, confidence: Math.max(...probabilities), probabilities };
}

function computeDeterministicStructuredAnswers(
  stateText: string,
  questions: Record<string, DecisionQuestion>,
  questionIds: string[],
): Record<string, DecisionAnswer> {
  const answers: Record<string, DecisionAnswer> = {};
  for (const qid of questionIds) {
    const q = questions[qid]!;
    if (q.type === "noul") {
      const trueLabel = [q.instructions, q.criteria?.true ?? ""].filter(Boolean).join(" ");
      const falseLabel = q.criteria?.false || "unrelated benign normal";
      const s = computeDeterministicScores(stateText, [trueLabel, falseLabel]);
      answers[qid] = { type: "noul", noul: clamp01(s[trueLabel] ?? 0.5) };
    } else if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      const labelByKey = keys.map((k) => `${k} ${q.criteria[k] ?? ""}`.trim());
      const rawScores = computeDeterministicScores(stateText, labelByKey, q.instructions);
      answers[qid] = choiceAnswer(keys, labelByKey.map((label) => rawScores[label] ?? 0));
    } else {
      const levels = q.criteria.map((c, idx) => `${idx} ${c}`.trim());
      const rawScores = computeDeterministicScores(stateText, levels, q.instructions);
      answers[qid] = scoreAnswer(levels.map((label) => rawScores[label] ?? 0));
    }
  }
  return answers;
}

function objectSchema(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: "object", properties, required };
}

function numericFieldsSchema(keys: string[]) {
  const properties: Record<string, unknown> = {};
  for (const key of keys) properties[key] = { type: "number" };
  return objectSchema(properties, keys);
}

function buildStructuredOutputSchema(
  questions: Record<string, DecisionQuestion>,
  questionIds: string[],
): Record<string, unknown> {
  const answerProps: Record<string, unknown> = {};
  for (const qid of questionIds) {
    const q = questions[qid]!;
    if (q.type === "noul") {
      answerProps[qid] = numericFieldsSchema(["noul"]);
    } else {
      const probabilities = q.type === "choice"
        ? numericFieldsSchema(Object.keys(q.criteria))
        : { type: "array", items: { type: "number" } };
      answerProps[qid] = objectSchema({ probabilities });
    }
  }
  return objectSchema({ answers: objectSchema(answerProps, questionIds) });
}

const decodeDecisionJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function parseJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed = decodeDecisionJson(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    // Strip markdown fences if a provider ignores strict JSON formatting
    const stripped = trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (!stripped) return null;
    try {
      const parsed = decodeDecisionJson(stripped);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

/** A decision model gave no usable answer for a question: never filled with a default or uniform probabilities. */
function answerMissing(qid: string, what: string): ApiError {
  return new ApiError(502, "decision_answer_missing", `The decision model returned no ${what} for question '${qid}'`);
}

function numberOrNaN(value: unknown): number {
  return isNumber(value) ? value : NaN;
}

/** Every value the model gave is a number (negatives count as 0, like out-of-range noul is clamped), and some are > 0. */
function positiveSum(values: number[]): boolean {
  return values.every((v) => Number.isFinite(v)) && values.reduce((a, b) => a + Math.max(0, b), 0) > 0;
}

function normalizeStructuredAnswers(
  rawParsed: Record<string, unknown>,
  questions: Record<string, DecisionQuestion>,
  questionIds: string[],
): Record<string, DecisionAnswer> {
  const container = isPlainObject(rawParsed.answers) ? rawParsed.answers : rawParsed;
  const answers: Record<string, DecisionAnswer> = {};

  for (const qid of questionIds) {
    const q = questions[qid]!;
    const raw = container[qid];

    if (q.type === "noul") {
      const value = isPlainObject(raw) ? raw.noul : raw;
      const rawNum = numberOrNaN(value);
      if (!Number.isFinite(rawNum)) throw answerMissing(qid, "noul probability");
      answers[qid] = { type: "noul", noul: clamp01(rawNum) };
    } else if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      const rawMap = isPlainObject(raw) && isPlainObject(raw.probabilities) ? raw.probabilities : null;
      const rawValues = keys.map((key) => numberOrNaN(rawMap?.[key]));
      if (!rawMap || !positiveSum(rawValues)) throw answerMissing(qid, "choice probabilities");
      answers[qid] = choiceAnswer(keys, rawValues);
    } else {
      const len = q.criteria.length;
      const list = isPlainObject(raw) && Array.isArray(raw.probabilities) ? (raw.probabilities as unknown[]) : null;
      const rawValues = list && list.length === len ? list.map(numberOrNaN) : [];
      if (rawValues.length !== len || !positiveSum(rawValues)) throw answerMissing(qid, "score probabilities");
      answers[qid] = scoreAnswer(rawValues);
    }
  }

  return answers;
}

const STRUCTURED_SYSTEM_PROMPT = [
  "You are a calibrated probabilistic decision engine. Evaluate the provided `state` against every question in `questions` independently and return ONLY valid JSON matching the output schema.",
  "Rules for `answers[questionId]`:",
  '- type "noul": return `{ "noul": p }` where `p` is the calibrated probability in [0, 1] that the statement/condition is true.',
  '- type "choice": return `{ "probabilities": { ... } }` containing a probability in [0, 1] for EVERY listed option key, summing to 1.0.',
  '- type "score": return `{ "probabilities": [...] }` as a JSON array of probabilities in [0, 1] whose length equals the number of `levels` (index 0 = lowest level), summing to 1.0.',
  "Use calibrated probabilities (e.g. 0.99 when clearly true, 0.50 when genuinely ambiguous). Do not include explanations or extra keys.",
].join("\n");

function formatQuestionsForPrompt(
  questions: Record<string, DecisionQuestion>,
  questionIds: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const qid of questionIds) {
    const q = questions[qid]!;
    if (q.type === "noul") {
      out[qid] = {
        type: "noul",
        instructions: q.instructions,
        ...(q.criteria ? { criteria: q.criteria } : {}),
      };
    } else if (q.type === "choice") {
      out[qid] = {
        type: "choice",
        instructions: q.instructions,
        options: q.criteria,
      };
    } else {
      out[qid] = {
        type: "score",
        instructions: q.instructions,
        levels: q.criteria.map((label, index) => ({ index, label })),
      };
    }
  }
  return out;
}

interface DecisionItemUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

type DecisionUsageChunk = Extract<PiModelStreamChunk, { type: "done" | "metered" }>;
type DecisionStreamRequest = Omit<StreamPiModelRequest, "messages" | "temperature">;

async function readDecisionStream(
  request: DecisionStreamRequest,
  input: string,
  onUsage: (chunk: DecisionUsageChunk) => Promise<void>,
): Promise<string> {
  let text = "";
  for await (const chunk of streamPiModel({
    ...request,
    messages: [{ role: "user", content: input, timestamp: Date.now() }],
    ...(isReasoningModel(request.model) ? {} : { temperature: 0 }),
  })) {
    if (chunk.type === "text_delta") text += chunk.delta;
    else if (chunk.type === "done" || chunk.type === "metered") await onUsage(chunk);
  }
  return text;
}

function pendingDecisionCost(chunk: MeteredResponse) {
  if (!chunk.costPending && !chunk.costUnknown) return undefined;
  return {
    model: `${chunk.message.provider}/${chunk.message.model}`,
    generationId: chunk.costPending?.generationId ?? null,
  };
}

function oweDecisionCost(env: Env, tenantId: string, pending: NonNullable<ReturnType<typeof pendingDecisionCost>>) {
  return owePendingModelCost(env, tenantId, { refId: `cost:dec:${randomId("d", 8)}`, ...pending, note: "POST /v2/decisions" });
}

async function evaluateStructuredItem(params: {
  env: Env;
  tenantId: string;
  model: string;
  keyScope: string | null;
  prefetchedCredentials?: Record<string, ProviderCredentials | null>;
  item: ValidatedDecisionItem;
  signal?: AbortSignal;
  onUsage?: (usage: DecisionItemUsage) => void;
  /** Platform-billed: a cost OpenRouter did not report is owed for TenantDO to read afterwards. */
  isByok?: boolean;
  /** The decision's id, for model error analytics. */
  decisionId?: string;
}): Promise<{
  answers: Record<string, DecisionAnswer>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}> {
  const { env, tenantId, model, keyScope, prefetchedCredentials, item, signal, onUsage } = params;
  let pendingCost: ReturnType<typeof pendingDecisionCost>;
  const est = estimateStructuredItemTokens(item);
  let inputTokens = est.inputTokens;
  let outputTokens = est.outputTokens;
  let cacheReadTokens = 0;
  let costUsd = 0;
  let answers: Record<string, DecisionAnswer>;
  let responseCostUsd: number | undefined;

  if (model === "mock" || model.startsWith("mock/")) {
    answers = computeDeterministicStructuredAnswers(item.stateText, item.questions, item.questionIds);
    costUsd = calculateCostUsd(model, inputTokens, outputTokens, 0, cacheReadTokens);
    onUsage?.({ inputTokens, outputTokens, cacheReadTokens, costUsd });
  } else if (canonicalDecisionModel(model)) {
    const questions: Record<string, DecisionQuestion> = {};
    for (const qid of item.questionIds) questions[qid] = item.questions[qid]!;
    const jev = await runJev(env, model, keyScope, prefetchedCredentials, item.stateForPrompt, questions, signal);
    inputTokens = jev.inputTokens;
    outputTokens = jev.outputTokens;
    costUsd = jev.costUsd;
    onUsage?.({ inputTokens, outputTokens, cacheReadTokens, costUsd });
    answers = jev.answers;
  } else {
    const outputSchema = buildStructuredOutputSchema(item.questions, item.questionIds);
    const userPayload = JSON.stringify({
      questions: formatQuestionsForPrompt(item.questions, item.questionIds),
      state: item.stateForPrompt,
    });

    let gotDone = false;
    const rawText = await readDecisionStream({
      env,
      tenantId,
      model,
      keyScope,
      prefetchedCredentials,
      instructions: STRUCTURED_SYSTEM_PROMPT,
      outputSchema,
      signal,
      billingMode: params.isByok ? "byok" : "platform",
      ...(params.decisionId ? { runId: params.decisionId } : {}),
    }, userPayload, async (chunk) => {
      const pending = pendingDecisionCost(chunk);
      if (chunk.type === "metered") {
        // MONEY: a failed response the provider billed (#1441); the stream throws next, so meter it here.
        if (pending && !params.isByok) await oweDecisionCost(env, tenantId, pending);
        onUsage?.({
          inputTokens: chunk.inputTokens,
          outputTokens: chunk.outputTokens,
          cacheReadTokens: chunk.cacheReadTokens ?? 0,
          costUsd: chunk.costUsd,
        });
        return;
      }
      gotDone = true;
      inputTokens = chunk.inputTokens;
      outputTokens = chunk.outputTokens;
      cacheReadTokens = chunk.cacheReadTokens ?? 0;
      responseCostUsd = chunk.costUsd;
      if (pending) pendingCost = pending;
    });
    if (pendingCost && !params.isByok) await oweDecisionCost(env, tenantId, pendingCost);

    costUsd = responseCostUsd ?? calculateCostUsd(model, inputTokens, outputTokens, 0, cacheReadTokens);
    if (gotDone) {
      onUsage?.({ inputTokens, outputTokens, cacheReadTokens, costUsd });
    }

    const parsed = parseJsonObject(rawText);
    if (!parsed) {
      throw new ApiError(502, "decision_failed", "Decision model returned invalid JSON");
    }
    answers = normalizeStructuredAnswers(parsed, item.questions, item.questionIds);
  }

  return { answers, inputTokens, outputTokens, cacheReadTokens, costUsd };
}

async function resolveProviderContext(
  env: Env,
  tenantId: string,
  model: string,
  keyScope: string | null,
  billing?: PlatformBilling | null,
  maxUsd?: number,
): Promise<{
  isByok: boolean;
  budgetUsd?: number;
  prefetchedCredentials?: Record<string, ProviderCredentials | null>;
}> {
  const ref = parsePiModelRef(model, env);
  if (ref.provider === "mock") {
    await assertMockModelAllowed(env, model, () => getTenantStub(env, tenantId).mockModelsAllowed());
    return { isByok: false, budgetUsd: maxUsd };
  }
  // A Cloudflare-hosted decision model runs on the platform's Workers AI binding: there is no tenant key for it.
  const resolved = decisionModelSpec(model)?.host === "cloudflare"
    ? { isByok: false, prefetchedProvider: undefined }
    : await resolveTenantByokProvider(env, tenantId, model, undefined, keyScope);
  if (resolved.isByok && !platformCreditReserve(env, tenantId)) {
    await assertByokInfraFunds(env, tenantId, billing?.balanceUsd);
  }
  let budgetUsd = maxUsd;
  if (!resolved.isByok) {
    const profile = billing ?? (await getTenantStub(env, tenantId).getProfile());
    const available = await withFundingReport(env, { tenantId, model, billing: "platform", surface: "decision" },
      () => assertPlatformFunds(profile, model, Boolean(platformCreditReserve(env, tenantId))));
    if (Number.isFinite(available)) budgetUsd = Math.min(maxUsd ?? available, available);
  }
  assertPlatformModelPriced(model, resolved.isByok, env);
  await runLegacy(assertModelCostResolved(env, tenantId, model, resolved.isByok));
  return {
    isByok: resolved.isByok,
    budgetUsd,
    prefetchedCredentials: {
      [ref.provider]: resolved.prefetchedProvider?.credentials ?? null,
    },
  };
}

/** A decision call's id: its settlement is `dec:<id>`, and its model calls' analytics carry it as the run id. */
function decisionId(): string {
  return randomId("d", 8);
}

async function settleDecisionUsage(params: DecisionItemUsage & {
  env: Env;
  tenantId: string;
  model: string;
  actor?: string;
  isByok: boolean;
  /** The decision's id (`decisionId()`), also its model calls' correlation id in analytics. */
  decisionId: string;
  /** Metered provider responses the charge covers (a batch's items); one when omitted. */
  responseCount?: number;
}, succeeded: boolean): Promise<void> {
  const { env, tenantId, model, inputTokens, outputTokens, cacheReadTokens, costUsd, actor, isByok } =
    params;
  if (costUsd <= 0 && inputTokens <= 0 && outputTokens <= 0) return;
  // MONEY: the decision response is the terminal state; it is not sent until TenantDO acknowledged the charge.
  // One refId for every inline attempt, so a retry can never charge twice.
  // A BYOK decision paid its provider directly and used no VM time: the platform-paid amount is $0
  // (the catalog cost stays in the response for the caller's information), and usage is recorded as own-key.
  const settled = settleUsageNow(env, tenantId, {
    refId: `dec:${params.decisionId}`,
    ...(params.responseCount !== undefined ? { responseCount: params.responseCount } : {}),
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    vmMs: 0,
    costUsd: isByok ? 0 : costUsd,
    note: "POST /v2/decisions",
    ...(actor ? { actor } : {}),
    ...(isByok ? { byok: true } : {}),
  }, "POST /v2/decisions");
  if (succeeded) await settled;
  else await settled.catch(() => {}); // Preserve the original failure after attempting settlement.
}

function assertDecisionBudget(
  model: string, inputTokens: number, outputTokens: number, budgetUsd: number, batch = false,
) {
  if (calculateCostUsd(model, inputTokens, outputTokens) > budgetUsd) {
    const subject = batch ? "decision batch" : "decision";
    throw new ApiError(402, "spend_limit", `Estimated ${subject} cost exceeds available budget`);
  }
}

async function runLegacyDecisionClassifier(
  env: Env,
  tenantId: string,
  req: DecisionRequest,
  signal?: AbortSignal,
  billing?: PlatformBilling | null,
): Promise<DecisionResponse> {
  if (!isText(req.input) || !req.input.trim()) {
    throw new ApiError(400, "invalid_request", "`input` must be a non-empty string");
  }
  if (!Array.isArray(req.choices) || req.choices.length === 0) {
    throw new ApiError(400, "invalid_request", "`choices` must be a non-empty array of strings");
  }
  const choices = req.choices.map((c) => String(c).trim()).filter(Boolean);
  if (choices.length === 0) {
    throw new ApiError(400, "invalid_request", "`choices` must contain at least one valid string");
  }

  const { keyScope, actor, maxUsd } = validateCommonOptions(req);
  const model = resolveDecisionModel(env, req.model);
  let scores: Record<string, number>;
  let inputTokens = estimateTokens(req.input) + estimateTokens(req.instructions ?? "");
  let outputTokens = 16;
  let cacheReadTokens = 0;

  const { isByok, prefetchedCredentials, budgetUsd } = await resolveProviderContext(env, tenantId, model, keyScope, billing, maxUsd);
  if (budgetUsd !== undefined) {
    assertDecisionBudget(model, inputTokens, outputTokens, budgetUsd);
  }

  const id = decisionId();
  let gotUsage = false;
  let succeeded = false;
  let costUsd = 0;
  let responseCostUsd: number | undefined;
  try {
    if (model === "mock" || model.startsWith("mock/")) {
      scores = computeDeterministicScores(req.input, choices, req.instructions);
      gotUsage = true;
    } else if (canonicalDecisionModel(model)) {
      // One System One choice question over the choices; the input is the state.
      const jev = await runJev(
        env,
        model,
        keyScope,
        prefetchedCredentials,
        { input: req.input },
        {
          choice: {
            type: "choice",
            instructions: req.instructions || "Classify the input into exactly one of the allowed choices.",
            criteria: Object.fromEntries(choices.map((c) => [c, c])),
          },
        },
        signal,
      );
      gotUsage = true;
      inputTokens = jev.inputTokens;
      outputTokens = jev.outputTokens;
      responseCostUsd = jev.costUsd;
      const answer = jev.answers.choice;
      if (answer?.type !== "choice") {
        throw new ApiError(502, "model_error", "System One API returned no choice answer");
      }
      scores = normalizeScoreMap(answer.probabilities, choices);
    } else {
      const schema = objectSchema({
        choice: { type: "string", enum: choices },
        scores: numericFieldsSchema(choices),
      });

      const rawText = await readDecisionStream({
        env,
        tenantId,
        model,
        keyScope,
        prefetchedCredentials,
        instructions: [
          req.instructions || "Classify the input into exactly one of the allowed choices.",
          `Allowed choices: ${JSON.stringify(choices)}. Return calibrated probabilities summing to 1.0 in 'scores'.`,
        ].join("\n"),
        outputSchema: schema,
        signal,
        billingMode: isByok ? "byok" : "platform",
        runId: id,
      }, req.input, async (chunk) => {
        // A failed metered response still reaches the settlement in finally.
        gotUsage = true;
        inputTokens = chunk.inputTokens;
        outputTokens = chunk.outputTokens;
        cacheReadTokens = chunk.cacheReadTokens ?? 0;
        responseCostUsd = chunk.costUsd;
        const pending = pendingDecisionCost(chunk);
        if (pending && !isByok) await oweDecisionCost(env, tenantId, pending);
      });

      const parsed = parseJsonObject(rawText) as {
        choice?: string;
        scores?: Record<string, unknown>;
      } | null;
      // Only the model's own scores count: no made-up or uniform probabilities when they are missing.
      const rawScores = parsed?.scores && isPlainObject(parsed.scores) ? parsed.scores : null;
      const values = choices.map((choice) => numberOrNaN(rawScores?.[choice]));
      if (!rawScores || !positiveSum(values)) {
        throw new ApiError(502, "decision_answer_missing", "The decision model returned no scores for the choices");
      }
      scores = normalizeScoreMap(rawScores, choices);
    }

    costUsd = responseCostUsd ?? calculateCostUsd(model, inputTokens, outputTokens, 0, cacheReadTokens);
    succeeded = true;
  } finally {
    if (gotUsage) {
      const settledCostUsd = succeeded
        ? costUsd
        : (responseCostUsd ?? calculateCostUsd(model, inputTokens, outputTokens, 0, cacheReadTokens));
      await settleDecisionUsage({
        env,
        tenantId,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        costUsd: settledCostUsd,
        actor,
        isByok,
        decisionId: id,
      }, succeeded);
    }
  }

  let bestChoice = choices[0]!;
  let bestScore = -1;
  for (const c of choices) {
    const s = scores[c] ?? 0;
    if (s > bestScore) {
      bestScore = s;
      bestChoice = c;
    }
  }

  return {
    choice: bestChoice,
    confidence: bestScore,
    scores,
    costUsd,
  };
}

async function runStructuredDecision(
  env: Env,
  tenantId: string,
  req: StructuredDecisionRequest,
  signal?: AbortSignal,
  billing?: PlatformBilling | null,
): Promise<StructuredDecisionResponse> {
  const startedAt = Date.now();
  const { keyScope, actor, maxUsd } = validateCommonOptions(req);
  const model = resolveDecisionModel(env, req.model);
  const item = validateDecisionItem(req);

  const { isByok, prefetchedCredentials, budgetUsd } = await resolveProviderContext(env, tenantId, model, keyScope, billing, maxUsd);
  if (budgetUsd !== undefined) {
    const { inputTokens, outputTokens } = estimateStructuredItemTokens(item);
    assertDecisionBudget(model, inputTokens, outputTokens, budgetUsd);
  }
  const usageRef: { current: DecisionItemUsage | null } = { current: null };
  const id = decisionId();
  let succeeded = false;
  let out!: Awaited<ReturnType<typeof evaluateStructuredItem>>;
  try {
    out = await evaluateStructuredItem({
      env,
      tenantId,
      model,
      keyScope,
      prefetchedCredentials,
      isByok,
      item,
      signal,
      decisionId: id,
      onUsage: (u) => {
        usageRef.current = u;
      },
    });
    succeeded = true;
  } finally {
    const billedUsage = usageRef.current;
    if (billedUsage) {
      await settleDecisionUsage({
        env,
        tenantId,
        model,
        ...billedUsage,
        actor,
        isByok,
        decisionId: id,
      }, succeeded);
    }
  }

  return {
    model,
    answers: out.answers,
    usage: { inputTokens: out.inputTokens, outputTokens: out.outputTokens },
    costUsd: out.costUsd,
    ms: Date.now() - startedAt,
  };
}

async function runStructuredBatchDecision(
  env: Env,
  tenantId: string,
  req: StructuredDecisionBatchRequest,
  signal?: AbortSignal,
  billing?: PlatformBilling | null,
): Promise<StructuredDecisionBatchResponse> {
  const startedAt = Date.now();
  if ("state" in req || "questions" in req) {
    throw new ApiError(
      400,
      "invalid_request",
      "Specify either `items` or `state` + `questions`, not both",
    );
  }
  if (!Array.isArray(req.items) || req.items.length === 0) {
    throw new ApiError(400, "invalid_request", "`items` must be a non-empty array");
  }
  if (req.items.length > MAX_BATCH_ITEMS) {
    throw new ApiError(
      400,
      "invalid_request",
      `\`items\` may contain at most ${MAX_BATCH_ITEMS} items`,
    );
  }

  const { keyScope, actor, maxUsd } = validateCommonOptions(req);
  const model = resolveDecisionModel(env, req.model);

  const { isByok, prefetchedCredentials, budgetUsd } = await resolveProviderContext(env, tenantId, model, keyScope, billing, maxUsd);
  if (budgetUsd !== undefined) {
    let estInput = 0;
    let estOutput = 0;
    for (const rawItem of req.items) {
      try {
        const validated = validateDecisionItem(rawItem);
        const est = estimateStructuredItemTokens(validated);
        estInput += est.inputTokens;
        estOutput += est.outputTokens;
      } catch {
        // Invalid items will return per-item errors and are not billed
      }
    }
    assertDecisionBudget(model, estInput, estOutput, budgetUsd, true);
  }

  const results = new Array<StructuredBatchItemResult>(req.items.length);
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCostUsd = 0;
  // Every metered provider response, an item whose output then fails validation included (#1441).
  let responses = 0;
  const id = decisionId();

  let nextIdx = 0;
  let succeeded = false;
  let roundedCostUsd = 0;
  try {
    const workerCount = Math.min(BATCH_CONCURRENCY, req.items.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= req.items.length) break;
        if (signal?.aborted) {
          results[idx] = { error: { message: "Request was aborted" } };
          continue;
        }
        try {
          const validated = validateDecisionItem(req.items[idx]);
          const evaluated = await evaluateStructuredItem({
            env,
            tenantId,
            model,
            keyScope,
            prefetchedCredentials,
            isByok,
            item: validated,
            signal,
            decisionId: id,
            onUsage: (u) => {
              responses += 1;
              totalInputTokens += u.inputTokens;
              totalOutputTokens += u.outputTokens;
              totalCacheReadTokens += u.cacheReadTokens;
              totalCostUsd += u.costUsd;
            },
          });
          results[idx] = {
            answers: evaluated.answers,
            usage: {
              inputTokens: evaluated.inputTokens,
              outputTokens: evaluated.outputTokens,
            },
            costUsd: evaluated.costUsd,
          };
        } catch (err) {
          const api = extractApiError(err);
          const message = api?.message ?? (err instanceof Error ? err.message : String(err));
          results[idx] = { error: { ...(api ? { code: api.code } : {}), message } };
        }
      }
    });

    await Promise.all(workers);
    roundedCostUsd = Number(totalCostUsd.toFixed(8));
    succeeded = true;
  } finally {
    const settledCostUsd = succeeded ? roundedCostUsd : Number(totalCostUsd.toFixed(8));
    if (settledCostUsd > 0 || totalInputTokens > 0 || totalOutputTokens > 0) {
      await settleDecisionUsage({
        env,
        tenantId,
        model,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        cacheReadTokens: totalCacheReadTokens,
        costUsd: settledCostUsd,
        actor,
        isByok,
        decisionId: id,
        responseCount: responses,
      }, succeeded);
    }
  }

  return {
    model,
    results,
    usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
    costUsd: roundedCostUsd,
    ms: Date.now() - startedAt,
  };
}

export async function runDecisionClassifier(
  env: Env,
  tenantId: string,
  req: DecisionEndpointRequest,
  signal?: AbortSignal,
): Promise<DecisionEndpointResponse> {
  return Effect.runPromise(runDecision(env, tenantId, req, signal));
}

const runDecision = Effect.fn("Decisions.run")(function*(
  env: Env, tenantId: string, req: DecisionEndpointRequest, signal?: AbortSignal,
): Effect.fn.Return<DecisionEndpointResponse, unknown> {
  const fallbacks = yield* decisionValidation(() => {
    if (!isPlainObject(req)) {
      throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
    }
    const models = parseFallbackModels(req);
    // The caller's model and every fallback it listed are checked up front: a retired one is refused with
    // model_retired before any call, rather than tried, failed and skipped over to the next.
    for (const m of [req.model, ...models]) {
      if (isText(m) && !requestsDefaultModel(m)) assertModelNotRetired(resolveDecisionModel(env, m), env);
    }
    return models;
  });
  const failed: NonNullable<DecisionServedBy["fallbackFrom"]> = [];
  for (let attempt = 0; ; attempt++) {
    const raw = attempt === 0 ? req.model : fallbacks[attempt - 1];
    const wantsDefault = raw === undefined || (isText(raw) && requestsDefaultModel(raw));
    const profile = wantsDefault
      ? yield* decisionIo(() => getTenantStub(env, tenantId).getProfile())
      : undefined;
    const starterOnly = profile && profile.balanceUsd <= 0 && profile.starterCreditUsd > 0 && !isInternalBilling(profile, !!platformCreditReserve(env, tenantId));
    let model = yield* decisionValidation(() => resolveDecisionModel(env, raw));
    // Decisions retain their original starter/platform alias and their independent omitted-model default.
    if (wantsDefault && raw !== undefined) {
      model = starterOnly ? profile.starterCreditModel ?? profile.defaultModel
        : profile?.platformDefaultModel ?? profile?.defaultModel ?? model;
    } else if (starterOnly) {
      const { keyScope } = yield* decisionValidation(() => validateCommonOptions(req));
      if (!keyScope) {
        const byok = decisionModelSpec(model)?.host !== "cloudflare"
          && (yield* decisionIo(() => resolveTenantByokProvider(env, tenantId, model))).isByok;
        if (!byok) model = profile.starterCreditModel ?? profile.defaultModel;
      }
    }
    const result = yield* Effect.result(decisionIo(async () => {
      const out = await runDecisionOnce(env, tenantId, { ...req, model: concreteModelId(model, env) } as DecisionEndpointRequest, signal, profile);
      return {
        ...out,
        model,
        host: decisionModelSpec(model)?.host ?? parsePiModelRef(model, env).provider,
        ...(failed.length ? { fallbackFrom: failed } : {}),
      } as DecisionEndpointResponse;
    }));
    if (Result.isSuccess(result)) return result.success;
    const api = extractApiError(result.failure);
    if (attempt >= fallbacks.length || signal?.aborted || !api || !FALLBACK_ELIGIBLE.has(api.code)) {
      return yield* Effect.fail(result.failure);
    }
    failed.push({ model, code: api.code, message: api.message });
  }
});

/** Host failures a caller's `fallbackModels` may cover; validation, billing and spend errors never fall back. */
const FALLBACK_ELIGIBLE = new Set([
  "model_error",
  "decision_model_unavailable",
  "decision_model_mismatch",
  "missing_provider_key",
  "model_cost_unresolved",
]);

function parseFallbackModels(req: DecisionCommonOptions): string[] {
  const raw = req.fallbackModels ?? req.fallback_models;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 3 || raw.some((m) => !isText(m) || !m.trim())) {
    throw new ApiError(400, "invalid_request", "`fallbackModels` must be a list of at most 3 model ids");
  }
  return raw.map((m) => m.trim());
}

function runDecisionOnce(
  env: Env,
  tenantId: string,
  req: DecisionEndpointRequest,
  signal?: AbortSignal,
  billing?: PlatformBilling | null,
): Promise<DecisionEndpointResponse> {
  if ("items" in req && req.items !== undefined) {
    return runStructuredBatchDecision(env, tenantId, req as StructuredDecisionBatchRequest, signal, billing);
  }
  if (("state" in req && req.state !== undefined) || ("questions" in req && req.questions !== undefined)) {
    return runStructuredDecision(env, tenantId, req as StructuredDecisionRequest, signal, billing);
  }
  return runLegacyDecisionClassifier(env, tenantId, req as DecisionRequest, signal, billing);
}
