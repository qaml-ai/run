import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

/**
 * Provider-agnostic mid-stream runaway output guard.
 *
 * Prevents degenerate generation loops from burning tens of thousands of tokens in a single turn by monitoring
 * streamed deltas:
 * 1. Repeated-output loop detection on `text_delta` and `thinking_delta`: aborts immediately when a text or thinking
 *    channel emits a contiguous exact periodic repetition (period 1..1024 chars, >= 6 consecutive repeats,
 *    >= 3,072 chars total). Tool arguments use stricter thresholds (CE-124).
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
  return detectTail(text, text.length, opts);
}

function detectTail(
  text: string,
  windowChars: number,
  opts?: Parameters<typeof detectRepetitionLoop>[1],
): RepetitionMatch | null {
  const minSpan = opts?.minSpanChars ?? REPEAT_MIN_SPAN_CHARS;
  const maxPeriod = opts?.maxPeriodChars ?? REPEAT_MAX_PERIOD_CHARS;
  const minCycles = opts?.minCycles ?? REPEAT_MIN_CYCLES;
  const len = Math.min(text.length, windowChars);
  if (len < minSpan) return null;

  const upperPeriod = Math.min(maxPeriod, Math.floor(len / minCycles), len - 1);
  if (!(upperPeriod >= 1)) return null;
  const last = text.length - 1;
  // matched(p) is z[p] of the reversed window. Reuse the prefix match in [left, right).
  // Successful extensions advance the frontier, so total work is O(len + upperPeriod) (CE-127).
  const z = new Int32Array(upperPeriod + 1);
  let left = 0;
  let right = 0;
  for (let period = 1; period <= upperPeriod; period++) {
    let matched = period < right ? Math.min(z[period - left]!, right - period) : 0;
    while (period + matched < len && text.charCodeAt(last - matched) === text.charCodeAt(last - period - matched)) {
      matched++;
    }
    z[period] = matched;
    if (period + matched > right) {
      left = period;
      right = period + matched;
    }
    const spanChars = matched + period;
    if (spanChars >= minSpan) {
      const cycles = Math.floor(spanChars / period);
      if (cycles >= minCycles) {
        // Only sub-two-cycle options can qualify without covering the old suffix probes.
        if (matched < period) {
          const mid = period >> 1;
          if (matched < 2 || (mid > 1 && text.charCodeAt(last - mid) !== text.charCodeAt(last - period - mid))) continue;
        }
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

// CE-124: require both a long span and at least 1,024 short repeats. Check inside large deltas too,
// since a provider may deliver an entire argument (including its closing JSON) in one event.
const TOOL_LOOP = { minSpanChars: 32_768, maxPeriodChars: 64, minCycles: 1_024 };
const TOOL_WINDOW = TOOL_LOOP.maxPeriodChars * TOOL_LOOP.minCycles;
const TOOL_INTERVAL = 4_096;

function observeToolArgs(state: ChannelState, delta: string): RepetitionMatch | null {
  for (let offset = 0; offset < delta.length;) {
    const size = Math.min(TOOL_INTERVAL - state.charsSinceCheck, delta.length - offset);
    state.tail += delta.slice(offset, offset + size);
    offset += size;
    state.charsSinceCheck += size;
    if (state.charsSinceCheck < TOOL_INTERVAL) break;
    state.charsSinceCheck = 0;
    if (state.tail.length > 2 * TOOL_WINDOW) state.tail = state.tail.slice(-TOOL_WINDOW);
    const match = detectTail(state.tail, TOOL_WINDOW, TOOL_LOOP);
    if (!match) continue;
    // Even exact runs can be base64 (zero-filled files), indentation, repeated rows, JSON or markup.
    // Inspect two cycles so an escaped newline split across the period boundary still matches.
    const sample = state.tail.slice(-2 * match.period);
    if (/^(?:[A-Za-z0-9+/=_-]+|\s+)$/.test(sample) || /\\[nrt]|[{},<>]/.test(sample)) continue;
    return match;
  }
  return null;
}

export class RunawayOutputGuard {
  readonly maxOutputTokens: number | undefined;
  private readonly channels: Record<RepetitionChannel, ChannelState> = {
    text: { tail: "", charsSinceCheck: 0 },
    thinking: { tail: "", charsSinceCheck: 0 },
  };
  private readonly toolArgs = new Map<number, ChannelState>();
  private totalChars = 0;

  constructor(options?: { maxOutputTokens?: number }) {
    this.maxOutputTokens = maxTurnOutputTokens(options?.maxOutputTokens);
  }

  get estimatedOutputTokens(): number {
    return Math.ceil(this.totalChars / CHARS_PER_TOKEN_ESTIMATE);
  }

  observe(ev: AssistantMessageEvent): RunawayTrip | null {
    if (ev.type === "toolcall_end") this.toolArgs.delete(ev.contentIndex);
    if (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") return null;
    const { delta } = ev;
    if (!delta.length) return null;
    const channel = ev.type === "text_delta" ? "text" : ev.type === "thinking_delta" ? "thinking" : "toolcall";
    this.totalChars += delta.length;

    let match: RepetitionMatch | null = null;
    if (channel === "toolcall") {
      let state = this.toolArgs.get(ev.contentIndex);
      if (!state) {
        state = { tail: "", charsSinceCheck: 0 };
        this.toolArgs.set(ev.contentIndex, state);
      }
      match = observeToolArgs(state, delta);
    } else {
      const state = this.channels[channel];
      state.tail += delta;
      state.charsSinceCheck += delta.length;

      if (state.charsSinceCheck >= REPEAT_CHECK_INTERVAL_CHARS && state.tail.length >= REPEAT_MIN_SPAN_CHARS) {
        state.charsSinceCheck = 0;
        if (state.tail.length > 2 * REPEAT_WINDOW_CHARS) {
          state.tail = state.tail.slice(-REPEAT_WINDOW_CHARS);
        }
        match = detectTail(state.tail, REPEAT_WINDOW_CHARS);
      }
    }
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
