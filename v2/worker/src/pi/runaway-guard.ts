import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

/**
 * Provider-agnostic mid-stream runaway output guard.
 *
 * Prevents degenerate generation loops from burning tens of thousands of tokens in a single turn by monitoring
 * streamed deltas:
 * 1. Repeated-output loop detection on `text_delta` and `thinking_delta`: aborts immediately when a text or thinking
 *    channel emits a contiguous exact periodic repetition (period 1..1024 chars, >= 6 consecutive repeats,
 *    >= 3,072 chars total). Intentionally skipped for `toolcall_delta` so legitimate tool calls writing repeated lines,
 *    CSV tables, fixtures, or padding are never falsely aborted.
 * 2. Model/caller output token ceiling enforcement: enforces an explicit caller `maxTokens` cap (or the model's own
 *    catalog `maxTokens`) if a provider ignores `max_tokens` and streams past it. Does not introduce any lower default
 *    cap below the model's catalog `maxTokens`.
 *
 * Runs purely on the streaming layer so normal golden request bodies remain unchanged while misbehaving upstream
 * streams are closed immediately to stop token generation and billing.
 */

export const RUNAWAY_OUTPUT_ERROR_CODE = "runaway_output";
export const RUNAWAY_OUTPUT_ERROR_PREFIX = "runaway_output:";

export const REPEAT_WINDOW_CHARS = 8_192;
export const REPEAT_MIN_SPAN_CHARS = 3_072;
export const REPEAT_MAX_PERIOD_CHARS = 1_024;
export const REPEAT_MIN_CYCLES = 6;
export const REPEAT_CHECK_INTERVAL_CHARS = 512;

const CHARS_PER_TOKEN_ESTIMATE = 4;

export type RunawayChannel = "text" | "thinking" | "toolcall";
type RepetitionChannel = "text" | "thinking";

export interface RepetitionMatch {
  period: number;
  cycles: number;
  spanChars: number;
}

export interface RunawayTrip {
  kind: "repetition_loop" | "max_turn_output_tokens";
  channel: RunawayChannel;
  message: string;
  estimatedOutputTokens: number;
  maxOutputTokens?: number;
  repetition?: RepetitionMatch;
}

export function isRunawayOutputError(message: string | undefined): boolean {
  return Boolean(message && message.trimStart().startsWith(RUNAWAY_OUTPUT_ERROR_PREFIX));
}

export function runawayOutputError(raw: string): { code: typeof RUNAWAY_OUTPUT_ERROR_CODE; message: string } {
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith(RUNAWAY_OUTPUT_ERROR_PREFIX)
    ? trimmed.slice(RUNAWAY_OUTPUT_ERROR_PREFIX.length).trim()
    : trimmed;
  return {
    code: RUNAWAY_OUTPUT_ERROR_CODE,
    message: stripped || "Model response stopped by runaway output guard",
  };
}

/**
 * Output token ceiling for the stream guard: explicit caller `maxTokens` when set, otherwise the model's own catalog
 * `maxTokens`, or `undefined` when neither is known. Never invents a lower cap below the model's catalog limit.
 */
export function maxTurnOutputTokens(
  modelMaxTokens: number | undefined,
  explicitMaxTokens?: number,
): number | undefined {
  if (typeof explicitMaxTokens === "number" && Number.isFinite(explicitMaxTokens) && explicitMaxTokens > 0) {
    return Math.ceil(explicitMaxTokens);
  }
  if (typeof modelMaxTokens === "number" && Number.isFinite(modelMaxTokens) && modelMaxTokens > 0) {
    return Math.ceil(modelMaxTokens);
  }
  return undefined;
}

/**
 * Checks whether the tail of `text` ends with a contiguous exact periodic repetition of period `1..REPEAT_MAX_PERIOD_CHARS`
 * spanning at least `REPEAT_MIN_SPAN_CHARS` characters and `REPEAT_MIN_CYCLES` full cycles.
 */
export function detectRepetitionLoop(
  text: string,
  opts?: {
    minSpanChars?: number;
    maxPeriodChars?: number;
    minCycles?: number;
  },
): RepetitionMatch | null {
  const minSpan = opts?.minSpanChars ?? REPEAT_MIN_SPAN_CHARS;
  const maxPeriod = opts?.maxPeriodChars ?? REPEAT_MAX_PERIOD_CHARS;
  const minCycles = opts?.minCycles ?? REPEAT_MIN_CYCLES;
  const len = text.length;
  if (len < minSpan) return null;

  const upperPeriod = Math.min(maxPeriod, Math.floor(len / minCycles));
  const lastIdx = len - 1;
  const lastChar = text.charCodeAt(lastIdx);
  const prevChar = text.charCodeAt(lastIdx - 1);

  for (let period = 1; period <= upperPeriod; period++) {
    // Fast O(1) rejection on last, second-to-last, and midpoint characters before scanning.
    if (text.charCodeAt(lastIdx - period) !== lastChar) continue;
    if (period > 1 && text.charCodeAt(lastIdx - 1 - period) !== prevChar) continue;
    const mid = period >> 1;
    if (mid > 1 && text.charCodeAt(lastIdx - mid) !== text.charCodeAt(lastIdx - mid - period)) continue;

    const maxCheck = len - period;
    let matched = 0;
    while (matched < maxCheck && text.charCodeAt(lastIdx - matched) === text.charCodeAt(lastIdx - matched - period)) {
      matched++;
    }
    const spanChars = matched + period;
    if (spanChars >= minSpan) {
      const cycles = Math.floor(spanChars / period);
      if (cycles >= minCycles) {
        return { period, cycles, spanChars };
      }
    }
  }
  return null;
}

interface ChannelState {
  tail: string;
  charsSinceCheck: number;
}

export class RunawayOutputGuard {
  readonly maxOutputTokens: number | undefined;
  private readonly channels: Record<RepetitionChannel, ChannelState> = {
    text: { tail: "", charsSinceCheck: 0 },
    thinking: { tail: "", charsSinceCheck: 0 },
  };
  private totalChars = 0;

  constructor(options?: { maxOutputTokens?: number }) {
    const cap = options?.maxOutputTokens;
    this.maxOutputTokens =
      typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? Math.ceil(cap) : undefined;
  }

  get estimatedOutputTokens(): number {
    return Math.ceil(this.totalChars / CHARS_PER_TOKEN_ESTIMATE);
  }

  observe(ev: AssistantMessageEvent): RunawayTrip | null {
    let channel: RunawayChannel | null = null;
    let delta = "";
    if (ev.type === "text_delta") {
      channel = "text";
      delta = ev.delta;
    } else if (ev.type === "thinking_delta") {
      channel = "thinking";
      delta = ev.delta;
    } else if (ev.type === "toolcall_delta") {
      channel = "toolcall";
      delta = ev.delta;
    }

    if (!channel || delta.length === 0) return null;

    this.totalChars += delta.length;

    // Only check for repetition loops on text and thinking deltas; tool-call arguments legitimately carry
    // large repeated fixtures (CSVs, repeated lines, test padding).
    if (channel === "text" || channel === "thinking") {
      const state = this.channels[channel];
      const combined = state.tail.length + delta.length;
      state.tail =
        combined > REPEAT_WINDOW_CHARS
          ? (state.tail + delta).slice(combined - REPEAT_WINDOW_CHARS)
          : state.tail + delta;
      state.charsSinceCheck += delta.length;

      if (state.charsSinceCheck >= REPEAT_CHECK_INTERVAL_CHARS && state.tail.length >= REPEAT_MIN_SPAN_CHARS) {
        state.charsSinceCheck = 0;
        const match = detectRepetitionLoop(state.tail);
        if (match) {
          return {
            kind: "repetition_loop",
            channel,
            estimatedOutputTokens: this.estimatedOutputTokens,
            ...(this.maxOutputTokens !== undefined ? { maxOutputTokens: this.maxOutputTokens } : {}),
            repetition: match,
            // Avoid retryable-error substrings such as "terminated" or "timeout" so pi-durable fails cleanly once.
            message: `${RUNAWAY_OUTPUT_ERROR_PREFIX} stopped model stream after detecting a repeated output loop (${match.cycles} consecutive repeats of a ${match.period}-char pattern across ${match.spanChars} chars in ${channel})`,
          };
        }
      }
    }

    if (this.maxOutputTokens !== undefined) {
      const estTokens = this.estimatedOutputTokens;
      if (estTokens > this.maxOutputTokens) {
        return {
          kind: "max_turn_output_tokens",
          channel,
          estimatedOutputTokens: estTokens,
          maxOutputTokens: this.maxOutputTokens,
          message: `${RUNAWAY_OUTPUT_ERROR_PREFIX} stopped model stream at per-turn output limit (${estTokens} tokens > ${this.maxOutputTokens} token cap)`,
        };
      }
    }

    return null;
  }
}
