import type { AccessMode, ChannelScope } from "./contract.ts";
import type { ChannelWebhookSettings } from "../types.ts";

export interface ChannelAccess {
  mode: AccessMode;
  /** Platform ids, `@handles`, email addresses or `@domain` entries. */
  allow: string[];
  /** Who may answer approvals besides the person whose message started the turn. */
  approvers: string[];
  /** The paired owner's platform id (set by pairing, or by the API). */
  owner?: string;
}

export interface ChannelLimits {
  /** Inbound messages one sender may send a minute (default 10). */
  perSenderPerMinute: number;
  /** Inbound messages one sender may send a day (default 200). */
  perSenderPerDay: number;
  /** Turns the channel starts a day (default 1,000). */
  perChannelPerDay: number;
  /** Proactive `send_channel_message` sends a day (default 100). */
  proactivePerDay: number;
}

export const DEFAULT_LIMITS: ChannelLimits = {
  perSenderPerMinute: 10,
  perSenderPerDay: 200,
  perChannelPerDay: 1000,
  proactivePerDay: 100,
};

/** Email's stricter defaults: anyone can write to an address. */
export const EMAIL_DEFAULT_LIMITS: ChannelLimits = {
  perSenderPerMinute: 3,
  perSenderPerDay: 50,
  perChannelPerDay: 500,
  proactivePerDay: 100,
};

export type ChannelStatus = "active" | "pending_credentials" | "disabled";

/** Everything the ChannelDO needs, as TenantDO stores it (sealed values stay sealed). */
export interface ChannelRuntimeConfig {
  id: string;
  tenantId: string;
  /** The stored kind: telegram, slack, email, http (legacy rows: slack/email/http with adapter null). */
  kind: string;
  /** The adapter, or null for a legacy row (slack-webhook, email-webhook, and every http channel). */
  adapter: "telegram" | "slack" | "email" | "http" | null;
  name: string;
  definition: string | null;
  agentConfigJson: string;
  scope: ChannelScope;
  keyTemplate?: string;
  access: ChannelAccess;
  limits: ChannelLimits;
  settings: Record<string, unknown>;
  account: Record<string, string>;
  status: ChannelStatus;
  statusReason?: string;
  /** Sealed JSON map of the user's credentials. */
  sealedCredentials: string | null;
  /** Sealed per-channel webhook secret (Telegram secret_token). */
  sealedWebhookSecret: string | null;
  // Legacy http fields, unchanged.
  outboundUrl: string | null;
  sealedSecret: string | null;
  webhookSettings?: ChannelWebhookSettings;
  createdAt: number;
  /**
   * An existing agent's id (#1388): every conversation goes to that one agent, whose config the channel never
   * re-applies. Adapter channels only, owner-only or allowlist access (the Worker checks `access.sharedAgent` for named
   * senders). Absent: agents made per conversation from `definition`.
   */
  agent?: string;
}

/** The origin a channel turn hands the agent and its tools (`origin` on tool calls). */
export interface ChannelOrigin {
  channel: { id: string; kind: string };
  conversation: { id: string; type: string; thread?: string };
  from: { id: string; handle?: string; name?: string; verified: boolean };
  /** True for sources where anyone can write in (email): the prompt carries a warning. */
  public: boolean;
}

/** A run event AgentDO delivers to the ChannelDO through its durable outbox. */
export interface ChannelRunEvent {
  channelId: string;
  tenantId: string;
  agentId: string;
  runId: string;
  type: "completed" | "failed" | "cancelled" | "input_required";
  text?: string;
  error?: { code?: string; message?: string };
  input?: { id: string; kind: "approval" | "question"; prompt: Record<string, unknown> };
}
