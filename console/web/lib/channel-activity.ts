import type { Channel, ChannelEvent, ChannelUndeliveredPart } from "@/lib/api";

/** How a message ended, or what it is waiting for. */
export type ActivityOutcome =
  | "received" | "running" | "needs_input" | "replying" | "delivered" | "not_delivered"
  | "no_reply" | "run_failed" | "answered" | "not_allowed" | "over_limit" | "context" | "refused";

type PairingResult = "paired" | "wrong_code" | "unverified";
type SettingsChange = "added" | "connected" | "turned_on" | "turned_off" | "reconnected" | "changed" | "disconnected";
type RowBase = { key: string; at: number };

export type ActivityRow = RowBase & (
  | {
      kind: "message";
      conversation: string | null;
      eventId: string | null;
      runId: string | null;
      outcome: ActivityOutcome;
      detail: string | null;
      sent: number;
      undelivered: number;
      /** Whether the reply part that didn't arrive was refused ("failed") or may have arrived ("uncertain"). */
      undeliveredState: "uncertain" | "failed" | null;
      attempts: number | null;
    }
  | { kind: "test"; runId: string | null; status: string; ms: number | null }
  | { kind: "pairing"; conversation: string | null; result: PairingResult }
  | { kind: "proactive"; conversation: string | null; outcome: "delivered" | "not_delivered" | "queued"; detail: string | null }
  | { kind: "settings"; change: SettingsChange; detail: string | null }
  | { kind: "answer"; result: "answered" | "refused" }
);

interface Group {
  firstId: number;
  lastId: number;
  row: ActivityRow;
  inputRequired?: ChannelEvent;
}

function logOrder(a: ChannelEvent, b: ChannelEvent): number {
  return a.id - b.id || a.at - b.at;
}

/** A bare run id or an id followed by a colon and a payload. */
function splitDetail(detail: string | null): [string | null, string | null] {
  if (!detail) return [null, null];
  const colon = detail.indexOf(":");
  return colon < 0 ? [detail, null] : [detail.slice(0, colon) || null, detail.slice(colon + 1) || null];
}

function httpOutcome(status: string | null): ActivityOutcome {
  switch (status) {
    case "completed": return "answered";
    case "failed": return "run_failed";
    case "cancelled": return "no_reply";
    default: return "running";
  }
}

/** Fold the events for one incoming message, including its run notifications. */
function messageGroup(events: ChannelEvent[]): Group | undefined {
  let first: ChannelEvent | undefined;
  let lastId = 0;
  let conversation: string | null = null;
  let runId: string | null = null;
  let outcome: ActivityOutcome = "received";
  let detail: string | null = null;
  let answer: "pending" | "answered" | "refused" | undefined;
  let pairing: PairingResult | undefined;
  let inputRequired: ChannelEvent | undefined;

  for (const event of events) {
    switch (`${event.type}/${event.outcome}`) {
      case "inbound/received":
        if (event.detail === "action") answer = "pending";
        break;
      case "inbound/dropped":
        return;
      case "inbound/context_note":
        conversation = event.conversation ?? conversation;
        outcome = "context";
        break;
      case "inbound/access_denied":
        if (answer === "pending") answer = "refused";
        outcome = "not_allowed";
        detail = event.detail;
        break;
      case "inbound/rate_limited":
        conversation = event.conversation ?? conversation;
        outcome = "over_limit";
        detail = event.detail;
        break;
      case "inbound/run_started":
        outcome = httpOutcome(event.detail);
        detail = event.detail;
        conversation = event.conversation ?? conversation;
        break;
      case "inbound/failed":
        outcome = "run_failed";
        detail = event.detail;
        break;
      case "inbound/rejected":
        outcome = "refused";
        detail = event.detail;
        break;
      case "turn/run_started":
        if (!event.eventId) continue;
        [runId] = splitDetail(event.detail);
        conversation = event.conversation ?? conversation;
        outcome = "running";
        detail = null;
        break;
      case "turn/failed":
        outcome = "run_failed";
        detail = event.eventId ? event.detail : splitDetail(event.detail)[1];
        break;
      case "turn/completed":
        // The worker also logs completed immediately after empty_reply.
        if (outcome !== "no_reply") outcome = "replying";
        break;
      case "turn/cancelled":
      case "turn/empty_reply":
        outcome = "no_reply";
        break;
      case "turn/input_required":
        outcome = "needs_input";
        inputRequired = event;
        break;
      case "pairing/paired": pairing = "paired"; break;
      case "pairing/no_match": pairing = "wrong_code"; break;
      case "pairing/rejected": pairing = "unverified"; break;
      case "input/answered": answer = "answered"; break;
      case "action/denied": answer = "refused"; break;
      default: continue;
    }
    first ??= event;
    lastId = event.id;
    conversation ??= event.conversation;
    if (event.type === "pairing" && event.conversation) conversation = event.conversation;
  }
  if (!first || answer === "pending") return;
  const base = { firstId: first.id, lastId };
  const at = first.at;
  if (pairing) return { ...base, row: { kind: "pairing", key: `p:${first.id}`, at, conversation, result: pairing } };
  if (answer) return { ...base, row: { kind: "answer", key: `a:${first.id}`, at, result: answer } };
  return {
    ...base, inputRequired,
    row: {
      kind: "message", key: `m:${first.id}`, at, conversation, eventId: first.eventId,
      runId, outcome, detail, sent: 0, undelivered: 0, undeliveredState: null, attempts: null,
    },
  };
}

function configChange(previous: string | null | undefined, status: string | null, age: number, disconnected: boolean): SettingsChange {
  if (previous === undefined && age >= 0 && age <= 120_000) return "added";
  if (previous === "pending_credentials" && status === "active") return "connected";
  if (previous === "active" && status === "disabled") return "turned_off";
  if (previous === "disabled" && status === "active") return disconnected ? "reconnected" : "turned_on";
  return "changed";
}

/** Outbound events have a conversation but no run id. Pairing notices also consume sends. */
function attachOutbound(groups: Group[], outbound: ChannelEvent[]) {
  const byConversation = new Map<string, Group[]>();
  for (const group of groups) {
    const { row } = group;
    if (!("conversation" in row) || !row.conversation) continue;
    const candidates = byConversation.get(row.conversation) ?? [];
    candidates.push(group);
    byConversation.set(row.conversation, candidates);
  }
  for (const candidates of byConversation.values()) {
    candidates.sort((a, b) => b.row.at - a.row.at || b.firstId - a.firstId);
  }

  for (const event of outbound) {
    if (!event.conversation) continue;
    const group = byConversation.get(event.conversation)?.find(g => g.row.at <= event.at && g.firstId <= event.id);
    if (!group) continue;
    group.lastId = Math.max(group.lastId, event.id);
    const { row } = group;
    if (row.kind === "message") {
      if (event.outcome === "sent") {
        row.sent++;
        if (row.outcome === "received" || row.outcome === "running" || row.outcome === "replying" ||
          (row.outcome === "needs_input" && group.inputRequired && logOrder(group.inputRequired, event) < 0)) {
          row.outcome = "delivered";
        }
      } else {
        row.undelivered++;
        row.outcome = "not_delivered";
        row.detail = event.detail;
        row.undeliveredState = event.outcome === "uncertain" ? "uncertain" : "failed";
      }
    } else if (row.kind === "proactive") {
      if (event.outcome !== "sent") {
        row.outcome = "not_delivered";
        row.detail = event.detail;
      } else if (row.outcome === "queued") {
        row.outcome = "delivered";
        row.detail = null;
      }
    }
  }
}

/** Group a channel's event log in any order into rows, newest first. */
export function activityRows(channel: Channel, events: ChannelEvent[], undelivered: ChannelUndeliveredPart[]): ActivityRow[] {
  const groups: Group[] = [];
  const byEvent = new Map<string, ChannelEvent[]>();
  const byRun = new Map<string, ChannelEvent[]>();
  const outbound: ChannelEvent[] = [];
  let previousStatus: string | null | undefined;
  let disconnected = false;

  for (const event of [...events].sort(logOrder)) {
    const { id, at, type, outcome, detail, eventId, conversation } = event;
    let row: ActivityRow;
    if (type === "config" && outcome === "updated") {
      const status = detail?.match(/^status=(.+)$/)?.[1] ?? null;
      const change = configChange(previousStatus, status, at - channel.createdAt, disconnected);
      row = { kind: "settings", key: `s:${id}`, at, change, detail: status };
      previousStatus = status;
      disconnected = false;
    } else if (type === "channel" && outcome === "disabled") {
      row = { kind: "settings", key: `s:${id}`, at, change: "disconnected", detail };
      disconnected = true;
    } else if (type === "proactive" && outcome === "queued") {
      row = { kind: "proactive", key: `q:${id}`, at, conversation, outcome: "queued", detail };
    } else if (type === "test" && outcome !== null) {
      const [runId, duration] = splitDetail(detail);
      const ms = duration?.match(/^(\d+)ms$/);
      row = { kind: "test", key: `t:${id}`, at, runId, status: outcome, ms: ms ? Number(ms[1]) : null };
    } else if (type === "inbound" && (outcome === "rejected" || (!eventId && (outcome === "run_started" || outcome === "failed")))) {
      // A refusal, or an HTTP request sent without an Idempotency-Key (no delivery id): each is a row of its own.
      groups.push(messageGroup([event])!);
      continue;
    } else {
      if (type === "outbound") {
        if (outcome === "sent" || outcome === "uncertain" || outcome === "failed") outbound.push(event);
      } else if (eventId) {
        const log = byEvent.get(eventId) ?? [];
        log.push(event);
        byEvent.set(eventId, log);
        if (type === "turn" && outcome === "run_started") {
          const [runId] = splitDetail(detail);
          if (runId) byRun.set(runId, log);
        }
      } else if (type === "turn") {
        const [runId] = splitDetail(detail);
        if (runId) byRun.get(runId)?.push(event);
      }
      continue;
    }
    groups.push({ firstId: id, lastId: id, row });
  }

  const messagesByRun = new Map<string, Extract<ActivityRow, { kind: "message" }>>();
  for (const log of byEvent.values()) {
    const group = messageGroup(log);
    if (!group) continue;
    groups.push(group);
    if (group.row.kind === "message" && group.row.runId) messagesByRun.set(group.row.runId, group.row);
  }
  attachOutbound(groups, outbound);
  // Proactive queue events carry no run id. Only a logged run can identify an outbox part.
  for (const part of undelivered) {
    const row = part.runId && messagesByRun.get(part.runId);
    if (!row) continue;
    row.attempts = part.attempts;
    row.undeliveredState = part.state;
    if (row.undelivered === 0) {
      row.undelivered = 1;
      row.outcome = "not_delivered";
      row.detail = part.error;
    }
  }
  const keyCounts = new Map<string, number>();
  for (const { row } of groups) {
    const count = keyCounts.get(row.key) ?? 0;
    keyCounts.set(row.key, count + 1);
    if (count > 0) row.key += `:${count}`;
  }
  return groups.sort((a, b) => b.row.at - a.row.at || b.lastId - a.lastId).map(group => group.row);
}

/** Whether Slack logged an incoming message from a public or private channel. */
export function slackChannelMessageSeen(events: ChannelEvent[]): boolean {
  const outcomes = ["received", "context_note", "access_denied", "rate_limited", "run_started"];
  return events.some(e => /^[CG]/.test(e.conversation ?? "") && (
    (e.type === "inbound" && outcomes.includes(e.outcome ?? "")) || (e.type === "turn" && e.outcome === "run_started")
  ));
}

/** Whether Slack checked the app's request URL. */
export function slackAppMade(events: ChannelEvent[]): boolean {
  return events.some(e => e.type === "handshake" && e.outcome === "answered");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Keep these two keys in sync with v2/worker/src/channels/agents.ts.
function legacyAgentKey(channelId: string, threadId: string): string {
  const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
  const safeChan = channelId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `ch_${safeChan}_${safeThread}`;
}

async function adapterAgentKey(channelId: string, conversationKey: string): Promise<string> {
  const safeChan = channelId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const readable = conversationKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
  const digest = (await sha256Hex(conversationKey)).slice(0, 10);
  return `ch_${safeChan}_${readable}_${digest}`;
}

/** Derive the agent key when the log identifies the conversation for this scope. */
export async function rowAgentKey(channel: Channel, row: ActivityRow): Promise<string | undefined> {
  if (row.kind === "test") return adapterAgentKey(channel.id, "console-test");
  if (row.kind !== "message" || !row.conversation) return;
  const conversation = row.conversation;
  const { id, adapter } = channel;
  if (!adapter || adapter === "http") return legacyAgentKey(id, conversation);
  const privateTelegram = adapter === "telegram" && /^[1-9]\d*$/.test(conversation);
  switch (channel.scope ?? "thread") {
    case "shared": return adapterAgentKey(id, "s");
    case "chat": return adapterAgentKey(id, `c:${conversation}`);
    case "user": return privateTelegram ? adapterAgentKey(id, `u:${conversation}`) : undefined;
    case "thread": {
      const telegramGroup = adapter === "telegram" && /^-[1-9]\d*$/.test(conversation) && !conversation.startsWith("-100");
      if (privateTelegram || telegramGroup || adapter === "email" || (adapter === "slack" && conversation.startsWith("D"))) {
        return adapterAgentKey(id, `t:${conversation}:-`);
      }
      return;
    }
    case "key": return;
  }
}
