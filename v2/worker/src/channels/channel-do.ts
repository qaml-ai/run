import { DurableObject } from "cloudflare:workers";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { configJsonNeedsSealing, sealConfigJson } from "../lib/tool-header-seal.ts";
import { getAgentStub } from "../agent-do.ts";
import { CamelFsClient } from "../camelfs.ts";
import { openSecret, randomId, vaultSecret } from "../crypto.ts";
import { DoSqlite, type SqlStorageError } from "../effect/do-sqlite.ts";
import {
  BadRequestError, ConflictError, ForbiddenError, InternalDefectError, NotFoundError, PayloadTooLargeError,
  RateLimitError, UnauthorizedError, toApiError,
} from "../effect/errors.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError, extractApiError, type Env, type QueueMessagePayload, type RunFile, type RunRecord } from "../types.ts";
import { adapterAgentKey, ensureChannelAgent } from "./agents.ts";
import { processHttpInbound } from "./http-inbound.ts";
import {
  isSendError,
  type ChannelAdapter,
  type Ctx,
  type InboundEvent,
  type OutboundPart,
  type RawRequest,
  type RawResponse,
  type SendResult,
  type Target,
} from "./contract.ts";
import { buildAdapterCtx } from "./ctx.ts";
import { getAdapter } from "./registry.ts";
import { cardToMarkdown, splitMarkdown } from "./render.ts";
import { ChannelRuntimeConfig, type ChannelOrigin, type ChannelRunEvent } from "./types.ts";

export { getChannelStub } from "./stub.ts";
import { configChanges, framePrompt, pairingCodeIn } from "./channel-do-pure.ts";

/**
 * ChannelDO: one per channel (named by the channel id), hibernating between messages.
 *
 *   ingest:  verify(raw) → parse → dedupe (7 days) → inbox row → acknowledge. Nothing runs before the event is on
 *            disk, and nothing is acknowledged before it is: record, then acknowledge, then run.
 *   drain:   access → pairing → limits → scope → agent key → AgentDO.startRun({ wait: false, idempotencyKey }).
 *            A crash between startRun and marking the row done re-runs the row; the idempotency key makes that the
 *            same run.
 *   turn:    typing refresh, streaming (native, else post-and-edit about once a second with backoff), `human` input
 *            as buttons, then the final reply.
 *   outbox:  ordered per conversation, one step per part, token buckets per platform scope honouring retry_after.
 *            A send whose outcome is unknown is `uncertain`: retried only when the adapter's sends are idempotent,
 *            never by re-running the turn.
 *   events:  14 days of ids and outcomes, never message bodies.
 */

const DEDUPE_MS = 7 * 86_400_000;
const EVENT_LOG_MS = 14 * 86_400_000;
const NAME_CACHE_MS = 86_400_000;
const NAME_LOOKUP_TIMEOUT_MS = 2_000;
// The daily alarm stays armed while any row subject to cleanup remains (V2-L20).
const RETENTION = [
  ["events", "", "at", EVENT_LOG_MS],
  ["dedupe", "", "at", DEDUPE_MS],
  ["names", "", "at", NAME_CACHE_MS],
  ["inbox", "state != 'pending'", "created_at", 86_400_000],
  ["outbox", "state != 'pending'", "created_at", EVENT_LOG_MS],
  ["turns", "status = 'done'", "started_at", 86_400_000],
  ["run_events", "", "at", DEDUPE_MS],
  ["pending_inputs", "state != 'pending'", "created_at", EVENT_LOG_MS],
] as const;
const INBOX_MAX_ATTEMPTS = 6;
const OUTBOX_MAX_ATTEMPTS = 8;
const STREAM_MIN_INTERVAL_MS = 1_000;
const STREAM_MAX_BACKOFF_MS = 8_000;
const TURN_STALE_MS = 30 * 60_000;
const PAIRING_TTL_MS = 24 * 3600_000;
const MAX_FILES_PER_MESSAGE = 10;

type Row = Record<string, SqlStorageValue>;

/** What the event log keeps about an inbound event's sender and place: ids, one display name, never more. */
interface Who {
  sender?: { id: string; name?: string };
  place?: string;
  thread?: string;
}

export interface ChannelLogEvent extends Who {
  id: number;
  at: number;
  type: string;
  eventId: string | null;
  conversation: string | null;
  outcome: string;
  detail: string | null;
  changed?: string[];
}

const NullableText = Schema.NullOr(Schema.String);
const StringMap = Schema.Record(Schema.String, Schema.String);
const StringList = Schema.mutable(Schema.Array(Schema.String));
const TurnRow = Schema.Struct({
  run_id: Schema.String, agent_id: Schema.String, target_key: Schema.String, asker: Schema.String,
  status: Schema.Literals(["running", "input", "done"]), stream_mode: NullableText, stream_ref: NullableText,
  stream_len: Schema.Number, stream_text: Schema.String, last_edit_at: Schema.Number, backoff_ms: Schema.Number,
  typing_at: Schema.Number, started_at: Schema.Number,
});
type TurnRow = typeof TurnRow.Type;
const ThreadRow = Schema.Struct({
  target_key: Schema.String, conversation: Schema.String, thread: NullableText, meta_json: Schema.String,
  agent_key: NullableText, agent_id: NullableText, updated_at: Schema.Number,
});
type ThreadRow = typeof ThreadRow.Type;
const ColumnRow = Schema.Struct({ name: Schema.String });
const NameRow = Schema.Struct({ name: NullableText });
const EventRow = Schema.Struct({
  id: Schema.Number, at: Schema.Number, type: Schema.String, eventId: NullableText,
  conversation: NullableText, outcome: Schema.String, detail: NullableText,
  sender_id: NullableText, sender_name: NullableText, place: NullableText, thread: NullableText, changes: NullableText,
});
const KvRow = Schema.Struct({ v: Schema.String });
const AlarmRow = Schema.Struct({ t: Schema.NullOr(Schema.Number) });
const CountRow = Schema.Struct({ n: Schema.Number });
const InboxRow = Schema.Struct({ id: Schema.Number, event_json: Schema.String, attempts: Schema.Number, event_id: Schema.String });
const AliasRow = Schema.Struct({ conversation: Schema.String });
const CounterRow = Schema.Struct({ count: Schema.Number, window_start: Schema.Number, notified: Schema.Number });
const InputRow = Schema.Struct({
  input_id: Schema.String, asker: Schema.String, kind: Schema.String, agent_id: Schema.String, options_json: Schema.String,
});
const ActionRow = Schema.Struct({ asker: Schema.String, kind: Schema.String, options_json: Schema.String, state: Schema.String, target_key: Schema.String });
const AnswerRow = Schema.Struct({ agent_id: Schema.String, run_id: Schema.String, message_ref: NullableText });
const DueTurnRow = Schema.Struct({ run_id: Schema.String });
const BucketRow = Schema.Struct({ tokens: Schema.Number, updated_at: Schema.Number, blocked_until: Schema.Number });
const SendingRow = Schema.Struct({ id: Schema.Number, target_key: Schema.String, body_json: Schema.String });
const PendingPartRow = Schema.Struct({
  id: Schema.Number, target_key: Schema.String, run_id: NullableText, body_json: Schema.String, attempts: Schema.Number, next_at: Schema.Number,
});

const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(ChannelRuntimeConfig));
const decodePairing = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NullOr(Schema.Struct({ code: Schema.String, expiresAt: Schema.Number }))));
const decodeSend = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ queued: Schema.Number, conversation: Schema.String, thread: NullableText })));
const decodeStringMap = Schema.decodeUnknownEffect(Schema.fromJsonString(StringMap));
const decodeStrings = Schema.decodeUnknownEffect(Schema.fromJsonString(StringList));

function runStorage<A>(effect: Effect.Effect<A, SqlStorageError | Schema.SchemaError>): A {
  return Effect.runSync(effect.pipe(Effect.mapError((cause) => {
    if (cause._tag === "SqlStorageError" && cause.cause instanceof ApiError) return cause.cause;
    return toApiError(new InternalDefectError({ code: "channel_storage_error", message: "Channel storage operation failed", cause }));
  })));
}

const nowMillis = () => Effect.runSync(Clock.currentTimeMillis);

type NameTarget = { user: string } | { conversation: string };
const lookupSlackName = Effect.fn("ChannelDO.lookupSlackName")((ctx: Ctx, what: NameTarget) =>
  Effect.tryPromise({
    try: async (signal) => getAdapter("slack").lookupName?.(ctx, what, signal),
    catch: () => undefined,
  }).pipe(Effect.timeout(NAME_LOOKUP_TIMEOUT_MS), Effect.orElseSucceed(() => null)),
);

interface OutboxPartJson {
  op: "send" | "edit" | "stream_end";
  part?: OutboundPart | { type: "file"; r2Key: string; name: string; contentType: string; caption?: string };
  ref?: string;
  /** stream_end: what to finish the stream with. */
  text?: string;
  streamLen?: number;
  /** Where to record the sent ref (a stream message, a pending input's card). */
  recordFor?: { inputId?: string };
}

export class ChannelDO extends DurableObject<Env> {
  private sqlReady = false;
  readonly #db: DoSqlite["Service"];
  private cfg: ChannelRuntimeConfig | null = null;
  private secretsCache: { key: string; credentials: Record<string, string>; webhookSecret: string } | null = null;
  private draining: Promise<void> | null = null;
  /** An alarm is known to be armed, so a logged row needs no retention check until the next one is scheduled (V2-L20). */
  private retentionArmed = false;
  private turnChains = new Map<string, Promise<unknown>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#db = Effect.runSync(DoSqlite.pipe(Effect.provide(DoSqlite.fromStorage(ctx.storage))));
  }

  // ---- Storage ----

  #ensureStorage(): void {
    if (!this.sqlReady) {
      runStorage(this.#db.exec(`
        CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS dedupe (event_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_dedupe_at ON dedupe(at);
        CREATE TABLE IF NOT EXISTS inbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, event_json TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_inbox_due ON inbox(state, next_at);
        CREATE TABLE IF NOT EXISTS threads (
          target_key TEXT PRIMARY KEY, conversation TEXT NOT NULL, thread TEXT, meta_json TEXT NOT NULL DEFAULT '{}',
          agent_key TEXT, agent_id TEXT, updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_threads_agent ON threads(agent_id, updated_at);
        CREATE TABLE IF NOT EXISTS aliases (alias TEXT PRIMARY KEY, conversation TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS turns (
          run_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, target_key TEXT NOT NULL, asker TEXT NOT NULL,
          status TEXT NOT NULL, stream_mode TEXT, stream_ref TEXT, stream_len INTEGER NOT NULL DEFAULT 0,
          stream_text TEXT NOT NULL DEFAULT '', last_edit_at INTEGER NOT NULL DEFAULT 0, backoff_ms INTEGER NOT NULL DEFAULT 0,
          typing_at INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS run_events (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_inputs (
          input_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, target_key TEXT NOT NULL,
          asker TEXT NOT NULL, kind TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]', message_ref TEXT,
          state TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL, run_id TEXT, body_json TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
          ref TEXT, error TEXT, created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(state, next_at);
        CREATE TABLE IF NOT EXISTS buckets (key TEXT PRIMARY KEY, tokens REAL NOT NULL, updated_at INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL, notified INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, event_id TEXT,
          conversation TEXT, outcome TEXT NOT NULL, detail TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
        CREATE TABLE IF NOT EXISTS names (key TEXT PRIMARY KEY, name TEXT, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_names_at ON names(at);
      `));
      const eventColumns = runStorage(this.#db.queryDecoded(ColumnRow, "PRAGMA table_info(events)"));
      for (const column of ["sender_id", "sender_name", "place", "thread", "changes"]) {
        if (!eventColumns.some(({ name }) => name === column)) {
          runStorage(this.#db.exec(`ALTER TABLE events ADD COLUMN ${column} TEXT`));
        }
      }
      this.sqlReady = true;
    }
  }

  #exec(query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<Row> {
    this.#ensureStorage();
    return runStorage(this.#db.exec(query, ...bindings));
  }

  #query<A>(schema: Schema.ConstraintDecoder<A>, query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<A> {
    this.#ensureStorage();
    return runStorage(this.#db.queryDecoded(schema, query, ...bindings));
  }

  #transaction<A>(body: () => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    this.#ensureStorage();
    return runStorage(this.#db.transactionSync<A>(body));
  }

  private kvGet(key: string): string | null {
    return this.#query(KvRow, "SELECT v FROM kv WHERE k = ?1", key)[0]?.v ?? null;
  }

  private kvSet(key: string, value: string): void {
    this.#exec("INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, value);
  }

  private kvDelete(key: string): void {
    this.#exec("DELETE FROM kv WHERE k = ?1", key);
  }

  /** The event log: never bodies. `detail` is a short machine-readable reason. */
  private log(type: string, outcome: string, fields: { eventId?: string; conversation?: string; detail?: string; who?: Who; changes?: string[] } = {}): void {
    const { who, changes } = fields;
    this.#exec(
      `INSERT INTO events (at, type, event_id, conversation, outcome, detail, sender_id, sender_name, place, thread, changes)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      nowMillis(), type, fields.eventId ?? null, fields.conversation ?? null, outcome, fields.detail?.slice(0, 300) ?? null,
      who?.sender?.id.slice(0, 254) ?? null, who?.sender?.name?.slice(0, 200) ?? null,
      who?.place?.slice(0, 200) ?? null, who?.thread?.slice(0, 100) ?? null, changes ? JSON.stringify(changes) : null,
    );
    if (!this.retentionArmed) {
      this.retentionArmed = true;
      // ingest can log inside transactionSync. Prune after it commits.
      this.ctx.waitUntil(Promise.resolve().then(() => this.keepRetention()));
    }
  }

  // ---- Configuration ----

  /**
   * TenantDO pushes the channel's configuration after create and every update. `clearOwner` is an explicit unpair:
   * the paired owner is dropped. The reply names the owner now stored, so the caller can confirm it.
   */
  async configure(cfg: ChannelRuntimeConfig, options: { clearOwner?: boolean } = {}): Promise<{ ok: true; owner: string | null }> {
    // Header values in the agent config stay sealed in this object's storage (V2-L16); sealed ones are kept.
    cfg = { ...cfg, agentConfigJson: await sealConfigJson(this.env, cfg.tenantId, cfg.agentConfigJson) };
    const previous = this.cfg ?? this.readConfig();
    if (!options.clearOwner && previous && previous.access.owner && !cfg.access.owner) {
      // An update that does not name the owner keeps the paired one; an explicit unpair (clearOwner) does not.
      cfg = { ...cfg, access: { ...cfg.access, owner: previous.access.owner } };
    }
    this.kvSet("config", JSON.stringify(cfg));
    this.cfg = cfg;
    this.secretsCache = null;
    const changes = previous ? configChanges(previous, cfg) : undefined;
    if (previous && previous.access.owner !== cfg.access.owner) this.kvDelete("ownerName");
    this.log("config", "updated", { detail: `status=${cfg.status}`, changes });
    const outbox = this.nextOutboxAt(cfg);
    if (outbox !== null) {
      const alarm = await this.ctx.storage.getAlarm();
      const next = Math.max(nowMillis(), outbox);
      if (alarm === null || next < alarm) await this.ctx.storage.setAlarm(next);
    }
    return { ok: true, owner: cfg.access.owner ?? null };
  }

  private readConfig(raw = this.kvGet("config")): ChannelRuntimeConfig | null {
    return raw ? runStorage(decodeConfig(raw)) : null;
  }

  private async loadConfig(tenantId: string, channelId: string): Promise<ChannelRuntimeConfig> {
    if (this.cfg) return this.cfg;
    const raw = this.kvGet("config");
    const stored = this.readConfig(raw);
    if (stored) {
      if (configJsonNeedsSealing(this.env, stored.agentConfigJson)) {
        // A config stored before header sealing: sealed in place on its next use (lazy migration).
        const sealed = { ...stored, agentConfigJson: await sealConfigJson(this.env, stored.tenantId, stored.agentConfigJson) };
        if (this.cfg) return this.cfg;
        if (this.kvGet("config") === raw) this.kvSet("config", JSON.stringify(sealed));
        this.cfg = this.readConfig()!;
        return this.cfg;
      }
      this.cfg = stored;
      return stored;
    }
    // A channel created before ChannelDO existed (legacy http): pull its record once.
    const record = await getTenantStub(this.env, tenantId).getChannelRuntime(channelId);
    if (!record) throw toApiError(new NotFoundError({ code: "channel_not_found", message: `Channel '${channelId}' not found` }));
    this.kvSet("config", JSON.stringify(record));
    this.cfg = record;
    return record;
  }

  /** Delete: disconnect the platform, then drop every row. */
  async forget(): Promise<{ ok: true; disconnected: boolean; error?: string }> {
    const cfg = this.cfg ?? this.readConfig();
    let disconnected = false;
    let error: string | undefined;
    if (cfg?.adapter && cfg.adapter !== "http" && cfg.status !== "pending_credentials") {
      try {
        await getAdapter(cfg.adapter).disconnect(await this.ctxFor(cfg));
        disconnected = true;
      } catch (caught) {
        error = (caught as Error).message;
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.sqlReady = false;
    this.retentionArmed = false;
    this.cfg = null;
    this.secretsCache = null;
    return { ok: true, disconnected, ...(error ? { error } : {}) };
  }

  private async openSecrets(cfg: ChannelRuntimeConfig): Promise<{ credentials: Record<string, string>; webhookSecret: string }> {
    const key = `${cfg.sealedCredentials ?? ""}|${cfg.sealedWebhookSecret ?? ""}`;
    if (this.secretsCache?.key === key) return this.secretsCache;
    const credentials = cfg.sealedCredentials
      ? runStorage(decodeStringMap(await openSecret(cfg.sealedCredentials, vaultSecret(this.env))))
      : {};
    const webhookSecret = cfg.sealedWebhookSecret ? await openSecret(cfg.sealedWebhookSecret, vaultSecret(this.env)) : "";
    this.secretsCache = { key, credentials, webhookSecret };
    return this.secretsCache;
  }

  private async ctxFor(cfg: ChannelRuntimeConfig): Promise<Ctx> {
    const adapter = getAdapter(cfg.adapter ?? "http");
    const { credentials } = await this.openSecrets(cfg);
    return buildAdapterCtx(this.env, adapter, {
      channelId: cfg.id, credentials, settings: cfg.settings, account: cfg.account,
      log: (event, fields) => this.log("adapter", event, { detail: fields ? JSON.stringify(fields) : undefined }),
    });
  }

  // ---- Ingest: verify, record, acknowledge ----

  private assertNotDisabled(cfg: ChannelRuntimeConfig): void {
    if (cfg.status === "disabled") {
      this.log("inbound", "rejected", { detail: `disabled:${cfg.statusReason ?? ""}` });
      throw new ApiError(410, "channel_disabled", `This channel is disabled${cfg.statusReason ? `: ${cfg.statusReason}` : ""}`);
    }
  }

  private freshName(key: string): { name: string | null } | undefined {
    return this.#query(NameRow,
      "SELECT name FROM names WHERE key = ?1 AND at > ?2", key, nowMillis() - NAME_CACHE_MS,
    )[0];
  }

  private whoNow(cfg: ChannelRuntimeConfig, event: InboundEvent): Who {
    const who: Who = {};
    if (event.kind === "uninstall" || typeof event.sender?.id !== "string") return who;
    who.sender = { id: event.sender.id };
    if (typeof event.thread?.id === "string") who.thread = event.thread.id;
    if (cfg.adapter === "telegram") {
      who.sender.name = event.sender.handle ?? event.sender.name;
      if (event.conversation.type !== "dm") who.place = event.conversation.title;
    } else if (cfg.adapter === "email") {
      who.sender.name = event.sender.name;
    } else if (cfg.adapter === "slack") {
      try {
        who.sender.name = this.freshName(`u:${event.sender.id}`)?.name ?? undefined;
        if (event.conversation.type !== "dm") who.place = this.freshName(`c:${event.conversation.id}`)?.name ?? undefined;
      } catch { /* Cache reads are best effort. */ }
    }
    return who;
  }

  private async cachedName(ctx: Ctx, what: NameTarget): Promise<string | null> {
    const key = "user" in what ? `u:${what.user}` : `c:${what.conversation}`;
    const cached = this.freshName(key);
    if (cached) return cached.name;
    const answer = await Effect.runPromise(lookupSlackName(ctx, what));
    const name = answer?.trim().slice(0, 200) || null;
    // A failed lookup is cached for the same day as a name.
    this.#exec(
      "INSERT INTO names (key, name, at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET name = excluded.name, at = excluded.at",
      key, name, nowMillis(),
    );
    return name;
  }

  private async whoFor(cfg: ChannelRuntimeConfig, event: InboundEvent): Promise<Who> {
    let who: Who = {};
    try {
      who = this.whoNow(cfg, event);
      if (cfg.adapter !== "slack" || !who.sender || event.sender.isBot) return who;
      // Chatter in a thread the bot isn't in is dropped: no lookup, so no names of people who never wrote to it.
      if (event.kind === "message" && !event.mentionsBot && !this.readThread(this.targetKey(this.targetFor(event)))?.agent_id) return who;
      const ctx = await this.ctxFor(cfg);
      const group = event.conversation.type !== "dm";
      const [name, place] = await Promise.all([
        who.sender.name ?? this.cachedName(ctx, { user: event.sender.id }).catch(() => null),
        who.place ?? (group ? this.cachedName(ctx, { conversation: event.conversation.id }).catch(() => null) : null),
      ]);
      if (name) who.sender.name = name;
      if (place) who.place = place;
    } catch { /* Name lookup must never prevent a turn. */ }
    return who;
  }

  /**
   * One inbound request for an adapter channel. Verified before anything parses it, recorded durably, then
   * acknowledged; the turn runs after the acknowledgement, from the inbox.
   */
  async ingest(input: { tenantId: string; channelId: string; request: RawRequest }): Promise<RawResponse> {
    const cfg = await this.loadConfig(input.tenantId, input.channelId);
    if (!cfg.adapter || cfg.adapter === "http") throw toApiError(new BadRequestError({ code: "invalid_request", message: "This channel is not an adapter channel" }));
    const adapter = getAdapter(cfg.adapter);
    const ctx = await this.ctxFor(cfg);
    const { credentials, webhookSecret } = await this.openSecrets(cfg);
    const verifySecret = adapter.manifest.verifySecret ? credentials[adapter.manifest.verifySecret] ?? "" : webhookSecret;

    if (cfg.status === "pending_credentials") {
      // Slack checks the request URL when the app is created from the manifest, before we have its signing secret.
      // The challenge only echoes a value Slack chose; nothing else is accepted until the credentials are pasted.
      const parsed = await adapter.parse(ctx, input.request).catch(() => ({ events: [] as InboundEvent[] }));
      if ("respond" in parsed && parsed.respond && parsed.events.length === 0) {
        this.log("handshake", "answered", { detail: "pending_credentials" });
        return parsed.respond;
      }
      this.log("inbound", "rejected", { detail: "pending_credentials" });
      throw toApiError(new ConflictError({ code: "channel_pending_credentials", message: "This channel is waiting for its credentials" }));
    }
    this.assertNotDisabled(cfg);
    if (!(await adapter.verify(ctx, input.request, verifySecret))) {
      this.log("inbound", "rejected", { detail: "invalid_signature" });
      throw toApiError(new UnauthorizedError({ code: "invalid_signature", message: "Channel request signature is invalid" }));
    }
    const { events, respond } = await adapter.parse(ctx, input.request);
    const now = nowMillis();
    let recorded = 0;
    this.#transaction(() => {
      for (const event of events) {
        const who = this.whoNow(cfg, event);
        const fresh = this.#exec(
          "INSERT INTO dedupe (event_id, at) VALUES (?1, ?2) ON CONFLICT DO NOTHING RETURNING event_id", event.id, now,
        ).length > 0;
        if (!fresh) {
          this.log("inbound", "duplicate", { eventId: event.id, who });
          continue;
        }
        this.#exec(
          "INSERT INTO inbox (event_id, event_json, next_at, created_at) VALUES (?1, ?2, ?3, ?3)",
          event.id, JSON.stringify(event), now,
        );
        this.log("inbound", "received", { eventId: event.id, conversation: event.conversation.id, detail: event.kind, who });
        recorded++;
      }
    });
    if (recorded > 0) {
      await this.ctx.storage.setAlarm(now);
      // Start now; the alarm is the durable backstop if this isolate goes away.
      this.ctx.waitUntil(this.drain());
    }
    return respond ?? { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true }) };
  }

  // ---- The http kind: today's synchronous path, on the core ----

  /**
   * The `http` kind (and the legacy slack-webhook and email-webhook rows), with v2's existing semantics kept exactly:
   * verification by `webhookSettings`, the `ch_<channel>_<thread>` agent key, the delivery-key dedupe, the reply
   * through `outboundUrl`, and the response body. `wait: false` is the async ack-then-run path (the legacy
   * `/channels/webhook/:id` URL, slack-webhook rows, and streamed responses).
   */
  async ingestHttp(input: {
    tenantId: string;
    channelId: string;
    rawBody: string;
    headers: Record<string, string>;
    authenticatedTenantId?: string;
    wait: boolean;
  }): Promise<Record<string, unknown>> {
    const cfg = await this.loadConfig(input.tenantId, input.channelId);
    if (cfg.adapter && cfg.adapter !== "http") {
      throw toApiError(new BadRequestError({ code: "invalid_request", message: `This is a ${cfg.adapter} channel; its platform posts to it` }));
    }
    this.assertNotDisabled(cfg);
    return processHttpInbound(this.env, cfg, {
      rawBody: input.rawBody,
      headers: new Headers(input.headers),
      ...(input.authenticatedTenantId ? { authenticatedTenantId: input.authenticatedTenantId } : {}),
      wait: input.wait,
    }, {
      claim: async key => this.#exec(
        "INSERT INTO dedupe (event_id, at) VALUES (?1, ?2) ON CONFLICT DO NOTHING RETURNING event_id", `http:${key}`, nowMillis(),
      ).length > 0,
      release: async key => { this.#exec("DELETE FROM dedupe WHERE event_id = ?1", `http:${key}`); },
      log: (outcome, fields) => this.log("inbound", outcome, fields),
    });
  }

  /** The console's test panel ran a turn: its outcome goes in the event log too. */
  async recordTest(input: { runId: string; status: string; ms: number }): Promise<void> {
    this.log("test", input.status, { detail: `${input.runId}:${input.ms}ms` });
  }

  // ---- Drain: inbox, outbox, typing ----

  async alarm(): Promise<void> {
    await this.drain();
  }

  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    this.draining = (async () => {
      try {
        await this.drainInbox();
        await this.drainOutbox();
        await this.refreshTyping();
        this.cleanup();
      } catch (error) {
        console.error(JSON.stringify({ type: "channel_drain_failed", error: (error as Error)?.message }));
      } finally {
        this.draining = null;
        await this.scheduleAlarm();
      }
    })();
    return this.draining;
  }

  private nextOutboxAt(cfg: ChannelRuntimeConfig | null): number | null {
    // Disabled channels hold pending replies until configure re-arms delivery (V2-L21).
    if (cfg?.status === "disabled") return null;
    return this.#query(AlarmRow,
      `SELECT min(next_at) AS t FROM outbox WHERE id IN (
         SELECT min(id) FROM outbox WHERE state = 'pending' GROUP BY target_key
       )`,
    )[0]!.t;
  }

  private async scheduleAlarm(): Promise<void> {
    const now = nowMillis();
    const candidates: number[] = [];
    const inbox = this.#query(AlarmRow, "SELECT min(next_at) AS t FROM inbox WHERE state = 'pending'")[0]!.t;
    if (inbox !== null) candidates.push(inbox);
    const cfg = this.cfg ?? this.readConfig();
    const outbox = this.nextOutboxAt(cfg);
    if (outbox !== null) candidates.push(outbox);
    if (cfg?.adapter && cfg.adapter !== "http") {
      const interval = getAdapter(cfg.adapter).manifest.capabilities.typingIntervalMs;
      if (interval > 0) {
        // The same rows refreshTyping refreshes: running, not streaming (a stream shows progress itself), not stale.
        const typing = this.#query(AlarmRow,
          "SELECT min(typing_at) AS t FROM turns WHERE status = 'running' AND stream_ref IS NULL AND started_at > ?1", now - TURN_STALE_MS,
        )[0]!.t;
        if (typing !== null) candidates.push(typing + interval);
      }
    }
    if (candidates.length === 0) {
      const any = RETENTION.some(([table, condition]) =>
        this.#exec(`SELECT 1 FROM ${table}${condition ? ` WHERE ${condition}` : ""} LIMIT 1`).length > 0);
      if (any) candidates.push(now + 86_400_000);
    }
    if (candidates.length === 0) {
      this.retentionArmed = false;
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(now, Math.min(...candidates)));
    this.retentionArmed = true;
  }

  /** A write that logs without draining: drop what has expired, and arm the cleanup unless an earlier alarm is set. */
  private async keepRetention(): Promise<void> {
    try {
      this.cleanup();
      if (await this.ctx.storage.getAlarm() === null) await this.scheduleAlarm();
    } catch (error) {
      this.retentionArmed = false;
      console.error(JSON.stringify({ type: "channel_retention_failed", error: (error as Error)?.message }));
    }
  }

  private cleanup(): void {
    const now = nowMillis();
    for (const [table, condition, timestamp, window] of RETENTION) {
      this.#exec(`DELETE FROM ${table} WHERE ${condition ? `${condition} AND ` : ""}${timestamp} < ?1`, now - window);
    }
  }

  private async drainInbox(): Promise<void> {
    for (let round = 0; round < 50; round++) {
      const row = this.#query(InboxRow,
        "SELECT id, event_json, attempts, event_id FROM inbox WHERE state = 'pending' AND next_at <= ?1 ORDER BY id LIMIT 1", nowMillis(),
      )[0];
      if (!row) return;
      const cfg = this.cfg ?? this.readConfig();
      if (!cfg) return;
      const event = JSON.parse(row.event_json) as InboundEvent;
      const who = await this.whoFor(cfg, event);
      try {
        await this.processInbound(cfg, event, who);
        this.#exec("UPDATE inbox SET state = 'done' WHERE id = ?1", row.id);
      } catch (error) {
        const attempts = row.attempts + 1;
        const code = extractApiError(error)?.code ?? (error as Error)?.name ?? "error";
        const permanent = (extractApiError(error)?.status ?? 500) < 500 && code !== "rate_limited";
        if (permanent || attempts >= INBOX_MAX_ATTEMPTS) {
          this.#exec("UPDATE inbox SET state = 'failed', attempts = ?2 WHERE id = ?1", row.id, attempts);
          this.log("turn", "failed", { eventId: row.event_id, conversation: event.conversation.id, detail: `${code}: ${(error as Error)?.message ?? ""}`, who });
          await this.notifyFailure(cfg, event, code).catch(() => {});
        } else {
          this.#exec("UPDATE inbox SET attempts = ?2, next_at = ?3 WHERE id = ?1", row.id, attempts, nowMillis() + 2_000 * 2 ** attempts);
          this.log("turn", "retry", { eventId: row.event_id, detail: code, who });
          return;
        }
      }
    }
  }

  /** A turn that could not start tells the sender so, once: never a silent drop. */
  private async notifyFailure(cfg: ChannelRuntimeConfig, event: InboundEvent, code: string): Promise<void> {
    if (event.kind !== "message" && event.kind !== "command") return;
    const target = this.targetFor(event);
    const key = this.targetKey(target);
    this.upsertThread(key, target, event.meta);
    this.enqueue(key, null, { op: "send", part: { type: "text", markdown: `Sorry, this message could not be handled (${code}).` } });
  }

  // ---- Inbound processing ----

  private targetFor(event: InboundEvent): Target {
    const meta: Record<string, string> = {
      chatType: event.conversation.type,
      senderId: event.sender.id,
      ...(event.sender.workspace ? { workspace: event.sender.workspace } : {}),
    };
    return {
      conversation: this.canonicalConversation(event),
      ...(event.thread ? { thread: event.thread.id } : {}),
      meta: { ...meta, ...(event.meta ?? {}) },
    };
  }

  /** Email threads by Message-ID: a reply to any message we know (sent or received) joins that conversation. */
  private canonicalConversation(event: InboundEvent): string {
    const aliases = (event.meta?.aliases ?? "").split(/\s+/).filter(Boolean);
    if (aliases.length === 0) return event.conversation.id;
    for (const alias of aliases) {
      const found = this.#query(AliasRow, "SELECT conversation FROM aliases WHERE alias = ?1", alias)[0];
      if (found) return found.conversation;
    }
    return event.conversation.id;
  }

  private targetKey(target: Target): string {
    return `${target.conversation}|${target.thread && target.thread !== "new" ? target.thread : ""}`;
  }

  private readThread(key: string): ThreadRow | null {
    return this.#query(ThreadRow, "SELECT * FROM threads WHERE target_key = ?1", key)[0] ?? null;
  }

  private upsertThread(key: string, target: Target, meta?: Record<string, string>, agent?: { key: string; id: string }): void {
    const existing = this.readThread(key);
    const merged = { ...(existing ? runStorage(decodeStringMap(existing.meta_json)) : {}), ...(target.meta ?? {}), ...(meta ?? {}) };
    delete merged.aliases;
    this.#exec(
      `INSERT INTO threads (target_key, conversation, thread, meta_json, agent_key, agent_id, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(target_key) DO UPDATE SET meta_json = excluded.meta_json, updated_at = excluded.updated_at,
         agent_key = coalesce(excluded.agent_key, threads.agent_key), agent_id = coalesce(excluded.agent_id, threads.agent_id)`,
      key, target.conversation, target.thread && target.thread !== "new" ? target.thread : null, JSON.stringify(merged),
      agent?.key ?? null, agent?.id ?? null, nowMillis(),
    );
    for (const alias of (meta?.aliases ?? target.meta?.aliases ?? "").split(/\s+/).filter(Boolean)) {
      this.#exec("INSERT INTO aliases (alias, conversation, at) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING", alias, target.conversation, nowMillis());
    }
  }

  private conversationKey(cfg: ChannelRuntimeConfig, event: InboundEvent, target: Target): string {
    const conversation = target.conversation;
    const thread = typeof target.thread === "string" ? target.thread : "-";
    switch (cfg.scope) {
      case "user": return `u:${event.sender.id}`;
      case "chat": return `c:${conversation}`;
      case "shared": return "s";
      case "key": return (cfg.keyTemplate ?? "{conversation}")
        .replaceAll("{conversation}", conversation).replaceAll("{thread}", thread)
        .replaceAll("{sender}", event.sender.id).replaceAll("{channel}", cfg.id);
      default: return `t:${conversation}:${thread}`;
    }
  }

  /** Access: who may talk to the agent. `owner` is "only me", set by pairing. */
  private accessFor(cfg: ChannelRuntimeConfig, sender: InboundEvent["sender"]): { ok: boolean; reason?: string } {
    const access = cfg.access;
    // Email: nothing proves an unverified From, so it can only ever reach an "anyone" channel.
    if (cfg.adapter === "email" && !sender.verified && access.mode !== "anyone") return { ok: false, reason: "unverified_sender" };
    const ids = [sender.id.toLowerCase(), ...(sender.handle ? [sender.handle.toLowerCase()] : [])];
    const listed = (list: string[]) => list.some(entry => {
      const value = entry.trim().toLowerCase();
      if (ids.includes(value)) return true;
      // `@domain` names everyone at a domain (email).
      return cfg.adapter === "email" && value.startsWith("@") && sender.id.toLowerCase().endsWith(value);
    });
    if (access.owner && ids.includes(access.owner.toLowerCase())) return { ok: true };
    switch (access.mode) {
      case "anyone": return { ok: true };
      case "allowlist": return listed(access.allow) ? { ok: true } : { ok: false, reason: "not_on_allowlist" };
      case "workspace": {
        const workspace = cfg.account.workspace;
        if (cfg.adapter === "email") {
          const ownerDomain = access.owner?.includes("@") ? access.owner.slice(access.owner.lastIndexOf("@") + 1) : undefined;
          return ownerDomain && sender.workspace === ownerDomain ? { ok: true } : { ok: false, reason: "outside_workspace" };
        }
        return workspace && sender.workspace === workspace ? { ok: true } : { ok: false, reason: "outside_workspace" };
      }
      default:
        return listed(access.allow) ? { ok: true } : { ok: false, reason: access.owner ? "not_owner" : "not_paired" };
    }
  }

  private canAnswer(cfg: ChannelRuntimeConfig, asker: string, sender: InboundEvent["sender"]): boolean {
    if (sender.id === asker) return true;
    if (cfg.access.owner && cfg.access.owner === sender.id) return true;
    const ids = [sender.id.toLowerCase(), ...(sender.handle ? [sender.handle.toLowerCase()] : [])];
    return cfg.access.approvers.some(entry => ids.includes(entry.trim().toLowerCase()));
  }

  /** Inbound limits: per sender a minute and a day, per channel a day. One notice per window, then quiet. */
  private overLimit(cfg: ChannelRuntimeConfig, senderId: string): { over: boolean; notify: boolean; which?: string } {
    const now = nowMillis();
    const checks: [string, number, number][] = [
      [`s1m:${senderId}`, 60_000, cfg.limits.perSenderPerMinute],
      [`s1d:${senderId}`, 86_400_000, cfg.limits.perSenderPerDay],
      ["c1d", 86_400_000, cfg.limits.perChannelPerDay],
    ];
    for (const [key, windowMs, max] of checks) {
      const row = this.#query(CounterRow,
        "SELECT count, window_start, notified FROM counters WHERE key = ?1", key,
      )[0];
      if (row && now - row.window_start < windowMs && row.count >= max) {
        this.#exec("UPDATE counters SET notified = 1 WHERE key = ?1", key);
        return { over: true, notify: row.notified === 0, which: key.split(":")[0] };
      }
    }
    for (const [key, windowMs] of checks) {
      this.#exec(
        `INSERT INTO counters (key, count, window_start, notified) VALUES (?1, 1, ?2, 0)
         ON CONFLICT(key) DO UPDATE SET
           count = CASE WHEN ?2 - counters.window_start >= ?3 THEN 1 ELSE counters.count + 1 END,
           notified = CASE WHEN ?2 - counters.window_start >= ?3 THEN 0 ELSE counters.notified END,
           window_start = CASE WHEN ?2 - counters.window_start >= ?3 THEN ?2 ELSE counters.window_start END`,
        key, now, windowMs,
      );
    }
    return { over: false, notify: false };
  }

  private async processInbound(cfg: ChannelRuntimeConfig, event: InboundEvent, who: Who): Promise<void> {
    const adapter = getAdapter(cfg.adapter!);
    if (event.kind === "uninstall") {
      await this.disable(cfg, "app_uninstalled");
      return;
    }
    if (event.sender.isBot) {
      this.log("inbound", "dropped", { eventId: event.id, detail: "bot_sender", who });
      return;
    }
    const code = pairingCodeIn(event);
    if (code && event.kind !== "action" && await this.tryPair(cfg, adapter, event, code, who)) return;
    // In a group or channel, only an addressed message starts a turn. In a thread the bot is in, the rest (from
    // anyone in it) is context for that thread's agent: it never runs a turn, so access does not apply.
    if (event.kind === "message" && !event.mentionsBot) {
      const target = this.targetFor(event);
      const thread = this.readThread(this.targetKey(target));
      if (thread?.agent_id) {
        const senderLabel = event.sender.name ?? event.sender.handle ?? event.sender.id;
        await getAgentStub(this.env, thread.agent_id).appendPassiveNote(
          `[Channel message from ${senderLabel} (id ${event.sender.id}) in this thread, not addressed to you]\n${event.text}`,
          { channel: cfg.id, eventId: event.id },
        );
        this.log("inbound", "context_note", { eventId: event.id, conversation: target.conversation, who });
      } else {
        this.log("inbound", "dropped", { eventId: event.id, detail: "not_addressed", who });
      }
      return;
    }
    const access = this.accessFor(cfg, event.sender);
    if (!access.ok) {
      this.log("inbound", "access_denied", { eventId: event.id, conversation: event.conversation.id, detail: access.reason, who });
      if (event.kind === "action" && adapter.ackAction) {
        await adapter.ackAction(await this.ctxFor(cfg), event, "You can't answer this.").catch(() => {});
      }
      return;
    }
    if (event.kind === "action") {
      await this.handleAction(cfg, adapter, event, who);
      return;
    }
    const target = this.targetFor(event);
    const tkey = this.targetKey(target);

    // A text reply answers an open question or approval in this thread (the fallback for buttons).
    const pending = this.#query(InputRow,
      "SELECT input_id, asker, kind, agent_id, options_json FROM pending_inputs WHERE target_key = ?1 AND state = 'pending' ORDER BY created_at DESC LIMIT 1", tkey,
    )[0];
    if (pending && event.text.trim() && this.canAnswer(cfg, pending.asker, event.sender)) {
      const reply = event.text.trim();
      if (pending.kind === "approval") {
        const yes = /^(y|yes|approve|approved|ok|okay|allow|go|👍)\b/i.test(reply);
        const no = /^(n|no|deny|denied|reject|stop|cancel|👎)\b/i.test(reply);
        if (yes || no) {
          await this.answerInput(cfg, pending.input_id, { approved: yes }, event, tkey, who);
          return;
        }
      } else {
        await this.answerInput(cfg, pending.input_id, { answer: reply }, event, tkey, who);
        return;
      }
    }

    const limit = this.overLimit(cfg, event.sender.id);
    if (limit.over) {
      this.log("inbound", "rate_limited", { eventId: event.id, conversation: target.conversation, detail: limit.which, who });
      if (limit.notify) {
        this.upsertThread(tkey, target, event.meta);
        this.enqueue(tkey, null, { op: "send", part: { type: "text", markdown: limit.which === "c1d"
          ? "This channel has reached its daily message limit. Try again tomorrow."
          : "You're sending messages faster than this agent accepts. Please wait a moment." } });
      }
      return;
    }

    const answering = cfg.agent ? await this.boundAgent(cfg, event, target) : await this.conversationAgent(cfg, event, target);
    if (!answering) return;
    const { key: agentKey, id: agentId } = answering;
    this.upsertThread(tkey, target, event.meta, { key: agentKey, id: agentId });
    const agentStub = getAgentStub(this.env, agentId);

    const { files, notes } = await this.storeInboundFiles(cfg, adapter, event, agentId, who);
    const origin: ChannelOrigin = {
      channel: { id: cfg.id, kind: cfg.adapter! },
      conversation: { id: target.conversation, type: event.conversation.type, ...(typeof target.thread === "string" ? { thread: target.thread } : {}) },
      from: {
        id: event.sender.id, ...(event.sender.handle ? { handle: event.sender.handle } : {}),
        ...(event.sender.name ? { name: event.sender.name } : {}), verified: event.sender.verified,
      },
      public: cfg.adapter === "email",
    };
    const run: RunRecord = await agentStub.startRun({
      prompt: framePrompt(event, origin, notes),
      actor: `channel:${cfg.adapter}:${event.sender.id}`,
      idempotencyKey: `channel:${cfg.id}:${event.id}`,
      wait: false,
      origin,
      channelWatch: { channelId: cfg.id, tenantId: cfg.tenantId, stream: adapter.manifest.capabilities.streaming !== "none" },
      ...(files.length ? { files } : {}),
    });
    const now = nowMillis();
    this.#exec(
      `INSERT INTO turns (run_id, agent_id, target_key, asker, status, started_at, typing_at) VALUES (?1, ?2, ?3, ?4, 'running', ?5, 0)
       ON CONFLICT(run_id) DO NOTHING`,
      run.id, agentId, tkey, event.sender.id, now,
    );
    this.log("turn", "run_started", { eventId: event.id, conversation: target.conversation, detail: `${run.id}:${run.status}`, who });
    // Registered after the turn row, so whichever event arrives first finds it; a run already settled is delivered now.
    await agentStub.watchRunForChannel(run.id, { channelId: cfg.id, tenantId: cfg.tenantId });
    await this.typingNow(cfg, run.id);
  }

  /** Inbound files: downloaded only from the platform's host, within limits, and written to the agent's workspace. */
  private async storeInboundFiles(
    cfg: ChannelRuntimeConfig,
    adapter: ChannelAdapter,
    event: InboundEvent,
    agentId: string,
    who: Who,
  ): Promise<{ files: RunFile[]; notes: string[] }> {
    const files: RunFile[] = [];
    const notes: string[] = [];
    if (!event.files.length) return { files, notes };
    const max = adapter.manifest.capabilities.files.maxInBytes;
    let repo: { repoId: string; lineage: string; branch: string } | null = null;
    const ctx = await this.ctxFor(cfg);
    for (const [index, file] of event.files.slice(0, MAX_FILES_PER_MESSAGE).entries()) {
      try {
        if (file.size !== undefined && file.size > max) throw new Error(`over the ${Math.round(max / 1e6)} MB limit`);
        const response = await adapter.fetchFile(ctx, file.ref);
        if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > max) throw new Error(`over the ${Math.round(max / 1e6)} MB limit`);
        repo ??= await getAgentStub(this.env, agentId).ensureAgentRepository();
        const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || `file-${index + 1}`;
        const path = `channel-files/${event.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60)}/${safeName}`;
        const out = await new CamelFsClient(this.env, cfg.tenantId).write(repo.lineage, {
          ref: repo.branch, author: `channel:${cfg.id}`, message: `channel file ${safeName}`,
          puts: [{ path, base64: bytesToBase64(bytes) }],
        });
        await getTenantStub(this.env, cfg.tenantId).updateRepoCommit(repo.repoId, out.commit);
        files.push({ path, commit: out.commit, contentType: (file.contentType ?? response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase() });
        notes.push(`Attached file saved to the workspace: ${path}`);
      } catch (error) {
        // Never silent: the agent and the event log both learn the file did not arrive.
        notes.push(`An attached file (${file.name}) could not be received: ${(error as Error).message}`);
        this.log("file_in", "failed", { eventId: event.id, detail: (error as Error).message, who });
      }
    }
    if (event.files.length > MAX_FILES_PER_MESSAGE) notes.push(`Only the first ${MAX_FILES_PER_MESSAGE} attachments were received.`);
    return { files, notes };
  }

  // ---- Pairing ----

  /** A fresh single-use pairing code (24 hours). The first sender who presents it becomes the owner. */
  async newPairingCode(): Promise<{ code: string; expiresAt: number; pairUrl: string | null }> {
    const cfg = this.cfg ?? this.readConfig();
    if (!cfg) throw toApiError(new NotFoundError({ code: "channel_not_found", message: "Channel is not configured" }));
    const code = randomId("pair", 9).replace(/^pair_/, "");
    const expiresAt = nowMillis() + PAIRING_TTL_MS;
    this.kvSet("pairing", JSON.stringify({ code, expiresAt }));
    const adapter = cfg.adapter ? getAdapter(cfg.adapter) : null;
    this.log("pairing", "code_issued");
    return { code, expiresAt, pairUrl: adapter?.pairLink?.(cfg.account, code) ?? null };
  }

  /** True when the message was a pairing (done, or refused); false lets it through as an ordinary message. */
  private async tryPair(cfg: ChannelRuntimeConfig, adapter: ChannelAdapter, event: InboundEvent, code: string, who: Who): Promise<boolean> {
    const stored = this.kvGet("pairing");
    const pairing = stored ? runStorage(decodePairing(stored)) : null;
    if (!pairing || pairing.code !== code || pairing.expiresAt < nowMillis()) {
      this.log("pairing", "no_match", { eventId: event.id, who });
      return false;
    }
    if (!event.sender.verified) {
      this.log("pairing", "rejected", { eventId: event.id, detail: "unverified_sender", who });
      return true;
    }
    const target = this.targetFor(event);
    const tkey = this.targetKey(target);
    const owner = cfg.adapter === "email" ? event.sender.id.toLowerCase() : event.sender.id;
    this.kvSet("pairing", "null");
    const updated: ChannelRuntimeConfig = { ...cfg, access: { ...cfg.access, owner } };
    this.cfg = updated;
    this.kvSet("config", JSON.stringify(updated));
    if (who.sender?.name) this.kvSet("ownerName", who.sender.name);
    else this.kvDelete("ownerName");
    // TenantDO keeps the owner so later updates (and a fresh ChannelDO) know it.
    await getTenantStub(this.env, cfg.tenantId).setChannelOwner(cfg.id, owner);
    this.log("pairing", "paired", { eventId: event.id, conversation: target.conversation, who });
    this.upsertThread(tkey, target, event.meta);
    this.enqueue(tkey, null, { op: "send", part: { type: "text", markdown: `Paired. You're the owner of ${adapter.manifest.id === "email" ? "this address" : "this bot"}; your messages now reach the agent.` } });
    await this.drainOutbox();
    return true;
  }

  // ---- Human input: buttons and text answers ----

  private async handleAction(cfg: ChannelRuntimeConfig, adapter: ChannelAdapter, event: InboundEvent, who: Who): Promise<void> {
    const ctx = await this.ctxFor(cfg);
    const match = /^inp:([A-Za-z0-9_]+):(y|n|o\d{1,2})$/.exec(event.action?.value ?? "");
    if (!match) {
      this.log("action", "ignored", { eventId: event.id, detail: "unknown_action", who });
      await adapter.ackAction?.(ctx, event).catch(() => {});
      return;
    }
    const [, inputId, choice] = match;
    const row = this.#query(ActionRow,
      "SELECT asker, kind, options_json, state, target_key FROM pending_inputs WHERE input_id = ?1", inputId!,
    )[0];
    if (!row || row.state !== "pending") {
      this.log("action", "ignored", { eventId: event.id, detail: "input_not_pending", who });
      await adapter.ackAction?.(ctx, event, "This request is no longer open.").catch(() => {});
      return;
    }
    if (!this.canAnswer(cfg, row.asker, event.sender)) {
      this.log("action", "denied", { eventId: event.id, detail: "not_asker_or_approver", who });
      await adapter.ackAction?.(ctx, event, "Only the person who asked, or an approver, can answer this.").catch(() => {});
      return;
    }
    const options = runStorage(decodeStrings(row.options_json));
    const body = choice === "y" ? { approved: true } : choice === "n" ? { approved: false } : { answer: options[Number(choice!.slice(1))] ?? "" };
    await adapter.ackAction?.(ctx, event, "Got it.").catch(() => {});
    await this.answerInput(cfg, inputId!, body, event, row.target_key, who);
  }

  /** Resolve the agent's pending input (the same path as POST /v2/agents/:id/inputs/:inputId). */
  private async answerInput(
    cfg: ChannelRuntimeConfig,
    inputId: string,
    body: { approved?: boolean; answer?: string },
    event: InboundEvent,
    tkey: string,
    who: Who,
  ): Promise<void> {
    const row = this.#query(AnswerRow,
      "SELECT agent_id, run_id, message_ref FROM pending_inputs WHERE input_id = ?1", inputId,
    )[0];
    if (!row) return;
    try {
      await getAgentStub(this.env, row.agent_id).respondToInput(inputId, {
        ...body, wait: false, actor: `channel:${cfg.adapter}:${event.sender.id}`,
      }, true);
    } catch (error) {
      const code = extractApiError(error)?.code ?? "error";
      this.#exec("UPDATE pending_inputs SET state = 'closed' WHERE input_id = ?1", inputId);
      this.log("input", "failed", { eventId: event.id, detail: code, who });
      this.enqueue(tkey, null, { op: "send", part: { type: "text", markdown: `That request could not be answered (${code}).` } });
      return;
    }
    this.#exec("UPDATE pending_inputs SET state = 'answered' WHERE input_id = ?1", inputId);
    this.#exec("UPDATE turns SET status = 'running', typing_at = 0 WHERE run_id = ?1", row.run_id);
    this.log("input", "answered", { eventId: event.id, detail: body.approved === undefined ? "answer" : body.approved ? "approved" : "denied", who });
    const senderLabel = event.sender.name ?? event.sender.handle ?? event.sender.id;
    const verdict = body.approved === true ? "Approved" : body.approved === false ? "Denied" : `Answered: ${body.answer}`;
    if (row.message_ref) {
      this.enqueue(tkey, row.run_id, { op: "edit", ref: row.message_ref, part: { type: "text", markdown: `${verdict} by ${senderLabel}.` } });
    }
    await this.drainOutbox();
  }

  // ---- Run events from AgentDO ----

  /** Durable run events (completed, failed, cancelled, input_required), delivered at least once by AgentDO. */
  async onRunEvent(message: ChannelRunEvent): Promise<{ ok: true }> {
    const cfg = this.cfg ?? this.readConfig();
    if (!cfg?.adapter || cfg.adapter === "http") return { ok: true };
    const key = `${message.runId}:${message.type}:${message.input?.id ?? ""}`;
    const fresh = this.#exec(
      "INSERT INTO run_events (key, at) VALUES (?1, ?2) ON CONFLICT DO NOTHING RETURNING key", key, nowMillis(),
    ).length > 0;
    if (!fresh) return { ok: true };
    await this.serializeTurn(message.runId, () => this.applyRunEvent(cfg, message));
    await this.drainOutbox();
    await this.scheduleAlarm();
    return { ok: true };
  }

  private async applyRunEvent(cfg: ChannelRuntimeConfig, message: ChannelRunEvent): Promise<void> {
    const turn = this.readTurn(message.runId);
    if (!turn) {
      this.log("turn", "unknown_run", { detail: message.runId });
      return;
    }
    const adapter = getAdapter(cfg.adapter!);
    if (message.type === "input_required" && message.input) {
      const input = message.input;
      const prompt = input.prompt ?? {};
      const question = typeof prompt.question === "string" ? prompt.question
        : typeof prompt.tool === "string" ? `Approve the call to ${prompt.tool}?`
        : input.kind === "approval" ? "The agent asks for approval." : "The agent has a question.";
      const options = Array.isArray(prompt.options) ? (prompt.options as unknown[]).map(String).slice(0, 10) : [];
      this.#exec(
        `INSERT INTO pending_inputs (input_id, run_id, agent_id, target_key, asker, kind, options_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT DO NOTHING`,
        input.id, message.runId, message.agentId, turn.target_key, turn.asker, input.kind, JSON.stringify(options), nowMillis(),
      );
      this.#exec("UPDATE turns SET status = 'input' WHERE run_id = ?1", message.runId);
      const actions = input.kind === "approval"
        ? [{ id: "approve", label: "Approve", value: `inp:${input.id}:y`, style: "primary" as const }, { id: "deny", label: "Deny", value: `inp:${input.id}:n`, style: "danger" as const }]
        : options.map((option, index) => ({ id: `o${index}`, label: option, value: `inp:${input.id}:o${index}` }));
      const fallback = input.kind === "approval" ? "Reply yes or no." : options.length ? "Tap an option or reply with your answer." : "Reply in this thread to answer.";
      const card = { title: input.kind === "approval" ? "Approval needed" : "Question", text: `${question}\n\n${fallback}`, actions };
      const part: OutboundPart = adapter.manifest.capabilities.buttons && actions.length
        ? { type: "card", card }
        : { type: "text", markdown: cardToMarkdown(card) };
      this.enqueue(turn.target_key, message.runId, { op: "send", part, recordFor: { inputId: input.id } });
      this.log("turn", "input_required", { detail: `${message.runId}:${input.kind}` });
      return;
    }
    if (message.type === "completed") {
      await this.finishTurn(cfg, adapter, turn, message.text ?? "");
      this.log("turn", "completed", { detail: message.runId });
      return;
    }
    this.#exec("UPDATE turns SET status = 'done' WHERE run_id = ?1", message.runId);
    if (message.type === "failed") {
      const code = message.error?.code ?? "run_failed";
      this.enqueue(turn.target_key, message.runId, { op: "send", part: { type: "text", markdown: `Sorry, the agent couldn't finish this (${code}).` } });
      this.log("turn", "failed", { detail: `${message.runId}:${code}` });
    } else {
      this.log("turn", "cancelled", { detail: message.runId });
    }
  }

  /** The final reply: finish the stream, then the rest as ordered outbox parts. */
  private async finishTurn(cfg: ChannelRuntimeConfig, adapter: ChannelAdapter, turn: TurnRow, text: string): Promise<void> {
    this.#exec("UPDATE turns SET status = 'done' WHERE run_id = ?1", turn.run_id);
    const max = adapter.manifest.capabilities.maxTextLength;
    if (!text.trim()) {
      if (turn.stream_ref && turn.stream_mode === "native") {
        this.enqueue(turn.target_key, turn.run_id, { op: "stream_end", ref: turn.stream_ref, text: "", streamLen: turn.stream_len });
      }
      this.log("turn", "empty_reply", { detail: turn.run_id });
      return;
    }
    if (turn.stream_ref && turn.stream_mode === "native") {
      this.enqueue(turn.target_key, turn.run_id, { op: "stream_end", ref: turn.stream_ref, text, streamLen: turn.stream_len });
      return;
    }
    const chunks = splitMarkdown(text, max);
    if (turn.stream_ref && turn.stream_mode === "edit") {
      this.enqueue(turn.target_key, turn.run_id, { op: "edit", ref: turn.stream_ref, part: { type: "text", markdown: chunks[0]! } });
      for (const chunk of chunks.slice(1)) this.enqueue(turn.target_key, turn.run_id, { op: "send", part: { type: "text", markdown: chunk } });
      return;
    }
    for (const chunk of chunks) this.enqueue(turn.target_key, turn.run_id, { op: "send", part: { type: "text", markdown: chunk } });
  }

  private readTurn(runId: string): TurnRow | null {
    return this.#query(TurnRow, "SELECT * FROM turns WHERE run_id = ?1", runId)[0] ?? null;
  }

  private serializeTurn<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.turnChains.get(runId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    this.turnChains.set(runId, settled);
    void settled.then(() => { if (this.turnChains.get(runId) === settled) this.turnChains.delete(runId); });
    return next;
  }

  /**
   * Best-effort progress while a turn runs (AgentDO pushes it at most about once a second): the text so far, and what
   * the agent is doing. Streams natively where the adapter can, else posts once and edits, with backoff on errors.
   */
  async onRunProgress(message: { runId: string; text: string; status?: string }): Promise<{ ok: true }> {
    const cfg = this.cfg ?? this.readConfig();
    if (!cfg?.adapter || cfg.adapter === "http") return { ok: true };
    await this.serializeTurn(message.runId, () => this.applyProgress(cfg, message)).catch(error => {
      this.log("stream", "error", { detail: (error as Error).message });
    });
    return { ok: true };
  }

  private async applyProgress(cfg: ChannelRuntimeConfig, message: { runId: string; text: string; status?: string }): Promise<void> {
    const turn = this.readTurn(message.runId);
    if (!turn || turn.status !== "running") return;
    const adapter = getAdapter(cfg.adapter!);
    const now = nowMillis();
    if (now - turn.last_edit_at < Math.max(STREAM_MIN_INTERVAL_MS, turn.backoff_ms)) return;
    const thread = this.readThread(turn.target_key);
    if (!thread) return;
    const target = this.threadTarget(thread);
    const ctx = await this.ctxFor(cfg);
    if (message.status && adapter.typing && !message.text) {
      await adapter.typing(ctx, target, message.status).catch(() => {});
      this.#exec("UPDATE turns SET last_edit_at = ?2 WHERE run_id = ?1", turn.run_id, now);
      return;
    }
    const text = message.text;
    if (!text.trim() || text.length <= turn.stream_len) return;
    const max = adapter.manifest.capabilities.maxTextLength;
    const mode = turn.stream_mode ?? (adapter.stream ? "native" : adapter.manifest.capabilities.edit ? "edit" : "none");
    if (mode === "none") return;
    if (!this.takeTokens(adapter, target, now)) return;
    try {
      if (mode === "native" && adapter.stream) {
        if (!turn.stream_ref) {
          const started = await adapter.stream.start(ctx, target, text);
          if (!started) {
            // This target can't stream natively (a group, a thread-less DM): post-and-edit instead.
            this.#exec("UPDATE turns SET stream_mode = ?2 WHERE run_id = ?1", turn.run_id, adapter.manifest.capabilities.edit ? "edit" : "none");
            return;
          }
          this.#exec("UPDATE turns SET stream_mode = 'native', stream_ref = ?2, stream_len = ?3, last_edit_at = ?4, backoff_ms = 0 WHERE run_id = ?1", turn.run_id, started.ref, text.length, now);
          this.log("stream", "started", { detail: "native" });
        } else {
          await adapter.stream.append(ctx, target, turn.stream_ref, { delta: text.slice(turn.stream_len), full: text });
          this.#exec("UPDATE turns SET stream_len = ?2, last_edit_at = ?3, backoff_ms = 0 WHERE run_id = ?1", turn.run_id, text.length, now);
        }
        return;
      }
      if (mode === "edit" && adapter.edit) {
        // Past the platform's limit the message stops changing; the final reply splits the rest.
        if (text.length > max) return;
        if (!turn.stream_ref) {
          const sent = await adapter.send(ctx, target, { type: "text", markdown: text });
          this.#exec("UPDATE turns SET stream_mode = 'edit', stream_ref = ?2, stream_len = ?3, last_edit_at = ?4, backoff_ms = 0 WHERE run_id = ?1", turn.run_id, sent.ref, text.length, now);
          this.log("stream", "started", { detail: "edit" });
        } else {
          await adapter.edit(ctx, target, turn.stream_ref, { type: "text", markdown: text });
          this.#exec("UPDATE turns SET stream_len = ?2, last_edit_at = ?3, backoff_ms = 0 WHERE run_id = ?1", turn.run_id, text.length, now);
        }
      }
    } catch (error) {
      const retryAfter = isSendError(error) ? error.retryAfterMs : undefined;
      if (retryAfter) this.blockBuckets(adapter, target, now + retryAfter);
      const backoff = retryAfter ?? Math.min(STREAM_MAX_BACKOFF_MS, Math.max(STREAM_MIN_INTERVAL_MS, turn.backoff_ms * 2 || 2_000));
      this.#exec("UPDATE turns SET backoff_ms = ?2, last_edit_at = ?3 WHERE run_id = ?1", turn.run_id, backoff, now);
      this.log("stream", "backoff", { detail: `${backoff}ms: ${(error as Error).message}` });
    }
  }

  private threadTarget(thread: ThreadRow): Target {
    return { conversation: thread.conversation, ...(thread.thread ? { thread: thread.thread } : {}), meta: runStorage(decodeStringMap(thread.meta_json)) };
  }

  // ---- Typing ----

  private async typingNow(cfg: ChannelRuntimeConfig, runId: string): Promise<void> {
    const adapter = getAdapter(cfg.adapter!);
    if (!adapter.typing || !adapter.manifest.capabilities.typing) return;
    const turn = this.readTurn(runId);
    const thread = turn ? this.readThread(turn.target_key) : null;
    if (!turn || !thread) return;
    try {
      await adapter.typing(await this.ctxFor(cfg), this.threadTarget(thread));
    } catch (error) {
      this.log("typing", "failed", { detail: (error as Error).message });
    }
    this.#exec("UPDATE turns SET typing_at = ?2 WHERE run_id = ?1", runId, nowMillis());
  }

  private async refreshTyping(): Promise<void> {
    const cfg = this.cfg ?? this.readConfig();
    if (!cfg?.adapter || cfg.adapter === "http") return;
    const interval = getAdapter(cfg.adapter).manifest.capabilities.typingIntervalMs;
    if (interval <= 0) return;
    const now = nowMillis();
    const due = this.#query(DueTurnRow,
      "SELECT run_id FROM turns WHERE status = 'running' AND typing_at + ?1 <= ?2 AND started_at > ?3 AND stream_ref IS NULL LIMIT 20",
      interval, now, now - TURN_STALE_MS,
    );
    for (const { run_id } of due) {
      await this.typingNow(cfg, run_id);
      // Whatever typingNow managed, this row is not due again for an interval: the alarm never spins.
      this.#exec("UPDATE turns SET typing_at = max(typing_at, ?2) WHERE run_id = ?1", run_id, now);
    }
  }

  // ---- Outbox ----

  private enqueue(targetKey: string, runId: string | null, body: OutboxPartJson): void {
    const now = nowMillis();
    this.#exec(
      "INSERT INTO outbox (target_key, run_id, body_json, next_at, created_at) VALUES (?1, ?2, ?3, ?4, ?4)",
      targetKey, runId, JSON.stringify(body), now,
    );
  }

  private bucketKeys(adapter: ChannelAdapter, target: Target): { key: string; perSecond: number; burst: number }[] {
    return adapter.manifest.rateLimits.map(limit => ({
      key: limit.scope === "bot" || limit.scope === "route" ? `${limit.scope}` : `${limit.scope}:${target.conversation}`,
      perSecond: limit.perSecond,
      burst: limit.burst ?? Math.max(1, Math.ceil(limit.perSecond)),
    }));
  }

  /** Token buckets: returns true and spends a token in each, or false (and spends nothing) when any is empty. */
  private takeTokens(adapter: ChannelAdapter, target: Target, now: number): boolean {
    return this.bucketWait(adapter, target, now, true) === 0;
  }

  /** Milliseconds until every bucket has a token (0: spent now when `spend`). */
  private bucketWait(adapter: ChannelAdapter, target: Target, now: number, spend: boolean): number {
    const states = this.bucketKeys(adapter, target).map(bucket => {
      const row = this.#query(BucketRow,
        "SELECT tokens, updated_at, blocked_until FROM buckets WHERE key = ?1", bucket.key,
      )[0];
      const tokens = row ? Math.min(bucket.burst, row.tokens + ((now - row.updated_at) / 1000) * bucket.perSecond) : bucket.burst;
      const blocked = row?.blocked_until ?? 0;
      const wait = blocked > now ? blocked - now : tokens >= 1 ? 0 : Math.ceil(((1 - tokens) / bucket.perSecond) * 1000);
      return { ...bucket, tokens, blocked, wait };
    });
    const wait = Math.max(0, ...states.map(state => state.wait));
    if (wait === 0 && spend) {
      for (const state of states) {
        this.#exec(
          `INSERT INTO buckets (key, tokens, updated_at, blocked_until) VALUES (?1, ?2, ?3, 0)
           ON CONFLICT(key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
          state.key, state.tokens - 1, now,
        );
      }
    }
    return wait;
  }

  /** The platform said retry_after: every bucket this target uses waits that long. */
  private blockBuckets(adapter: ChannelAdapter, target: Target, until: number): void {
    for (const bucket of this.bucketKeys(adapter, target)) {
      this.#exec(
        `INSERT INTO buckets (key, tokens, updated_at, blocked_until) VALUES (?1, 0, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET blocked_until = max(buckets.blocked_until, excluded.blocked_until)`,
        bucket.key, nowMillis(), until,
      );
    }
  }

  /** One outbox drain at a time: two would both pick a conversation's head part and send it twice. */
  private outboxRun: Promise<void> | null = null;
  private outboxAgain = false;
  /** Rows this isolate is sending now; a `sending` row outside it was cut off by a crash or eviction. */
  private inFlight = new Set<number>();

  private drainOutbox(): Promise<void> {
    if (this.outboxRun) {
      this.outboxAgain = true;
      return this.outboxRun;
    }
    this.outboxRun = (async () => {
      try {
        do {
          this.outboxAgain = false;
          await this.drainOutboxOnce();
        } while (this.outboxAgain);
      } finally {
        this.outboxRun = null;
      }
    })();
    return this.outboxRun;
  }

  private async drainOutboxOnce(): Promise<void> {
    const cfg = this.cfg ?? this.readConfig();
    if (!cfg?.adapter || cfg.adapter === "http") return;
    if (cfg.status === "disabled") return;
    const adapter = getAdapter(cfg.adapter);
    // A part that was being sent when the isolate went away: its outcome is unknown.
    for (const row of this.#query(SendingRow, "SELECT id, target_key, body_json FROM outbox WHERE state = 'sending'")) {
      if (this.inFlight.has(row.id)) continue;
      // Edits (and stream ends) are idempotent: they go again. A send goes again only where the platform dedupes.
      if (adapter.manifest.capabilities.idempotentSend || (JSON.parse(row.body_json) as OutboxPartJson).op !== "send") {
        this.#exec("UPDATE outbox SET state = 'pending' WHERE id = ?1", row.id);
      } else {
        this.#exec("UPDATE outbox SET state = 'uncertain', error = 'interrupted while sending' WHERE id = ?1", row.id);
        this.log("outbound", "uncertain", { conversation: row.target_key.split("|")[0], detail: "interrupted while sending" });
      }
    }
    for (let round = 0; round < 100; round++) {
      const now = nowMillis();
      // The head of each conversation's queue only: parts go out in order.
      const rows = this.#query(PendingPartRow,
        `SELECT o.id, o.target_key, o.run_id, o.body_json, o.attempts, o.next_at FROM outbox o
         WHERE o.state = 'pending' AND o.id = (SELECT min(id) FROM outbox p WHERE p.target_key = o.target_key AND p.state = 'pending')
         ORDER BY o.next_at LIMIT 10`,
      ).filter(row => row.next_at <= now);
      if (rows.length === 0) return;
      let progressed = false;
      for (const row of rows) {
        const rowConfig = this.cfg ?? cfg;
        if (rowConfig.status === "disabled") return;
        const thread = this.readThread(row.target_key);
        if (!thread) {
          this.#exec("UPDATE outbox SET state = 'failed', error = 'unknown conversation' WHERE id = ?1", row.id);
          continue;
        }
        const target = this.threadTarget(thread);
        const wait = this.bucketWait(adapter, target, now, true);
        if (wait > 0) {
          this.#exec("UPDATE outbox SET next_at = ?2 WHERE id = ?1", row.id, now + wait);
          continue;
        }
        progressed = true;
        this.#exec("UPDATE outbox SET state = 'sending' WHERE id = ?1", row.id);
        this.inFlight.add(row.id);
        try {
          await this.sendOne(rowConfig, adapter, row, target, thread);
        } finally {
          this.inFlight.delete(row.id);
        }
      }
      if (!progressed) return;
    }
  }

  private async resolvePart(part: OutboxPartJson["part"]): Promise<OutboundPart> {
    if (part && part.type === "file" && "r2Key" in part) {
      const object = await this.env.MEDIA_BUCKET?.get(part.r2Key);
      if (!object) throw Object.assign(new Error("The file to send is gone"), { permanent: true });
      return { type: "file", file: { name: part.name, contentType: part.contentType, data: new Uint8Array(await object.arrayBuffer()) }, ...(part.caption ? { caption: part.caption } : {}) };
    }
    return part as OutboundPart;
  }

  private async sendOne(
    cfg: ChannelRuntimeConfig,
    adapter: ChannelAdapter,
    row: { id: number; target_key: string; run_id: string | null; body_json: string; attempts: number },
    target: Target,
    thread: ThreadRow,
  ): Promise<void> {
    const body = JSON.parse(row.body_json) as OutboxPartJson;
    const ctx = await this.ctxFor(cfg);
    try {
      let result: SendResult | null = null;
      if (body.op === "send") {
        result = await adapter.send(ctx, target, await this.resolvePart(body.part));
      } else if (body.op === "edit") {
        if (!adapter.edit) throw Object.assign(new Error("adapter cannot edit"), { permanent: true });
        await adapter.edit(ctx, target, body.ref!, await this.resolvePart(body.part));
      } else {
        const text = body.text ?? "";
        const ended = await adapter.stream!.end(ctx, target, body.ref!, { delta: text.slice(body.streamLen ?? 0), full: text });
        if (ended.sendFinal && text.trim()) {
          for (const chunk of splitMarkdown(text, adapter.manifest.capabilities.maxTextLength)) {
            this.enqueueAfter(row, { op: "send", part: { type: "text", markdown: chunk } });
          }
        }
      }
      this.#exec("UPDATE outbox SET state = 'sent', ref = ?2, attempts = attempts + 1 WHERE id = ?1", row.id, result?.ref ?? body.ref ?? null);
      if (result?.meta) this.upsertThread(row.target_key, this.threadTarget(thread), result.meta);
      if (body.recordFor?.inputId && result) {
        this.#exec("UPDATE pending_inputs SET message_ref = ?2 WHERE input_id = ?1", body.recordFor.inputId, result.ref);
      }
      this.log("outbound", "sent", { conversation: target.conversation, detail: `${body.op}:${body.part?.type ?? "stream"}` });
    } catch (error) {
      const attempts = row.attempts + 1;
      const send = isSendError(error) ? error : null;
      const permanent = send?.permanent ?? Boolean((error as { permanent?: boolean })?.permanent);
      const message = (error as Error)?.message?.slice(0, 300) ?? "error";
      if (send?.code === "credential_revoked") {
        this.#exec("UPDATE outbox SET state = 'failed', attempts = ?2, error = ?3 WHERE id = ?1", row.id, attempts, message);
        await this.disable(cfg, "credential_revoked");
        return;
      }
      if (send?.uncertain && !adapter.manifest.capabilities.idempotentSend && body.op === "send") {
        // It may have been delivered. Re-sending could duplicate it, and the turn is never re-run: surface it.
        this.#exec("UPDATE outbox SET state = 'uncertain', attempts = ?2, error = ?3 WHERE id = ?1", row.id, attempts, message);
        this.log("outbound", "uncertain", { conversation: target.conversation, detail: message });
        return;
      }
      if (permanent || attempts >= OUTBOX_MAX_ATTEMPTS) {
        this.#exec("UPDATE outbox SET state = 'failed', attempts = ?2, error = ?3 WHERE id = ?1", row.id, attempts, message);
        this.log("outbound", "failed", { conversation: target.conversation, detail: message });
        return;
      }
      const retryAfter = send?.retryAfterMs;
      if (retryAfter) this.blockBuckets(adapter, target, nowMillis() + retryAfter);
      const delay = Math.max(retryAfter ?? 0, 1_000 * 2 ** Math.min(attempts, 6));
      this.#exec("UPDATE outbox SET state = 'pending', attempts = ?2, next_at = ?3, error = ?4 WHERE id = ?1", row.id, attempts, nowMillis() + delay, message);
      this.log("outbound", "retry", { conversation: target.conversation, detail: `${delay}ms: ${message}` });
    }
  }

  /** Parts that must follow `row` in its conversation: queued right behind it (before later rows). */
  private enqueueAfter(row: { id: number; target_key: string; run_id: string | null }, body: OutboxPartJson): void {
    // Rows are ordered by id; the head is being sent now, so a fresh row after it keeps the stream's order unless other
    // parts were queued meanwhile, which the run's own serialisation prevents for one turn.
    this.enqueue(row.target_key, row.run_id, body);
  }

  private async disable(cfg: ChannelRuntimeConfig, reason: string): Promise<void> {
    const updated: ChannelRuntimeConfig = { ...cfg, status: "disabled", statusReason: reason };
    this.cfg = updated;
    this.kvSet("config", JSON.stringify(updated));
    this.log("channel", "disabled", { detail: reason });
    await getTenantStub(this.env, cfg.tenantId).setChannelStatus(cfg.id, "disabled", reason).catch(error => {
      this.log("channel", "status_sync_failed", { detail: (error as Error).message });
    });
  }

  // ---- Which agent answers ----

  /** #1388: this ChannelDO knows `agent`. The Worker asks before it gives a channel one; a missing method refuses. */
  async channelAgentsSupported(): Promise<true> {
    return true;
  }

  /** The conversation's own agent, made (or brought up to date) from the channel's definition and config. */
  private async conversationAgent(cfg: ChannelRuntimeConfig, event: InboundEvent, target: Target): Promise<{ key: string; id: string }> {
    const key = await adapterAgentKey(cfg.id, this.conversationKey(cfg, event, target));
    const { agentId } = await ensureChannelAgent(this.env, {
      id: cfg.id, tenantId: cfg.tenantId, name: cfg.name, kind: cfg.kind, definition: cfg.definition,
      agentConfigJson: cfg.agentConfigJson, bindChannel: true,
    }, key);
    return { key, id: agentId };
  }

  /**
   * #1388: the existing agent the channel answers as. Its config is never re-applied. When it is gone the channel
   * turns off with `statusReason: "agent_deleted"` (a reply now would only be held while it is off); nothing makes a
   * stand-in agent.
   */
  private async boundAgent(cfg: ChannelRuntimeConfig, event: InboundEvent, target: Target): Promise<{ key: string; id: string } | null> {
    const entry = await getTenantStub(this.env, cfg.tenantId).resolveAgent(cfg.agent!);
    if (entry && entry.id === cfg.agent) return { key: entry.key, id: entry.id };
    this.log("turn", "failed", { eventId: event.id, conversation: target.conversation, detail: "agent_deleted" });
    await this.disable(cfg, "agent_deleted");
    return null;
  }

  // ---- Proactive sends (the agent's send_channel_message tool) ----

  async agentSend(input: {
    tenantId: string;
    agentId: string;
    to: "this" | "new" | { conversation: string; thread?: string };
    text?: string;
    files?: { r2Key: string; name: string; contentType: string; size: number }[];
    runId?: string;
    /** The tool call's id: a re-run of the same call (after a crash) queues nothing twice. */
    idempotencyKey?: string;
  }): Promise<{ queued: number; conversation: string; thread: string | null; duplicate?: true }> {
    const cfg = this.cfg ?? this.readConfig();
    if (input.idempotencyKey) {
      const previous = this.kvGet(`send:${input.idempotencyKey}`);
      if (previous) return { ...runStorage(decodeSend(previous)), duplicate: true };
    }
    if (!cfg?.adapter || cfg.adapter === "http") throw toApiError(new BadRequestError({ code: "invalid_request", message: "This channel has no platform to send to" }));
    if (cfg.tenantId !== input.tenantId) throw toApiError(new ForbiddenError({ code: "forbidden", message: "The agent belongs to another tenant" }));
    if (cfg.status !== "active") throw toApiError(new ConflictError({ code: "channel_not_active", message: `The channel is ${cfg.status}` }));
    const adapter = getAdapter(cfg.adapter);
    if (adapter.manifest.capabilities.proactive === "none") throw toApiError(new BadRequestError({ code: "proactive_unsupported", message: `${adapter.manifest.label} has no proactive messages` }));
    // The agent's own conversations only: the ones it was started in.
    const own = this.#query(ThreadRow, "SELECT * FROM threads WHERE agent_id = ?1 ORDER BY updated_at DESC LIMIT 1", input.agentId)[0];
    let thread: ThreadRow | undefined;
    let targetThread: string | undefined;
    if (input.to === "this") {
      const active = input.runId ? this.readTurn(input.runId) : null;
      thread = active ? this.readThread(active.target_key) ?? undefined : own;
    } else if (input.to === "new") {
      thread = own;
      if (!adapter.manifest.capabilities.threads) throw toApiError(new BadRequestError({ code: "invalid_request", message: `${adapter.manifest.label} has no threads; send to "this"` }));
    } else {
      const wanted = `${input.to.conversation}|${input.to.thread ?? ""}`;
      thread = this.readThread(wanted) ?? this.#query(ThreadRow, "SELECT * FROM threads WHERE conversation = ?1 ORDER BY updated_at DESC LIMIT 1", input.to.conversation)[0];
      targetThread = input.to.thread;
      if (!thread) throw toApiError(new NotFoundError({ code: "unknown_conversation", message: "That conversation has never written to this channel" }));
    }
    if (!thread) throw toApiError(new NotFoundError({ code: "no_conversation", message: "This agent has no conversation yet; it can only reply where it has been spoken to" }));
    const base = this.threadTarget(thread);
    const target: Target = input.to === "new"
      ? { conversation: base.conversation, meta: base.meta }
      : { conversation: base.conversation, ...(targetThread ?? base.thread ? { thread: targetThread ?? base.thread } : {}), meta: base.meta };
    const tkey = this.targetKey(target);
    const result = this.#transaction(() => {
      if (this.overProactive(cfg)) throw toApiError(new RateLimitError({ code: "proactive_limit", message: `This channel's proactive send limit (${cfg.limits.proactivePerDay} a day) is reached` }));
      this.upsertThread(tkey, target);
      let queued = 0;
      for (const chunk of input.text?.trim() ? splitMarkdown(input.text, adapter.manifest.capabilities.maxTextLength) : []) {
        this.enqueue(tkey, input.runId ?? null, { op: "send", part: { type: "text", markdown: chunk } });
        queued++;
      }
      for (const file of input.files ?? []) {
        if (!adapter.manifest.capabilities.files.out) throw toApiError(new BadRequestError({ code: "files_unsupported", message: `${adapter.manifest.label} can't send files here` }));
        if (file.size > adapter.manifest.capabilities.files.maxOutBytes) throw toApiError(new PayloadTooLargeError({ code: "file_too_large", message: `${file.name} is over ${adapter.manifest.label}'s limit` }));
        this.enqueue(tkey, input.runId ?? null, { op: "send", part: { type: "file", r2Key: file.r2Key, name: file.name, contentType: file.contentType } });
        queued++;
      }
      if (queued === 0) throw toApiError(new BadRequestError({ code: "invalid_request", message: "Nothing to send: give text or files" }));
      const result = { queued, conversation: target.conversation, thread: typeof target.thread === "string" ? target.thread : null };
      if (input.idempotencyKey) this.kvSet(`send:${input.idempotencyKey}`, JSON.stringify(result));
      this.log("proactive", "queued", { conversation: target.conversation, detail: `${queued} parts` });
      return result;
    });
    await this.drainOutbox();
    await this.scheduleAlarm();
    return result;
  }

  private overProactive(cfg: ChannelRuntimeConfig): boolean {
    const now = nowMillis();
    const row = this.#query(CounterRow, "SELECT count, window_start, notified FROM counters WHERE key = 'p1d'")[0];
    if (row && now - row.window_start < 86_400_000 && row.count >= cfg.limits.proactivePerDay) return true;
    this.#exec(
      `INSERT INTO counters (key, count, window_start) VALUES ('p1d', 1, ?1)
       ON CONFLICT(key) DO UPDATE SET count = CASE WHEN ?1 - window_start >= 86400000 THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN ?1 - window_start >= 86400000 THEN ?1 ELSE window_start END`,
      now,
    );
    return false;
  }

  // ---- Reads for the API and console ----

  async listEvents(input: { limit?: number; before?: number } = {}): Promise<{ events: ChannelLogEvent[] }> {
    const limit = Math.min(500, Math.max(1, input.limit ?? 100));
    const events = this.#query(EventRow,
      `SELECT id, at, type, event_id AS eventId, conversation, outcome, detail, sender_id, sender_name, place, thread, changes
       FROM events WHERE (?1 IS NULL OR id < ?1) AND at >= ?3 ORDER BY id DESC LIMIT ?2`,
      input.before ?? null, limit, nowMillis() - EVENT_LOG_MS,
    ).map(({ sender_id, sender_name, place, thread, changes, ...row }) => ({
      ...row,
      ...(sender_id !== null ? { sender: { id: sender_id, ...(sender_name !== null ? { name: sender_name } : {}) } } : {}),
      ...(place !== null ? { place } : {}),
      ...(thread !== null ? { thread } : {}),
      ...(changes !== null ? { changed: runStorage(decodeStrings(changes)) } : {}),
    }));
    return { events };
  }

  async summary(): Promise<{ owner: string | null; ownerName?: string; paired: boolean; pairing: { expiresAt: number } | null; conversations: number; uncertain: number; failed: number; pending: number }> {
    const cfg = this.cfg ?? this.readConfig();
    const pairingRaw = this.kvGet("pairing");
    const pairing = pairingRaw ? runStorage(decodePairing(pairingRaw)) : null;
    const ownerName = cfg?.access.owner ? this.kvGet("ownerName") : null;
    const since = nowMillis() - EVENT_LOG_MS;
    const count = (state: string) => this.#query(CountRow,
      "SELECT count(*) AS n FROM outbox WHERE state = ?1 AND created_at >= ?2", state, since,
    )[0]!.n;
    return {
      owner: cfg?.access.owner ?? null,
      ...(ownerName !== null ? { ownerName } : {}),
      paired: Boolean(cfg?.access.owner),
      pairing: pairing && pairing.expiresAt > nowMillis() ? { expiresAt: pairing.expiresAt } : null,
      conversations: this.#query(CountRow, "SELECT count(*) AS n FROM threads")[0]!.n,
      uncertain: count("uncertain"),
      failed: count("failed"),
      pending: this.#query(CountRow, "SELECT count(*) AS n FROM outbox WHERE state = 'pending'")[0]!.n,
    };
  }

  /** The outbox rows the console shows: uncertain and failed sends, newest first, without their bodies. */
  async listUndelivered(): Promise<{ parts: Row[] }> {
    const parts = this.#exec(
      "SELECT id, target_key AS conversation, run_id AS runId, state, attempts, error, created_at AS createdAt FROM outbox WHERE state IN ('uncertain', 'failed') AND created_at >= ?1 ORDER BY id DESC LIMIT 100",
      nowMillis() - EVENT_LOG_MS,
    );
    return { parts: [...parts] };
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

