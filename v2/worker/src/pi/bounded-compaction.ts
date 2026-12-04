/**
 * Compaction that fits the model's context window, whatever the thread holds.
 *
 * pi-durable's built-in summarizer sends everything before the cut in ONE request (tool results cut to 2,000
 * characters, everything else whole). A thread imported with a 15 MB history, or one with huge user messages or tool
 * call arguments, makes that request larger than the window itself, so the compaction (and the run) fails with
 * "Summarization failed: Your input exceeds the context window of this model". This module is camelRun's bounded
 * replacement, used through pi's public `beforeCompact` hook only:
 *
 * - every item is cut to a fixed size with a visible marker before it is summarized;
 * - the items are summarized in chunks that fit the window, each chunk folded into the summary so far;
 * - a chunk the provider still calls too large is retried smaller, on the same model (never another model); an item
 *   larger than the chunk (one assistant message's tool calls together) is cut to the chunk, so a retry shrinks it too.
 *
 * `capOversizedToolResults` keeps one giant tool output from overflowing the live request (`beforeRequest` hook).
 */
import type { Api, AssistantMessage, Message, Model, Models, TextContent } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

/** Output budget of a summary request: pi's own default (0.8 x its 16,384 reserve). */
export const SUMMARY_MAX_OUTPUT_TOKENS = 13_107;
/** Room for the system prompt, instructions and the earlier summary's wrapper in a summary request. */
const SUMMARY_PROMPT_OVERHEAD_TOKENS = 4_096;
/** Characters per token assumed for a first chunk; a provider overflow halves the chunk. */
const FIRST_CHUNK_CHARS_PER_TOKEN = 3;
/** Fewest characters per token any real text has (dense CJK, base64): below this a single call always fits. */
const WORST_CASE_CHARS_PER_TOKEN = 1.5;
const MIN_CHUNK_CHARS = 8_000;
const MAX_TRANSIENT_RETRIES = 3;

/** Per-item limits of the summarizer's source (characters). */
export const SUMMARY_ITEM_LIMITS = {
  user: 48_000,
  assistant: 24_000,
  toolArgument: 2_000,
  toolResult: 2_000,
} as const;

/** The live-request limit of one tool result: 40% of the window in characters (at least 20,000). */
export function toolResultCharCap(contextWindow: number): number {
  return Math.max(20_000, Math.floor(contextWindow * 0.4));
}

/** Head and tail of `text` with a marker saying how much was left out; `text` itself when it fits. */
export function truncateMiddle(text: string, maxChars: number, what = "characters"): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = Math.max(0, maxChars - head);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n[... ${omitted} ${what} truncated by camelRun: this item was ${text.length} characters, too large to keep whole ...]\n\n${tail > 0 ? text.slice(-tail) : ""}`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
        ? [(block as { text: string }).text]
        : [],
    )
    .join("\n");
}

/**
 * The request's messages with every tool result whose text is over `toolResultCharCap(contextWindow)` cut, head and
 * tail kept, with a marker; `undefined` when none is (the request is sent unchanged, so caching is unaffected).
 * Deterministic: the same history gives the same request, so a cut result stays a stable cache prefix.
 */
export function capOversizedToolResults(messages: readonly Message[], contextWindow: number): Message[] | undefined {
  if (!(contextWindow > 0)) return undefined;
  const cap = toolResultCharCap(contextWindow);
  let changed = false;
  const out = messages.map((message) => {
    if (message.role !== "toolResult" || !Array.isArray(message.content)) return message;
    let total = 0;
    for (const block of message.content) if (block.type === "text") total += block.text.length;
    if (total <= cap) return message;
    changed = true;
    // Small blocks (notes, a spill path) stay whole; the large ones share what is left, in proportion to size.
    const SMALL = 4_000;
    let small = 0;
    let large = 0;
    for (const block of message.content) {
      if (block.type !== "text") continue;
      if (block.text.length <= SMALL) small += block.text.length;
      else large += block.text.length;
    }
    const budget = Math.max(SMALL, cap - small);
    const content = message.content.map((block) => {
      if (block.type !== "text" || block.text.length <= SMALL) return block;
      const keep = Math.max(SMALL, Math.floor((budget * block.text.length) / large));
      return { ...block, text: truncateMiddle(block.text, keep) } satisfies TextContent;
    });
    return { ...message, content };
  });
  return changed ? out : undefined;
}

/** Tokens a request over `messages` takes: the newest response's real usage plus estimates of what follows it. */
export function estimateRequestTokens(messages: readonly Message[]): number {
  return estimateContextTokens(messages as Message[]).tokens;
}

/** The summarizer's source as transcript items, each cut to `SUMMARY_ITEM_LIMITS` (system messages left out). */
export function summaryItems(messages: readonly Message[]): string[] {
  const items: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = contentText(message.content);
      if (text.length > 0) items.push(`[User]: ${truncateMiddle(text, SUMMARY_ITEM_LIMITS.user)}`);
    } else if (message.role === "assistant") {
      const text = message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
      if (text.length > 0) items.push(`[Assistant]: ${truncateMiddle(text, SUMMARY_ITEM_LIMITS.assistant)}`);
      const calls = message.content.flatMap((c) =>
        c.type === "toolCall"
          ? [
              `${c.name}(${Object.entries(c.arguments ?? {})
                .map(([key, value]) => `${key}=${truncateMiddle(JSON.stringify(value) ?? "undefined", SUMMARY_ITEM_LIMITS.toolArgument)}`)
                .join(", ")})`,
            ]
          : [],
      );
      if (calls.length > 0) items.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (message.role === "toolResult") {
      const text = contentText(message.content);
      if (text.length > 0) items.push(`[Tool result]: ${truncateMiddle(text, SUMMARY_ITEM_LIMITS.toolResult)}`);
    }
  }
  return items;
}

/** Input tokens a summary request may use on `model`. */
export function summaryInputBudgetTokens(model: Pick<Model<Api>, "contextWindow" | "maxTokens">): number {
  return Math.max(0, model.contextWindow - summaryMaxOutputTokens(model) - SUMMARY_PROMPT_OVERHEAD_TOKENS);
}

export function summaryMaxOutputTokens(model: Pick<Model<Api>, "maxTokens">): number {
  return Math.min(SUMMARY_MAX_OUTPUT_TOKENS, model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY);
}

/**
 * Whether pi-durable's own single-request summary of `messages` fits `model` however densely it tokenizes: its source
 * (tool results cut to 2,000 characters, everything else whole) at the fewest characters per token real text has.
 */
export function fitsSingleSummaryRequest(messages: readonly Message[], model: Pick<Model<Api>, "contextWindow" | "maxTokens">): boolean {
  let chars = 0;
  for (const message of messages) {
    if (message.role === "user") chars += contentText(message.content).length + 10;
    else if (message.role === "toolResult") chars += Math.min(contentText(message.content).length, 2_100) + 16;
    else if (message.role === "assistant") {
      for (const c of message.content) {
        if (c.type === "text") chars += c.text.length;
        else if (c.type === "toolCall") chars += c.name.length + (JSON.stringify(c.arguments ?? {})?.length ?? 0) + 8;
      }
    }
  }
  return chars <= summaryInputBudgetTokens(model) * WORST_CASE_CHARS_PER_TOKEN;
}

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARY_FORMAT = `## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]`;

const SUMMARIZATION_PROMPT = `The messages above are a part of a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If an earlier summary is given, preserve its information and fold the newer messages into it. Items marked "truncated by camelRun" were cut for size; summarize what they show and keep their exact identifiers.

Use this EXACT format:

${SUMMARY_FORMAT}

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

function summaryFocus(instructions?: string): string {
  const focus = instructions?.trim();
  return focus ? `\n\nAdditional focus: ${focus}` : "";
}

const PREFIX_PRESERVING_COMPACTION_PROMPT = `STOP. Do NOT call any tools. Do NOT continue the conversation or answer any pending questions.

Your ONLY task right now is to create a structured context checkpoint summary of the conversation above so that another turn can seamlessly continue the work. If the conversation starts with an earlier <summary>, preserve its still-relevant information and fold the newer messages into it.

Output ONLY the structured summary using this EXACT format:

${SUMMARY_FORMAT}

Keep each section concise. Preserve exact file paths, function names, identifiers, and error messages. Do NOT call any tools.`;

export function buildPrefixPreservingCompactionPrompt(instructions?: string): string {
  return `${PREFIX_PRESERVING_COMPACTION_PROMPT}${summaryFocus(instructions)}`;
}

/** The user message of one chunk's request. */
export function chunkPrompt(chunk: readonly string[], previous: string | undefined, part: number, instructions?: string): string {
  const earlier = previous === undefined ? "" : `<earlier-summary>\n${previous}\n</earlier-summary>\n\n`;
  return `${earlier}<conversation part="${part}">\n${chunk.join("\n\n")}\n</conversation>\n\n${SUMMARIZATION_PROMPT}${summaryFocus(instructions)}`;
}

export class BoundedCompactionError extends Error {
  override name = "BoundedCompactionError";
}

export interface BoundedSummaryOptions {
  models: Pick<Models, "completeSimple">;
  model: Model<Api>;
  messages: readonly Message[];
  instructions?: string;
  reasoning?: string;
  sessionId?: string;
  signal?: AbortSignal;
  now?: () => number;
  /** Every provider response, for billing and usage (called once per request). */
  onResponse?: (message: AssistantMessage) => void | Promise<void>;
  /** Before every request, retries included: throws to stop (the run's spend limit). */
  beforeRequest?: () => void | Promise<void>;
  /** Waits between transient-error retries (tests pass a no-op). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

class CompactionFailure extends Schema.TaggedError<CompactionFailure>()("CompactionFailure", {
  message: Schema.String,
}) {}

class CompactionRequestFailure extends Schema.TaggedError<CompactionRequestFailure>()("CompactionRequestFailure", {
  cause: Schema.Defect(),
}) {}

const request = <A>(run: () => A | PromiseLike<A>) =>
  Effect.tryPromise({ try: async () => run(), catch: (cause) => new CompactionRequestFailure({ cause }) });

const retryAfter = Schedule.exponential("1 second");

function sleepBeforeRetry(ms: number, options: BoundedSummaryOptions) {
  const { sleep, signal } = options;
  if (sleep) return request(() => sleep(ms, signal));
  if (!signal) return Effect.sleep(ms);
  const aborted = Effect.callback<never, CompactionRequestFailure>(resume => {
    const fail = () => resume(Effect.fail(new CompactionRequestFailure({ cause: signal.reason })));
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", fail));
  });
  return Effect.raceFirst(Effect.sleep(ms), aborted);
}

const summarize = Effect.fn("BoundedCompaction.summarize")(function*(options: BoundedSummaryOptions) {
  const { models, model, signal, beforeRequest, onResponse } = options;
  const now = options.now ? Effect.sync(options.now) : Clock.currentTimeMillis;
  const fail = (message: string) => Effect.fail(new CompactionFailure({ message }));
  const maxTokens = summaryMaxOutputTokens(model);
  const items = summaryItems(options.messages);
  if (items.length === 0) return yield* fail("Nothing to summarize");

  let charBudget = Math.max(MIN_CHUNK_CHARS, Math.floor(summaryInputBudgetTokens(model) * FIRST_CHUNK_CHARS_PER_TOKEN));
  let summary: string | undefined;
  let position = 0;
  let requests = 0;
  let chunks = 0;
  let transient = 0;
  let nextRetry = yield* Schedule.toStep(retryAfter);

  while (position < items.length) {
    signal?.throwIfAborted();
    // The earlier summary shares the budget; an item larger than the budget goes alone (it is already cut to size).
    const room = Math.max(MIN_CHUNK_CHARS, charBudget - (summary?.length ?? 0));
    const chunk: string[] = [];
    let used = 0;
    for (let i = position; i < items.length; i++) {
      const size = items[i]!.length + 2;
      if (chunk.length > 0 && used + size > room) break;
      // An item alone larger than the room is cut to it, so a refused chunk retried at half the size is smaller.
      const item = size > room ? truncateMiddle(items[i]!, Math.max(1_000, room - 400)) : items[i]!;
      chunk.push(item);
      used += item.length + 2;
    }
    if (beforeRequest) yield* request(() => beforeRequest.call(options));
    const systemTime = yield* now;
    const userTime = yield* now;
    const message = yield* request(() => models.completeSimple(
      model,
      {
        messages: [
          { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT, timestamp: systemTime },
          { role: "user", content: [{ type: "text", text: chunkPrompt(chunk, summary, chunks + 1, options.instructions) }], timestamp: userTime },
        ],
      },
      {
        cacheRetention: "none",
        maxTokens,
        ...(signal ? { signal } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.reasoning && options.reasoning !== "off" ? { reasoning: options.reasoning as "low" } : {}),
      },
    ));
    requests++;
    signal?.throwIfAborted();
    if (onResponse) yield* request(() => onResponse.call(options, message));

    if (message.stopReason === "error" && isContextOverflow(message, model.contextWindow)) {
      if (charBudget <= MIN_CHUNK_CHARS) {
        return yield* fail(`Summarization failed: a ${used}-character part is still too large for ${model.provider}/${model.id}`);
      }
      charBudget = Math.max(MIN_CHUNK_CHARS, Math.floor(charBudget / 2));
      continue;
    }
    if (message.stopReason === "error" && isRetryableAssistantError(message) && transient < MAX_TRANSIENT_RETRIES) {
      transient++;
      const [, delay] = yield* nextRetry(yield* Clock.currentTimeMillis, undefined).pipe(Effect.orDie);
      yield* sleepBeforeRetry(Duration.toMillis(delay), options);
      continue;
    }
    if (message.stopReason !== "stop" || message.content.some((c) => c.type === "toolCall")) {
      return yield* fail(
        message.stopReason === "error" || message.stopReason === "aborted"
          ? `Summarization failed: ${message.errorMessage ?? message.stopReason}`
          : message.stopReason === "length"
            ? "Summarization hit the token limit; the summary is incomplete"
            : "Summarization attempted to call a tool",
      );
    }
    const text = message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim();
    if (!text) return yield* fail("Summarization produced no text");
    summary = text;
    if (transient > 0) {
      transient = 0;
      nextRetry = yield* Schedule.toStep(retryAfter);
    }
    chunks++;
    position += chunk.length;
  }
  return { summary: summary!, requests, chunks };
});

/**
 * A summary of `messages` that never sends a request larger than `model`'s window: items cut to size, then summarized
 * chunk by chunk, each chunk folded into the summary so far. A chunk the provider rejects as too large is retried at
 * half the size; transient errors are retried up to three times. Same model throughout. Throws
 * `BoundedCompactionError` when no summary can be made.
 */
export function summarizeBounded(options: BoundedSummaryOptions): Promise<{ summary: string; requests: number; chunks: number }> {
  return Effect.runPromise(summarize(options).pipe(
    Effect.mapError(error => error._tag === "CompactionFailure" ? new BoundedCompactionError(error.message) : error.cause),
  ));
}
