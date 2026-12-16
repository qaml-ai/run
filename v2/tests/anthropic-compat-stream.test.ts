/**
 * The Managed Agents live stream's event cursor (`worker/src/compat/anthropic/stream.ts`) against a scripted agent:
 * every interleaving of the agent's commits with the stream's reads must give the stream exactly the events the
 * event list adds over the same window, in the list's order, with no stop ahead of the tool use it names.
 *
 * The production miss (2026-12-01, "Node.js migration review", camelRun CMA run 1, session
 * sesn_01RV9XJpwy9JF1oQA3aAx3yk): after the first tool result the stream sent span.model_request_start, then
 * session.thread_status_idle, session.usage and session.status_idle (requires_action naming
 * sevt_tdG9vbHVfMDEzcUF0djRabk55U0E4R3hMdEJab1Q4), but never the span.model_request_end or the
 * agent.custom_tool_use for the second call, which the event list had. The rebuild had read history and run state in
 * parallel: the history read was served before the second tool call's commit, the pending-input read after it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { advanceTail, buildSessionEvents, encodeCallId, type HistoryMessage, type Json, type LoggedEvent, type PendingInput } from "../worker/src/compat/anthropic/mapping.ts";
import { MessageDeltas, SessionEventCursor, type SessionEventSource, type StreamSessionState } from "../worker/src/compat/anthropic/stream.ts";
import { textUpdate } from "../worker/src/compat/message-preview.ts";
import type { RunRecord } from "../worker/src/types.ts";

const SESSION = "sesn_01STREAMTEST";
const AGENT: Json = {
  name: "Migration reviewer",
  model: { id: "mock/echo" },
  tools: [{ type: "custom", name: "get_reference", description: "Fetch a reference", input_schema: { type: "object", properties: { id: { type: "string" } } } }],
  mcp_servers: [],
};
const RUN = "run_01697cc7fbb8edb3";

describe("Managed Agents stream: preview resets", () => {
  it("replaces held text before event_start, excluding earlier messages in the run", () => {
    const preview = new MessageDeltas();
    const deltas: string[] = [];
    const emit = (s: string) => deltas.push(s);
    preview.push(textUpdate({ type: "text_delta", data: { delta: "discard" } })!, emit);
    preview.push(textUpdate({ type: "text_reset", data: { text: "priorre", generationTextStart: 5 } })!, emit);
    preview.push(textUpdate({ type: "text_delta", data: { delta: "try" } })!, emit);
    assert.deepEqual(deltas, []);
    preview.start(emit);
    assert.deepEqual(deltas, ["re", "try"]);
  });

  it("suppresses replay and leaves divergent replacements to the complete agent.message", () => {
    const preview = new MessageDeltas();
    const deltas: string[] = [];
    const emit = (s: string) => deltas.push(s);
    preview.start(emit);
    preview.push({ text: "Hello", reset: false }, emit);
    preview.push({ text: "Hel", reset: true }, emit);
    preview.push({ text: "lo!", reset: false }, emit);
    preview.push(textUpdate({ type: "text_reset", data: { text: "" } })!, emit);
    preview.push({ text: "Goodbye.", reset: false }, emit);
    assert.deepEqual(deltas, ["Hello", "!"]);
  });
});

/** The agent's storage: history, the run, pending inputs. Each read sees it as of the moment the read is served. */
class Agent {
  history: HistoryMessage[] = [];
  run: RunRecord = {
    id: RUN, startedAt: 1_000, status: "running", toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0, agentMs: 10 },
    error: null, batchedInto: null,
  } as unknown as RunRecord;
  pending: PendingInput[] = [];
  /** The session document's logged events (TenantDO's, not the agent's). */
  logged: LoggedEvent[] = [];
  /** The session's agent definition. */
  def: Json = AGENT;
  private seq = 0;
  private at = 1_000;

  append(role: HistoryMessage["role"], content: Json): void {
    this.history.push({ seq: ++this.seq, runId: RUN, role, content, createdAt: (this.at += 10) });
  }
  state(): StreamSessionState {
    return { runs: [structuredClone(this.run)], pending: structuredClone(this.pending), activeRunId: this.run.status === "running" ? RUN : null };
  }
  /** What `GET /v1/sessions/:id/events` returns now. */
  list(): Json[] {
    return buildSessionEvents({ history: this.history, runs: this.state().runs, pending: this.pending, logged: this.logged, agent: this.def, sessionId: SESSION, messageIds: "prev" });
  }
}

/** One commit of the agent, as pi-durable and AgentDO make them (each is one synchronous storage transaction). */
type Commit = (a: Agent) => void;

const userMessage: Commit = (a) => a.append("user", { text: "Review the fleet's Node.js 24 migration." });
const toolCall = (callId: string, ref: string): Commit => (a) =>
  a.append("assistant", { text: "", toolCalls: [{ id: callId, name: "get_reference", args: { id: ref } }], usage: { input: 4, output: 56, cacheRead: 0, cacheWrite: 0 }, stopReason: "toolUse" });
/** `handleInputRequired`: the inputs row and `input_required`, committed after the tool-calling answer. */
const inputStop = (callId: string): Commit => (a) => {
  a.pending = [{ id: `inp_${callId}`, runId: RUN, toolCallId: callId, kind: "question", prompt: { clientTool: true, tool: "get_reference" } }];
  a.run = { ...a.run, status: "input_required" } as RunRecord;
};
/** The client's `user.custom_tool_result`: the input answered, the run resumed, the tool result committed. */
const toolResult = (callId: string): Commit => (a) => {
  a.pending = [];
  a.run = { ...a.run, status: "running" } as RunRecord;
  a.append("tool", { toolCallId: callId, toolName: "get_reference", text: "reference text", isError: false });
};
const answer: Commit = (a) =>
  a.append("assistant", { text: "Hold the upgrade.", usage: { input: 8, output: 1070, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop" });
const runCompleted: Commit = (a) => {
  a.run = { ...a.run, status: "completed", endedAt: 9_000 } as RunRecord;
};

/**
 * A source over `agent` that applies scripted commit i just before read number `at[i]` is served (reads count from 0;
 * opening the stream takes reads 0 and 1, each rebuild two more: state, then history). With `staleHistory`, a history
 * read is served from the storage as it was two reads earlier, before the commits the rebuild's own state read saw
 * (a read served out of order): the cursor must still not send a stop ahead of the tool use it names.
 */
function source(agent: Agent, commits: Commit[], at: number[], opts: { staleHistory?: boolean } = {}): { src: SessionEventSource; pendingCommits: () => number } {
  let reads = 0;
  let next = 0;
  /** `agent.history` as it was when each read was served. */
  const served: HistoryMessage[][] = [];
  const serve = () => {
    while (next < commits.length && at[next]! <= reads) commits[next++]!(agent);
    served.push(structuredClone(agent.history));
    reads++;
  };
  const history = (after: number) => {
    const from = opts.staleHistory ? (served.at(-3) ?? []) : agent.history;
    const messages = structuredClone(from.filter((m) => m.seq > after));
    return { messages, maxSeq: messages.at(-1)?.seq ?? after };
  };
  return {
    src: {
      // Served before the state read it runs alongside: it never sees that read's commits.
      readDoc: async () => ({ logged: structuredClone(agent.logged), agent: agent.def }),
      readState: async () => {
        serve();
        return agent.state();
      },
      readHistory: async (after) => {
        serve();
        return history(after);
      },
      readTail: async () => {
        serve();
        return advanceTail(null, structuredClone(agent.history));
      },
    },
    pendingCommits: () => commits.length - next,
  };
}

const ids = (events: Json[]) => events.map((e) => `${String(e.type)} ${String(e.id)}`);

/**
 * Opens a stream on `agent`, runs `commits` with commit i applied before read `at[i]`, and reads until every commit
 * is in and one more rebuild sends nothing. Returns the events sent, in order, and what the list added meanwhile.
 */
async function streamAgainstList(agent: Agent, commits: Commit[], at: number[], opts: { staleHistory?: boolean } = {}) {
  const before = new Set(agent.list().map((e) => e.id as string));
  const s = source(agent, commits, at, opts);
  const doc = { logged: structuredClone(agent.logged), agent: agent.def };
  const { cursor } = await SessionEventCursor.open(s.src, { sessionId: SESSION, messageIds: "prev", sinceMs: 0, doc });
  const sent: Json[] = [];
  let holds = 0;
  let quiet = 0;
  for (let i = 0; i < 200 && quiet < 2; i++) {
    const read = await cursor.read();
    assert.equal(read.deleted, false);
    if (read.deleted) break;
    for (const ev of read.events) {
      cursor.seen.add(ev.id as string);
      sent.push(ev);
    }
    if (read.held) holds++;
    quiet = s.pendingCommits() === 0 && read.events.length === 0 && !read.held ? quiet + 1 : 0;
  }
  const added = agent.list().filter((e) => !before.has(e.id as string));
  return { sent, added, holds };
}

/** Every stop's `event_ids` were sent before it, on this stream or before it opened. */
function assertStopsFollowTheirEvents(sent: Json[], existing: Set<string>): void {
  const out = new Set(existing);
  for (const ev of sent) {
    const names = (ev.stop_reason as { event_ids?: string[] } | null | undefined)?.event_ids ?? [];
    for (const n of names) assert.ok(out.has(n), `${String(ev.type)} ${String(ev.id)} names ${n} before it was sent: ${ids(sent).join(", ")}`);
    out.add(ev.id as string);
  }
}

/** All ways to place `n` commits, in order, before reads 2..maxRead: any point after the stream opened. */
function placements(n: number, maxRead: number): number[][] {
  const out: number[][] = [];
  const rec = (prefix: number[], from: number) => {
    if (prefix.length === n) return void out.push(prefix);
    for (let r = from; r <= maxRead; r++) rec([...prefix, r], r);
  };
  rec([], 2);
  return out;
}

describe("Managed Agents stream: events in history order, every stop after the events it names", () => {
  /** The session as the second stage of the migration workflow opened its stream: waiting on the first call. */
  const waitingOnFirstCall = () => {
    const a = new Agent();
    userMessage(a);
    toolCall("toolu_0123H6g6KxrZkm29pcWqUk8f", "node-upgrade-entry")(a);
    inputStop("toolu_0123H6g6KxrZkm29pcWqUk8f")(a);
    return a;
  };
  const SECOND = "toolu_013qAtv4ZnNySA8GxLtBZoT8";
  const secondStage: Commit[] = [toolResult("toolu_0123H6g6KxrZkm29pcWqUk8f"), toolCall(SECOND, "release-rwg-schedule-rev6"), inputStop(SECOND)];

  it("announces an async tool only when the client can answer it", async () => {
    const a = new Agent();
    const { src } = source(a, [], []);
    const doc = { agent: AGENT, logged: [], asyncTools: true };
    const { cursor } = await SessionEventCursor.open({ ...src, readDoc: async () => doc }, {
      sessionId: SESSION, messageIds: "prev", sinceMs: 0, doc,
    });
    userMessage(a);
    toolCall("lookup", "v1")(a);
    const first = await cursor.read();
    assert.ok(!first.deleted);
    assert.ok(!first.events.some((e) => e.type === "agent.custom_tool_use"));
    for (const e of first.events) cursor.seen.add(String(e.id));
    a.pending = [{ id: "inp_1", runId: RUN, toolCallId: "lookup", kind: "question", prompt: { clientTool: true, background: true } }];
    const ready = await cursor.read();
    assert.ok(!ready.deleted);
    assert.deepEqual(ready.events.map((e) => e.type), ["agent.custom_tool_use"]);
  });

  it("reproduces the production sequence: the second tool call committed right before its input stop", async () => {
    // Read 0 and 1 open the stream (state, tail). Rebuild 1 is reads 2 (state) and 3 (history), rebuild 2 is 4 and 5.
    // The tool result lands before rebuild 1; the second call's commit lands just before rebuild 2's state read and
    // its stop just before that rebuild's history read: the parallel rebuild served history before the commit and
    // the pending inputs after the stop, and sent the stop alone.
    const agent = waitingOnFirstCall();
    const { sent, added, holds } = await streamAgainstList(agent, secondStage, [2, 4, 5]);
    assert.equal(holds, 0);
    assert.deepEqual(ids(sent), ids(added));
    const types = sent.map((e) => e.type);
    assert.deepEqual(types.slice(-6), [
      "span.model_request_start", "span.model_request_end", "agent.custom_tool_use",
      "session.thread_status_idle", "session.usage", "session.status_idle",
    ]);
    const idle = sent.at(-1)!;
    const use = sent.find((e) => e.type === "agent.custom_tool_use")!;
    assert.deepEqual((idle.stop_reason as { event_ids: string[] }).event_ids, [use.id]);

    // What the old rebuild built from the same storage: history served before the second call's commit, runs and
    // pending inputs after its stop. The stop and no tool use, exactly the production trace.
    const old = waitingOnFirstCall();
    secondStage[0]!(old);
    const tail = advanceTail(null, old.history);
    secondStage[1]!(old);
    secondStage[2]!(old);
    const oldBatch = buildSessionEvents({ history: [], runs: old.state().runs, pending: old.pending, logged: [], agent: AGENT, sessionId: SESSION, sinceMs: 0, tail, messageIds: "prev" });
    assert.deepEqual(oldBatch.map((e) => e.type), ["session.thread_status_idle", "session.usage", "session.status_idle"]);
    assert.deepEqual((oldBatch.at(-1)!.stop_reason as { event_ids: string[] }).event_ids, [use.id]);
  });

  it("matches the event list for every interleaving of two tool calls and the answer with the stream's reads", async () => {
    const commits: Commit[] = [...secondStage, toolResult(SECOND), answer, runCompleted];
    let cases = 0;
    for (const at of placements(commits.length, 11)) {
      const agent = waitingOnFirstCall();
      const existing = new Set(agent.list().map((e) => e.id as string));
      const { sent, added } = await streamAgainstList(agent, commits, at);
      assert.deepEqual(ids(sent), ids(added), `commits before reads ${JSON.stringify(at)}`);
      assertStopsFollowTheirEvents(sent, existing);
      cases++;
    }
    assert.ok(cases > 1000, String(cases));
  });

  it("from a fresh session (stream opened before the first message), for every interleaving", async () => {
    const FIRST = "toolu_first";
    const commits: Commit[] = [userMessage, toolCall(FIRST, "a"), inputStop(FIRST), toolResult(FIRST), toolCall(SECOND, "b"), inputStop(SECOND)];
    for (const at of placements(commits.length, 10)) {
      const agent = new Agent();
      const { sent, added } = await streamAgainstList(agent, commits, at);
      assert.deepEqual(ids(sent), ids(added), `commits before reads ${JSON.stringify(at)}`);
      assertStopsFollowTheirEvents(sent, new Set());
    }
  });

  it("holds a stop whose tool use a history read has not caught up with, and sends both in order once it has", async () => {
    // Rule 2 alone (history served behind the state): a stop that names a tool use waits for it. The end of a turn
    // names no event, so only rule 1 (runs before history) orders it; it is left out here.
    const commits: Commit[] = [...secondStage, toolResult(SECOND), toolCall("toolu_third", "c"), inputStop("toolu_third")];
    let held = 0;
    for (const at of placements(commits.length, 10)) {
      const agent = waitingOnFirstCall();
      const existing = new Set(agent.list().map((e) => e.id as string));
      const { sent, added, holds } = await streamAgainstList(agent, commits, at, { staleHistory: true });
      assertStopsFollowTheirEvents(sent, existing);
      assert.deepEqual(ids(sent), ids(added), `commits before reads ${JSON.stringify(at)}`);
      held += holds;
    }
    assert.ok(held > 0, "some interleavings held a stop");
  });

  it("sends a stop for a tool use that was already in history when the stream opened", async () => {
    // Opened after the call was committed but before its input stop: the stop names a tool use this stream never sends.
    const a = new Agent();
    userMessage(a);
    toolCall(SECOND, "b")(a);
    const existing = new Set(a.list().map((e) => e.id as string));
    const { sent, added } = await streamAgainstList(a, [inputStop(SECOND)], [2]);
    assert.deepEqual(ids(sent), ids(added));
    assert.equal(sent.at(-1)?.type, "session.status_idle");
    assert.ok(existing.has(`sevt_t${encodeCallId(SECOND)}`));
  });
});

/**
 * The CI miss (2026-12-02, main at 7a4e7482e, anthropic-compat "runs a session: ... tool confirmation"): after a
 * denied `user.tool_confirmation` the stream sent agent.tool_result, the next model request and agent.message, and
 * only then the confirmation and its running pair, which the event list puts first. The confirmation is in TenantDO's
 * session document; the facade wrote it after answering the tool call, and the resumed run committed the result in
 * between.
 */
describe("Managed Agents stream: a tool confirmation before the tool result it allowed or denied", () => {
  const ASK_AGENT: Json = {
    name: "Order helper",
    model: { id: "mock/echo" },
    tools: [{ type: "agent_toolset_20260401", default_config: { enabled: false }, configs: [{ name: "web_fetch", enabled: true, permission_policy: { type: "always_ask" } }] }],
    mcp_servers: [],
  };
  const CALL = "call_1819f51de898";
  const waitingOnConfirmation = () => {
    const a = new Agent();
    a.def = ASK_AGENT;
    userMessage(a);
    a.append("assistant", { text: "", toolCalls: [{ id: CALL, name: "web_fetch", args: { url: "https://example.com" } }], usage: { input: 4, output: 9, cacheRead: 0, cacheWrite: 0 }, stopReason: "toolUse" });
    a.pending = [{ id: `inp_${CALL}`, runId: RUN, toolCallId: CALL, kind: "approval", prompt: { tool: "web_fetch" } }];
    a.run = { ...a.run, status: "input_required" } as RunRecord;
    return a;
  };
  /** `sendEventsPrepared`: the confirmation written to the session document. */
  const logConfirmation: Commit = (a) => {
    a.logged.push({ id: `sevt_c${encodeCallId(CALL)}`, processed_at: new Date(5_000).toISOString(), result: "deny", deny_message: "not now", tool_use_id: `sevt_t${encodeCallId(CALL)}`, type: "user.tool_confirmation" });
  };
  /** `respondToToolCall`: the approval answered, the run resumed, the (denied) tool result committed. */
  const deniedResult: Commit = (a) => {
    a.pending = [];
    a.run = { ...a.run, status: "running" } as RunRecord;
    a.append("tool", { toolCallId: CALL, toolName: "web_fetch", text: "denied: not now", isError: true });
  };

  it("streams a nested denial immediately but waits for the codemode result to name the next span", async () => {
    const a = waitingOnConfirmation();
    const nested = { id: CALL, name: "web_fetch", status: "running", text: "", isError: false };
    a.history[1]!.content.toolCalls = [{ id: "outer", name: "codemode", nestedCalls: [nested] }];
    const existing = new Set(a.list().map(e => e.id));
    const { cursor } = await SessionEventCursor.open(source(a, [], []).src, {
      sessionId: SESSION, messageIds: "prev", sinceMs: 0, doc: { logged: [], agent: a.def },
    });
    const read = async () => {
      const batch = await cursor.read();
      assert.equal(batch.deleted, false);
      for (const ev of batch.events) cursor.seen.add(ev.id as string);
      return batch.events;
    };

    logConfirmation(a);
    a.pending = [];
    a.run = { ...a.run, status: "running" } as RunRecord;
    Object.assign(nested, { status: "done", text: "denied: not now", isError: true });
    const denied = await read();
    assert.equal(denied.at(-1)?.type, "agent.tool_result");

    a.append("tool", { toolCallId: "outer", toolName: "codemode" });
    const started = await read();
    assert.deepEqual(ids(started), ["span.model_request_start sevt_ps3"]);
    answer(a);
    runCompleted(a);
    assert.deepEqual(ids([...denied, ...started, ...await read()]), ids(a.list().filter(e => !existing.has(e.id))));
  });

  it("matches the event list for every interleaving when the confirmation is logged before the call is answered", async () => {
    const commits: Commit[] = [logConfirmation, deniedResult, answer, runCompleted];
    let held = 0;
    for (const at of placements(commits.length, 11)) {
      const agent = waitingOnConfirmation();
      const existing = new Set(agent.list().map((e) => e.id as string));
      const { sent, added, holds } = await streamAgainstList(agent, commits, at);
      assert.deepEqual(ids(sent), ids(added), `commits before reads ${JSON.stringify(at)}`);
      assertStopsFollowTheirEvents(sent, existing);
      const types = sent.map((e) => e.type);
      assert.ok(types.indexOf("user.tool_confirmation") < types.indexOf("agent.tool_result"), ids(sent).join(", "));
      held += holds;
    }
    assert.ok(held > 0, "some interleavings held the tool result for its confirmation");
  });

  it("the old write order (answer first, then log) sends the result ahead of the confirmation", async () => {
    let misordered = 0;
    for (const at of placements(4, 11)) {
      const agent = waitingOnConfirmation();
      const { sent } = await streamAgainstList(agent, [deniedResult, answer, logConfirmation, runCompleted], at);
      const types = sent.map((e) => e.type);
      if (types.indexOf("agent.tool_result") < types.indexOf("user.tool_confirmation")) misordered++;
    }
    assert.ok(misordered > 0);
  });
});
