import type { NestedToolCallRecord } from "../types.ts";

export interface CodemodeToolCallLike {
  id: string;
  name: string;
  argumentsJson?: string;
  args?: Record<string, unknown>;
  nestedCalls?: NestedToolCallRecord[];
}

export interface CodemodeHistoryMessageLike {
  seq: number;
  runId: string | null;
  role: string;
  content: object;
  createdAt: number;
}

interface MutableContent {
  toolCalls?: CodemodeToolCallLike[];
  toolCallId?: string;
  toolName?: string;
  nestedCalls?: NestedToolCallRecord[];
  text?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

function contentOf(m: CodemodeHistoryMessageLike): MutableContent {
  return (m.content ?? {}) as MutableContent;
}

function syntheticToolMessage<M extends CodemodeHistoryMessageLike>(
  seq: number,
  runId: string | null,
  nc: NestedToolCallRecord,
  fallbackAt: number,
): M {
  return {
    seq,
    runId,
    role: "tool",
    content: {
      text: nc.text ?? "",
      toolCallId: nc.id,
      toolName: nc.name,
      ...(nc.toolImages?.length ? { toolImages: nc.toolImages } : {}),
      ...(nc.toolImageUrls?.length ? { toolImageUrls: nc.toolImageUrls } : {}),
      ...(nc.isError ? { isError: true } : {}),
    },
    createdAt: nc.finishedAt ?? nc.createdAt ?? fallbackAt,
  } as M;
}

/**
 * Earliest assistant message `seq` containing an unanswered `codemode` call (no matching `role: "tool"` result
 * in `messages`), or `null` when every `codemode` call in this window has finished.
 */
export function openCodemodeSeq(messages: readonly CodemodeHistoryMessageLike[]): number | null {
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role !== "tool") continue;
    const callId = contentOf(m).toolCallId;
    if (typeof callId === "string" && callId) answered.add(callId);
  }
  let earliest: number | null = null;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const calls = contentOf(m).toolCalls ?? [];
    if (calls.some((call) => call.name === "codemode" && !answered.has(call.id))) {
      earliest = earliest === null ? m.seq : Math.min(earliest, m.seq);
    }
  }
  return earliest;
}

/**
 * Expands persisted `codemode` invocations that recorded nested tool calls into native tool calls and synthetic
 * tool results for facade replay, live streaming, and trace projection.
 *
 * - Settled `codemode` calls with nested calls emit nested `toolCalls` on the assistant message and emit each `done`
 *   nested result at the outer `role: "tool"` message's `seq` (keeping `sevt_ps`/`sevt_mp` anchors aligned).
 * - In-flight `codemode` calls with nested calls emit `done` nested results immediately after the assistant message.
 * - Unanswered `codemode` calls with zero nested calls so far are temporarily omitted so live streams do not emit
 *   an orphan `codemode` call right before the script's first nested tool runs; settled 0-nested calls remain intact.
 */
export function expandCodemodeMessages<M extends CodemodeHistoryMessageLike>(messages: readonly M[]): M[] {
  const answered = new Set<string>();
  const toolResultByCallId = new Map<string, M>();
  const seenAssistantCalls = new Set<string>();

  for (const m of messages) {
    const c = contentOf(m);
    if (m.role === "assistant") {
      for (const call of c.toolCalls ?? []) {
        if (typeof call?.id === "string") seenAssistantCalls.add(call.id);
      }
    } else if (m.role === "tool" && typeof c.toolCallId === "string" && c.toolCallId) {
      answered.add(c.toolCallId);
      toolResultByCallId.set(c.toolCallId, m);
    }
  }

  const out: M[] = [];
  const expandedCodemodeCalls = new Map<string, NestedToolCallRecord[]>();

  for (const m of messages) {
    const c = contentOf(m);
    if (m.role === "assistant") {
      const calls = c.toolCalls;
      if (!Array.isArray(calls) || calls.length === 0) {
        out.push(m);
        continue;
      }

      const nextCalls: CodemodeToolCallLike[] = [];
      const inlineTools: M[] = [];
      for (const call of calls) {
        if (call.name !== "codemode") {
          nextCalls.push(call);
          continue;
        }
        const nested = Array.isArray(call.nestedCalls) ? call.nestedCalls : [];
        if (nested.length > 0) {
          expandedCodemodeCalls.set(call.id, nested);
          const hasOuterResult = toolResultByCallId.has(call.id);
          for (const nc of nested) {
            const args = nc.args ?? {};
            nextCalls.push({
              id: nc.id,
              name: nc.name,
              args,
              argumentsJson: JSON.stringify(args),
            });
            if (nc.status === "done" && !hasOuterResult) {
              inlineTools.push(syntheticToolMessage<M>(m.seq, m.runId, nc, m.createdAt));
            }
          }
        } else if (answered.has(call.id)) {
          nextCalls.push(call);
        }
      }

      const nextContent: MutableContent = { ...c };
      if (nextCalls.length > 0) nextContent.toolCalls = nextCalls;
      else delete nextContent.toolCalls;

      out.push({ ...m, content: nextContent } as M);
      for (const toolMsg of inlineTools) out.push(toolMsg);
      continue;
    }

    if (m.role === "tool" && typeof c.toolCallId === "string" && c.toolCallId) {
      const expandedNested = expandedCodemodeCalls.get(c.toolCallId);
      if (expandedNested) {
        const nested = Array.isArray(c.nestedCalls) && c.nestedCalls.length > 0 ? c.nestedCalls : expandedNested;
        for (const nc of nested) {
          if (nc.status === "done") {
            out.push(syntheticToolMessage<M>(m.seq, m.runId, nc, m.createdAt));
          }
        }
        continue;
      }
      if (
        c.toolName === "codemode" &&
        !seenAssistantCalls.has(c.toolCallId) &&
        Array.isArray(c.nestedCalls) &&
        c.nestedCalls.length > 0
      ) {
        for (const nc of c.nestedCalls) {
          if (nc.status === "done") {
            out.push(syntheticToolMessage<M>(m.seq, m.runId, nc, m.createdAt));
          }
        }
        continue;
      }
    }

    out.push(m);
  }

  return out;
}
