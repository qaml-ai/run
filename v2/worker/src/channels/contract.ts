/**
 * The `camelrun.channel/1` adapter contract (docs/design: channels, section 5).
 *
 * An adapter only translates between one platform and the channel core: it verifies and parses inbound requests,
 * and sends, edits and streams outbound parts. The core (ChannelDO) decides when it is called, how often, in what
 * order, under which rate bucket, and what happens on failure. First-party adapters are bundled modules that
 * implement this interface; uploaded adapters (Phase 3) will implement the same one behind an egress gateway.
 */

export const CHANNEL_CONTRACT = "camelrun.channel/1" as const;

/** Opaque, stable, adapter-defined reference: a conversation, thread, message or file ("C123:1712.0001"). */
export type Ref = string;

export type InboundKind = "message" | "edit" | "action" | "command" | "reaction" | "install" | "uninstall";

export interface InboundFile {
  ref: Ref;
  name: string;
  size?: number;
  contentType?: string;
}

export interface InboundSender {
  id: string;
  handle?: string;
  name?: string;
  isBot: boolean;
  /** False when nothing proves the sender (an email that failed SPF/DKIM/DMARC, a forward). */
  verified: boolean;
  /** Slack: the workspace (team) the sender belongs to; email: the sender's domain. Used by `workspace` access. */
  workspace?: string;
}

export interface InboundEvent {
  /** Platform-unique; a retry of the same delivery repeats it. The core deduplicates on it for 7 days. */
  id: string;
  kind: InboundKind;
  conversation: { id: Ref; type: "dm" | "group" | "channel"; title?: string };
  thread?: { id: Ref; isNew: boolean };
  sender: InboundSender;
  mentionsBot: boolean;
  /** Computed before adapter framing or mention removal. An explicit null suppresses fallback. */
  runTitle?: string | null;
  /** Normalised Markdown. */
  text: string;
  files: InboundFile[];
  /** A button, select or slash command. `messageRef` is the message the button was on. */
  action?: { id: string; value: string; messageRef: Ref };
  /** `/start <code>` and the like: the command name without its slash, and its argument. */
  command?: { name: string; arg: string };
  at: number;
  /** Adapter-specific data the core stores with the conversation and hands back on send (email threading). */
  meta?: Record<string, string>;
  /** The inbound message itself, where the platform can react to it (Slack: "C123:1712.0001"). */
  messageRef?: Ref;
}

export interface Card {
  title?: string;
  text?: string;
  fields?: [string, string][];
  imageUrl?: string;
  actions?: { id: string; label: string; value: string; style?: "primary" | "danger" }[];
  /**
   * A button that opens a URL in the person's browser (no postback). Adapters without link buttons show it as text.
   * The core only puts one on a card that goes privately to one person (see `capabilities.privateSend`).
   */
  link?: { label: string; url: string };
}

/** Bytes the core already holds for an outbound file. */
export interface FileHandle {
  name: string;
  contentType: string;
  data: Uint8Array;
}

export type OutboundPart =
  | { type: "text"; markdown: string }
  | { type: "card"; card: Card }
  | { type: "file"; file: FileHandle; caption?: string };

export interface Target {
  conversation: Ref;
  thread?: Ref | "new";
  /** The conversation's stored adapter data (see InboundEvent.meta). */
  meta?: Record<string, string>;
}

export interface RawRequest {
  transport: "webhook" | "socket" | "email";
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The raw body exactly as received, as text (webhooks) or base64 (email, binary). */
  body: string;
  bodyEncoding?: "utf8" | "base64";
  /** For `transport: "email"`: the key the raw message was stored under (read with `ctx.stored`). */
  storedKey?: string;
}

export interface RawResponse {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

export interface JsonSchemaLike {
  type: "object";
  properties: Record<string, unknown>;
  additionalProperties?: boolean;
}

/**
 * When a group or channel message that does not address the bot starts a turn (the core's `trigger` setting, for
 * adapters that list it in `manifest.settings`). `mention` (the default): only a mention, a DM or a button; other
 * messages in a thread the bot is in are context. `thread`: also every message in a thread the bot is already in.
 * `all`: every message in every conversation the bot is in. Adapters always emit such messages with
 * `mentionsBot: false`; the core decides.
 */
export type TriggerMode = "mention" | "thread" | "all";
export const TRIGGER_MODES: readonly TriggerMode[] = ["mention", "thread", "all"];
export const TRIGGER_SETTING = {
  type: "string",
  enum: TRIGGER_MODES,
  default: "mention",
  description: "mention: only mentions and DMs start a turn. thread: also every reply in a thread the agent is in. all: every message in the conversations the agent is in.",
} as const;

/**
 * What one agent answers (the core's `conversation` setting, for adapters that list it in `manifest.settings`, on a
 * channel of scope `thread`). `thread` (the default): one agent per thread. `channel`: one agent per group conversation
 * (a Slack channel), every thread in it a part of that agent's conversation: each message names its thread to the
 * model, and its turn's reply goes to that thread. DMs stay conversations of their own.
 */
export type ConversationMode = "thread" | "channel";
export const CONVERSATION_MODES: readonly ConversationMode[] = ["thread", "channel"];
export const CONVERSATION_SETTING = {
  type: "string",
  enum: CONVERSATION_MODES,
  default: "thread",
  description: "thread: one agent per thread. channel: one agent per channel; every thread in it is part of that agent's conversation (DMs stay their own).",
} as const;

/**
 * A final reply that is exactly this (trimmed), on a channel whose trigger is `thread` or `all`, posts nothing: the
 * agent saw a message that needs no answer from it. Elsewhere it is an ordinary reply.
 */
export const QUIET_REPLY = "[quiet]";

export interface AdapterManifest {
  contract: typeof CHANNEL_CONTRACT;
  id: string;
  version: string;
  label: string;
  /** The only hosts the adapter's `ctx.fetch` may reach. Never `*`. */
  egressHosts: string[];
  /** Credentials the user supplies. `hosts` limits where each secret placeholder may be substituted. */
  secrets: { name: string; label: string; pattern?: string; hosts?: string[] }[];
  /** Settings the user may set on the channel (`settings` on create and PATCH), validated against this. */
  settings?: JsonSchemaLike;
  capabilities: {
    threads: boolean;
    edit: boolean;
    typing: boolean;
    buttons: boolean;
    files: { in: boolean; out: boolean; maxOutBytes: number; maxInBytes: number };
    maxTextLength: number;
    streaming: "native" | "edit" | "none";
    proactive: "any" | "window" | "none";
    /**
     * Whether re-sending the same part is safe because the platform deduplicates it. When a send's outcome is
     * unknown (a timeout after the request left), the core retries only if this is true; otherwise the part is
     * marked `uncertain` and surfaced.
     */
    idempotentSend: boolean;
    /** How often typing is refreshed while a turn runs; 0 sets it once. */
    typingIntervalMs: number;
    /**
     * A run still working after a few seconds gets a small message with a Stop button (an action valued
     * `stop:<runId>`), deleted when the run ends and edited to "Stopped" on cancel. Needs `buttons`, `edit` and
     * `delete`. An adapter whose stream ends with `sendFinal` would see that reply queued behind the deletion.
     */
    stopControl?: boolean;
    /**
     * How the adapter delivers a part only one person may see (`sendPrivate`): `ephemeral` shows it in place, to them
     * alone (Slack chat.postEphemeral); `dm` sends it in a direct conversation with them. Absent or `none`: it can't,
     * and the core never sends private content (a sign-in link) there, not even in a DM: an ordinary send goes to
     * whoever the conversation names, which can be someone else (an email thread's latest sender). A sign-in also
     * needs `buttons`: its Done and Cancel are the only way to answer it on a channel.
     */
    privateSend?: "ephemeral" | "dm" | "none";
  };
  /** Outbound token buckets. `scope` picks the key: the conversation (`chat`/`channel`) or the whole bot. */
  rateLimits: { scope: "chat" | "channel" | "bot" | "route"; perSecond: number; burst?: number }[];
  /** The credential that verifies inbound requests (Slack's signing secret). Absent: a secret the core generates. */
  verifySecret?: string;
  /** How long the platform waits for an acknowledgement before it retries. */
  ack: { deadlineMs: number };
  /** Scopes the adapter supports; the first is the default. */
  scopes: ChannelScope[];
  /** Access modes the adapter can enforce. */
  access: AccessMode[];
}

export type ChannelScope = "user" | "chat" | "thread" | "shared" | "key";
export type AccessMode = "owner" | "allowlist" | "workspace" | "anyone";

export interface Ctx {
  channelId: string;
  settings: Record<string, unknown>;
  account: Record<string, string>;
  /** A placeholder like `{{secret.botToken}}`; `ctx.fetch` substitutes it for the hosts the secret is declared for. */
  secret(name: string): string;
  /** The egress gateway: the adapter's only network. Declared hosts only, no redirects, a deadline per call. */
  fetch: typeof fetch;
  log(event: string, fields?: Record<string, string | number | boolean>): void;
  /** Where platform API calls go (tests point it at a stub). Adapters default to the platform's own URL. */
  apiBase?: string;
  /** Bytes the core stored for this channel (a received email's raw message), by key. */
  stored?(key: string): Promise<Uint8Array | null>;
  /** The mail binding, for adapters that send email. Absent when the deployment has none. */
  sendEmail?(message: OutgoingEmail): Promise<{ messageId: string }>;
}

/** Cloudflare Email Service's message builder, as the email adapter uses it. */
export interface OutgoingEmail {
  from: string | { email: string; name: string };
  to: string;
  subject: string;
  text: string;
  html?: string;
  headers?: Record<string, string>;
  attachments?: { content: ArrayBuffer | Uint8Array; filename: string; type: string; disposition: "attachment" }[];
}

export interface SendResult {
  ref: Ref;
  /** Adapter data to store on the conversation after the send (email: the Message-ID it got). */
  meta?: Record<string, string>;
  /** A top-level message on a platform where it starts a thread (Slack): that thread's id, replies to it land there. */
  thread?: Ref;
}

/**
 * Native streaming is stateless on our side: the ChannelDO hibernates between updates, so a stream is only its `ref`
 * (Slack's stream `ts`, Telegram's `draft_id`). `append` gets both the new text and the whole text so far, since
 * some platforms take a delta (Slack appendStream) and others the full draft (Telegram sendMessageDraft).
 */
export interface NativeStream {
  /** Appends only the delta. A changed prefix requires ending and editing the same message. */
  appendOnly?: boolean;
  start(ctx: Ctx, to: Target, firstMarkdown: string): Promise<{ ref: Ref } | null>;
  append(ctx: Ctx, to: Target, ref: Ref, update: { delta: string; full: string }): Promise<void>;
  /** `sendFinal: true` means the stream left no message behind (a Telegram draft), so the core sends the reply. */
  end(ctx: Ctx, to: Target, ref: Ref, update: { delta: string; full: string }): Promise<{ ref: Ref; sendFinal: boolean }>;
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

export interface ChannelAdapter {
  manifest: AdapterManifest;
  /** Check credentials and register the webhook. Returns what to keep about the account (bot id, username, team). */
  connect(ctx: Ctx, webhook: { url: string; secret: string }): Promise<{ account: Record<string, string> }>;
  disconnect(ctx: Ctx): Promise<void>;
  /** Verify the raw request before anything parses it. `webhookSecret` is the per-channel secret given to connect. */
  verify(ctx: Ctx, req: RawRequest, webhookSecret: string): Promise<boolean>;
  /** `respond` is a handshake body (Slack url_verification) or a platform-specific acknowledgement. */
  parse(ctx: Ctx, req: RawRequest): Promise<{ events: InboundEvent[]; respond?: RawResponse }>;
  /**
   * A display name the platform's events don't carry (Slack sends ids only): a user's, or a conversation's (a channel
   * name; null for DMs and group DMs). Called after the acknowledgement; the core caches answers, failures too, a day.
   */
  lookupName?(ctx: Ctx, what: { user: string } | { conversation: string }, signal: AbortSignal): Promise<string | null>;
  /** Download an inbound file, only ever from the platform's own file host. */
  fetchFile(ctx: Ctx, ref: Ref): Promise<Response>;
  send(ctx: Ctx, to: Target, part: OutboundPart): Promise<SendResult>;
  edit?(ctx: Ctx, to: Target, ref: Ref, part: OutboundPart): Promise<void>;
  /**
   * Send a part that only `userId` (an `InboundSender.id`) sees, in or next to `to` (`capabilities.privateSend`).
   * It must be addressed to `userId` itself, never to whoever `to` (or its mutable `meta`) names: the core sends a
   * sign-in page only this way. Not edited later by the core: a press on it is acknowledged with `ackAction` and
   * `replace`.
   */
  sendPrivate?(ctx: Ctx, to: Target, userId: string, part: OutboundPart): Promise<SendResult>;
  delete?(ctx: Ctx, to: Target, ref: Ref): Promise<void>;
  /** Show progress: a typing indicator, or a status line where the platform has one. `""` clears a status line. */
  typing?(ctx: Ctx, to: Target, status?: string): Promise<void>;
  /**
   * Add (`on`) or remove a reaction on an inbound message (`InboundEvent.messageRef`): the core puts `eyes` on a
   * message that starts a run and takes it off when the reply starts. Best effort: the core never waits on it, and a
   * `SendError` with code `missing_scope` turns reactions off for the channel until it is reconfigured.
   */
  react?(ctx: Ctx, to: Target, messageRef: Ref, emoji: string, on: boolean): Promise<void>;
  /** Native streaming. Absent (or `start` answering null for this target): post-and-edit when `edit` exists. */
  stream?: NativeStream;
  /**
   * Answer a button press so the platform stops its spinner (Telegram answerCallbackQuery). With `replace`, `text`
   * also replaces the message the button was on and its buttons go, where the platform can (a private card the core
   * can't edit: Slack's response_url, Telegram's editMessageText). With `tell`, the message keeps its buttons and
   * `text` is shown to the person who pressed, and only to them, also where a plain acknowledgement shows nothing.
   */
  ackAction?(ctx: Ctx, event: InboundEvent, text?: string, options?: { replace?: boolean; tell?: boolean }): Promise<void>;
  /** A link that opens a DM with the bot and pairs the sender, when the platform has one. */
  pairLink?(account: Record<string, string>, code: string): string | null;
  /** Where the user sets the platform up (Slack's "create app from manifest" link), given the channel's inbound URL. */
  installLink?(webhookUrl: string, channelName: string): string;
  /** Inspect stored account metadata vs current manifest requirements (reinstall detection, manifest JSON). */
  setupStatus?(input: { webhookUrl: string; channelName: string; account: Record<string, string>; status: string }): ChannelSetupStatus;
}

/**
 * A send failed. `permanent` never retries; otherwise `retryAfterMs` (the platform's own `retry_after`) sets the
 * wait. `uncertain` means the request may have reached the platform: the core retries it only when the adapter's
 * sends are idempotent.
 */
export class SendError extends Error {
  readonly permanent: boolean;
  readonly retryAfterMs?: number;
  readonly uncertain: boolean;
  readonly code?: string;
  constructor(message: string, options: { permanent: boolean; retryAfterMs?: number; uncertain?: boolean; code?: string }) {
    super(message);
    this.name = "SendError";
    this.permanent = options.permanent;
    this.retryAfterMs = options.retryAfterMs;
    this.uncertain = options.uncertain ?? false;
    this.code = options.code;
  }
}

/** Errors a platform returns that mean the credential is gone (revoked token, uninstalled app). */
export class CredentialRevokedError extends SendError {
  constructor(message: string) {
    super(message, { permanent: true, code: "credential_revoked" });
    this.name = "CredentialRevokedError";
  }
}

export function isSendError(error: unknown): error is SendError {
  return error instanceof SendError || (typeof error === "object" && error !== null && (error as { name?: string }).name === "SendError");
}
