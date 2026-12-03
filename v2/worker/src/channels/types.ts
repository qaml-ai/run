import * as Schema from "effect/Schema";

type DeepMutable<T> = T extends object ? { -readonly [K in keyof T]: DeepMutable<T[K]> } : T;
const NullableText = Schema.NullOr(Schema.String);
const StringList = Schema.mutable(Schema.Array(Schema.String));

const ChannelAccess = Schema.Struct({
  mode: Schema.Literals(["owner", "allowlist", "workspace", "anyone"]),
  /** Platform ids, `@handles`, email addresses or `@domain` entries. */
  allow: StringList,
  /** Who may answer approvals besides the person whose message started the turn. */
  approvers: StringList,
  /** The paired owner's platform id (set by pairing, or by the API). */
  owner: Schema.optionalKey(Schema.String),
});
export type ChannelAccess = DeepMutable<typeof ChannelAccess.Type>;

const ChannelLimits = Schema.Struct({
  /** Inbound messages one sender may send a minute (default 10). */
  perSenderPerMinute: Schema.Number,
  /** Inbound messages one sender may send a day (default 200). */
  perSenderPerDay: Schema.Number,
  /** Turns the channel starts a day (default 1,000). */
  perChannelPerDay: Schema.Number,
  /** Proactive `send_channel_message` sends a day (default 100). */
  proactivePerDay: Schema.Number,
});
export type ChannelLimits = DeepMutable<typeof ChannelLimits.Type>;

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

const ChannelStatus = Schema.Literals(["active", "pending_credentials", "disabled"]);
export type ChannelStatus = typeof ChannelStatus.Type;

const ChannelWebhookSettings = Schema.Struct({
  signatureType: Schema.optionalKey(Schema.Literals(["hmac-sha256", "token"])),
  signatureHeader: Schema.optionalKey(Schema.String),
  signaturePrefix: Schema.optionalKey(Schema.String),
  signatureEncoding: Schema.optionalKey(Schema.Literals(["hex", "base64"])),
  promptPrefix: Schema.optionalKey(Schema.String),
  sender: Schema.optionalKey(Schema.String),
  idHeader: Schema.optionalKey(Schema.String),
  conversationKey: Schema.optionalKey(Schema.String),
});

/** Everything the ChannelDO needs, as TenantDO stores it (sealed values stay sealed). */
export const ChannelRuntimeConfig = Schema.Struct({
  id: Schema.String,
  tenantId: Schema.String,
  /** The stored kind: telegram, slack, email, http (legacy rows: slack/email/http with adapter null). */
  kind: Schema.String,
  /** The adapter, or null for a legacy row (slack-webhook, email-webhook, and every http channel). */
  adapter: Schema.NullOr(Schema.Literals(["telegram", "slack", "email", "http"])),
  name: Schema.String,
  definition: NullableText,
  agentConfigJson: Schema.String,
  scope: Schema.Literals(["user", "chat", "thread", "shared", "key"]),
  keyTemplate: Schema.optionalKey(Schema.String),
  access: ChannelAccess,
  limits: ChannelLimits,
  settings: Schema.Record(Schema.String, Schema.Unknown),
  account: Schema.Record(Schema.String, Schema.String),
  status: ChannelStatus,
  statusReason: Schema.optionalKey(Schema.String),
  /** Sealed JSON map of the user's credentials. */
  sealedCredentials: NullableText,
  /** Sealed per-channel webhook secret (Telegram secret_token). */
  sealedWebhookSecret: NullableText,
  // Legacy http fields, unchanged.
  outboundUrl: NullableText,
  sealedSecret: NullableText,
  webhookSettings: Schema.optionalKey(ChannelWebhookSettings),
  createdAt: Schema.Number,
  /**
   * An existing agent's id (#1388): every conversation goes to that one agent, whose config the channel never
   * re-applies. Adapter channels only, owner-only or allowlist access (the Worker checks `access.sharedAgent` for named
   * senders). Absent: agents made per conversation from `definition`.
   */
  agent: Schema.optionalKey(Schema.String),
});
export type ChannelRuntimeConfig = DeepMutable<typeof ChannelRuntimeConfig.Type>;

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
