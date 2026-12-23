/** Validate eval sets and grade trial answers without running a command or calling a model. */

import { assertModelNotRetired } from "../model-ids.ts";
import { apiError } from "../lib/error-codes.ts";
import {
  MAX_VERIFY_COMMAND_BYTES,
  MAX_VERIFY_ENV_VARS,
  MAX_VERIFY_TIMEOUT_S,
  type RunVerification,
  type RunVerifySpec,
} from "../lib/run-verify.ts";
import { validEnvName } from "../lib/sandbox-env.ts";
import {
  MAX_OUTCOME_RUBRIC_CHARS,
  OUTCOME_GRADER_SYSTEM_PROMPT,
  outcomeGraderPrompt,
  parseVerdict,
} from "../pi/outcome-grader.ts";
import { gradeAnswer, parseStructuredAnswer } from "../pi/output-grader.ts";
import {
  EVAL_JUDGE_MAX_ANSWER_CHARS,
  EVAL_MAX_CASE_BYTES,
  EVAL_MAX_CASES,
  EVAL_MAX_GRADERS,
  GRADER_TYPES,
  type EvalCase,
  type EvalCaseExpected,
  type EvalSetInput,
  type GraderResult,
  type GraderSpec,
  type GraderType,
  type LlmGrader,
} from "./types.ts";

export const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function assertEvalSlug(raw: unknown): string {
  if (typeof raw !== "string" || !SLUG_RE.test(raw)) {
    throw apiError("invalid_request", "Eval set slug must be 1-100 of [A-Za-z0-9._-], starting with a letter or digit");
  }
  return raw;
}

const GRADER_FIELDS: Record<GraderType, readonly string[]> = {
  exact: ["value", "caseSensitive", "trim"],
  contains: ["value", "caseSensitive"],
  not_contains: ["value", "caseSensitive"],
  regex: ["pattern", "flags"],
  json_match: ["path", "equals"],
  output_schema: ["schema"],
  tool_call: ["name", "status"],
  code: ["command", "timeoutSeconds", "env", "cwd"],
  llm: ["rubric", "judge", "passThreshold"],
};
const COMMON_FIELDS = ["type", "id", "weight", "required"];
const GRADER_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const CASE_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const JSON_PATH = /^(?:[^.[\]\s]+|\[\d+\])(?:\.[^.[\]\s]+|\[\d+\])*$/;
const encoder = new TextEncoder();

function invalid(field: string, message: string): never {
  throw apiError("invalid_request", `${field} ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(field, "must be a plain object");
  return value;
}

function checkKeys(value: Record<string, unknown>, field: string, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(field ? `${field}.${key}` : key, "is not a recognized field");
  }
}

function optionalString(value: unknown, field: string, max?: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalid(field, "must be a string");
  if (max !== undefined && value.length > max) invalid(field, `must be at most ${max} characters`);
  return value;
}

function checkBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") invalid(field, "must be a boolean");
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function validateCode(g: Record<string, unknown>, field: string): void {
  if (!isNonEmptyString(g.command) || g.command.includes("\0") || encoder.encode(g.command).length > MAX_VERIFY_COMMAND_BYTES) {
    invalid(`${field}.command`, `must be a non-empty command of at most ${MAX_VERIFY_COMMAND_BYTES} bytes`);
  }
  if (g.timeoutSeconds !== undefined && (!inRange(g.timeoutSeconds, 1, MAX_VERIFY_TIMEOUT_S) || !Number.isInteger(g.timeoutSeconds))) {
    invalid(`${field}.timeoutSeconds`, `must be an integer from 1 to ${MAX_VERIFY_TIMEOUT_S}`);
  }
  if (g.env !== undefined) {
    const entries = Object.entries(object(g.env, `${field}.env`));
    if (entries.length > MAX_VERIFY_ENV_VARS) invalid(`${field}.env`, `must have at most ${MAX_VERIFY_ENV_VARS} variables`);
    for (const [name, value] of entries) {
      if (!validEnvName(name)) invalid(`${field}.env.${name}`, "is not an allowed environment variable name");
      if (typeof value !== "string" || value.includes("\0")) invalid(`${field}.env.${name}`, "must be a string without NUL");
    }
  }
  if (g.cwd !== undefined && (typeof g.cwd !== "string" || !g.cwd.startsWith("/") || g.cwd.includes("\0"))) {
    invalid(`${field}.cwd`, "must be an absolute path");
  }
}

function validateJudge(g: Record<string, unknown>, field: string): void {
  if (!isNonEmptyString(g.rubric) || g.rubric.length > MAX_OUTCOME_RUBRIC_CHARS) {
    invalid(`${field}.rubric`, `must be a non-empty string of at most ${MAX_OUTCOME_RUBRIC_CHARS} characters`);
  }
  if (!isPlainObject(g.judge) || !isNonEmptyString(g.judge.model)) {
    invalid(`${field}.judge.model`, "must be a non-empty string. A judge model is required and never implied");
  }
  assertModelNotRetired(g.judge.model);
  checkKeys(g.judge, `${field}.judge`, ["model"]);
  if (g.passThreshold !== undefined && !inRange(g.passThreshold, 0, 1)) {
    invalid(`${field}.passThreshold`, "must be a number from 0 to 1");
  }
}

function validateGrader(g: Record<string, unknown>, field: string, type: GraderType): void {
  checkKeys(g, field, [...COMMON_FIELDS, ...GRADER_FIELDS[type]]);
  switch (type) {
    case "exact":
      optionalString(g.value, `${field}.value`);
      checkBoolean(g.trim, `${field}.trim`);
      checkBoolean(g.caseSensitive, `${field}.caseSensitive`);
      break;
    case "contains":
    case "not_contains":
      if (typeof g.value !== "string" || !g.value.length) invalid(`${field}.value`, "must be a non-empty string");
      checkBoolean(g.caseSensitive, `${field}.caseSensitive`);
      break;
    case "regex": {
      const flags = optionalString(g.flags, `${field}.flags`);
      if (flags !== undefined && /[^gimsuy]/.test(flags)) invalid(`${field}.flags`, "must use only gimsuy");
      if (flags !== undefined && new Set(flags).size !== flags.length) invalid(`${field}.flags`, "must not repeat flags");
      if (typeof g.pattern !== "string") invalid(`${field}.pattern`, "must be a string");
      try {
        new RegExp(g.pattern, flags);
      } catch {
        invalid(`${field}.pattern`, "must compile as a regular expression");
      }
      break;
    }
    case "json_match": {
      const path = optionalString(g.path, `${field}.path`);
      if (path !== undefined && !JSON_PATH.test(path)) invalid(`${field}.path`, "must be a dot/bracket path such as a.b[0].c");
      break;
    }
    case "output_schema":
      object(g.schema, `${field}.schema`);
      break;
    case "tool_call":
      if (!isNonEmptyString(g.name)) invalid(`${field}.name`, "must be a non-empty tool name");
      if (g.status !== "ok" && g.status !== "failed" && g.status !== "absent") invalid(`${field}.status`, "must be ok, failed or absent");
      break;
    case "code":
      validateCode(g, field);
      break;
    case "llm":
      validateJudge(g, field);
      break;
  }
}

export function normalizeGraders(raw: unknown, field: string): GraderSpec[] {
  if (!Array.isArray(raw)) invalid(field, "must be an array");
  if (raw.length > EVAL_MAX_GRADERS) invalid(field, `must have at most ${EVAL_MAX_GRADERS} graders`);
  const ids = new Set<string>();
  let hasCode = false;
  const graders = Array.from(raw, (item, index) => {
    const path = `${field}[${index}]`;
    const g = object(item, path);
    const type = GRADER_TYPES.find((candidate) => candidate === g.type);
    if (!type) invalid(`${path}.type`, `must be one of ${GRADER_TYPES.join(", ")}`);
    validateGrader(g, path, type);
    const { id, weight = 1, required = true } = g;
    if (!inRange(weight, 0, 100)) invalid(`${path}.weight`, "must be a number from 0 to 100");
    if (typeof required !== "boolean") invalid(`${path}.required`, "must be a boolean");
    if (type === "code") {
      if (hasCode) invalid(path, "is a second code grader. Only one code grader is allowed");
      hasCode = true;
    }
    if (id !== undefined) {
      if (typeof id !== "string" || !GRADER_ID.test(id)) {
        invalid(`${path}.id`, "must be 1 to 64 letters, digits, underscores, dots, or hyphens");
      }
      if (ids.has(id)) invalid(`${path}.id`, "must be unique within the grader list");
      ids.add(id);
    }
    return { ...g, type, id, weight, required } as GraderSpec;
  });

  // Reserve explicit IDs first so a generated ID cannot take one from a later grader.
  const counts = new Map<GraderType, number>();
  for (const g of graders) {
    let number = (counts.get(g.type) ?? 0) + 1;
    if (g.id === undefined) {
      let id = number === 1 ? g.type : `${g.type}-${number}`;
      while (ids.has(id)) id = `${g.type}-${++number}`;
      g.id = id;
      ids.add(id);
    }
    counts.set(g.type, number);
  }
  return graders;
}

function normalizeCase(item: unknown, field: string): EvalCase {
  const raw = object(item, field);
  checkKeys(raw, field, ["id", "input", "expected", "graders", "tags", "source"]);
  if (typeof raw.id !== "string" || !CASE_ID.test(raw.id)) {
    invalid(`${field}.id`, "must be 1 to 128 letters, digits, underscores, dots, or hyphens");
  }
  const input = object(raw.input, `${field}.input`);
  checkKeys(input, `${field}.input`, ["prompt"]);
  if (!isNonEmptyString(input.prompt)) invalid(`${field}.input.prompt`, "must be a non-empty string");
  const c: EvalCase = { id: raw.id, input: { prompt: input.prompt } };
  if (raw.source !== undefined) {
    const source = object(raw.source, `${field}.source`);
    checkKeys(source, `${field}.source`, ["agentId", "runId", "turn"]);
    const { agentId, runId, turn } = source;
    if (!isNonEmptyString(agentId) || !isNonEmptyString(runId) || typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1) {
      invalid(`${field}.source`, "requires agentId, runId and a positive turn");
    }
    c.source = { agentId, runId, turn };
  }
  if (raw.expected !== undefined) {
    const expected = object(raw.expected, `${field}.expected`);
    checkKeys(expected, `${field}.expected`, ["text", "output"]);
    optionalString(expected.text, `${field}.expected.text`);
    c.expected = expected as EvalCaseExpected;
  }
  if (raw.graders !== undefined) c.graders = normalizeGraders(raw.graders, `${field}.graders`);
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.length > 20) invalid(`${field}.tags`, "must be an array of at most 20 tags");
    c.tags = Array.from(raw.tags, (tag, index) => {
      if (typeof tag !== "string" || tag.length > 64) invalid(`${field}.tags[${index}]`, "must be a string of at most 64 characters");
      return tag;
    });
  }
  let json: string;
  try {
    json = JSON.stringify(c);
  } catch {
    invalid(field, "must be serializable as JSON");
  }
  if (encoder.encode(json).length > EVAL_MAX_CASE_BYTES) invalid(field, `must be at most ${EVAL_MAX_CASE_BYTES} bytes as JSON`);
  return c;
}

export function normalizeEvalSetInput(raw: unknown): EvalSetInput {
  const body = object(raw, "body");
  checkKeys(body, "", ["name", "description", "defaults", "cases"]);
  // null reads as absent, so a set read back from GET can be PUT as it is.
  const name = optionalString(body.name ?? undefined, "name", 200);
  const description = optionalString(body.description ?? undefined, "description", 2000);
  const rawDefaults = body.defaults === undefined ? {} : object(body.defaults, "defaults");
  checkKeys(rawDefaults, "defaults", ["graders"]);
  const defaults = { graders: rawDefaults.graders === undefined ? [] : normalizeGraders(rawDefaults.graders, "defaults.graders") };
  if (!Array.isArray(body.cases) || body.cases.length < 1 || body.cases.length > EVAL_MAX_CASES) {
    invalid("cases", `must be an array of 1 to ${EVAL_MAX_CASES} cases`);
  }
  const ids = new Set<string>();
  const cases = Array.from(body.cases, (item, index) => {
    const field = `cases[${index}]`;
    const c = normalizeCase(item, field);
    if (ids.has(c.id)) invalid(`${field}.id`, "must be unique within the eval set");
    ids.add(c.id);
    if (!effectiveGraders(defaults, c).length) invalid(`${field}.graders`, `requires at least one effective grader for case "${c.id}"`);
    return c;
  });
  return { ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }), defaults, cases };
}

export function effectiveGraders(defaults: { graders: GraderSpec[] }, c: EvalCase): GraderSpec[] {
  return c.graders?.length ? c.graders : defaults.graders;
}

export function codeVerifySpec(graders: GraderSpec[]): RunVerifySpec | null {
  const code = graders.find((g) => g.type === "code");
  if (!code) return null;
  const { command, timeoutSeconds, env, cwd } = code;
  return {
    command,
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

export interface TrialAnswer {
  text: string;
  output: unknown;
  calls?: { name: string; ok: boolean; turn?: number }[];
  verification?: RunVerification | null;
}

function result(
  g: GraderSpec,
  status: GraderResult["status"],
  explanation?: string,
  score = status === "pass" ? 1 : 0,
  costUsd?: number,
): GraderResult {
  return {
    id: g.id ?? g.type,
    type: g.type,
    status,
    score,
    required: g.required ?? true,
    weight: g.weight ?? 1,
    ...(explanation === undefined ? {} : { explanation: explanation.slice(0, 500) }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

export function graderError(g: GraderSpec, message: string, costUsd?: number): GraderResult {
  return result(g, "error", message, 0, costUsd);
}

function checked(g: GraderSpec, pass: boolean, failure: string): GraderResult {
  return pass ? result(g, "pass") : result(g, "fail", failure);
}

function atPath(value: unknown, path: string | undefined): unknown {
  if (path === undefined) return value;
  const segments = path.matchAll(/([^.[\]]+)|\[(\d+)\]/g);
  for (const [, property, index] of segments) {
    if (value === null || typeof value !== "object") return undefined;
    if (index !== undefined && !Array.isArray(value)) return undefined;
    const key = index === undefined ? property! : index.replace(/^0+(?=\d)/, "");
    if (!Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
  } else if (!isPlainObject(a) || !isPlainObject(b)) {
    return false;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]));
}

function scoreField(value: unknown): number | undefined {
  if (!isPlainObject(value) || !Object.hasOwn(value, "score")) return undefined;
  return inRange(value.score, 0, 1) ? value.score : undefined;
}

function verificationScore(stdout: string | undefined): number | undefined {
  const lines = stdout?.trimEnd().split("\n");
  if (!lines?.length) return undefined;
  try {
    return scoreField(JSON.parse(lines[lines.length - 1]!));
  } catch {
    return undefined;
  }
}

export function gradeDeterministic(
  g: Exclude<GraderSpec, LlmGrader>,
  answer: TrialAnswer,
  expected: EvalCaseExpected | undefined,
): GraderResult {
  try {
    switch (g.type) {
      case "exact": {
        let target = g.value ?? expected?.text;
        if (target === undefined) return graderError(g, "no value and no expected.text");
        let text = answer.text;
        if (g.trim !== false) {
          text = text.trim();
          target = target.trim();
        }
        if (g.caseSensitive === false) {
          text = text.toLowerCase();
          target = target.toLowerCase();
        }
        return checked(g, text === target, "text did not match exactly");
      }
      case "contains":
      case "not_contains": {
        const text = g.caseSensitive === false ? answer.text.toLowerCase() : answer.text;
        const value = g.caseSensitive === false ? g.value.toLowerCase() : g.value;
        const found = text.includes(value);
        return g.type === "contains"
          ? checked(g, found, "text did not contain the value")
          : checked(g, !found, "text contained the excluded value");
      }
      case "regex":
        return checked(g, new RegExp(g.pattern, g.flags).test(answer.text), "text did not match the pattern");
      case "json_match": {
        const hasEquals = Object.hasOwn(g, "equals");
        if (!hasEquals && expected?.output === undefined) return graderError(g, "no equals and no expected.output");
        const parsed = answer.output == null ? parseStructuredAnswer(answer.text) : { ok: true as const, value: answer.output };
        if (!parsed.ok) return result(g, "fail", "answer was not valid JSON");
        const value = atPath(parsed.value, g.path);
        const target = hasEquals ? g.equals : atPath(expected?.output, g.path);
        if (value === undefined || (!hasEquals && target === undefined)) return result(g, "fail", "JSON path was missing");
        return checked(g, jsonEqual(value, target), "JSON value did not match");
      }
      case "output_schema": {
        const text = answer.output == null ? answer.text : JSON.stringify(answer.output);
        if (text === undefined) return graderError(g, "structured output could not be serialized");
        const grade = gradeAnswer(text, g.schema);
        if (grade.status === "valid") return result(g, "pass");
        const explanation = grade.errors.join("; ");
        return grade.status === "invalid" ? result(g, "fail", explanation) : graderError(g, explanation);
      }
      case "tool_call": {
        if (!answer.calls) return graderError(g, "tool_call requires a recorded trial");
        const calls = answer.calls.filter(call => call.name === g.name);
        const pass = g.status === "absent" ? !calls.length : calls.some(call => call.ok === (g.status === "ok"));
        const grade = checked(g, pass, `Expected ${g.name} (${g.status}) in replay`);
        if (!pass && calls[0]?.turn) grade.turn = calls[0].turn;
        return grade;
      }
      case "code": {
        const verification = answer.verification;
        if (!verification) return graderError(g, "no verification result");
        const { status, error, stdout } = verification;
        if (status === "error" || status === "running") return graderError(g, error?.message ?? `verification is ${status}`);
        const score = verificationScore(stdout);
        if (status === "passed") return result(g, "pass", undefined, score);
        return result(g, "fail", status === "timed_out" ? "timed out" : "verification failed", score);
      }
    }
  } catch {
    return graderError(g, "could not grade the answer");
  }
}

export const JUDGE_INSTRUCTIONS = `${OUTCOME_GRADER_SYSTEM_PROMPT}

Also include "score": <number from 0 to 1> in the same JSON object, reflecting how fully the work meets the rubric.`;

export function judgePrompt(g: LlmGrader, casePrompt: string, answer: string, work = ""): string {
  return outcomeGraderPrompt({ description: casePrompt, rubric: g.rubric }, 1, work, answer.slice(0, EVAL_JUDGE_MAX_ANSWER_CHARS));
}

export function judgeResult(g: LlmGrader & { id: string }, judgeText: string, costUsd: number): GraderResult {
  const verdict = parseVerdict(judgeText);
  if (!verdict) return graderError(g, "judge answer was not a verdict", costUsd);
  if (verdict.result === "failed") return graderError(g, verdict.explanation, costUsd);
  const parsed = parseStructuredAnswer(judgeText);
  const satisfied = verdict.result === "satisfied";
  const score = (parsed.ok ? scoreField(parsed.value) : undefined) ?? (satisfied ? 1 : 0);
  const pass = g.passThreshold === undefined ? satisfied : score >= g.passThreshold;
  return result(g, pass ? "pass" : "fail", verdict.explanation, score, costUsd);
}

export function combineCase(results: GraderResult[]): { status: "pass" | "fail" | "grader_error"; score: number | null } {
  if (!results.length || results.some((g) => g.status === "error")) return { status: "grader_error", score: null };
  let total = 0;
  let weighted = 0;
  let weights = 0;
  for (const g of results) {
    total += g.score;
    weighted += g.score * g.weight;
    weights += g.weight;
  }
  return {
    status: results.every((g) => !g.required || g.status === "pass") ? "pass" : "fail",
    score: weights === 0 ? total / results.length : weighted / weights,
  };
}
