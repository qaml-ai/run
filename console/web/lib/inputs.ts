import { useEffect, useRef, useState } from "react";
import { api, type AgentSummary, type PendingInputView, type RunRecord } from "./api";

/**
 * A run that paused for a reply (an `ask_human` question, a tool approval, an MCP form or sign-in, or a tool your
 * code runs) waits for whoever it belongs to, and that is rarely the person reading the console: the person who wrote
 * in a channel conversation, a user of the account's app, or the app itself. The API has no field that says who a
 * reply is addressed to yet, so this reads what the run and its input do say, and stays neutral where they don't.
 */
export type ReplyFrom =
  /** Someone in a Slack, Telegram or email conversation: their reply there answers it, and so can the account. */
  | { kind: "channel"; platform: string }
  /** A user the account's own server named through an HTTP channel: the server answers through the API. */
  | { kind: "server"; user?: string }
  /** A user the account's app started the run for: they reply through the app, which alone may answer for them. */
  | { kind: "actor"; actor: string }
  /** A tool the account's code runs itself: the run waits for its result. */
  | { kind: "code"; tool?: string }
  /** No one in particular: anyone on the account can answer, here or from code. */
  | { kind: "anyone" };

const PLATFORMS: Record<string, string> = { slack: "Slack", telegram: "Telegram", email: "email" };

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
  if (input.kind === "approval" && typeof prompt.tool === "string") return `Wants to run ${prompt.tool}`;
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

/**
 * What each waiting agent in view asks, and of whom: one read of `/v2/agents/:id/inputs` per row shown, four at a
 * time, kept until the agent changes. The list reads these in place of the row's last message (`useAgentPreviews`),
 * so a waiting row costs no more than any other. `null` when nothing is pending (answered since, or the read failed).
 */
export function useWaitingInputs(agents: AgentSummary[]): Record<string, WaitingOn | null> {
  const cache = useRef(new Map<string, { activity: number; value: WaitingOn | null }>());
  const [found, setFound] = useState<Record<string, WaitingOn | null>>({});
  const key = agents.map(agent => `${agent.id}:${agent.updatedAt}`).join("|");
  useEffect(() => {
    let cancelled = false;
    const pending = agents.filter(agent => cache.current.get(agent.id)?.activity !== agent.updatedAt);
    const run = async () => {
      while (pending.length && !cancelled) {
        const agent = pending.shift()!;
        let value: WaitingOn | null = null;
        try {
          const response = await api<{ runs?: RunRecord[] }>(`/v2/agents/${encodeURIComponent(agent.id)}/inputs`);
          value = newestInput(response.runs ?? []) ?? null;
        } catch {
          // The row keeps its plain "Waiting"; the agent's page says the rest.
        }
        if (cancelled) return;
        cache.current.set(agent.id, { activity: agent.updatedAt, value });
        setFound(current => ({ ...current, [agent.id]: value }));
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, pending.length) }, run));
    return () => { cancelled = true; };
  }, [key]);
  return found;
}

/**
 * Who's expected to reply, in a few words for a list row: "You or your app replies", "Your app's user replies",
 * "Sender replies in Slack". With no one named, most runs are still an app's conversation whose app named no user,
 * so the row says the app or the reader, never "anyone on your account" (that the account *can* reply is the agent
 * page's to say). The agent's page says it in full.
 */
export function replyFromShort(from: ReplyFrom): string {
  switch (from.kind) {
    case "anyone": return "You or your app replies";
    case "channel": return from.platform === "email" ? "Sender replies by email" : `Sender replies in ${from.platform}`;
    case "server": return "Your server replies";
    case "actor": return "Your app's user replies";
    case "code": return "Your app replies";
  }
}
