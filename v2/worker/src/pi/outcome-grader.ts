import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { AgentDoc, defineExtension, GenerationTask, hook, type EntryRecord, type Extension, type HookApi } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { domainFailure, legacy, runLegacy } from "../api/support.ts";
import { countCorrectionsEffect, parseStructuredAnswer } from "./output-grader.ts";

/**
 * Outcome grader: a model grades the agent's work against a rubric, and the agent revises until the rubric is met.
 *
 * A run started with an `outcome` (`StartRunInput.outcome`: a description, a rubric and `maxIterations`) is graded each
 * time the agent gives a final answer (pi-durable `GenerationHooks.onYield`, the hook the `outputSchema` grader uses).
 * The grader is a separate request to the agent's own model, with its own context: the rubric, the description and the
 * run's work (the agent's messages, tool calls and tool results since the outcome's prompt), never the agent's
 * conversation as context. It answers `satisfied`, `needs_revision` or `failed` with an explanation.
 *
 * - `needs_revision` before the last iteration: the explanation goes back to the agent as a continuation of the same
 *   run (an `OUTCOME_MARKER` input), and the next answer is graded again.
 * - `needs_revision` on the last iteration: the evaluation reads `max_iterations_reached`; the agent gets one more turn
 *   to wrap up (also an `OUTCOME_MARKER` input) and that answer stands, ungraded.
 * - `satisfied` or `failed`: the answer stands and the run completes.
 *
 * The iteration is the number of `OUTCOME_MARKER` inputs since the run's prompt, read from the committed transcript, so
 * a hook that runs again after a crash grades the same iteration again (one more grader request, billed) and never
 * skips or double counts one. Grader requests are billed to the run like any model response.
 *
 * Failures are never a verdict: a grader request that errors (after one retry) or answers without a valid verdict is
 * recorded as the evaluation's `error`, the answer stands, and the host fails the run with `outcome_grader_failed`.
 */

/** Prefix of every input the outcome grader adds; how iterations are counted and how history readers recognise them. */
export const OUTCOME_MARKER = "[outcome grader]";
/** Default and maximum `maxIterations` (Managed Agents: default 3, max 20). */
export const DEFAULT_OUTCOME_ITERATIONS = 3;
export const MAX_OUTCOME_ITERATIONS = 20;
/** Largest description and rubric accepted, in characters. */
export const MAX_OUTCOME_DESCRIPTION_CHARS = 20_000;
export const MAX_OUTCOME_RUBRIC_CHARS = 100_000;
/** How much of the run's work the grader sees: each item is cut to `MAX_ITEM_CHARS`, the newest kept up to the total. */
const MAX_ITEM_CHARS = 8_000;
const MAX_WORK_CHARS = 120_000;
const GRADER_MAX_TOKENS = 4_096;
const decodeVerdict = Schema.decodeUnknownOption(Schema.Struct({
  result: Schema.Literals(["satisfied", "needs_revision", "failed"]),
  explanation: Schema.String,
}));

export interface OutcomeSpec {
  /** Caller's id for the outcome (the facade's `outc_…`). */
  id: string;
  description: string;
  rubric: string;
  maxIterations: number;
}

export type OutcomeVerdict = "satisfied" | "needs_revision" | "failed";
/** An evaluation's result: the verdict, or `max_iterations_reached` for `needs_revision` on the last iteration. */
export type OutcomeResult = "satisfied" | "needs_revision" | "max_iterations_reached" | "failed";

export interface OutcomeEvaluation {
  /** 0-based. */
  iteration: number;
  startedAt: number;
  endedAt?: number;
  result?: OutcomeResult;
  explanation?: string;
  /** The grader request's usage, in pi-ai terms (`input` uncached). */
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Set when the grader could not evaluate (no `result`): the run fails with `outcome_grader_failed`. */
  error?: string;
}

/** The system prompt of every grader request. */
export const OUTCOME_GRADER_SYSTEM_PROMPT = [
  "You are a grader. You evaluate work another agent did against a rubric. You did not do the work and you do not",
  "continue it: you only judge it.",
  "",
  "Score every criterion of the rubric independently, from the evidence in the work log (the agent's messages, its tool",
  "calls and their results, and its final answer). A criterion with no evidence that it is met is not met.",
  "",
  "Answer with one JSON object and nothing else:",
  '{"result": "satisfied" | "needs_revision" | "failed", "explanation": "<string>"}',
  "- satisfied: every criterion is met. The explanation confirms it briefly.",
  "- needs_revision: at least one criterion is not met. The explanation lists each unmet criterion and what is missing,",
  "  concretely enough for the agent to fix it.",
  "- failed: the rubric cannot be applied to this task (for example, the description and the rubric contradict each",
  "  other), so no revision can satisfy it. The explanation says why.",
].join("\n");

/** The user message of a grader request. */
export function outcomeGraderPrompt(spec: Pick<OutcomeSpec, "description" | "rubric">, iteration: number, work: string, answer: string): string {
  return [
    `<task>\n${spec.description}\n</task>`,
    `<rubric>\n${spec.rubric}\n</rubric>`,
    `<work_log iteration="${iteration}">\n${work || "(no tool calls or earlier messages)"}\n</work_log>`,
    `<final_answer>\n${answer || "(empty)"}\n</final_answer>`,
    "Grade the work against the rubric. Answer with the JSON object only.",
  ].join("\n\n");
}

/** The input that sends the agent back to work after `needs_revision`. */
export function revisionMessage(iteration: number, maxIterations: number, explanation: string): string {
  return [
    `${OUTCOME_MARKER} iteration ${iteration} of ${maxIterations}: needs revision.`,
    "A grader evaluated your work against the rubric. Its feedback:",
    explanation,
    "Revise your work so that every criterion is met, then give your final answer again.",
  ].join("\n");
}

/** The input of the last turn after `max_iterations_reached`: no more grading. */
export function finalTurnMessage(iteration: number, maxIterations: number, explanation: string): string {
  return [
    `${OUTCOME_MARKER} iteration ${iteration} of ${maxIterations}: max iterations reached.`,
    "A grader evaluated your work against the rubric. Its feedback:",
    explanation,
    "There are no more iterations. Finish now: state what you delivered and which criteria are still not met.",
  ].join("\n");
}

/** Parses a grader answer. Null when it is not a verdict. */
export function parseVerdict(text: string): { result: OutcomeVerdict; explanation: string } | null {
  const parsed = parseStructuredAnswer(text);
  if (!parsed.ok) return null;
  const verdict = decodeVerdict(parsed.value);
  if (Option.isNone(verdict)) return null;
  const explanation = verdict.value.explanation.trim();
  return explanation ? { result: verdict.value.result, explanation } : null;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…(${text.length - max} more characters cut)` : text;
}

function partsText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content
    .map((p) => {
      if (p.type === "text") return p.text;
      if (p.type === "image") return "[image]";
      if (p.type === "toolCall") return `[tool call ${p.name} ${JSON.stringify(p.arguments ?? {})}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** One work-log line per message: assistant text and tool calls, tool results. User inputs are left out. */
export function workItems(messages: readonly Message[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      const text = partsText(m.content);
      if (text) out.push(`Agent:\n${clip(text, MAX_ITEM_CHARS)}`);
    } else if (m.role === "toolResult") {
      out.push(`Tool result (${m.toolName}${m.isError ? ", error" : ""}):\n${clip(partsText(m.content), MAX_ITEM_CHARS)}`);
    }
  }
  return out;
}

/** The newest items that fit `MAX_WORK_CHARS`, oldest first. */
export function workLog(items: string[]): string {
  const kept: string[] = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const size = items[i]!.length + 2;
    if (used + size > MAX_WORK_CHARS) {
      kept.unshift(`(${i + 1} earlier items left out)`);
      break;
    }
    kept.unshift(items[i]!);
    used += size;
  }
  return kept.join("\n\n");
}

const PAGE = 32;
const MAX_PAGES = 64;

/** The run's messages since its prompt (the newest user input that is not an outcome input), oldest first. */
const runMessages = Effect.fn("OutcomeGrader.runMessages")(function*(api: HookApi, context: Context) {
  const entries: EntryRecord[] = [];
  let cursor: Parameters<HookApi["entries"]>[2];
  outer: for (let pages = 0; pages < MAX_PAGES; pages++) {
    const page = yield* legacy(() => api.entries({ order: "descending" }, PAGE, cursor, context));
    for (const entry of page.items) {
      const first = entry.model?.[0];
      if (first?.role === "user" && !partsText(first.content).startsWith(OUTCOME_MARKER)) break outer;
      entries.push(entry);
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return entries.reverse().flatMap((e) => [...(e.model ?? [])]);
});

export interface OutcomeGraderOptions {
  /** The active run's outcome, or null when the run has none. */
  getOutcome: () => { runId: string; spec: OutcomeSpec } | null;
  /** An evaluation started, ended or could not be made. Written to the run and broadcast by the host. */
  onEvaluation: (runId: string, evaluation: OutcomeEvaluation) => void;
  /** A grader response, for billing (the same path as the agent's own responses). */
  onResponse: (message: AssistantMessage, api: HookApi) => void | Promise<void>;
}

export function createCamelRunOutcomeGraderExtension(options: OutcomeGraderOptions): Extension {
  return defineExtension({
    name: "camelrun-outcome-grader",
    hooks: [
      hook(GenerationTask, {
        onYield(answer, api, context: Context) {
          return runLegacy(Effect.gen(function*() {
            const active = options.getOutcome();
            if (!active) return undefined;
            const { runId, spec } = active;
            const iteration = yield* countCorrectionsEffect((query, limit, cursor) => api.entries(query, limit, cursor, context), undefined, OUTCOME_MARKER);
            // The wrap-up turn after `max_iterations_reached` (or a run past its iterations) stands ungraded.
            if (iteration >= spec.maxIterations) return undefined;
            const startedAt = api.now();
            options.onEvaluation(runId, { iteration, startedAt });
            const ref = (yield* legacy(() => api.snapshot(AgentDoc, api.conversationId, context)))?.model;
            const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
            if (!ref || !model) {
              options.onEvaluation(runId, { iteration, startedAt, endedAt: api.now(), error: "The agent's model is not available to the grader" });
              return undefined;
            }
            const answerText = partsText(answer.content);
            const work = workLog(workItems(yield* runMessages(api, context)));
            const prompt = outcomeGraderPrompt(spec, iteration, work, answerText);
            let verdict: ReturnType<typeof parseVerdict> = null;
            let lastError = "";
            let usage: NonNullable<OutcomeEvaluation["usage"]> = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            for (let attempt = 0; attempt < 2 && !verdict; attempt++) {
              const response = yield* Effect.result(Effect.tryPromise({
                try: () => api.models.completeSimple(
                  model,
                  { systemPrompt: OUTCOME_GRADER_SYSTEM_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: api.now() }] },
                  {
                    cacheRetention: "none",
                    maxTokens: Math.min(GRADER_MAX_TOKENS, model.maxTokens || GRADER_MAX_TOKENS),
                    ...(context.abortSignal ? { signal: context.abortSignal } : {}),
                  },
                ),
                catch: (cause) => cause,
              }));
              if (response._tag === "Failure") {
                const err = response.failure;
                if (context.abortSignal?.aborted) return yield* domainFailure(err);
                lastError = `The grader request failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 500)}`;
                continue;
              }
              context.abortSignal?.throwIfAborted();
              const message = response.success;
              yield* legacy(() => options.onResponse(message, api));
              const u = message.usage;
              if (u) usage = { input: usage.input + u.input, output: usage.output + u.output, cacheRead: usage.cacheRead + u.cacheRead, cacheWrite: usage.cacheWrite + u.cacheWrite };
              if (message.stopReason === "error" || message.stopReason === "aborted") {
                lastError = `The grader request failed: ${(message.errorMessage ?? "unknown error").slice(0, 500)}`;
                continue;
              }
              verdict = parseVerdict(partsText(message.content));
              if (!verdict) lastError = "The grader's answer was not a verdict (a JSON object with result and explanation)";
            }
            if (!verdict) {
              options.onEvaluation(runId, { iteration, startedAt, endedAt: api.now(), error: lastError, usage });
              return undefined;
            }
            const last = iteration + 1 >= spec.maxIterations;
            const result: OutcomeResult = verdict.result === "needs_revision" && last ? "max_iterations_reached" : verdict.result;
            options.onEvaluation(runId, { iteration, startedAt, endedAt: api.now(), result, explanation: verdict.explanation, usage });
            if (verdict.result !== "needs_revision") return undefined;
            const text = last
              ? finalTurnMessage(iteration + 1, spec.maxIterations, verdict.explanation)
              : revisionMessage(iteration + 1, spec.maxIterations, verdict.explanation);
            return { kind: "continue" as const, continue: text };
          }));
        },
      }),
    ],
  });
}
