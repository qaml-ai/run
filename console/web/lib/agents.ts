import * as Schema from "effect/Schema";
import type { Channel } from "@/lib/api";

const { Array: List, Boolean, Literals, NullOr, Number, optionalKey, String, Struct } = Schema;

/** An agent's latest run as the list reports it: its state, when it got there, and for a failure the error's code. */
export const AgentLatestRunSchema = Struct({
  id: String,
  status: Literals(["running", "input_required", "completed", "failed", "cancelled"]),
  at: Number,
  error: optionalKey(Struct({ code: String, providerError: optionalKey(String) })),
});

export const AgentSummarySchema = Struct({
  id: String,
  key: String,
  /** `camelrun/default` for an agent that follows the account default. */
  model: String,
  /** The model it runs on now; missing from older servers. */
  effectiveModel: optionalKey(String),
  /** Its model key set, if any; missing from older servers. */
  keyScope: optionalKey(NullOr(String)),
  repoId: NullOr(String),
  branch: String,
  definition: NullOr(String),
  running: optionalKey(Boolean),
  createdAt: Number,
  updatedAt: Number,
  /** Null until the agent reports a run (its next run after the update that added this); missing from older servers. */
  latestRun: optionalKey(NullOr(AgentLatestRunSchema)),
  needsInput: optionalKey(Boolean),
  /** Its failed runs in the last 24 hours. */
  failedRuns24h: optionalKey(Number),
});

export const AgentPageSchema = Struct({ agents: List(AgentSummarySchema), nextCursor: optionalKey(String), total: Number });

export const AgentListSchema = Struct({
  agents: List(AgentSummarySchema),
  failures24h: optionalKey(Struct({ runs: Number, agents: Number })),
});

/**
 * What an agent is, said once for the whole console (Agents, New agent, and Get started's first line). Both patterns
 * are right: one agent per job, or one per user or ticket when each needs a memory of its own.
 */
export const AGENT_IS = "An agent is one ongoing conversation with its own memory and files.";
export const AGENT_PATTERNS = "Make one per job, or one per user or ticket when each needs its own memory.";
/** The same two patterns where the full sentence would wrap to a third line (Get started's band). */
export const AGENT_PATTERNS_SHORT = "Make one per job, or one per user or ticket.";

/**
 * The agent a channel's "Send a test message" runs on: `ch_<channel>_console-test_<hash>` (adapterAgentKey in
 * v2/worker/src/channels/agents.ts, for the conversation key "console-test"). Lists leave it out.
 */
export const isChannelTestAgent = (key: string) => /^ch_.+_console-test(?:_[0-9a-f]{10})?$/.test(key);

/** How a channel splits its conversations into agents, read from the agent's key. */
export type ConversationScope = "thread" | "user" | "chat" | "shared" | "test" | "custom";

/** An agent a channel made for one of its conversations. */
export interface ChannelConversation {
  channel: Channel;
  scope: ConversationScope;
  /**
   * The conversation as the key keeps it, without the scope mark and the hash: a Slack channel and thread, a Telegram
   * chat, an email thread, a person. The key replaced `.`, `:` and `@` with `_` and cut it at 40 characters, so it's an
   * id to tell conversations apart, not a name. Empty for the shared and test conversations.
   */
  conversation: string;
}

/** `ch_<channel id with anything outside [a-zA-Z0-9_-] as "_">_`: the start of every key the channel makes. */
const keyStart = (channelId: string) => `ch_${channelId.replace(/[^a-zA-Z0-9_-]/g, "_")}_`;

/**
 * The channel conversation an agent's key names: keys are `ch_<channel>_<conversation>_<10 hex>` (Telegram, Slack,
 * email, HTTP) or `ch_<channel>_<thread>` (legacy rows). Undefined for an agent made any other way, and for one whose
 * channel isn't in `channels` (not loaded yet, or deleted since): its key is all there is to show.
 */
export function channelConversation(key: string, channels?: readonly Channel[]): ChannelConversation | undefined {
  if (!key.startsWith("ch_")) return undefined;
  // The longest match wins, in case one channel's id starts another's.
  const channel = channels
    ?.filter(candidate => key.startsWith(keyStart(candidate.id)))
    .sort((a, b) => b.id.length - a.id.length)[0];
  if (!channel) return undefined;
  let rest = key.slice(keyStart(channel.id).length);
  // Adapter keys end in a hash of the full conversation key; legacy ones don't.
  if (channel.adapter && /_[0-9a-f]{10}$/.test(rest)) rest = rest.slice(0, -11);
  if (rest === "console-test") return { channel, scope: "test", conversation: "" };
  if (rest === "s" || rest === "shared") return { channel, scope: "shared", conversation: "" };
  const mark = /^([tuc])_(.*)$/.exec(rest);
  if (mark) {
    const scope = ({ t: "thread", u: "user", c: "chat" } as const)[mark[1] as "t" | "u" | "c"];
    // A thread key is `t:<conversation>:<thread>`, and "-" stands for "no thread" (a Telegram chat, an email thread).
    const conversation = scope === "thread" ? mark[2].replace(/_-$/, "") : mark[2];
    return { channel, scope, conversation };
  }
  return { channel, scope: channel.adapter ? "custom" : "thread", conversation: rest };
}

/**
 * How lists and the agent's page name a channel's agent: the channel's name, then which conversation. "support-slack"
 * and "C05SUPPORT_1733112233_000100"; "support-email" and "Test conversation". Undefined for every other agent, which
 * goes by its own name.
 */
export function channelAgentName(key: string, channels?: readonly Channel[]): { channel: string; conversation: string } | undefined {
  const found = channelConversation(key, channels);
  if (!found) return undefined;
  const channel = found.channel.name;
  if (found.scope === "test") return { channel, conversation: "Test conversation" };
  if (found.scope === "shared") return { channel, conversation: "Shared conversation" };
  return { channel, conversation: found.conversation || "Conversation" };
}

/** The agents lists show and count: every agent but a channel's test agent (its channel's Activity links to it). */
export const listedAgents = <T extends { key: string }>(agents: readonly T[]): T[] => agents.filter(agent => !isChannelTestAgent(agent.key));
