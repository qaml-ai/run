import { requester } from "./requester";
import { useEffect, useRef, useState } from "react";
import { onAgentIndexRead } from "./agent-index";
import { api, type AgentSummary, type PendingInputView, type RunRecord } from "./api";

/**
 * A run that paused for a reply (an `ask_human` question, a tool approval, an MCP form or sign-in, or a tool your
 * code runs) waits for whoever it belongs to, and that is rarely the person reading the console: the person who wrote
 * in a channel conversation, a user of the account's app, or the app itself. The API has no field that says who a
 * reply is addressed to yet, so this reads what the run and its input do say, and stays neutral where they don't.
 */
export type ReplyFrom =
  /** The actor looks like a Slack, Telegram or email sender. Only the server knows the run's actual origin. */
  | { kind: "channel"; platform: string }
  /** A user the account's own server named through an HTTP channel: the server answers through the API. */
  | { kind: "server"; user?: string }
  /** A user the account's app started the run for: they reply through the app, which alone may answer for them. */
  | { kind: "actor"; actor: string }
  /** A tool the account's code runs itself: the run waits for its result. */
  | { kind: "code"; tool?: string }
  /** No one in particular: anyone on the account can answer, here or from code. */
  | { kind: "anyone" };

const PLATFORMS: Record<string, string> = { slack: "Slack", telegram: "Telegram", email: "Email" };

/**
 * Who `input` waits for. Channel turns carry `channel:<adapter>:<sender>` as their actor; any other actor came from
 * the account's code (`POST /runs` with `actor`), and only a caller naming that actor may answer (`respondToInput`,
 * v2/worker/src/agent/runs.ts). A tool marked `client` waits for the code that runs it.
 */
export function replyFrom(run: Pick<RunRecord, "actor"> | undefined, input: Pick<PendingInputView, "prompt">): ReplyFrom {
  const actor = run?.actor;
  const channel = actor ? /^channel:([^:]+):(.*)$/.exec(actor) : null;
  if (input.prompt?.clientTool === true) return { kind: "code", tool: typeof input.prompt.tool === "string" ? input.prompt.tool : undefined };
  if (channel) {
    const [, adapter, user] = channel;
    if (adapter === "http") return { kind: "server", user: user || undefined };
    return { kind: "channel", platform: PLATFORMS[adapter] ?? adapter };
  }
  if (actor) return { kind: "actor", actor };
  return { kind: "anyone" };
}

/**
 * The console answers in words or with Approve and Deny. It can't fill in an MCP form or finish a sign-in, can't send
 * a tool's result, and may not answer for a user the account's code named (the API refuses it).
 */
export function answerableHere(from: ReplyFrom, input: Pick<PendingInputView, "prompt">): boolean {
  if (input.prompt?.elicitation !== undefined) return false;
  return from.kind !== "actor" && from.kind !== "code";
}

/** What an input asks, as one line: the question, or the tool it wants to run. */
export function inputText(input: Pick<PendingInputView, "kind" | "prompt">): string {
  const prompt = input.prompt ?? {};
  if (typeof prompt.question === "string" && prompt.question.trim()) return prompt.question.trim();
  if (prompt.clientTool === true && typeof prompt.tool === "string") return `Waiting for the result of ${prompt.tool}`;
  if (input.kind === "approval" && typeof prompt.tool === "string") {
    const summary = typeof prompt.summary === "string" && prompt.summary.trim();
    const text = summary || `Wants to run ${prompt.tool}`;
    const person = requester(prompt.person);
    return person ? `${text} · Requested by ${person.name ? person.name + " (" + person.id + ")" : person.id}` : text;
  }
  if (typeof prompt.message === "string" && prompt.message.trim()) return prompt.message.trim();
  return input.kind === "approval" ? "Wants an approval to go on" : "Asked a question";
}

/** The answers the agent suggested (`ask_human`'s `options`), when it gave any. */
export function inputOptions(input: Pick<PendingInputView, "kind" | "prompt">): string[] {
  const options = input.kind === "question" ? input.prompt?.options : undefined;
  return Array.isArray(options) ? options.filter((option): option is string => typeof option === "string" && !!option.trim()) : [];
}

/** An agent's newest pending input, with the run it paused, as a list row shows it. */
export interface WaitingOn {
  input: PendingInputView;
  run: RunRecord;
  /** More inputs pending on the same agent. */
  more: number;
}

/** The newest pending input among `runs` (the `/inputs` response), or undefined. */
export function newestInput(runs: readonly RunRecord[]): WaitingOn | undefined {
  const pending = runs.flatMap(run => (run.inputs ?? []).filter(input => input.status === "pending").map(input => ({ input, run })));
  if (!pending.length) return undefined;
  const newest = pending.reduce((a, b) => (b.run.startedAt > a.run.startedAt ? b : a));
  return { ...newest, more: pending.length - 1 };
}

async function readWaitingInput(id: string, signal: AbortSignal) {
  try {
    const response = await api<{ runs?: RunRecord[] }>(`/v2/agents/${encodeURIComponent(id)}/inputs`, { signal });
    return newestInput(response.runs ?? []) ?? null;
  } catch {
    // An empty response (null) can be kept until the agent changes. A failed read needs another try.
    return undefined;
  }
}

/** A waiting row reads its question in place of its last message. Keep at most four reads in flight across pages. */
export function useWaitingInputs(agents: AgentSummary[]): Record<string, WaitingOn | null> {
  const reading = useRef(new Map<string, AbortController>());
  const [found, setFound] = useState<Record<string, { updatedAt: number; value: WaitingOn | null }>>({});
  const [failed, setFailed] = useState(() => new Set<string>());
  const visible: Record<string, WaitingOn | null> = {};
  const pending = new Map<string, AgentSummary>();
  for (const agent of agents) {
    const key = `${agent.id}:${agent.updatedAt}`;
    const read = found[agent.id];
    // A newer question can belong to someone else. Hide both parts as soon as the list changes.
    if (read?.updatedAt === agent.updatedAt) visible[agent.id] = read.value;
    else if (failed.has(key)) visible[agent.id] = null;
    else pending.set(key, agent);
  }

  const retry = failed.size > 0;
  useEffect(() => {
    if (!retry) return;
    return onAgentIndexRead(() => setFailed(new Set()));
  }, [retry]);

  useEffect(() => {
    const requests = reading.current;
    return () => {
      requests.forEach(controller => controller.abort());
      requests.clear();
    };
  }, []);

  const pendingKey = [...pending.keys()].join("|");
  useEffect(() => {
    const requests = reading.current;
    // Paging can keep the first rows on screen. Only abandon a read if its row or version has gone away.
    for (const [key, controller] of requests) {
      if (!pending.has(key)) {
        controller.abort();
        requests.delete(key);
      }
    }
    for (const [key, { id, updatedAt }] of pending) {
      if (requests.size >= 4) break;
      if (requests.has(key)) continue;
      const controller = new AbortController();
      requests.set(key, controller);
      const { signal } = controller;
      void readWaitingInput(id, signal).then(value => {
        if (signal.aborted) return;
        requests.delete(key);
        if (value === undefined) setFailed(current => new Set(current).add(key));
        else setFound(current => ({ ...current, [id]: { updatedAt, value } }));
      });
    }
  }, [pendingKey]);
  return visible;
}

/**
 * Who's expected to reply, in a few words for a list row: "You or your app replies", "Your app's user replies",
 * "Sender replies in Slack". With no one named, most runs are still an app's conversation whose app named no user,
 * so the row says the app or the reader, never "anyone on your account" (that the account *can* reply is the agent
 * page's to say). The agent's page says it in full.
 */
export function replyFromShort(from: ReplyFrom, kind: PendingInputView["kind"]): string {
  switch (from.kind) {
    case "anyone": return "You or your app replies";
    case "channel":
      // The sender may not be allowed to approve a tool call.
      if (kind === "approval") return `Approver replies in ${from.platform}`;
      return from.platform === "Email" ? "Sender replies by email" : `Sender replies in ${from.platform}`;
    case "server": return "Your server replies";
    case "actor": return "Your app's user replies";
    case "code": return "Your app replies";
  }
}
