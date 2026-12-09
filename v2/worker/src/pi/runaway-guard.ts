import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

/**
 * Provider-agnostic mid-stream runaway output guard.
 *
 * Prevents a single model turn from burning tens of thousands of tokens (e.g. a ~99k-token loop when a reasoning model
 * stalls or repeats itself) by monitoring streamed deltas across text, thinking, and tool call channels:
 * 1. Repeated-output loop detection: aborts immediately when a channel emits a contiguous exact periodic repetition
 *    (period 1..1024 chars, >= 6 consecutive repeats, >= 3,072 chars total).
 * 2. Per-turn output token ceiling: aborts if estimated or reported output tokens exceed the turn's cap (32,768 tokens
 *    by default for off/minimal/low/medium thinking; 65,536 for high; 131,072 for xhigh/max, or an explicit caller cap).
 *
 * Runs purely on the streaming layer so normal golden request bodies remain unchanged while misbehaving upstream
 * streams are closed immediately to stop token generation and billing.
 */

export const RUNAWAY_OUTPUT_ERROR_CODE = "runaway_output";
export const RUNAWAY_OUTPUT_ERROR_PREFIX = "runaway_output:";

export const DEFAULT_MAX_TURN_OUTPUT_TOKENS = 32_768;
export const HIGH_THINKING_MAX_TURN_OUTPUT_TOKENS = 65_536;
export const LONG_THINKING_MAX_TURN_OUTPUT_TOKENS = 131_072;

export const REPEAT_WINDOW_CHARS = 8_192;
export const REPEAT_MIN_SPAN_CHARS = 3_072;
export const REPEAT_MAX_PERIOD_CHARS = 1_024;
export const REPEAT_MIN_CYCLES = 6;
export const REPEAT_CHECK_INTERVAL_CHARS = 512;

const CHARS_PER_TOKEN_ESTIMATE = 4;

export type RunawayChannel = "text" | "thinking" | "toolcall";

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
  maxOutputTokens: number;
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

/** Per-turn output token ceiling for the stream guard, respecting explicit caller caps and high-effort thinking. */
export function maxTurnOutputTokens(
  modelMaxTokens: number | undefined,
  reasoning: string | undefined,
  explicitMaxTokens?: number,
): number {
  if (typeof explicitMaxTokens === "number" && Number.isFinite(explicitMaxTokens) && explicitMaxTokens > 0) {
    return Math.ceil(explicitMaxTokens);
  }
  const thinkingCap =
    reasoning === "xhigh" || reasoning === "max"
      ? LONG_THINKING_MAX_TURN_OUTPUT_TOKENS
      : reasoning === "high"
        ? HIGH_THINKING_MAX_TURN_OUTPUT_TOKENS
        : DEFAULT_MAX_TURN_OUTPUT_TOKENS;
  if (typeof modelMaxTokens === "number" && Number.isFinite(modelMaxTokens) && modelMaxTokens > 0) {
    return Math.min(Math.ceil(modelMaxTokens), thinkingCap);
  }
  return thinkingCap;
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
  readonly maxOutputTokens: number;
  private readonly channels: Record<RunawayChannel, ChannelState> = {
    text: { tail: "", charsSinceCheck: 0 },
    thinking: { tail: "", charsSinceCheck: 0 },
    toolcall: { tail: "", charsSinceCheck: 0 },
  };
  private totalChars = 0;
  private reportedOutputTokens = 0;

  constructor(options: { maxOutputTokens: number }) {
    this.maxOutputTokens = Math.max(1, Math.ceil(options.maxOutputTokens));
  }

  get estimatedOutputTokens(): number {
    return Math.max(this.reportedOutputTokens, Math.ceil(this.totalChars / CHARS_PER_TOKEN_ESTIMATE));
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

    if ("partial" in ev && ev.partial?.usage?.output && ev.partial.usage.output > this.reportedOutputTokens) {
      this.reportedOutputTokens = ev.partial.usage.output;
    }

    if (channel && delta.length > 0) {
      this.totalChars += delta.length;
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
            maxOutputTokens: this.maxOutputTokens,
            repetition: match,
            // Avoid retryable-error substrings such as "terminated" or "timeout" so pi-durable fails cleanly once.
            message: `${RUNAWAY_OUTPUT_ERROR_PREFIX} stopped model stream after detecting a repeated output loop (${match.cycles} consecutive repeats of a ${match.period}-char pattern across ${match.spanChars} chars in ${channel})`,
          };
        }
      }
    }

    const estTokens = this.estimatedOutputTokens;
    if (estTokens > this.maxOutputTokens) {
      return {
        kind: "max_turn_output_tokens",
        channel: channel ?? "text",
        estimatedOutputTokens: estTokens,
        maxOutputTokens: this.maxOutputTokens,
        message: `${RUNAWAY_OUTPUT_ERROR_PREFIX} stopped model stream at per-turn output limit (${estTokens} tokens > ${this.maxOutputTokens} token cap)`,
      };
    }

    return null;
  }
}
