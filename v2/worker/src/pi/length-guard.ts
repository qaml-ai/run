import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, type EntryRecord, type Extension, type UserInput } from "@earendil-works/pi-durable";
import { OUTCOME_MARKER } from "./outcome-grader.ts";
import { CORRECTION_MARKER, countCorrections, type DescendingEntryReader } from "./output-grader.ts";
import { LENGTH_CONTINUATION_MARKER } from "./run-input-markers.ts";

/**
 * Output limit guard: a model response that stopped at its output token limit (`max_tokens`, pi-ai's `length`) with no
 * text and no tool call is never a final answer.
 *
 * pi-durable classifies a `length` response without tool calls as an answer, like `stop` (`classify()` in
 * `harness/generation.js`). A reasoning model at a high effort can spend the whole reply on thinking: Claude's adaptive
 * thinking has no separate budget, so at effort `max` it may think until `max_tokens` (128k for Sonnet 5.5) and stop
 * there. That answer is empty (thinking is not shown), and without this guard the run settled `completed` with it.
 *
 * The guard continues the run instead, through the `onYield` hook (a continuation of the same run, as the output grader
 * does): it appends a `LENGTH_CONTINUATION_MARKER` input that tells the model to keep its reasoning short and act, and
 * the request that answers it runs at a reduced thinking level (`continuationReasoning`). After
 * `MAX_LENGTH_CONTINUATIONS` such inputs in a run the empty answer is let stand, and settlement fails the run with
 * `max_output_tokens` (`engine-run-tracker.ts`): never a silent empty `completed`.
 *
 * The guard is the backstop: at `xhigh` and `max` such models are also told the output limit and to leave answer
 * headroom under it (`output-headroom.ts`), which makes this stop rarer but cannot rule it out.
 *
 * The count is read from the committed transcript, so a hook that runs again after a crash or a Durable Object restart
 * sees the same number: a continuation is neither repeated nor skipped.
 */

/** Continuations per run before an empty answer at the output limit fails the run. */
export const MAX_LENGTH_CONTINUATIONS = 2;

/** `RunError.code` of a run whose model kept stopping at its output limit with nothing to show. */
export const MAX_OUTPUT_TOKENS_ERROR_CODE = "max_output_tokens";

/** The thinking level a continuation request is capped at: room left under `max_tokens` for the answer. */
export const CONTINUATION_REASONING_CAP = "medium";

/** True when the response stopped at its output token limit with no visible text and no tool call. */
export function isEmptyAtOutputLimit(message: Pick<AssistantMessage, "stopReason" | "content"> | undefined | null): boolean {
  if (!message || message.stopReason !== "length") return false;
  for (const part of message.content) {
    if (part.type === "toolCall") return false;
    if (part.type === "text" && part.text.trim()) return false;
  }
  return true;
}

/** Same check over a committed transcript entry. */
export function isEmptyAtOutputLimitEntry(entry: EntryRecord | undefined): boolean {
  const message = entry?.model?.[0];
  return message?.role === "assistant" && isEmptyAtOutputLimit(message);
}

export function lengthContinuationMessage(continuation: number, max: number): string {
  return [
    `${LENGTH_CONTINUATION_MARKER} Your previous response reached the output token limit while you were still thinking,`,
    "before you wrote any answer or tool call, so nothing from it was kept.",
    "Continue the task from where you were: keep your reasoning brief, then act right away (make the next tool call,",
    `or write your answer). Continuation ${continuation} of ${max}.`,
  ].join(" ");
}

export function maxOutputTokensError(): { code: string; message: string } {
  return {
    code: MAX_OUTPUT_TOKENS_ERROR_CODE,
    message:
      "The model reached its output token limit (max_tokens) without producing an answer or a tool call " +
      `(still thinking), and did so again after ${MAX_LENGTH_CONTINUATIONS} continuations. ` +
      "Lower the agent's thinking level, or split the task into smaller steps.",
  };
}

/** Continuations already spent in the current run; grader inputs between them do not end the run's scan. */
export function countLengthContinuations(read: DescendingEntryReader): Promise<number> {
  return countCorrections(read, undefined, LENGTH_CONTINUATION_MARKER, [CORRECTION_MARKER, OUTCOME_MARKER]);
}

const REASONING_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The thinking level for a request: capped at `CONTINUATION_REASONING_CAP` when it answers an output limit
 * continuation (its last message is the guard's input), the requested level otherwise. Levels at or below the cap,
 * "off" and unknown levels pass unchanged.
 */
export function continuationReasoning<T extends string | undefined>(
  messages: readonly Message[] | TranscriptContext["messages"],
  reasoning: T,
): T | typeof CONTINUATION_REASONING_CAP {
  if (reasoning === undefined) return reasoning;
  const at = REASONING_ORDER.indexOf(reasoning as (typeof REASONING_ORDER)[number]);
  if (at <= REASONING_ORDER.indexOf(CONTINUATION_REASONING_CAP)) return reasoning;
  const last = messages[messages.length - 1] as Message | undefined;
  if (last?.role !== "user") return reasoning;
  const text = typeof last.content === "string"
    ? last.content
    : last.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  return text.startsWith(LENGTH_CONTINUATION_MARKER) ? CONTINUATION_REASONING_CAP : reasoning;
}

export interface LengthGuardEvent {
  /** 1-based continuation number. */
  continuation: number;
  maxContinuations: number;
  outputTokens: number;
}

export interface LengthGuardOptions {
  /** Called when an empty answer at the output limit is continued (best effort). */
  onContinue?: (event: LengthGuardEvent) => void | Promise<void>;
}

function yieldContinue(input: UserInput): { readonly kind: "continue"; readonly continue: UserInput } {
  return { kind: "continue", continue: input };
}

export function createCamelRunLengthGuardExtension(options: LengthGuardOptions = {}): Extension {
  return defineExtension({
    name: "camelrun-length-guard",
    hooks: [
      hook(GenerationTask, {
        async onYield(answer, api, context: Context) {
          if (!isEmptyAtOutputLimit(answer)) return undefined;
          const spent = await countLengthContinuations((query, limit, cursor) => api.entries(query, limit, cursor, context));
          // Spent: the empty answer stands and settlement fails the run with `max_output_tokens`.
          if (spent >= MAX_LENGTH_CONTINUATIONS) return undefined;
          const continuation = spent + 1;
          await Promise.resolve(
            options.onContinue?.({ continuation, maxContinuations: MAX_LENGTH_CONTINUATIONS, outputTokens: answer.usage?.output ?? 0 }),
          ).catch(() => {});
          return yieldContinue(lengthContinuationMessage(continuation, MAX_LENGTH_CONTINUATIONS));
        },
      }),
    ],
  });
}
