import { normalizeAgentEvent, parseSSE } from "./sse.ts";
import { traceHeaders } from "./trace.ts";
import type { AgentConfig, AgentEvent, ResponseLike, TraceOptions } from "./types.ts";

/**
 * `camel.channels.*`: Telegram, Slack, email and HTTP channels (docs/guides/channels.md). Kept in its own module so
 * it rebases cleanly onto the SDK rewrite.
 */

export type ChannelKind = "telegram" | "slack" | "email" | "http" | "slack-webhook" | "email-webhook";
export type ChannelScope = "user" | "chat" | "thread" | "shared" | "key";
export type ChannelAccessMode = "owner" | "allowlist" | "workspace" | "anyone";

export interface ChannelAccessInput {
  mode?: ChannelAccessMode;
  allow?: string[];
  approvers?: string[];
  owner?: string | null;
  /** Required with `mode: "anyone"`. */
  confirm?: true;
  /**
   * With `agent`: confirms that the named senders (`allow`, `approvers`) share the existing agent's memory, files and
   * tools. Required on the request that first lets them in. Not stored.
   */
  sharedAgent?: boolean;
}

export interface ChannelLimits {
  perSenderPerMinute: number;
  perSenderPerDay: number;
  perChannelPerDay: number;
  proactivePerDay: number;
}

export interface ChannelCreateInput {
  kind?: ChannelKind;
  /** 2.0.0's name for `kind`. */
  type?: ChannelKind;
  name?: string;
  definition?: string;
  /**
   * An existing agent (id or key) every conversation goes to, instead of `definition`: Telegram, Slack and email,
   * owner-only or allowlist access (named senders need `access.sharedAgent: true`). `null` (update) goes back to a
   * definition.
   */
  agent?: string | null;
  agentConfig?: AgentConfig;
  /** Telegram: `{ botToken }`; Slack: `{ botToken, signingSecret }` (or later, by update). */
  credentials?: Record<string, string>;
  scope?: ChannelScope;
  keyTemplate?: string;
  access?: ChannelAccessInput;
  limits?: Partial<ChannelLimits>;
  /** Email: `{ address?, fromName? }`. */
  settings?: Record<string, unknown>;
  /** http and the legacy kinds. */
  outboundUrl?: string;
  secret?: string;
  webhookSettings?: Record<string, unknown>;
  /** 2.0.0's ChannelConfig took any field: kept so existing callers still compile. */
  [key: string]: unknown;
}

export interface ChannelSetupStatus {
  manifestVersion?: number;
  installedManifestVersion?: number;
  requiredScopes?: string[];
  grantedScopes?: string[];
  missingScopes?: string[];
  permissionsUnknown?: boolean;
  manifestJson?: string;
}

export interface Channel {
  id: string;
  kind: string;
  name: string;
  definition: string | null;
  /** The id of the existing agent this channel answers as. Absent: agents made from `definition`. */
  agent?: string;
  adapter?: string;
  scope?: ChannelScope;
  access?: { mode: ChannelAccessMode; allow: string[]; approvers: string[]; owner?: string };
  limits?: ChannelLimits;
  settings?: Record<string, unknown>;
  account?: Record<string, string>;
  status?: "active" | "pending_credentials" | "disabled";
  statusReason?: string;
  /** Masked, e.g. `{ botToken: "1234:…abcd" }`. */
  credentials?: Record<string, string>;
  /** http and the legacy kinds: whether inbound requests must be signed. Absent: unknown. */
  hasSecret?: boolean;
  webhookUrl: string;
  installUrl?: string;
  setup?: ChannelSetupStatus;
  pairUrl?: string | null;
  pairingCode?: string;
  pairingExpiresAt?: number;
  address?: string;
  legacy?: true;
  createdAt: number;
  [key: string]: unknown;
}

export interface ChannelEvent {
  id: number;
  at: number;
  type: string;
  eventId: string | null;
  conversation: string | null;
  outcome: string;
  detail: string | null;
  /** Rows about an inbound event: the platform's sender id and one display name. Absent: unknown. */
  sender?: { id: string; name?: string };
  /** The Slack channel's name or the Telegram group's title. */
  place?: string;
  /** The Slack thread ts or the Telegram topic id. */
  thread?: string;
  /** `config` rows: the names of the settings that changed. */
  changed?: string[];
}

export interface HttpChannelReply {
  ok: boolean;
  duplicate?: true;
  agentId: string;
  agentKey: string;
  runId: string;
  status: string;
  reply: string;
  endUser?: string;
}

export interface HttpChannelMessage extends TraceOptions {
  text: string;
  /** The tenant's own end-user id; with `scope: "user"` each end user gets an agent of its own. */
  endUser?: string;
  threadId?: string;
  /** Sent as `Idempotency-Key`: a retry with the same key starts no second run. */
  idempotencyKey?: string;
}

export interface ChannelsTransport {
  requestJson<T>(method: string, path: string, body?: unknown, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<T>;
  requestRaw(method: string, path: string, init?: { headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<ResponseLike>;
}

const path = (id: string, rest = "") => `/v2/channels/${encodeURIComponent(id)}${rest}`;

function messageHeaders({ traceparent, idempotencyKey }: HttpChannelMessage) {
  return { ...traceHeaders(traceparent), ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }) };
}

export function createChannelsApi(transport: ChannelsTransport) {
  const http = (id: string) => ({
    /** Send one message and wait for the run's reply. */
    send: (message: HttpChannelMessage): Promise<HttpChannelReply> =>
      transport.requestJson("POST", path(id, "/inbound"), { text: message.text, ...(message.endUser ? { endUser: message.endUser } : {}), ...(message.threadId ? { threadId: message.threadId } : {}) },
        { headers: messageHeaders(message) }),
    /** Send one message and stream the run's events (text deltas, tool calls, the end of the run). */
    stream: async function* (message: HttpChannelMessage, options?: { signal?: AbortSignal }): AsyncGenerator<AgentEvent, void, void> {
      const res = await transport.requestRaw("POST", path(id, "/inbound?stream=1"), {
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...messageHeaders(message) },
        body: JSON.stringify({ text: message.text, ...(message.endUser ? { endUser: message.endUser } : {}), ...(message.threadId ? { threadId: message.threadId } : {}) }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!res.body) throw new Error("The channel returned no stream");
      for await (const msg of parseSSE(res.body, options?.signal)) {
        try { yield normalizeAgentEvent(JSON.parse(msg.data) as unknown, msg.id, msg.event); }
        catch { yield normalizeAgentEvent(msg.data, msg.id, msg.event); }
      }
    },
  });
  return {
    create: ({ type, ...input }: ChannelCreateInput): Promise<Channel> =>
      transport.requestJson("POST", "/v2/channels", { ...input, kind: input.kind ?? type ?? "http" }),
    list: async (): Promise<Channel[]> => (await transport.requestJson<{ channels: Channel[] }>("GET", "/v2/channels")).channels ?? [],
    get: (id: string): Promise<Channel & { summary?: Record<string, unknown> }> => transport.requestJson("GET", path(id)),
    update: (id: string, patch: Partial<ChannelCreateInput> & { status?: "active" | "disabled"; check?: boolean }): Promise<Channel> => transport.requestJson("PATCH", path(id), patch),
    delete: (id: string): Promise<{ deleted: boolean; disconnected?: boolean; disconnectError?: string }> => transport.requestJson("DELETE", path(id)),
    /** A fresh single-use pairing code and link (24 hours): the first sender to use it becomes the owner. */
    pair: (id: string): Promise<{ code: string; expiresAt: number; pairUrl: string | null }> => transport.requestJson("POST", path(id, "/pair")),
    /** The 14-day event log (ids and outcomes, never bodies) and any uncertain or failed sends. */
    events: (id: string, options?: { limit?: number; before?: number }): Promise<{ events: ChannelEvent[]; undelivered: Record<string, unknown>[] }> =>
      transport.requestJson("GET", path(id, `/events${options?.limit || options?.before ? `?${new URLSearchParams({ ...(options.limit ? { limit: String(options.limit) } : {}), ...(options.before ? { before: String(options.before) } : {}) })}` : ""}`)),
    /** Run the channel's definition on a private test conversation; nothing reaches the platform. */
    test: (id: string, text: string, options?: TraceOptions): Promise<{ agentKey: string; agentId?: string; runId: string; status: string; reply: string; ms: number; costUsd?: number }> =>
      transport.requestJson("POST", path(id, "/test"), { text }, { headers: traceHeaders(options?.traceparent) }),
    /** The HTTP/SDK channel: send as your own end users and get the reply, or a stream. */
    http,
    /** Kept from 2.0.0: post a raw inbound payload. */
    sendInbound: (channelId: string, payload: Record<string, unknown>, headers?: Record<string, string>): Promise<Record<string, unknown>> =>
      transport.requestJson("POST", path(channelId, "/inbound"), payload, headers ? { headers } : undefined),
  };
}
