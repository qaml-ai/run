import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { assertPlatformFunds, isInternalBilling, requestsDefaultModel, type PlatformBilling } from "./starter-credit.ts";
import { withFundingReport } from "./funding-guard.ts";
import { randomId } from "./crypto.ts";
import {
  calculatePiCostUsd,
  estimatePiCostUsd,
  isReasoningModel,
  assertPlatformModelPriced,
  assertModelCostResolved,
  mergeCostSource,
  owePendingModelCost,
  resolveTenantByokProvider,
  streamPiModel,
  warmOpenRouterPrice,
} from "./pi/models.ts";
import { assertModelNotRetired, concreteModelId, parsePiModelRef } from "./model-ids.ts";
import { canonicalDecisionModel, classifyWithJev, decisionModelSpec, requireWorkersAi, type JevResult } from "./decision-classifiers.ts";
import { modelErrorFromProvider } from "./pi/provider-errors.ts";
import { assertMockModelAllowed } from "./lib/runtime-env.ts";
import { mapWithConcurrency } from "./lib/reliable.ts";
import { logSettlementFailure, settleUsageNow } from "./settlement.ts";
import { assertByokInfraFunds, platformCreditReserve } from "./tenant/shared.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, estimateTokens, extractApiError, type CostSource, type Env, type ProviderCredentials } from "./types.ts";

/** Cloudflare Clef 2 on Workers AI is the default (see decision-classifiers.ts). */
export const DEFAULT_DECISION_MODEL_ID = "cloudflare/clef-2";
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

export type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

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

const onDecisionSpend = Symbol("onDecisionSpend");
type DecisionSpend = (model: string, costUsd: number) => void;

export interface DecisionCommonOptions {
  [onDecisionSpend]?: DecisionSpend;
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
 * The model a decision runs on: exactly the one named, else DEFAULT_DECISION_MODEL_ID (Cloudflare Clef 2).
 * A missing Workers AI binding fails with decision_model_unavailable. A Jev short id
 * (`typesafe/jev-1.14`) is its canonical `openrouter/typesafe/jev-1.14`. The one exception is a test runtime whose
 * DEFAULT_MODEL is a `mock/*` model (mock models are refused in production): decisions use it there too.
 */
export function resolveDecisionModel(env: Env, rawModel?: unknown): string {
  if (rawModel !== undefined) {
    if (typeof rawModel !== "string" || !rawModel.trim()) {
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

/** One System One classification via Workers AI or an OpenRouter key. */
async function runJev(
  env: Env,
  model: string,
  keyScope: string | null,
  prefetchedCredentials: Record<string, ProviderCredentials | null> | undefined,
  state: unknown,
  questions: Record<string, DecisionQuestion>,
  signal: AbortSignal | undefined,
): Promise<JevResult> {
  const canonical = canonicalDecisionModel(model)!;
  const isCloudflare = decisionModelSpec(canonical)?.host === "cloudflare";
  let authInput: Parameters<typeof classifyWithJev>[0];
  if (isCloudflare) {
    authInput = { canonicalModel: canonical, env, state, questions, ...(signal ? { signal } : {}) };
  } else {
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
    authInput = {
      canonicalModel: canonical,
      apiKey,
      ...(byok?.baseUrl ? { baseUrl: byok.baseUrl } : {}),
      ...(byok?.headers ? { headers: byok.headers } : {}),
      state,
      questions,
      ...(signal ? { signal } : {}),
    };
  }
  return mapDecisionHostError(signal, () => classifyWithJev(authInput));
}

/** A host failure is a 502 model_error with the provider's message; our own errors (unavailable, mismatch) stay. */
export async function mapDecisionHostError<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (signal?.aborted || err instanceof ApiError) throw err;
    const shape = modelErrorFromProvider(err instanceof Error ? err.message : String(err));
    throw new ApiError(502, shape.code, shape.message, shape.providerError ? { providerError: shape.providerError } : undefined);
  }
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ApiError(400, "invalid_request", `\`${field}\` must be a string`);
  return value.trim() || undefined;
}

export function validateCommonOptions(req: DecisionCommonOptions): {
  keyScope: string | null;
  actor: string | undefined;
  maxUsd: number | undefined;
} {
  const keyScope = optionalString(req.keyScope, "keyScope") ?? null;
  const actor = req.actor !== undefined && req.actor !== null
    ? optionalString(req.actor, "actor")
    : optionalString(req.subject, "subject");
  optionalString(req.bucket, "bucket");

  let maxUsd: number | undefined;
  if (req.maxUsd !== undefined) {
    if (typeof req.maxUsd !== "number" || !Number.isFinite(req.maxUsd) || req.maxUsd < 0) {
      throw new ApiError(400, "invalid_request", "`maxUsd` must be a non-negative finite number");
    }
    maxUsd = req.maxUsd;
  }

  return { keyScope, actor, maxUsd };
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
  if (typeof rawState === "string") {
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
    if (typeof stateText !== "string") {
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

function badDecisionRequest(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

function validateQuestion(qid: string, raw: unknown): DecisionQuestion {
  if (!qid.trim()) throw badDecisionRequest("Question IDs must be non-empty strings");
  if (!isPlainObject(raw)) throw badDecisionRequest(`Question '${qid}' must be an object`);
  if (typeof raw.instructions !== "string" || !raw.instructions.trim()) {
    throw badDecisionRequest(`Question '${qid}' must include non-empty string \`instructions\``);
  }
  const instructions = raw.instructions.trim();

  if (raw.type === "noul") {
    let criteria: { true?: string; false?: string } | undefined;
    if (raw.criteria !== undefined) {
      if (!isPlainObject(raw.criteria)) {
        throw badDecisionRequest(`Question '${qid}' noul \`criteria\` must be an object with optional \`true\`/\`false\` strings`);
      }
      if (raw.criteria.true !== undefined && typeof raw.criteria.true !== "string") {
        throw badDecisionRequest(`Question '${qid}' criteria.true must be a string`);
      }
      if (raw.criteria.false !== undefined && typeof raw.criteria.false !== "string") {
        throw badDecisionRequest(`Question '${qid}' criteria.false must be a string`);
      }
      criteria = {
        ...(raw.criteria.true !== undefined ? { true: raw.criteria.true } : {}),
        ...(raw.criteria.false !== undefined ? { false: raw.criteria.false } : {}),
      };
    }
    return { type: "noul", instructions, ...(criteria ? { criteria } : {}) };
  }

  if (raw.type === "choice") {
    if (!isPlainObject(raw.criteria)) {
      throw badDecisionRequest(`Question '${qid}' choice \`criteria\` must be an object mapping option keys to descriptions`);
    }
    const optionKeys = Object.keys(raw.criteria);
    if (optionKeys.length < 2) throw badDecisionRequest(`Question '${qid}' choice \`criteria\` must have at least 2 options`);
    if (optionKeys.length > MAX_CHOICE_CRITERIA) {
      throw badDecisionRequest(`Question '${qid}' choice \`criteria\` may have at most ${MAX_CHOICE_CRITERIA} options`);
    }
    const criteria: Record<string, string> = {};
    for (const opt of optionKeys) {
      if (!opt.trim()) throw badDecisionRequest(`Question '${qid}' choice option keys must be non-empty strings`);
      const desc = raw.criteria[opt];
      if (typeof desc !== "string") throw badDecisionRequest(`Question '${qid}' choice option '${opt}' description must be a string`);
      criteria[opt] = desc;
    }
    return { type: "choice", instructions, criteria };
  }

  if (raw.type === "score") {
    if (!Array.isArray(raw.criteria) || raw.criteria.length < 2) {
      throw badDecisionRequest(`Question '${qid}' score \`criteria\` must be an array of at least 2 strings`);
    }
    if (raw.criteria.length > MAX_SCORE_CRITERIA) {
      throw badDecisionRequest(`Question '${qid}' score \`criteria\` may have at most ${MAX_SCORE_CRITERIA} levels`);
    }
    const criteria: string[] = [];
    for (let i = 0; i < raw.criteria.length; i++) {
      if (typeof raw.criteria[i] !== "string") throw badDecisionRequest(`Question '${qid}' score criteria[${i}] must be a string`);
      criteria.push(raw.criteria[i] as string);
    }
    return { type: "score", instructions, criteria };
  }

  throw badDecisionRequest(`Question '${qid}' has invalid type; expected 'noul', 'choice', or 'score'`);
}

function validateQuestions(rawQuestions: unknown): {
  questions: Record<string, DecisionQuestion>;
  questionIds: string[];
} {
  if (!isPlainObject(rawQuestions)) throw badDecisionRequest("`questions` must be a non-empty object");
  const questionIds = Object.keys(rawQuestions);
  if (questionIds.length === 0) throw badDecisionRequest("`questions` must be a non-empty object");
  if (questionIds.length > MAX_QUESTIONS) throw badDecisionRequest(`\`questions\` may contain at most ${MAX_QUESTIONS} questions`);
  const questions: Record<string, DecisionQuestion> = {};
  for (const qid of questionIds) questions[qid] = validateQuestion(qid, rawQuestions[qid]);
  return { questions, questionIds };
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

function pickBestChoice(keys: string[], probabilities: Record<string, number>): { choice: string; confidence: number } {
  let choice = keys[0]!;
  let confidence = -1;
  for (const key of keys) {
    const p = probabilities[key] ?? 0;
    if (p > confidence) {
      confidence = p;
      choice = key;
    }
  }
  return { choice, confidence };
}

function buildChoiceAnswer(keys: string[], probsArr: number[]): Extract<DecisionAnswer, { type: "choice" }> {
  const probabilities: Record<string, number> = {};
  for (let i = 0; i < keys.length; i++) probabilities[keys[i]!] = probsArr[i]!;
  const { choice, confidence } = pickBestChoice(keys, probabilities);
  return { type: "choice", choice, confidence, probabilities };
}

function buildScoreAnswer(probabilities: number[]): Extract<DecisionAnswer, { type: "score" }> {
  const score = Number(probabilities.reduce((acc, p, i) => acc + i * p, 0).toFixed(6));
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
      answers[qid] = buildChoiceAnswer(keys, normalizeProbabilitiesArray(labelByKey.map((l) => rawScores[l] ?? 0)));
    } else {
      const levels = q.criteria.map((c, idx) => `${idx} ${c}`.trim());
      const rawScores = computeDeterministicScores(stateText, levels, q.instructions);
      answers[qid] = buildScoreAnswer(normalizeProbabilitiesArray(levels.map((l) => rawScores[l] ?? 0)));
    }
  }
  return answers;
}

function buildStructuredOutputSchema(
  questions: Record<string, DecisionQuestion>,
  questionIds: string[],
): Record<string, unknown> {
  const answerProps: Record<string, Record<string, unknown>> = {};
  for (const qid of questionIds) {
    const q = questions[qid]!;
    if (q.type === "noul") {
      answerProps[qid] = {
        type: "object",
        properties: {
          noul: { type: "number" },
        },
        required: ["noul"],
      };
    } else if (q.type === "choice") {
      const optionKeys = Object.keys(q.criteria);
      const optionProps: Record<string, Record<string, unknown>> = {};
      for (const opt of optionKeys) {
        optionProps[opt] = { type: "number" };
      }
      answerProps[qid] = {
        type: "object",
        properties: {
          probabilities: {
            type: "object",
            properties: optionProps,
            required: optionKeys,
          },
        },
        required: ["probabilities"],
      };
    } else {
      answerProps[qid] = {
        type: "object",
        properties: {
          probabilities: {
            type: "array",
            items: { type: "number" },
          },
        },
        required: ["probabilities"],
      };
    }
  }

  return {
    type: "object",
    properties: {
      answers: {
        type: "object",
        properties: answerProps,
        required: questionIds,
      },
    },
    required: ["answers"],
  };
}

function parseJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    // Strip markdown fences if a provider ignores strict JSON formatting
    const stripped = trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    if (!stripped) return null;
    try {
      const parsed = JSON.parse(stripped);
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
      const rawNum = typeof raw === "number" ? raw : isPlainObject(raw) && typeof raw.noul === "number" ? raw.noul : NaN;
      if (!Number.isFinite(rawNum)) throw answerMissing(qid, "noul probability");
      answers[qid] = { type: "noul", noul: clamp01(rawNum) };
    } else if (q.type === "choice") {
      const keys = Object.keys(q.criteria);
      const rawMap = isPlainObject(raw) && isPlainObject(raw.probabilities) ? raw.probabilities : null;
      const rawValues = keys.map((k) => (rawMap && typeof rawMap[k] === "number" ? (rawMap[k] as number) : NaN));
      if (!rawMap || !positiveSum(rawValues)) throw answerMissing(qid, "choice probabilities");
      answers[qid] = buildChoiceAnswer(keys, normalizeProbabilitiesArray(rawValues));
    } else {
      const len = q.criteria.length;
      const list = isPlainObject(raw) && Array.isArray(raw.probabilities) ? (raw.probabilities as unknown[]) : null;
      const rawValues = list && list.length === len ? list.map((v) => (typeof v === "number" ? v : NaN)) : [];
      if (rawValues.length !== len || !positiveSum(rawValues)) throw answerMissing(qid, "score probabilities");
      answers[qid] = buildScoreAnswer(normalizeProbabilitiesArray(rawValues));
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
  costSource?: CostSource;
}

interface SettlementContext {
  onSpend?: DecisionSpend;
  env: Env;
  tenantId: string;
  model: string;
  actor?: string;
  isByok: boolean;
  decisionId: string;
  surface?: "extraction";
}

interface DecisionContext extends SettlementContext {
  keyScope: string | null;
  prefetchedCredentials?: Record<string, ProviderCredentials | null>;
}

/** Runs mock, Jev, or streaming LLM evaluation with shared metering and pending-cost handling. */
async function runDecisionBackend<T>(params: {
  ctx: DecisionContext;
  signal?: AbortSignal;
  onUsage?: (usage: DecisionItemUsage) => void;
  est: { inputTokens: number; outputTokens: number };
  onMock: () => T;
  jevInput: () => { state: unknown; questions: Record<string, DecisionQuestion> };
  onJev: (jev: JevResult) => T;
  llmInput: () => { instructions: string; userContent: string; outputSchema: Record<string, unknown> };
  onLlm: (parsed: Record<string, unknown> | null) => T;
}): Promise<T & DecisionItemUsage> {
  const { ctx, signal, onUsage, est } = params;
  const { env, tenantId, model, keyScope, prefetchedCredentials, isByok, decisionId } = ctx;

  if (model === "mock" || model.startsWith("mock/")) {
    const out = params.onMock();
    const usage: DecisionItemUsage = { ...est, cacheReadTokens: 0, costUsd: calculatePiCostUsd(model, est.inputTokens, est.outputTokens, 0, 0) };
    onUsage?.(usage);
    return { ...out, ...usage };
  }

  if (canonicalDecisionModel(model)) {
    const { state, questions } = params.jevInput();
    const jev = await runJev(env, model, keyScope, prefetchedCredentials, state, questions, signal);
    const usage: DecisionItemUsage = {
      inputTokens: jev.inputTokens,
      outputTokens: jev.outputTokens,
      cacheReadTokens: 0,
      costUsd: jev.costUsd,
      ...(jev.costSource ? { costSource: jev.costSource } : {}),
    };
    onUsage?.(usage);
    return { ...params.onJev(jev), ...usage };
  }

  const { instructions, userContent, outputSchema } = params.llmInput();
  let rawText = "";
  let doneUsage: DecisionItemUsage | undefined;
  for await (const chunk of streamPiModel({
    env,
    tenantId,
    model,
    keyScope,
    prefetchedCredentials,
    instructions,
    messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
    outputSchema,
    ...(isReasoningModel(model) ? {} : { temperature: 0 }),
    signal,
    billingMode: isByok ? "byok" : "platform",
    runId: decisionId,
  })) {
    if (chunk.type === "text_delta") {
      rawText += chunk.delta;
    } else if (chunk.type === "metered" || chunk.type === "done") {
      // MONEY: `metered` is a billed failed response (#1441); `done` is the terminal message.
      if ((chunk.costPending || chunk.costUnknown) && !isByok) {
        await owePendingModelCost(env, tenantId, {
          refId: `cost:dec:${randomId("d", 8)}`,
          model: `${chunk.message.provider}/${chunk.message.model}`,
          generationId: chunk.costPending?.generationId ?? null,
          note: "POST /v2/decisions",
        });
      }
      const cacheReadTokens = chunk.cacheReadTokens ?? 0;
      const usage: DecisionItemUsage = {
        inputTokens: chunk.inputTokens,
        outputTokens: chunk.outputTokens,
        cacheReadTokens,
        costUsd: chunk.costUsd,
        ...(chunk.costSource ? { costSource: chunk.costSource } : {}),
      };
      onUsage?.(usage);
      if (chunk.type === "done") doneUsage = usage;
    }
  }

  if (!doneUsage) throw new ApiError(502, "model_error", "Decision model stream ended without a completion event");
  return { ...params.onLlm(parseJsonObject(rawText)), ...doneUsage };
}

async function evaluateStructuredItem(params: {
  ctx: DecisionContext;
  item: ValidatedDecisionItem;
  signal?: AbortSignal;
  onUsage?: (usage: DecisionItemUsage) => void;
}): Promise<{
  answers: Record<string, DecisionAnswer>;
} & DecisionItemUsage> {
  const { ctx, item, signal, onUsage } = params;
  return runDecisionBackend({
    ctx,
    signal,
    onUsage,
    est: estimateStructuredItemTokens(item),
    onMock: () => ({ answers: computeDeterministicStructuredAnswers(item.stateText, item.questions, item.questionIds) }),
    jevInput: () => ({ state: item.stateForPrompt, questions: item.questions }),
    onJev: (jev) => ({ answers: jev.answers }),
    llmInput: () => ({
      instructions: STRUCTURED_SYSTEM_PROMPT,
      userContent: JSON.stringify({
        questions: formatQuestionsForPrompt(item.questions, item.questionIds),
        state: item.stateForPrompt,
      }),
      outputSchema: buildStructuredOutputSchema(item.questions, item.questionIds),
    }),
    onLlm: (parsed) => {
      if (!parsed) throw new ApiError(502, "decision_failed", "Decision model returned invalid JSON");
      return { answers: normalizeStructuredAnswers(parsed, item.questions, item.questionIds) };
    },
  });
}

export async function platformBudgetUsd(
  env: Env, tenantId: string, model: string, surface: "decision" | "extraction",
  maxUsd?: number, billing?: PlatformBilling | null,
): Promise<number | undefined> {
  const profile = billing ?? await getTenantStub(env, tenantId).getProfile();
  const available = await withFundingReport(env, { tenantId, model, billing: "platform", surface },
    () => assertPlatformFunds(profile, model, Boolean(platformCreditReserve(env, tenantId))));
  return Number.isFinite(available) ? Math.min(maxUsd ?? available, available) : maxUsd;
}

export function checkEstimatedCost(estimated: number, budgetUsd: number, message: string): void {
  if (estimated > budgetUsd) throw new ApiError(402, "spend_limit", message);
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
  if (resolved.isByok && !platformCreditReserve(env, tenantId)) await assertByokInfraFunds(env, tenantId, billing?.balanceUsd);
  const budgetUsd = resolved.isByok ? maxUsd : await platformBudgetUsd(env, tenantId, model, "decision", maxUsd, billing);
  assertPlatformModelPriced(model, resolved.isByok, env);
  await assertModelCostResolved(env, tenantId, model, resolved.isByok);
  return {
    isByok: resolved.isByok,
    budgetUsd,
    prefetchedCredentials: {
      [ref.provider]: resolved.prefetchedProvider?.credentials ?? null,
    },
  };
}

/** A decision call's id: its settlement is `dec:<id>`, and its model calls' analytics carry it as the run id. */
export function decisionId(): string {
  return randomId("d", 8);
}

async function settleDecisionUsage(params: {
  env: Env;
  tenantId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  costSource?: CostSource;
  actor?: string;
  isByok: boolean;
  refId: string;
  source: string;
  /** Metered provider responses the charge covers (a batch's items); one when omitted. */
  responseCount?: number;
}): Promise<void> {
  const { env, tenantId, model, inputTokens, outputTokens, cacheReadTokens, costUsd, costSource, actor, isByok } =
    params;
  if (costUsd <= 0 && inputTokens <= 0 && outputTokens <= 0) return;
  // MONEY: the decision response is the terminal state; it is not sent until TenantDO acknowledged the charge.
  // One refId for every inline attempt, so a retry can never charge twice.
  // A BYOK decision paid its provider directly and used no VM time: the platform-paid amount is $0
  // (the catalog cost stays in the response for the caller's information), and usage is recorded as own-key.
  await settleUsageNow(env, tenantId, {
    refId: params.refId,
    ...(params.responseCount !== undefined ? { responseCount: params.responseCount } : {}),
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    vmMs: 0,
    costUsd: isByok ? 0 : costUsd,
    ...(costSource ? { costSource } : {}),
    note: params.source,
    ...(actor ? { actor } : {}),
    ...(isByok ? { byok: true } : {}),
  }, params.source);
}

async function prepareDecisionContext(
  env: Env,
  tenantId: string,
  req: DecisionCommonOptions,
  billing: PlatformBilling | null | undefined,
  estimateTokensFn: () => { inputTokens: number; outputTokens: number },
  budgetMessage = "Estimated decision cost exceeds available budget",
): Promise<DecisionContext> {
  const { keyScope, actor, maxUsd } = validateCommonOptions(req);
  const model = resolveDecisionModel(env, req.model);
  const { isByok, prefetchedCredentials, budgetUsd } = await resolveProviderContext(env, tenantId, model, keyScope, billing, maxUsd);
  if (budgetUsd !== undefined) {
    const concrete = concreteModelId(model, env);
    await warmOpenRouterPrice(concrete);
    const est = estimateTokensFn();
    checkEstimatedCost(estimatePiCostUsd(concrete, est.inputTokens, est.outputTokens), budgetUsd, budgetMessage);
  }
  return { env, tenantId, model, keyScope, actor, isByok, prefetchedCredentials, decisionId: decisionId(), onSpend: req[onDecisionSpend] };
}

/** Runs a decision body and settles any recorded usage once in `finally` (rethrowing settlement errors on success, logging `settlement_dropped` on failure). */
export async function withDecisionSettlement<T>(
  ctx: SettlementContext,
  fn: (recordUsage: (usage: DecisionItemUsage, responseCount?: number) => void) => Promise<T>,
): Promise<T> {
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let costUsd = 0;
  let costSource: CostSource | undefined;
  let responses: number | undefined;
  let succeeded = false;
  try {
    const out = await fn((u, responseCount) => {
      hasUsage = true;
      inputTokens += u.inputTokens;
      outputTokens += u.outputTokens;
      cacheReadTokens += u.cacheReadTokens;
      costUsd += u.costUsd;
      costSource = mergeCostSource(costSource, u.costSource);
      if (responseCount !== undefined) responses = (responses ?? 0) + responseCount;
    });
    succeeded = true;
    return out;
  } finally {
    const settledCostUsd = responses !== undefined ? Number(costUsd.toFixed(8)) : costUsd;
    if (hasUsage && (settledCostUsd > 0 || inputTokens > 0 || outputTokens > 0)) {
      const source = ctx.surface === "extraction" ? "codemode camelrun.extract" : "POST /v2/decisions";
      const refId = `${ctx.surface === "extraction" ? "ext" : "dec"}:${ctx.decisionId}`;
      const settle = settleDecisionUsage({
        env: ctx.env,
        tenantId: ctx.tenantId,
        model: ctx.model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        costUsd: settledCostUsd,
        ...(costSource ? { costSource } : {}),
        actor: ctx.actor,
        isByok: ctx.isByok,
        refId,
        source,
        ...(responses !== undefined ? { responseCount: responses } : {}),
      });
      // MONEY: decisions settle separately. Include even a metered invalid answer in the enclosing budget.
      if (succeeded) {
        await settle;
      } else {
        await settle.catch((error: unknown) => {
          logSettlementFailure({
            event: "settlement_dropped",
            source,
            tenantId: ctx.tenantId,
            refId,
            costUsd: ctx.isByok ? 0 : settledCostUsd,
            error,
            analytics: ctx.env.ANALYTICS,
          });
        });
      }
      ctx.onSpend?.(ctx.model, settledCostUsd);
    }
  }
}

async function runLegacyDecisionClassifier(
  env: Env,
  tenantId: string,
  req: DecisionRequest,
  signal?: AbortSignal,
  billing?: PlatformBilling | null,
): Promise<DecisionResponse> {
  if (typeof req.input !== "string" || !req.input.trim()) {
    throw new ApiError(400, "invalid_request", "`input` must be a non-empty string");
  }
  if (!Array.isArray(req.choices) || req.choices.length === 0) {
    throw new ApiError(400, "invalid_request", "`choices` must be a non-empty array of strings");
  }
  const choices = req.choices.map((c) => String(c).trim()).filter(Boolean);
  if (choices.length === 0) {
    throw new ApiError(400, "invalid_request", "`choices` must contain at least one valid string");
  }

  const est = { inputTokens: estimateTokens(req.input) + estimateTokens(req.instructions ?? ""), outputTokens: 16 };
  const ctx = await prepareDecisionContext(env, tenantId, req, billing, () => est);

  const result = await withDecisionSettlement(ctx, (recordUsage) =>
    runDecisionBackend({
      ctx,
      signal,
      onUsage: recordUsage,
      est,
      onMock: () => ({ scores: computeDeterministicScores(req.input, choices, req.instructions) }),
      jevInput: () => ({
        state: { input: req.input },
        questions: {
          choice: {
            type: "choice",
            instructions: req.instructions || "Classify the input into exactly one of the allowed choices.",
            criteria: Object.fromEntries(choices.map((c) => [c, c])),
          },
        },
      }),
      onJev: (jev) => {
        const answer = jev.answers.choice;
        if (answer?.type !== "choice") throw new ApiError(502, "model_error", "System One API returned no choice answer");
        return { scores: normalizeScoreMap(answer.probabilities, choices) };
      },
      llmInput: () => {
        const props: Record<string, Record<string, unknown>> = {};
        for (const c of choices) props[c] = { type: "number" };
        return {
          instructions: [
            req.instructions || "Classify the input into exactly one of the allowed choices.",
            `Allowed choices: ${JSON.stringify(choices)}. Return calibrated probabilities summing to 1.0 in 'scores'.`,
          ].join("\n"),
          userContent: req.input,
          outputSchema: {
            type: "object",
            properties: { choice: { type: "string", enum: choices }, scores: { type: "object", properties: props, required: choices } },
            required: ["choice", "scores"],
          },
        };
      },
      onLlm: (parsed) => {
        // Only the model's own scores count: no made-up or uniform probabilities when they are missing.
        const rawScores = parsed?.scores && isPlainObject(parsed.scores) ? parsed.scores : null;
        const values = choices.map((c) => (rawScores && typeof rawScores[c] === "number" ? (rawScores[c] as number) : NaN));
        if (!rawScores || !positiveSum(values)) {
          throw new ApiError(502, "decision_answer_missing", "The decision model returned no scores for the choices");
        }
        return { scores: normalizeScoreMap(rawScores, choices) };
      },
    }),
  );

  const { choice, confidence } = pickBestChoice(choices, result.scores);
  return { choice, confidence, scores: result.scores, costUsd: result.costUsd };
}

async function runStructuredDecision(
  env: Env,
  tenantId: string,
  req: StructuredDecisionRequest,
  signal?: AbortSignal,
  billing?: PlatformBilling | null,
): Promise<StructuredDecisionResponse> {
  const startedAt = Date.now();
  const item = validateDecisionItem(req);
  const ctx = await prepareDecisionContext(env, tenantId, req, billing, () => estimateStructuredItemTokens(item));
  const out = await withDecisionSettlement(ctx, (recordUsage) =>
    evaluateStructuredItem({ ctx, item, signal, onUsage: recordUsage }),
  );
  return {
    model: ctx.model,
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
    throw new ApiError(400, "invalid_request", "Specify either `items` or `state` + `questions`, not both");
  }
  if (!Array.isArray(req.items) || req.items.length === 0) {
    throw new ApiError(400, "invalid_request", "`items` must be a non-empty array");
  }
  if (req.items.length > MAX_BATCH_ITEMS) {
    throw new ApiError(400, "invalid_request", `\`items\` may contain at most ${MAX_BATCH_ITEMS} items`);
  }

  const validatedCache = new Array<ValidatedDecisionItem | undefined>(req.items.length);
  const ctx = await prepareDecisionContext(
    env,
    tenantId,
    req,
    billing,
    () => {
      let inputTokens = 0;
      let outputTokens = 0;
      for (let i = 0; i < req.items.length; i++) {
        try {
          const validated = validateDecisionItem(req.items[i]);
          validatedCache[i] = validated;
          const est = estimateStructuredItemTokens(validated);
          inputTokens += est.inputTokens;
          outputTokens += est.outputTokens;
        } catch {
          // Invalid items will return per-item errors and are not billed
        }
      }
      return { inputTokens, outputTokens };
    },
    "Estimated decision batch cost exceeds available budget",
  );
  // A missing binding affects the whole batch. Let the request's fallback loop choose another host.
  const spec = decisionModelSpec(ctx.model);
  if (spec?.host === "cloudflare") requireWorkersAi(env, spec.wireId);

  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  const results = await withDecisionSettlement(ctx, (recordUsage) =>
    mapWithConcurrency(req.items, BATCH_CONCURRENCY, async (rawItem, index): Promise<StructuredBatchItemResult> => {
      if (signal?.aborted) return { error: { message: "Request was aborted" } };
      try {
        const validated = validatedCache[index] ?? validateDecisionItem(rawItem);
        const evaluated = await evaluateStructuredItem({
          ctx,
          item: validated,
          signal,
          onUsage: (u) => {
            totalInputTokens += u.inputTokens;
            totalOutputTokens += u.outputTokens;
            totalCostUsd += u.costUsd;
            // Every metered provider response, an item whose output then fails validation included (#1441).
            recordUsage(u, 1);
          },
        });
        return {
          answers: evaluated.answers,
          usage: { inputTokens: evaluated.inputTokens, outputTokens: evaluated.outputTokens },
          costUsd: evaluated.costUsd,
        };
      } catch (err) {
        const api = extractApiError(err);
        const message = api?.message ?? (err instanceof Error ? err.message : String(err));
        return { error: { ...(api ? { code: api.code } : {}), message } };
      }
    }),
  );

  return {
    model: ctx.model,
    results,
    usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
    costUsd: Number(totalCostUsd.toFixed(8)),
    ms: Date.now() - startedAt,
  };
}

/** The script supplies the decision payload. Only its host supplies the account, actor and key scope. */
export function runCodemodeDecision(
  env: Env, tenantId: string, input: unknown, keyScope: string | null | undefined, actor: string | null | undefined,
  signal: AbortSignal | undefined, onSpend: DecisionSpend,
): Promise<DecisionEndpointResponse> {
  if (!isPlainObject(input)) throw new ApiError(400, "invalid_request", "Expected a decision request object");
  const req = {
    ...input, keyScope: keyScope ?? undefined, actor: actor ?? undefined, subject: undefined, [onDecisionSpend]: onSpend,
  };
  for (const model of [input.model, ...parseFallbackModels(input)]) {
    if (model !== undefined && (typeof model !== "string" || !canonicalDecisionModel(model))) {
      throw new ApiError(400, "invalid_request", "Use a Clef or Jev decision model");
    }
  }
  return runDecisionClassifier(env, tenantId, req as DecisionEndpointRequest, withDeadline(EGRESS_DEADLINES.decisionsMs, signal));
}

export async function runDecisionClassifier(
  env: Env,
  tenantId: string,
  req: DecisionEndpointRequest,
  signal?: AbortSignal,
): Promise<DecisionEndpointResponse> {
  if (!isPlainObject(req)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  const fallbacks = parseFallbackModels(req as DecisionCommonOptions);
  // The caller's model and every fallback it listed are checked up front: a retired one is refused with
  // model_retired before any call, rather than tried, failed and skipped over to the next.
  for (const m of [req.model, ...fallbacks]) {
    if (typeof m === "string" && (!m.trim() || !requestsDefaultModel(m))) assertModelNotRetired(resolveDecisionModel(env, m), env);
  }
  const failed: NonNullable<DecisionServedBy["fallbackFrom"]> = [];
  for (let attempt = 0; ; attempt++) {
    const raw = attempt === 0 ? req.model : fallbacks[attempt - 1];
    const wantsDefault = raw === undefined || (typeof raw === "string" && raw.trim() !== "" && requestsDefaultModel(raw));
    const profile = wantsDefault ? await getTenantStub(env, tenantId).getProfile() : undefined;
    const starterOnly = profile && profile.balanceUsd <= 0 && profile.starterCreditUsd > 0 && !isInternalBilling(profile, !!platformCreditReserve(env, tenantId));
    let model = resolveDecisionModel(env, raw);
    // Decisions retain their original starter/platform alias and their independent omitted-model default.
    if (wantsDefault && raw !== undefined) {
      model = starterOnly ? profile.starterCreditModel ?? profile.defaultModel
        : profile?.platformDefaultModel ?? profile?.defaultModel ?? model;
    } else if (starterOnly && !validateCommonOptions(req).keyScope) {
      const byok = decisionModelSpec(model)?.host !== "cloudflare" && (await resolveTenantByokProvider(env, tenantId, model)).isByok;
      if (!byok) model = profile.starterCreditModel ?? profile.defaultModel;
    }
    try {
      const out = await runDecisionOnce(env, tenantId, { ...req, model: concreteModelId(model, env) } as DecisionEndpointRequest, signal, profile);
      return {
        ...out,
        model,
        host: decisionModelSpec(model)?.host ?? parsePiModelRef(model, env).provider,
        ...(failed.length ? { fallbackFrom: failed } : {}),
      } as DecisionEndpointResponse;
    } catch (err) {
      const api = extractApiError(err);
      if (attempt >= fallbacks.length || signal?.aborted || !api || !FALLBACK_ELIGIBLE.has(api.code)) throw err;
      failed.push({ model, code: api.code, message: api.message });
    }
  }
}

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
  if (!Array.isArray(raw) || raw.length > 3 || raw.some((m) => typeof m !== "string" || !m.trim())) {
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
