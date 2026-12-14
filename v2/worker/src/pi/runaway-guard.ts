import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { defineExtension, hook, ToolTask, type Extension } from "@earendil-works/pi-durable";

/**
 * Provider-agnostic mid-stream runaway output guard.
 *
 * Prevents degenerate generation loops from burning tens of thousands of tokens in a single turn by monitoring
 * streamed deltas:
 * 1. Repeated-output loop detection on `text_delta` and `thinking_delta`: aborts immediately when a text or thinking
 *    channel emits a contiguous exact periodic repetition (period 1..1024 chars, >= 6 consecutive repeats,
 *    >= 3,072 chars total). Tool arguments use stricter thresholds (CE-124).
 * 2. Per-turn and cumulative output limits, the model/caller ceiling, and estimated spend.
 *    Estimates supplement settled usage while the provider has yet to report the current turn.
 *
 * Runs purely on the streaming layer so normal golden request bodies remain unchanged while misbehaving upstream
 * streams are closed immediately to stop token generation and billing.
 */

export const RUNAWAY_OUTPUT_ERROR_CODE = "runaway_output";
export const RUNAWAY_OUTPUT_ERROR_PREFIX = "runaway_output:";

export const SPEND_LIMIT_ERROR_PREFIX = "spend_limit_exceeded:";
export const OUTPUT_LIMIT_ERROR_PREFIX = "output_limit_exceeded:";
export const MODEL_STREAM_STALLED_PREFIX = "model_stream_stalled:";

export function classifyStreamGuardError(detail: string | undefined): { code: string; message: string } | null {
  const text = detail?.trim();
  if (!text) return null;
  if (isRunawayOutputError(text)) return runawayOutputError(text);
  for (const [prefix, fallback] of [
    [SPEND_LIMIT_ERROR_PREFIX, "Run spend limit exceeded"],
    [OUTPUT_LIMIT_ERROR_PREFIX, "Run output limit exceeded"],
    [MODEL_STREAM_STALLED_PREFIX, "Model stream stalled"],
  ] as const) {
    if (text.startsWith(prefix)) return { code: prefix.slice(0, -1), message: text.slice(prefix.length).trim() || fallback };
  }
  return null;
}

// Pi retries on HTTP status substrings even inside token counts, seconds and decimal prices.
export function guardMessage(message: string): string {
  return message.replace(/(?=50[234]|429)(\d)/g, "$1\u2009");
}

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
  errorCode: "runaway_output" | "output_limit_exceeded" | "spend_limit_exceeded";
  kind: "repetition_loop" | "max_turn_output_tokens" | "max_run_output_tokens" | "spend_limit";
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
  whitespace?: number;
}

// CE-124: check inside large deltas before closing JSON obscures a repeated tail.
const TOOL_INTERVAL = 2_048;
type ToolTier = { window: number; minSpanChars: number; maxPeriodChars: number; minCycles: number; structured: boolean };
const toolTiers: readonly ToolTier[] = [
  { window: 12_288, minSpanChars: 6_144, maxPeriodChars: 256, minCycles: 24, structured: false },
  { window: 32_768, minSpanChars: 24_576, maxPeriodChars: 1_024, minCycles: 24, structured: true },
];
// V2-L40. Redirections contain ">" and skip the short, markup-sensitive tier.
// Eight full 1,024-char periods fit before the next 2 KiB probe, even with a JSON prefix.
const bashTail = { window: 16_384, minSpanChars: 8_192, maxPeriodChars: 1_024, minCycles: 8, structured: true };
const bashStreamTiers = [toolTiers[0]!, bashTail];
const bashLoopTiers: readonly ToolTier[] = [
  bashTail,
  { window: 8_192, minSpanChars: 4_096, maxPeriodChars: 64, minCycles: 128, structured: false },
];

function exemptToolSample(sample: string, period: number, structured: boolean): boolean {
  // Two cycles can start halfway through an escaped newline.
  if (/^[nrt]/.test(sample) && sample.endsWith("\\")) sample = "\\" + sample.slice(0, -1);
  if (/^[A-Za-z0-9+/=_-]+$/.test(sample) || /^(?:\s|\\[nrt])+$/.test(sample)) return true;
  if (!structured) return /\\[nrt]|[\n\r\t{},<>]/.test(sample);

  // Align one full period to a tag or row boundary, regardless of where the delta ended.
  const tag = sample.indexOf("<");
  if (tag >= 0 && tag < period && /^(?:<[^<>]+>|\s|\\[nrt])+$/.test(sample.slice(tag, tag + period))) return true;
  const newline = /\r?\n|(?:\\r)?\\n/.exec(sample);
  if (!newline || newline.index >= period) return false;
  const start = (newline.index + newline[0].length) % period;
  const linePeriod = sample.slice(start, start + period);
  return /^(?:[A-Za-z0-9_.\-+ ]+(?:[,\t][A-Za-z0-9_.\-+ ]+)+(?:\r?\n|(?:\\r)?\\n))+$/.test(linePeriod);
}

function matchToolTiers(tail: string, tiers: readonly ToolTier[]): RepetitionMatch | null {
  for (const tier of tiers) {
    const match = detectTail(tail, tier.window, tier);
    if (!match) continue;
    const sample = tail.slice(-2 * match.period);
    if (!exemptToolSample(sample, match.period, tier.structured)) return match;
  }
  return null;
}

export function repeatedBashCommand(command: string): RepetitionMatch | null {
  return scanTextAtIntervals(stripHeredocs(command), [bashTail]);
}

function observeToolArgs(state: ChannelState, delta: string, name?: string): RepetitionMatch | "padding" | null {
  for (let offset = 0; offset < delta.length;) {
    const size = Math.min(TOOL_INTERVAL - state.charsSinceCheck, delta.length - offset);
    const chunk = delta.slice(offset, offset + size);
    // Bound leading JSON padding on any tool and whitespace storms inside executable input.
    // File contents (including long indentation) are data and must not have a size cutoff.
    if (name === "bash" || name === "codemode" || state.tail.length === (state.whitespace ?? 0)) {
      const prefix = chunk.length - chunk.trimStart().length;
      if ((state.whitespace ?? 0) + prefix >= 4096) return "padding";
      state.whitespace = prefix === size ? (state.whitespace ?? 0) + size : size - chunk.trimEnd().length;
    }
    state.tail += chunk;
    offset += size;
    state.charsSinceCheck += size;
    if (state.charsSinceCheck < TOOL_INTERVAL) break;
    state.charsSinceCheck = 0;
    if (state.tail.length > 65_536) state.tail = state.tail.slice(-32_768);
    const match = matchToolTiers(state.tail, name === "bash" ? bashStreamTiers : toolTiers);
    if (match) return match;
  }
  return null;
}

export interface RunawayOutputGuardOptions {
  /** Catalog or caller ceiling, separate from the explicit per-turn run limit. */
  maxOutputTokens?: number;
  maxTurnOutputTokens?: number | null;
  maxRunOutputTokens?: number | null;
  priorRunOutputTokens?: number;
  spendLimitUsd?: number | null;
  priorRunSpendUsd?: number;
  outputUsdPerMillionTokens?: number | null;
}

export class RunawayOutputGuard {
  readonly maxOutputTokens: number | undefined;
  private readonly channels: Record<RepetitionChannel, ChannelState> = {
    text: { tail: "", charsSinceCheck: 0 },
    thinking: { tail: "", charsSinceCheck: 0 },
  };
  private readonly toolArgs = new Map<number, ChannelState>();
  private totalChars = 0;

  private readonly options: RunawayOutputGuardOptions;

  constructor(options: RunawayOutputGuardOptions = {}) {
    this.options = options;
    this.maxOutputTokens = maxTurnOutputTokens(options.maxOutputTokens);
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

    let match: RepetitionMatch | "padding" | null = null;
    if (channel === "toolcall") {
      let state = this.toolArgs.get(ev.contentIndex);
      if (!state) {
        state = { tail: "", charsSinceCheck: 0 };
        this.toolArgs.set(ev.contentIndex, state);
      }
      const block = ev.partial?.content?.[ev.contentIndex];
      match = observeToolArgs(state, delta, block?.type === "toolCall" ? block.name : undefined);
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
    const estTokens = this.estimatedOutputTokens;
    const { maxTurnOutputTokens: turnCap, maxRunOutputTokens: runCap, spendLimitUsd, outputUsdPerMillionTokens: price } = this.options;
    const base = { channel, estimatedOutputTokens: estTokens } as const;
    if (turnCap != null && estTokens > turnCap) {
      return {
        ...base, errorCode: "output_limit_exceeded", kind: "max_turn_output_tokens", maxOutputTokens: turnCap,
        message: guardMessage(`${OUTPUT_LIMIT_ERROR_PREFIX} turn output (${estTokens} tokens > ${turnCap} token limit)`),
      };
    }
    const totalOut = (this.options.priorRunOutputTokens ?? 0) + estTokens;
    if (runCap != null && totalOut > runCap) {
      return {
        ...base, errorCode: "output_limit_exceeded", kind: "max_run_output_tokens", maxOutputTokens: runCap,
        message: guardMessage(`${OUTPUT_LIMIT_ERROR_PREFIX} run output (${totalOut} tokens > ${runCap} token limit)`),
      };
    }
    if (this.maxOutputTokens !== undefined && estTokens > this.maxOutputTokens) {
      return {
        ...base, errorCode: "runaway_output", kind: "max_turn_output_tokens", maxOutputTokens: this.maxOutputTokens,
        message: guardMessage(`${RUNAWAY_OUTPUT_ERROR_PREFIX} turn output (${estTokens} tokens > ${this.maxOutputTokens} token cap)`),
      };
    }
    if (spendLimitUsd != null && price != null && price > 0 && estTokens > 0) {
      const cost = (this.options.priorRunSpendUsd ?? 0) + estTokens * price / 1_000_000;
      if (cost >= spendLimitUsd) {
        return {
          ...base, errorCode: "spend_limit_exceeded", kind: "spend_limit",
          message: guardMessage(`${SPEND_LIMIT_ERROR_PREFIX} run spend ($${cost.toFixed(6)} >= $${spendLimitUsd.toFixed(6)})`),
        };
      }
    }
    if (match === "padding") return {
      ...base, errorCode: "runaway_output", kind: "repetition_loop",
      message: `${RUNAWAY_OUTPUT_ERROR_PREFIX} repeated output (4096 consecutive whitespace characters in toolcall)`,
    };
    return match ? this.repetition(channel, match) : null;
  }

  repetition(channel: RunawayChannel, match: RepetitionMatch): RunawayTrip {
    return {
      errorCode: "runaway_output",
      kind: "repetition_loop",
      channel,
      estimatedOutputTokens: this.estimatedOutputTokens,
      ...(this.maxOutputTokens !== undefined ? { maxOutputTokens: this.maxOutputTokens } : {}),
      repetition: match,
      // Avoid retryable-error substrings such as "terminated" or "timeout" so pi-durable fails cleanly once.
      message: guardMessage(`${RUNAWAY_OUTPUT_ERROR_PREFIX} repeated output (${match.cycles} consecutive repeats of a ${match.period}-char pattern across ${match.spanChars} chars in ${channel})`),
    };
  }
}

export interface DegenerateToolCallMatch {
  kind: "repeated_shell_stage" | "repetition_loop";
  reason: string;
}

function* unquotedPositions(text: string, state = { quote: "" }): Generator<number> {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\" && state.quote !== "'") i++;
    else if (state.quote) {
      if (ch === state.quote) state.quote = "";
    } else if (ch === "'" || ch === '"') state.quote = ch;
    else yield i;
  }
}

function stripHeredocs(command: string): string {
  if (!command.includes("<<")) return command;
  const lines = command.split("\n");
  const state = { quote: "" };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const pos of unquotedPositions(line, state)) {
      if (!line.startsWith("<<", pos) || line[pos - 1] === "<") continue;
      const opener = /^<<(-?)\s*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)"|([A-Za-z_][A-Za-z0-9_]*))/.exec(line.slice(pos));
      if (!opener) continue;
      const delim = opener[2] ?? opener[3] ?? opener[4];
      let end = i + 1;
      while (end < lines.length) {
        const candidate = lines[end]!;
        if ((opener[1] ? candidate.replace(/^\t+/, "") : candidate.trim()) === delim) break;
        end++;
      }
      if (end === lines.length) return lines.join("\n");
      lines.fill("", i + 1, end);
      i = end;
      state.quote = "";
      break;
    }
  }
  return lines.join("\n");
}

function repeatedShellStage(command: string): DegenerateToolCallMatch | null {
  let start = 0;
  let connector = "";
  let previousConnector = "";
  let previousStage = "";
  let count = 0;
  function finishStage(end: number): DegenerateToolCallMatch | null {
    const stage = command.slice(start, end).replace(/\s+/g, " ").trim();
    if (!stage) return null;
    count = connector && stage.length <= 40
      ? (connector === previousConnector && stage === previousStage ? count + 1 : 1)
      : 0;
    previousConnector = connector;
    previousStage = stage;
    return count >= 64 ? {
      kind: "repeated_shell_stage",
      reason: `stage "${connector}${stage}" repeated ${count} times consecutively`,
    } : null;
  }
  for (const pos of unquotedPositions(command)) {
    if (pos < start) continue;
    const ch = command[pos]!;
    const paired = (ch === "&" || ch === "|") && command[pos + 1] === ch;
    if (!paired && ch !== "|" && ch !== ";" && ch !== "\n") continue;
    const match = finishStage(pos);
    if (match) return match;
    connector = paired ? ch + ch : ch === "\n" ? ";" : ch;
    start = pos + connector.length;
  }
  return finishStage(command.length);
}

function scanTextAtIntervals(text: string, tiers: readonly ToolTier[]): RepetitionMatch | null {
  const minSpan = Math.min(...tiers.map(t => t.minSpanChars));
  if (text.length < minSpan) return null;
  const maxWindow = Math.max(...tiers.map(t => t.window));
  for (let pos = TOOL_INTERVAL; ; pos += TOOL_INTERVAL) {
    pos = Math.min(pos, text.length);
    const match = matchToolTiers(text.slice(Math.max(0, pos - maxWindow), pos), tiers);
    if (match) return match;
    if (pos === text.length) return null;
  }
}

function scanToolValues(args: unknown): RepetitionMatch | null {
  const pending = [args];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      const match = scanTextAtIntervals(value, toolTiers);
      if (match) return match;
    } else if (value && typeof value === "object") {
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  return null;
}

// Providers can deliver complete calls without streaming enough argument deltas for CE-124.
export function detectDegenerateToolCall(toolName: string, args: unknown): DegenerateToolCallMatch | null {
  let loop: RepetitionMatch | null;
  if (toolName === "bash" && args && typeof args === "object" && "command" in args && typeof args.command === "string") {
    const stripped = stripHeredocs(args.command);
    const stage = repeatedShellStage(stripped);
    if (stage) return stage;
    loop = scanTextAtIntervals(stripped, bashLoopTiers);
  } else {
    loop = scanToolValues(args);
  }
  return loop ? {
    kind: "repetition_loop",
    reason: `${loop.cycles} consecutive repeats of a ${loop.period}-char pattern`,
  } : null;
}

export function createDegenerateToolGuardExtension(): Extension {
  return defineExtension({
    name: "camelrun-degenerate-tool-guard",
    hooks: [hook(ToolTask, {
      beforeTool(call) {
        const match = detectDegenerateToolCall(call.name, call.arguments);
        if (match) return {
          block: `Rejected degenerate repeated command (${match.reason}). The command was not executed; retry with a concise non-repetitive command.`,
        };
      },
    })],
  });
}
