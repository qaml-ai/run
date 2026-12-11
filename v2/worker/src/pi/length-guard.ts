import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, TranscriptContext } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, type Extension } from "@earendil-works/pi-durable";
import { countCorrections, yieldContinue, type DescendingEntryReader } from "./output-grader.ts";
import { CORRECTION_MARKER, LENGTH_CONTINUATION_MARKER, OUTCOME_MARKER, STRUCTURED_OUTPUT_MARKER, userMessagePrefix } from "./run-input-markers.ts";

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
 * does): it appends a `LENGTH_CONTINUATION_MARKER` input that asks for the next concrete step, the request that
 * answers it runs at a reduced thinking level (`continuationReasoning`), and that request and every later one leave the
 * stopped response out (`withoutContinuedLengthStops`). After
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

type Turn = Pick<AssistantMessage, "stopReason" | "content">;

export function extractAssistantText(message: Turn): string {
  return message.content.map((part) => part.type === "text" ? part.text : "").join("");
}

function hasText(message: Turn): boolean {
  return message.content.some((part) => part.type === "text" && part.text.trim());
}

export const EMPTY_STOP_ERROR = "The model stopped without producing an answer or a tool call.";

/** V2-L31. pi-durable runs tools only on toolUse with calls. Every other successful stop becomes an answer.
 * Never execute a possibly truncated call or mistake progress text alongside it for the final answer. */
export function invalidTurn(message: Turn, toolAnswer?: string): string | undefined {
  const calls = message.content.some((part) => part.type === "toolCall");
  if (message.stopReason === "toolUse") return calls ? undefined : "The model requested tool use without a tool call.";
  if (message.stopReason === "length" && calls) return "The model reached its output token limit during a tool call. The call was not executed.";
  if (message.stopReason !== "stop") return undefined;
  if (calls) return "The model stopped with a tool call but no tool-use finish reason. The call was not executed.";
  if (!hasText(message) && toolAnswer === undefined) return EMPTY_STOP_ERROR;
}

/** V2-L33/34. Walk the current submission backwards, one successful tool round at a time.
 * Keep only the current round’s tool IDs while paging through a long transcript. */
export class ToolAnswerScan {
  private readonly results = new Set<string>();
  answer: string | undefined;
  private commentary = false;

  /** Stop at the newest answer, a failed or incomplete round, or a new user input. */
  visit(msg: Message): boolean {
    if (msg.role === "system") return true;
    if (msg.role === "toolResult") {
      if (msg.isError) return false;
      this.results.add(msg.toolCallId);
      return true;
    }
    if (msg.role !== "assistant" || msg.stopReason !== "toolUse") return false;
    const calls = msg.content.filter((part) => part.type === "toolCall");
    if (!calls.length || calls.some((call) => !this.results.has(call.id))) return false;
    this.results.clear();

    // Responses labels commentary. Other providers' untagged text can be the answer in any language.
    const blocks = msg.content.filter((part) => part.type === "text");
    const final = blocks.filter((part) => part.textSignature?.includes('"phase":"final_answer"') && part.text.trim());
    const visible = final.length ? final : blocks.filter((part) => !part.textSignature?.includes('"phase":"commentary"'));
    const text = visible.map((part) => part.text).join("");
    if (text.trim()) {
      this.answer = text;
      return false;
    }
    if (hasText(msg)) this.commentary = true;
    // Empty string means successful actions alone. Explicit progress alone is not an answer.
    this.answer = this.commentary ? undefined : "";
    return true;
  }
}

export function answerAfterTools(history: readonly Message[]): string | undefined {
  const scan = new ToolAnswerScan();
  for (let i = history.length - 1; i >= 0; i--) {
    if (!scan.visit(history[i]!)) break;
  }
  return scan.answer;
}

export function isBlankStop(message: Turn): boolean {
  return message.stopReason === "stop" && !hasText(message) && !message.content.some((part) => part.type === "toolCall");
}

/** Only a length stop without calls or visible text can safely be discarded and continued. */
export function isEmptyAtOutputLimit(message: Turn | undefined | null): boolean {
  return message?.stopReason === "length" && !hasText(message) && !message.content.some((part) => part.type === "toolCall");
}

/**
 * The guard's input. It says the stopped response was discarded and asks for the next concrete step; it does not ask
 * the model to resume or recall its earlier reasoning. That reasoning is not sent back either
 * (`withoutContinuedLengthStops`). On 2026-12-08 the continuation request that carried the stopped turn's ~128k-token
 * thinking block, under a message asking to "continue from where you were", was refused by Anthropic's classifier
 * (content_filter). Replays of the wording alone, without that block, were not refused (output-headroom replay, 21/21).
 */
export function lengthContinuationMessage(continuation: number, max: number): string {
  return [
    `${LENGTH_CONTINUATION_MARKER} Your previous response hit the output token limit before it produced an answer or a`,
    "tool call, and it was discarded. Proceed with the task: take the next concrete step now (make a tool call or write",
    `your answer), with brief reasoning. Continuation ${continuation} of ${max}.`,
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
  return countCorrections(read, undefined, LENGTH_CONTINUATION_MARKER, [CORRECTION_MARKER, OUTCOME_MARKER, STRUCTURED_OUTPUT_MARKER]);
}

const REASONING_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Whether a message is the guard's continuation input (a user message starting with `LENGTH_CONTINUATION_MARKER`). */
export function isLengthContinuationInput(message: Message | undefined): boolean {
  const text = userMessagePrefix(message, LENGTH_CONTINUATION_MARKER.length);
  return text !== null && text.startsWith(LENGTH_CONTINUATION_MARKER);
}

/**
 * The request's messages without every response the guard continued: an assistant message that stopped empty at the
 * output limit (`isEmptyAtOutputLimit`) and is followed, system messages aside, by the guard's continuation input. Such a
 * response holds only thinking (up to `max_tokens` of it) and no tool call, so dropping it leaves no tool result without
 * its call, and the request has two user messages in a row, which the Messages API joins into one turn.
 *
 * It is decided from the transcript alone, so every request after the stop, including one built again after a Durable
 * Object restart, leaves out the same turns: the prefix stays the same from request to request (prompt cache), and the
 * thinking blocks of later turns were made without the dropped one, so preserved thinking's history check sees no
 * edit. The committed transcript keeps the stopped response; only the provider request goes without it.
 *
 * Returns the same array when nothing is dropped.
 */
export function withoutContinuedLengthStops<M extends Message>(messages: readonly M[]): readonly M[] {
  let drop: Set<number> | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role !== "assistant" || !isEmptyAtOutputLimit(message)) continue;
    let next = i + 1;
    while (next < messages.length && (messages[next] as { role: string }).role === "system") next++;
    if (isLengthContinuationInput(messages[next])) (drop ??= new Set()).add(i);
  }
  return drop ? messages.filter((_, i) => !drop.has(i)) : messages;
}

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
  return isLengthContinuationInput(messages[messages.length - 1] as Message | undefined) ? CONTINUATION_REASONING_CAP : reasoning;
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

export function createCamelRunLengthGuardExtension(options: LengthGuardOptions = {}): Extension {
  return defineExtension({
    name: "camelrun-length-guard",
    hooks: [
      hook(GenerationTask, {
        async onYield(answer, api, context: Context) {
          if (!isEmptyAtOutputLimit(answer)) return undefined;
          const spent = await countLengthContinuations((query, limit, cursor) => api.entries(query, limit, cursor, context));
          // Spent: the empty answer stands and settlement fails the run with `max_output_tokens`.
          // Claim the yield without scheduling work, so later graders cannot continue past the cap.
          if (spent >= MAX_LENGTH_CONTINUATIONS) return { kind: "tasks", tasks: [] };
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
