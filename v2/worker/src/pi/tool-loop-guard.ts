import { isDeepStrictEqual } from "node:util";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  CORRECTION_MARKER, LENGTH_CONTINUATION_MARKER, OUTCOME_MARKER, STRUCTURED_OUTPUT_MARKER, userMessagePrefix,
} from "./run-input-markers.ts";

export const TOOL_LOOP_ERROR_CODE = "tool_loop_detected";
export type ToolLoopMatch =
  | { kind: "identical"; count: number; toolNames: string[]; message: string }
  | { kind: "alternating"; cycles: number; toolNames: string[]; message: string };

const markers = [LENGTH_CONTINUATION_MARKER, STRUCTURED_OUTPUT_MARKER, CORRECTION_MARKER, OUTCOME_MARKER];
const prefixLength = Math.max(...markers.map(m => m.length));

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]))
    : v);
}

type Round = { sig: string; names: string[]; results: ToolResultMessage[] };

// V2-L57: compare full outputs in call order, ignoring execution metadata such as timestamps.
function sameRound(a: Round, b: Round): boolean {
  return a.sig === b.sig && a.results.every((result, i) =>
    result.isError === b.results[i]!.isError && isDeepStrictEqual(result.content, b.results[i]!.content));
}

export function detectToolCallLoop(messages: readonly Message[], maxIdentical: number | null): ToolLoopMatch | null {
  if (maxIdentical === null || !Number.isFinite(maxIdentical) || maxIdentical < 2) return null;
  const rounds: Round[] = [];
  let count = 0;
  const executed = new Map<string, ToolResultMessage>();
  const cycles = Math.max(3, maxIdentical - 1);
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      const prefix = userMessagePrefix(msg, prefixLength);
      if (!markers.some(m => prefix?.startsWith(m))) break;
    }
    if (msg.role === "toolResult") executed.set(msg.toolCallId, msg);
    if (msg.role !== "assistant") continue;
    const failed = msg.stopReason === "aborted" || msg.stopReason === "error";
    const calls = msg.content.filter(c => c.type === "toolCall").filter(c => !failed || executed.has(c.id));
    if (calls.some(c => !executed.has(c.id))) break;
    const results = calls.map(c => executed.get(c.id)!);
    executed.clear();
    if (!calls.length) continue;
    const sig = JSON.stringify(calls.map(c => [c.name, canonicalJson(c.arguments)]));
    const round = { sig, names: calls.map(c => c.name), results };
    if (count === rounds.length && (!count || sameRound(round, rounds[0]!))) count++;
    rounds.push(round);
    // Only an unbroken identical tail needs an exact count beyond the alternation window.
    if (rounds.length >= cycles * 2 && count !== rounds.length) break;
  }
  const first = rounds[0];
  if (!first) return null;
  if (count >= maxIdentical) {
    return { kind: "identical", count, toolNames: first.names, message: "Repeated identical tool calls" };
  }
  if (rounds.length >= cycles * 2 && first.sig !== rounds[1]!.sig &&
      rounds.slice(0, cycles * 2).every((round, i) => sameRound(round, rounds[i % 2]!))) {
    return {
      kind: "alternating", cycles, toolNames: [...new Set([...first.names, ...rounds[1]!.names])],
      message: "Repeated alternating tool calls",
    };
  }
  return null;
}
