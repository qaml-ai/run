/**
 * The OpenAI Agents facade's session event stream (`worker/src/compat/openai/stream.ts`) against a scripted agent:
 * the final answer and the session's idle status go out in the rebuild that first sees them, never behind the
 * facade's own bookkeeping (recording an ended turn's cost in the session document, a TenantDO write).
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ItemBuilder, type HistoryMessage } from "../worker/src/compat/openai/mapping.ts";
import { sessionEventStream, type StreamDeps, type StreamState } from "../worker/src/compat/openai/stream.ts";
import type { RunRecord } from "../worker/src/types.ts";

const RUN = "run_827bedb14f37d7a5";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Reads SSE frames from `body` until `until` matches one; returns every frame's `type` so far. */
async function readFrames(reader: ReadableStreamDefaultReader<Uint8Array>, seen: string[], until: (type: string) => boolean): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const data = chunk.split("\n").find((l) => l.startsWith("data: "))?.slice(6);
      if (!data) continue;
      const type = data === "[DONE]" ? "[DONE]" : String((JSON.parse(data) as { type?: string }).type);
      seen.push(type);
      if (until(type)) return;
    }
  }
}

describe("OpenAI Agents stream: the final answer and idle go out before bookkeeping", () => {
  it("sends the answer, turn.completed and agent.session.idle while the session's cost record is still being written", async () => {
    let state: StreamState = { runs: [], pending: [], activeRunId: null };
    let history: HistoryMessage[] = [];
    const settles: Array<{ state: StreamState; done: ReturnType<typeof deferred> }> = [];
    const deps: StreamDeps = {
      sessionId: "sess_1",
      facadeAgentId: "agent_1",
      newBuilder: (turnOf) => new ItemBuilder(new Set(), new Set(), { turnOf }),
      connect: async () => null,
      readState: async () => structuredClone(state),
      readHistory: async ({ after, before }) => ({
        messages: history.filter((m) => (after === undefined || m.seq > after) && (before === undefined || m.seq < before)),
      }),
      renderSession: (s) => ({ id: "sess_1", object: "agent.session", status: s.runs.some((r) => r.status === "running") ? "in_progress" : "idle" }),
      // The first settle (the baseline) returns at once; the one after the turn ends is held until the test lets go.
      settle: (s) => {
        const done = deferred();
        if (settles.length === 0) done.resolve();
        settles.push({ state: s, done });
        return done.promise;
      },
    };
    const controller = new AbortController();
    const res = await sessionEventStream(deps, {
      signal: controller.signal,
      endWhenIdle: true,
      maxMs: 10_000,
      // The turn runs and finishes before the stream's first rebuild: one rebuild sees all of it.
      start: async () => {
        history = [
          { seq: 1, runId: RUN, role: "user", content: { text: "Analyse the catalog." }, createdAt: 1_000 },
          { seq: 2, runId: RUN, role: "assistant", content: { text: "```json\n{}\n```" }, createdAt: 2_000 },
        ];
        state = {
          runs: [{ id: RUN, startedAt: 1_000, endedAt: 2_000, status: "completed", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01, vmMs: 0 }, toolCalls: [], error: null } as unknown as RunRecord],
          pending: [],
          activeRunId: null,
        };
      },
    });
    const reader = res.body!.getReader();
    const types: string[] = [];
    await readFrames(reader, types, (t) => t === "agent.session.idle");
    assert.equal(settles.length, 2, "the ended turn's bookkeeping started");
    assert.deepEqual(
      types.filter((t) => t !== "agent.session.turn.content_part.done" && t !== "agent.session.turn.output_text.done"),
      [
        "agent.session.turn.created",
        // First seen already completed: it went through in_progress.
        "agent.session.turn.in_progress",
        "agent.session.turn.item.added",
        "agent.session.turn.item.done",
        "agent.session.turn.item.added",
        "agent.session.turn.item.done",
        "agent.session.turn.completed",
        "agent.session.idle",
      ],
      "the answer, the turn's end and the idle status went out before the cost record was written",
    );
    // The stream ends only once the bookkeeping is done.
    settles[1]!.done.resolve();
    await readFrames(reader, types, (t) => t === "[DONE]");
    assert.equal(types.at(-1), "[DONE]");
    controller.abort();
  });
});
