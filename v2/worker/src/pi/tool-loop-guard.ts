import type { Message } from "@earendil-works/pi-ai";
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

export function detectToolCallLoop(messages: readonly Message[], maxIdentical: number | null): ToolLoopMatch | null {
  if (maxIdentical === null || !Number.isFinite(maxIdentical) || maxIdentical < 2) return null;
  const rounds: { sig: string; names: string[] }[] = [];
  let identical = true;
  const executed = new Set<string>();
  const cycles = Math.max(3, maxIdentical - 1);
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      const prefix = userMessagePrefix(msg, prefixLength);
      if (!markers.some(m => prefix?.startsWith(m))) break;
    }
    if (msg.role === "toolResult") executed.add(msg.toolCallId);
    if (msg.role !== "assistant") continue;
    const failed = msg.stopReason === "aborted" || msg.stopReason === "error";
    const calls = msg.content.filter(c => c.type === "toolCall").filter(c => !failed || executed.has(c.id));
    executed.clear();
    if (!calls.length) continue;
    const sig = JSON.stringify(calls.map(c => [c.name, canonicalJson(c.arguments)]));
    if (rounds.length && sig !== rounds[0]!.sig) identical = false;
    rounds.push({ sig, names: calls.map(c => c.name) });
    // Only an unbroken identical tail needs an exact count beyond the alternation window.
    if (rounds.length >= cycles * 2 && !identical) break;
  }
  const first = rounds[0];
  if (!first) return null;
  let count = 1;
  while (rounds[count]?.sig === first.sig) count++;
  if (count >= maxIdentical) {
    return { kind: "identical", count, toolNames: first.names, message: "Repeated identical tool calls" };
  }
  if (rounds.length >= cycles * 2 && first.sig !== rounds[1]!.sig &&
      rounds.slice(0, cycles * 2).every((round, i) => round.sig === rounds[i % 2]!.sig)) {
    return {
      kind: "alternating", cycles, toolNames: [...new Set([...first.names, ...rounds[1]!.names])],
      message: "Repeated alternating tool calls",
    };
  }
  return null;
}
