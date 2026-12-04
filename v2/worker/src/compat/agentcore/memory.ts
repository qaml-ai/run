/**
 * AgentCore Memory, data plane (`bedrock-agentcore`) and the memory part of the control plane
 * (`bedrock-agentcore-control`), backed by the tenant's AgentCoreDO. Request and response shapes follow the
 * botocore service models; see v2/docs/compat/agentcore.md for the coverage matrix.
 *
 * Long-term memory: records are stored and searched, but camelRun does not run AgentCore's managed extraction
 * strategies. Records arrive through BatchCreateMemoryRecords (self-managed strategies) or the importer, and
 * RetrieveMemoryRecords ranks them lexically (BM25), not by embeddings.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DomainError } from "../../effect/errors.ts";
import type { RpcStub } from "../../types.ts";
import { isObject, isString } from "../schema.ts";
import { agentCoreCall, validation, notFound, AwsError, compatFailure } from "./errors.ts";
import { jsonBytes } from "./body.ts";
import {
  decodeToken,
  encodeOffset,
  newEventId,
  newMemoryId,
  newRecordId,
  type Json,
  type JsonObject,
  type MemoryResource,
  type MetadataFilter,
  type StoredEvent,
  type StoredRecord,
  LIMITS,
  type AgentCoreDO,
} from "./store.ts";

export type Stub = RpcStub<AgentCoreDO>;
export interface OpContext {
  stub: Stub;
  params: Record<string, string>;
  query: URLSearchParams;
  body: JsonObject;
  region: string;
  accountId: string;
}
export interface OpResult {
  status: number;
  body: unknown;
}

const NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
const ACTOR_RE = /^[a-zA-Z0-9][a-zA-Z0-9\-_/]*(?::[a-zA-Z0-9\-_/]+)*[a-zA-Z0-9\-_/]*$/;
const SESSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9\-_]*$/;
export const NAMESPACE_RE = /^[a-zA-Z0-9/*][a-zA-Z0-9\-_/*]*(?::[a-zA-Z0-9\-_/*]+)*[a-zA-Z0-9\-_/*]*$/;
/** A strategy namespace template: a namespace that may hold `{actorId}`, `{sessionId}`, `{memoryStrategyId}`. */
const NAMESPACE_TEMPLATE_RE = /^[a-zA-Z0-9/*{][a-zA-Z0-9\-_/*{}]*(?::[a-zA-Z0-9\-_/*{}]+)*$/;
export const METADATA_KEY_RE = /^[a-zA-Z0-9 ._:/=+@-]{1,128}$/;
/** Metadata limits (the service model gives the shapes, not these sizes; chosen so a record or event stays small). */
const METADATA_STRING_MAX = 256;
const METADATA_LIST_MAX = 20;
const EVENT_METADATA_BYTES = 8 * 1024;
const RECORD_METADATA_BYTES = 16 * 1024;
const STRATEGIES_MAX = 6;
const STRATEGY_NAMESPACES_MAX = 6;
const isInt = Schema.is(Schema.Int);
const isFiniteNumber = Schema.is(Schema.Finite);
const MetadataString = Schema.String.check(Schema.isMaxLength(METADATA_STRING_MAX));
const isMetadataString = Schema.is(MetadataString);
const isMetadataList = Schema.is(Schema.mutable(Schema.Array(MetadataString)).check(Schema.isMaxLength(METADATA_LIST_MAX)));
const isCursor = Schema.is(Schema.String.check(Schema.isMaxLength(4096)));

function str(v: unknown, field: string, opts: { min?: number; max?: number; re?: RegExp } = {}): string {
  if (v === undefined || v === null) {
    throw validation(`1 validation error detected: Value null at '${field}' failed to satisfy constraint: Member must not be null`);
  }
  if (!isString(v)) throw validation(`Value at '${field}' must be a string`, "CannotParse");
  if (opts.min !== undefined && v.length < opts.min) throw validation(`Value at '${field}' failed to satisfy constraint: Member must have length greater than or equal to ${opts.min}`);
  if (opts.max !== undefined && v.length > opts.max) throw validation(`Value at '${field}' failed to satisfy constraint: Member must have length less than or equal to ${opts.max}`);
  if (opts.re && !opts.re.test(v)) throw validation(`Value at '${field}' failed to satisfy constraint: Member must satisfy regular expression pattern: ${opts.re.source}`);
  return v;
}

function int(v: unknown, field: string, min: number, max: number, dflt: number): number {
  if (v === undefined || v === null) return dflt;
  const n = isString(v) ? Number(v) : v;
  if (!isInt(n) || n < min || n > max) throw validation(`Value at '${field}' must be an integer between ${min} and ${max}`);
  return n;
}

/** The supported range: 1970-01-01 through 9999-12-31 (UTC), in ms. Outside it a timestamp is refused. */
export const MAX_TIMESTAMP_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/**
 * rest-json timestamps are epoch seconds; accept ISO strings too. Returns ms: a safe integer from 0 through
 * MAX_TIMESTAMP_MS, so every stored timestamp sorts and paginates (cursors carry it) without loss.
 */
export function parseTimestamp(v: unknown, field: string): number {
  let ms = Number.NaN;
  if (isFiniteNumber(v)) ms = Math.round(v * 1000);
  else if (isString(v)) ms = Date.parse(v);
  if (!Number.isSafeInteger(ms)) throw validation(`Value at '${field}' must be a timestamp`, "CannotParse");
  if (ms < 0 || ms > MAX_TIMESTAMP_MS) throw validation(`Value at '${field}' must be between 1970-01-01 and 9999-12-31`);
  return ms;
}

const secs = (ms: number) => ms / 1000;

/** A keyset cursor from the client: an opaque string the store decodes (and rejects as invalid_token). */
function cursor(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (!isCursor(v)) throw validation("Invalid nextToken", "CannotParse");
  return v;
}

function token(v: unknown): number {
  if (v === undefined || v === null || v === "") return 0;
  try {
    return decodeToken(String(v));
  } catch {
    throw validation("Invalid nextToken", "CannotParse");
  }
}

function memoryId(ctx: OpContext): string {
  // MemoryId may be given as an ARN; keep the trailing id.
  const raw = ctx.params.memoryId ?? "";
  const id = raw.includes(":memory/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  return str(id, "memoryId", { min: 12, max: 112 });
}

const requireMemory = Effect.fn("AgentCore.requireMemory")(function*(ctx: OpContext) {
  const mem = yield* agentCoreCall(() => ctx.stub.getMemory(memoryId(ctx)));
  if (!mem) return yield* Effect.fail(notFound(`Memory ${ctx.params.memoryId} not found`));
  return mem;
});

function memoryNotFound(ctx: OpContext): AwsError {
  return notFound(`Memory ${ctx.params.memoryId} not found`);
}

// Callers use values already parsed from JSON.
const isObj = (value: unknown): value is JsonObject => isObject(value);

type MetadataKind = "event" | "record";
const METADATA_MEMBERS: Record<MetadataKind, readonly string[]> = {
  // MetadataValue (events): stringValue only. MemoryRecordMetadataValue: these four.
  event: ["stringValue"],
  record: ["stringValue", "stringListValue", "numberValue", "dateTimeValue"],
};

/** Validate one metadata value union: exactly one known member, of the right type and size. dateTimeValue → epoch seconds. */
function metadataValue(v: unknown, field: string, kind: MetadataKind): JsonObject {
  if (!isObj(v)) throw validation(`Value at '${field}' must be an object`, "CannotParse");
  const keys = Object.keys(v);
  if (keys.length !== 1) throw validation(`Value at '${field}' must set exactly one member`);
  const member = keys[0]!;
  if (!METADATA_MEMBERS[kind].includes(member)) throw validation(`Value at '${field}' has unsupported member '${member.slice(0, 40)}'; use ${METADATA_MEMBERS[kind].join(", ")}`);
  const val = v[member];
  if (member === "stringValue") {
    if (!isMetadataString(val)) throw validation(`Value at '${field}.stringValue' must be a string of at most ${METADATA_STRING_MAX} characters`);
    return { stringValue: val };
  }
  if (member === "stringListValue") {
    if (!isMetadataList(val)) {
      throw validation(`Value at '${field}.stringListValue' must be a list of at most ${METADATA_LIST_MAX} strings of at most ${METADATA_STRING_MAX} characters`);
    }
    return { stringListValue: val };
  }
  if (member === "numberValue") {
    if (!isFiniteNumber(val)) throw validation(`Value at '${field}.numberValue' must be a finite number`);
    return { numberValue: val };
  }
  return { dateTimeValue: parseTimestamp(val, `${field}.dateTimeValue`) / 1000 };
}

export function validateMetadataMap(v: unknown, field: string, max: number, kind: MetadataKind): JsonObject | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw validation(`Value at '${field}' must be a map`, "CannotParse");
  const keys = Object.keys(v);
  if (keys.length > max) throw validation(`Value at '${field}' must have at most ${max} entries`);
  // Null prototype: a key such as "__proto__" is stored as data, never as the object's prototype.
  const out: JsonObject = Object.create(null) as JsonObject;
  for (const k of keys) {
    if (!METADATA_KEY_RE.test(k)) throw validation(`Metadata key '${k.slice(0, 40)}' is invalid`);
    out[k] = metadataValue(v[k], `${field}.${k}`, kind);
  }
  const limit = kind === "event" ? EVENT_METADATA_BYTES : RECORD_METADATA_BYTES;
  if (jsonBytes(out) > limit) throw new AwsError(413, "ValidationException", `Value at '${field}' exceeds ${limit} bytes`, "FieldValidationFailed");
  // A plain object for RPC (null-prototype objects do not serialize); JSON.parse keeps "__proto__" as an own key.
  return JSON.parse(JSON.stringify(out)) as JsonObject;
}

const EVENT_OPERATORS = ["EQUALS_TO", "EXISTS", "NOT_EXISTS"];
const RECORD_OPERATORS = ["EQUALS_TO", "EXISTS", "NOT_EXISTS", "CONTAINS", "GREATER_THAN", "GREATER_THAN_OR_EQUALS", "LESS_THAN", "LESS_THAN_OR_EQUALS", "BEFORE", "AFTER"];

/** Validate metadata filters into the store's shape: a key, a known operator and, unless (NOT_)EXISTS, one value. */
export function validateFilters(v: unknown, field: string, kind: MetadataKind): MetadataFilter[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 5) throw validation(`Value at '${field}' must be a list of at most 5 filters`);
  return v.map((f, i) => {
    const at = `${field}[${i}]`;
    if (!isObj(f) || !isObj(f.left)) throw validation(`Value at '${at}.left' is required`);
    const key = str(f.left.metadataKey, `${at}.left.metadataKey`, { re: METADATA_KEY_RE });
    const operator = str(f.operator, `${at}.operator`);
    if (!(kind === "event" ? EVENT_OPERATORS : RECORD_OPERATORS).includes(operator)) throw validation(`Value at '${at}.operator' must be one of ${(kind === "event" ? EVENT_OPERATORS : RECORD_OPERATORS).join(", ")}`);
    if (operator === "EXISTS" || operator === "NOT_EXISTS") {
      if (f.right !== undefined && f.right !== null) throw validation(`Value at '${at}.right' must be absent for ${operator}`);
      return { key, operator };
    }
    if (!isObj(f.right)) throw validation(`Value at '${at}.right' is required for ${operator}`);
    const value = metadataValue(f.right.metadataValue, `${at}.right.metadataValue`, kind);
    const [member, raw] = Object.entries(value)[0]!;
    if (operator === "CONTAINS" && member !== "stringValue") throw validation(`CONTAINS takes a stringValue at '${at}.right'`);
    if (operator !== "EQUALS_TO" && operator !== "CONTAINS" && member === "stringListValue") throw validation(`${operator} cannot compare a stringListValue at '${at}.right'`);
    return { key, operator, value: { member: member as NonNullable<MetadataFilter["value"]>["member"], value: raw as string | number | string[] } };
  });
}

function validatePayload(v: unknown): Json[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 100) throw validation("Value at 'payload' must be a list of 1 to 100 items");
  for (const [i, item] of v.entries()) {
    if (!isObj(item)) throw validation(`payload[${i}] must be an object`, "CannotParse");
    const set = ["conversational", "blob", "json"].filter((k) => item[k] !== undefined);
    if (set.length !== 1 || Object.keys(item).length !== 1) throw validation(`payload[${i}] must set exactly one of conversational, blob, json`);
    if (item.conversational !== undefined) {
      const c = item.conversational;
      if (!isObj(c) || !isObj(c.content)) throw validation(`payload[${i}].conversational.content is required`);
      str(c.content.text, `payload[${i}].conversational.content.text`, { min: 1, max: 100_000 });
      if (!["ASSISTANT", "USER", "TOOL", "OTHER"].includes(String(c.role))) throw validation(`payload[${i}].conversational.role must be ASSISTANT, USER, TOOL or OTHER`);
    }
    if (item.json !== undefined && (!isObj(item.json) || item.json.content === undefined)) throw validation(`payload[${i}].json.content is required`);
  }
  return v as Json[];
}

export function eventOut(e: StoredEvent): JsonObject {
  const out: JsonObject = {
    memoryId: e.memoryId, actorId: e.actorId, sessionId: e.sessionId, eventId: e.eventId,
    eventTimestamp: secs(e.eventTimestamp), payload: e.payload,
    branch: e.branch ? { ...e.branch } : { name: "main" },
  };
  if (e.metadata) out.metadata = e.metadata;
  return out;
}

function recordOut(r: StoredRecord, withScore: boolean): JsonObject {
  const out: JsonObject = {
    memoryRecordId: r.memoryRecordId, content: r.content, memoryStrategyId: r.memoryStrategyId,
    namespaces: r.namespaces, createdAt: secs(r.createdAt),
  };
  if (r.timestamp !== undefined) out.timestamp = secs(r.timestamp);
  if (r.metadata) out.metadata = r.metadata;
  if (r.expiresAt !== undefined) out.expiresAt = secs(r.expiresAt);
  if (withScore && r.score !== undefined) out.score = r.score;
  return out;
}

function withToken<T extends JsonObject>(body: T, next?: string): T {
  if (next) (body as JsonObject).nextToken = next;
  return body;
}

function mapLimit(err: unknown): AwsError | DomainError {
  const msg = err instanceof Error ? err.message : "";
  if (msg.endsWith("_limit")) return new AwsError(402, "ServiceQuotaExceededException", `camelRun limit reached: ${msg}`);
  if (msg === "invalid_token") return validation("Invalid nextToken", "CannotParse");
  if (msg === "memory_changed") return new AwsError(409, "ConflictException", "The memory changed (or was deleted and recreated) while this update was applied; read it again and retry");
  if (msg === "memory_not_found") return notFound("Memory not found");
  if (msg === "event_too_large" || msg === "memory_resource_too_large") return new AwsError(413, "ValidationException", `camelRun limit reached: ${msg}`, "FieldValidationFailed");
  return compatFailure(err);
}

// ---------------- data plane ----------------

const createEvent = Effect.fn("AgentCore.createEvent")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const b = ctx.body;
  const actorId = str(b.actorId, "actorId", { min: 1, max: 255, re: ACTOR_RE });
  // sessionId is optional in the model; AgentCore groups session-less events under the actor.
  const sessionId = b.sessionId === undefined ? "default" : str(b.sessionId, "sessionId", { min: 1, max: 100, re: SESSION_RE });
  const ts = parseTimestamp(b.eventTimestamp, "eventTimestamp");
  const payload = validatePayload(b.payload);
  let branch: StoredEvent["branch"];
  if (b.branch !== undefined) {
    if (!isObj(b.branch)) throw validation("Value at 'branch' must be an object", "CannotParse");
    const name = str(b.branch.name, "branch.name", { min: 1, max: 100, re: SESSION_RE });
    const root = b.branch.rootEventId === undefined ? undefined : str(b.branch.rootEventId, "branch.rootEventId", { re: /^[0-9]+#[a-fA-F0-9]+$/ });
    if (name !== "main") {
      if (!root) throw validation("branch.rootEventId is required for a new branch");
      branch = { name, rootEventId: root };
    }
  }
  const metadata = validateMetadataMap(b.metadata, "metadata", 15, "event");
  // The event-size limit covers everything stored with the event, in UTF-8 bytes.
  if (jsonBytes({ payload, metadata: metadata ?? null, branch: branch ?? null }) > LIMITS.eventPayloadBytes) {
    throw new AwsError(413, "ValidationException", `Event (payload, metadata and branch) exceeds ${LIMITS.eventPayloadBytes} bytes`, "FieldValidationFailed");
  }
  const clientToken = b.clientToken === undefined ? undefined : str(b.clientToken, "clientToken", { min: 1, max: 256 });
  const res = yield* agentCoreCall(() => ctx.stub.putEvent({
    memoryId: memoryId(ctx), actorId, sessionId, eventId: newEventId(ts), eventTimestamp: ts, payload, branch, metadata, clientToken,
  }), mapLimit);
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 201, body: { event: eventOut(res.event) } };
});

const listEvents = Effect.fn("AgentCore.listEvents")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const b = ctx.body;
  const filter = isObj(b.filter) ? b.filter : undefined;
  let branch: { name: string; includeParentBranches?: boolean } | undefined;
  if (filter && isObj(filter.branch)) {
    branch = { name: str(filter.branch.name, "filter.branch.name", { min: 1, max: 100 }), includeParentBranches: filter.branch.includeParentBranches === true };
  }
  const res = yield* agentCoreCall(() => ctx.stub.listEvents({
    memoryId: memoryId(ctx),
    actorId: str(ctx.params.actorId, "actorId", { min: 1, max: 255 }),
    sessionId: str(ctx.params.sessionId, "sessionId", { min: 1, max: 100 }),
    includePayloads: b.includePayloads !== false,
    maxResults: int(b.maxResults, "maxResults", 1, 100, 20),
    nextToken: cursor(b.nextToken),
    branch,
    metadata: validateFilters(filter?.eventMetadata, "filter.eventMetadata", "event"),
  }), mapLimit);
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 200, body: withToken({ events: res.events.map(eventOut) }, res.nextToken) };
});

const getEvent = Effect.fn("AgentCore.getEvent")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const e = yield* agentCoreCall(() => ctx.stub.getEvent(memoryId(ctx), ctx.params.actorId!, ctx.params.sessionId!, ctx.params.eventId!));
  if (!e) return yield* Effect.fail(notFound(`Event ${ctx.params.eventId} not found`));
  return { status: 200, body: { event: eventOut(e) } };
});

const deleteEvent = Effect.fn("AgentCore.deleteEvent")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  yield* requireMemory(ctx);
  const ok = yield* agentCoreCall(() => ctx.stub.deleteEvent(memoryId(ctx), ctx.params.actorId!, ctx.params.sessionId!, ctx.params.eventId!));
  if (!ok) return yield* Effect.fail(notFound(`Event ${ctx.params.eventId} not found`));
  return { status: 200, body: { eventId: ctx.params.eventId } };
});

const listActors = Effect.fn("AgentCore.listActors")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const res = yield* agentCoreCall(() => ctx.stub.listActors(memoryId(ctx), cursor(ctx.body.nextToken), int(ctx.body.maxResults, "maxResults", 1, 100, 20)), mapLimit);
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 200, body: withToken({ actorSummaries: res.actors.map((actorId) => ({ actorId })) }, res.nextToken) };
});

const listSessions = Effect.fn("AgentCore.listSessions")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const actorId = str(ctx.params.actorId, "actorId", { min: 1, max: 255 });
  const res = yield* agentCoreCall(() => ctx.stub.listSessions(memoryId(ctx), actorId, cursor(ctx.body.nextToken), int(ctx.body.maxResults, "maxResults", 1, 100, 20)), mapLimit);
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 200, body: withToken({ sessionSummaries: res.sessions.map((s) => ({ sessionId: s.sessionId, actorId, createdAt: secs(s.createdAt) })) }, res.nextToken) };
});

function nsFilter(b: JsonObject): { namespace?: string; namespacePath?: string } {
  const namespace = b.namespace === undefined ? undefined : str(b.namespace, "namespace", { min: 1, max: 1024, re: NAMESPACE_RE });
  const namespacePath = b.namespacePath === undefined ? undefined : str(b.namespacePath, "namespacePath", { min: 1, max: 1024, re: NAMESPACE_RE });
  if (namespace === undefined && namespacePath === undefined) throw validation("Either namespace or namespacePath is required");
  return { namespace, namespacePath };
}

const listMemoryRecords = Effect.fn("AgentCore.listMemoryRecords")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const b = ctx.body;
  const res = yield* agentCoreCall(() => ctx.stub.listRecords(memoryId(ctx), {
    ...nsFilter(b),
    memoryStrategyId: b.memoryStrategyId === undefined ? undefined : str(b.memoryStrategyId, "memoryStrategyId", { min: 1, max: 100 }),
    metadataFilters: validateFilters(b.metadataFilters, "metadataFilters", "record"),
    nextToken: cursor(b.nextToken),
    maxResults: int(b.maxResults, "maxResults", 1, 100, 20),
  }), mapLimit);
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 200, body: withToken({ memoryRecordSummaries: res.records.map((r) => recordOut(r, false)) }, res.nextToken) };
});

const retrieveMemoryRecords = Effect.fn("AgentCore.retrieveMemoryRecords")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const b = ctx.body;
  if (!isObj(b.searchCriteria)) return yield* Effect.fail(validation("searchCriteria is required"));
  const sc = b.searchCriteria;
  const res = yield* agentCoreCall(() => ctx.stub.retrieveRecords(memoryId(ctx), {
    ...nsFilter(b),
    query: str(sc.searchQuery, "searchCriteria.searchQuery", { min: 1, max: 10_000 }),
    memoryStrategyId: sc.memoryStrategyId === undefined ? undefined : str(sc.memoryStrategyId, "searchCriteria.memoryStrategyId", { min: 1, max: 100 }),
    topK: int(sc.topK, "searchCriteria.topK", 1, 100, 10),
    metadataFilters: validateFilters(sc.metadataFilters, "searchCriteria.metadataFilters", "record"),
    offset: token(b.nextToken),
    maxResults: int(b.maxResults, "maxResults", 1, 100, 20),
  }));
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 200, body: withToken({ memoryRecordSummaries: res.records.map((r) => recordOut(r, true)) }, res.nextToken) };
});

const getMemoryRecord = Effect.fn("AgentCore.getMemoryRecord")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const r = yield* agentCoreCall(() => ctx.stub.getRecord(memoryId(ctx), ctx.params.memoryRecordId!));
  if (!r) return yield* Effect.fail(notFound(`Memory record ${ctx.params.memoryRecordId} not found`));
  return { status: 200, body: { memoryRecord: recordOut(r, false) } };
});

const deleteMemoryRecord = Effect.fn("AgentCore.deleteMemoryRecord")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const res = yield* agentCoreCall(() => ctx.stub.deleteRecords(memoryId(ctx), [ctx.params.memoryRecordId!]));
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  if (res.ok.length === 0) return yield* Effect.fail(notFound(`Memory record ${ctx.params.memoryRecordId} not found`));
  return { status: 200, body: { memoryRecordId: ctx.params.memoryRecordId } };
});

function recordInput(raw: unknown, i: number, mode: "create" | "update"): StoredRecord & { requestIdentifier?: string } {
  if (!isObj(raw)) throw validation(`records[${i}] must be an object`, "CannotParse");
  const content = isObj(raw.content) ? raw.content : undefined;
  const text = content?.text === undefined && mode === "update" ? "" : str(content?.text, `records[${i}].content.text`, { min: 1, max: 16_000 });
  const namespaces = raw.namespaces === undefined && mode === "update" ? [] : (() => {
    if (!Array.isArray(raw.namespaces) || raw.namespaces.length !== 1) throw validation(`records[${i}].namespaces must hold exactly one namespace`);
    return [str(raw.namespaces[0], `records[${i}].namespaces[0]`, { min: 1, max: 1024, re: NAMESPACE_RE })];
  })();
  const ts = parseTimestamp(raw.timestamp, `records[${i}].timestamp`);
  return {
    memoryRecordId: mode === "update" ? str(raw.memoryRecordId, `records[${i}].memoryRecordId`, { min: 40, max: 50, re: /^mem-[a-zA-Z0-9\-_]*$/ }) : newRecordId(),
    requestIdentifier: mode === "create" ? str(raw.requestIdentifier, `records[${i}].requestIdentifier`, { min: 1, max: 80, re: /^[a-zA-Z0-9_-]+$/ }) : undefined,
    memoryStrategyId: raw.memoryStrategyId === undefined ? (mode === "create" ? "self-managed" : "") : str(raw.memoryStrategyId, `records[${i}].memoryStrategyId`, { min: 1, max: 100 }),
    namespaces,
    content: { text },
    createdAt: ts,
    timestamp: ts,
    metadata: validateMetadataMap(raw.metadata, `records[${i}].metadata`, 20, "record"),
  };
}

function batchOut(res: { ok: Array<{ memoryRecordId: string; requestIdentifier?: string }>; failed: Array<{ memoryRecordId: string; requestIdentifier?: string; errorCode: number; errorMessage: string }> }) {
  return {
    successfulRecords: res.ok.map((r) => ({ memoryRecordId: r.memoryRecordId, status: "SUCCEEDED", ...(r.requestIdentifier ? { requestIdentifier: r.requestIdentifier } : {}) })),
    failedRecords: res.failed.map((r) => ({ memoryRecordId: r.memoryRecordId, status: "FAILED", errorCode: r.errorCode, errorMessage: r.errorMessage, ...(r.requestIdentifier ? { requestIdentifier: r.requestIdentifier } : {}) })),
  };
}

const batchRecords = Effect.fn("AgentCore.batchRecords")(function*(ctx: OpContext, mode: "create" | "update"): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const list = ctx.body.records;
  if (!Array.isArray(list) || list.length > 100) return yield* Effect.fail(validation("records must be a list of at most 100 items"));
  const records = list.map((r, i) => recordInput(r, i, mode));
  const res = yield* agentCoreCall(() => ctx.stub.putRecords(memoryId(ctx), records, mode));
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: mode === "create" ? 201 : 200, body: batchOut(res) };
});

const batchDeleteRecords = Effect.fn("AgentCore.batchDeleteRecords")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const list = ctx.body.records;
  if (!Array.isArray(list) || list.length > 100) return yield* Effect.fail(validation("records must be a list of at most 100 items"));
  const ids = list.map((r, i) => str(isObj(r) ? r.memoryRecordId : undefined, `records[${i}].memoryRecordId`, { min: 40, max: 50 }));
  const res = yield* agentCoreCall(() => ctx.stub.deleteRecords(memoryId(ctx), ids));
  if (!res) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 200, body: batchOut({ ok: res.ok.map((memoryRecordId) => ({ memoryRecordId })), failed: res.missing.map((memoryRecordId) => ({ memoryRecordId, errorCode: 404, errorMessage: "Memory record not found" })) }) };
});

export const DATA_PLANE_HANDLERS: Record<string, { write: boolean; run: (ctx: OpContext) => Effect.Effect<OpResult, AwsError | DomainError> }> = {
  CreateEvent: { write: true, run: createEvent },
  ListEvents: { write: false, run: listEvents },
  GetEvent: { write: false, run: getEvent },
  DeleteEvent: { write: true, run: deleteEvent },
  ListActors: { write: false, run: listActors },
  ListSessions: { write: false, run: listSessions },
  ListMemoryRecords: { write: false, run: listMemoryRecords },
  RetrieveMemoryRecords: { write: false, run: retrieveMemoryRecords },
  GetMemoryRecord: { write: false, run: getMemoryRecord },
  DeleteMemoryRecord: { write: true, run: deleteMemoryRecord },
  BatchCreateMemoryRecords: { write: true, run: (ctx) => batchRecords(ctx, "create") },
  BatchUpdateMemoryRecords: { write: true, run: (ctx) => batchRecords(ctx, "update") },
  BatchDeleteMemoryRecords: { write: true, run: batchDeleteRecords },
};

// ---------------- control plane (memory resources only) ----------------

const STRATEGY_KINDS: Record<string, string> = {
  semanticMemoryStrategy: "SEMANTIC",
  summaryMemoryStrategy: "SUMMARIZATION",
  userPreferenceMemoryStrategy: "USER_PREFERENCE",
  customMemoryStrategy: "CUSTOM",
  episodicMemoryStrategy: "EPISODIC",
};

function namespaceList(v: unknown, field: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > STRATEGY_NAMESPACES_MAX) throw validation(`Value at '${field}' must be a list of at most ${STRATEGY_NAMESPACES_MAX} namespaces`);
  return v.map((ns, j) => str(ns, `${field}[${j}]`, { min: 1, max: 1024, re: NAMESPACE_TEMPLATE_RE }));
}

/** The strategy fields camelRun keeps (configuration, schemas and expiry specs are accepted and not stored). */
function strategyFields(cfg: JsonObject, at: string): { description?: string; namespaces?: string[]; namespaceTemplates?: string[] } {
  return {
    description: cfg.description === undefined ? undefined : str(cfg.description, `${at}.description`, { min: 1, max: 4096 }),
    namespaces: namespaceList(cfg.namespaces, `${at}.namespaces`),
    namespaceTemplates: namespaceList(cfg.namespaceTemplates, `${at}.namespaceTemplates`),
  };
}

function strategiesFromInput(list: unknown, now: number, field = "memoryStrategies"): JsonObject[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > STRATEGIES_MAX) throw validation(`${field} must be a list of at most ${STRATEGIES_MAX} strategies`);
  return list.map((item, i) => {
    const at = `${field}[${i}]`;
    if (!isObj(item) || Object.keys(item).length !== 1) throw validation(`${at} must set exactly one strategy`);
    const [kind, cfg] = Object.entries(item)[0]!;
    const type = Object.hasOwn(STRATEGY_KINDS, kind) ? STRATEGY_KINDS[kind] : undefined;
    if (!type || !isObj(cfg)) throw validation(`${at}: unknown strategy ${kind.slice(0, 40)}`);
    const name = str(cfg.name, `${at}.name`, { re: NAME_RE });
    const f = strategyFields(cfg, at);
    const strategyId = newMemoryId(name);
    // AWS defaults (semantic and summary documented; user-preference and episodic assumed to match semantic).
    const fallback = type === "SUMMARIZATION" ? "/strategy/{memoryStrategyId}/actor/{actorId}/session/{sessionId}/" : "/strategy/{memoryStrategyId}/actors/{actorId}/";
    const namespaces = f.namespaces?.length ? f.namespaces : [fallback];
    return {
      strategyId, name, type, namespaces, namespaceTemplates: f.namespaceTemplates ?? namespaces,
      ...(f.description ? { description: f.description } : {}),
      status: "ACTIVE", createdAt: secs(now), updatedAt: secs(now),
    };
  });
}

/**
 * Strategies as AWS returns them (GetMemory), reduced to the fields camelRun keeps and validated like ours.
 * Invalid entries are dropped and counted, so an imported memory obeys the same limits as one created here.
 */
export function importedStrategies(list: unknown): { strategies: JsonObject[]; dropped: number } {
  const strategies: JsonObject[] = [];
  let dropped = 0;
  for (const [i, raw] of (Array.isArray(list) ? list : []).entries()) {
    try {
      if (!isObj(raw) || strategies.length >= STRATEGIES_MAX) throw validation("strategy");
      const at = `strategies[${i}]`;
      const f = strategyFields(raw, at);
      strategies.push({
        strategyId: str(raw.strategyId, `${at}.strategyId`, { min: 1, max: 100, re: /^[a-zA-Z0-9_-]+$/ }),
        name: str(raw.name, `${at}.name`, { min: 1, max: 48 }),
        type: str(raw.type, `${at}.type`, { min: 1, max: 32, re: /^[A-Z_]+$/ }),
        namespaces: f.namespaces ?? [], namespaceTemplates: f.namespaceTemplates ?? f.namespaces ?? [],
        ...(f.description ? { description: f.description } : {}),
        status: "ACTIVE",
      });
    } catch {
      dropped++;
    }
  }
  return { strategies, dropped };
}

/** Whole-resource limits, checked after every create and update. */
function assertMemoryLimits(mem: MemoryResource): void {
  if (mem.strategies.length > STRATEGIES_MAX) throw validation(`A memory holds at most ${STRATEGIES_MAX} strategies`);
  if (jsonBytes(mem) > LIMITS.memoryResourceBytes) {
    throw new AwsError(413, "ValidationException", `Memory resource exceeds ${LIMITS.memoryResourceBytes} bytes`, "FieldValidationFailed");
  }
}

export function memoryArn(region: string, accountId: string, id: string): string {
  return `arn:aws:bedrock-agentcore:${region}:${accountId}:memory/${id}`;
}

export function memoryOut(m: MemoryResource): JsonObject {
  return {
    arn: m.arn, id: m.id, name: m.name, ...(m.description ? { description: m.description } : {}),
    eventExpiryDuration: m.eventExpiryDuration, status: m.status, createdAt: secs(m.createdAt), updatedAt: secs(m.updatedAt),
    strategies: m.strategies,
  };
}

const createMemory = Effect.fn("AgentCore.createMemory")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const b = ctx.body;
  const name = str(b.name, "name", { re: NAME_RE });
  const days = int(b.eventExpiryDuration, "eventExpiryDuration", 3, 3650, -1);
  if (days < 0) return yield* Effect.fail(validation("eventExpiryDuration is required"));
  const description = b.description === undefined ? undefined : str(b.description, "description", { min: 1, max: 4096 });
  const existing = yield* agentCoreCall(() => ctx.stub.findMemoryByName(name));
  if (existing) return yield* Effect.fail(new AwsError(409, "ConflictException", `Memory with name ${name} already exists`));
  const now = yield* Clock.currentTimeMillis;
  const id = newMemoryId(name);
  const mem: MemoryResource = {
    id, arn: memoryArn(ctx.region, ctx.accountId, id), name, description, eventExpiryDuration: days,
    strategies: strategiesFromInput(b.memoryStrategies, now), status: "ACTIVE", createdAt: now, updatedAt: now,
  };
  assertMemoryLimits(mem);
  const res = yield* agentCoreCall(() => ctx.stub.createMemory(mem), mapLimit);
  return { status: 202, body: { memory: memoryOut(res.memory) } };
});

const getMemory = Effect.fn("AgentCore.getMemory")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  return { status: 200, body: { memory: memoryOut(yield* requireMemory(ctx)) } };
});

const listMemories = Effect.fn("AgentCore.listMemories")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const all = yield* agentCoreCall(() => ctx.stub.listMemories());
  const offset = token(ctx.body.nextToken);
  const max = int(ctx.body.maxResults, "maxResults", 1, 100, 20);
  const items = all.slice(offset, offset + max).map((m) => ({ arn: m.arn, id: m.id, status: m.status, createdAt: secs(m.createdAt), updatedAt: secs(m.updatedAt) }));
  const body: JsonObject = { memories: items };
  if (offset + max < all.length) body.nextToken = encodeOffset(offset + max);
  return { status: 200, body };
});

const deleteMemory = Effect.fn("AgentCore.deleteMemory")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const id = memoryId(ctx);
  const had = yield* agentCoreCall(() => ctx.stub.deleteMemory(id));
  if (!had) return yield* Effect.fail(memoryNotFound(ctx));
  return { status: 202, body: { memoryId: id, status: "DELETING" } };
});

const updateMemory = Effect.fn("AgentCore.updateMemory")(function*(ctx: OpContext): Effect.fn.Return<OpResult, AwsError | DomainError> {
  const mem = yield* requireMemory(ctx);
  const b = ctx.body;
  const now = yield* Clock.currentTimeMillis;
  if (b.memoryStrategies !== undefined) {
    const mod = b.memoryStrategies;
    if (!isObj(mod)) throw validation("memoryStrategies must be an object", "CannotParse");
    for (const k of Object.keys(mod)) {
      if (!["addMemoryStrategies", "modifyMemoryStrategies", "deleteMemoryStrategies"].includes(k)) throw validation(`memoryStrategies.${k.slice(0, 40)} is not supported`);
    }
    if (mod.deleteMemoryStrategies !== undefined) {
      if (!Array.isArray(mod.deleteMemoryStrategies) || mod.deleteMemoryStrategies.length > STRATEGIES_MAX) throw validation(`memoryStrategies.deleteMemoryStrategies must be a list of at most ${STRATEGIES_MAX}`);
      const drop = new Set(mod.deleteMemoryStrategies.map((d, i) => str(isObj(d) ? d.memoryStrategyId : undefined, `memoryStrategies.deleteMemoryStrategies[${i}].memoryStrategyId`, { min: 1, max: 100 })));
      mem.strategies = mem.strategies.filter((s) => !drop.has(String(s.strategyId)));
    }
    if (mod.modifyMemoryStrategies !== undefined) {
      if (!Array.isArray(mod.modifyMemoryStrategies) || mod.modifyMemoryStrategies.length > STRATEGIES_MAX) throw validation(`memoryStrategies.modifyMemoryStrategies must be a list of at most ${STRATEGIES_MAX}`);
      mod.modifyMemoryStrategies.forEach((m, i) => {
        const at = `memoryStrategies.modifyMemoryStrategies[${i}]`;
        if (!isObj(m)) throw validation(`${at} must be an object`, "CannotParse");
        const id = str(m.memoryStrategyId, `${at}.memoryStrategyId`, { min: 1, max: 100 });
        const target = mem.strategies.find((s) => String(s.strategyId) === id);
        if (!target) throw notFound(`Memory strategy ${id} not found`);
        const f = strategyFields(m, at);
        if (f.description !== undefined) target.description = f.description;
        if (f.namespaces?.length) target.namespaces = f.namespaces;
        if (f.namespaceTemplates?.length) target.namespaceTemplates = f.namespaceTemplates;
        target.updatedAt = secs(now);
      });
    }
    if (mod.addMemoryStrategies !== undefined) mem.strategies.push(...strategiesFromInput(mod.addMemoryStrategies, now, "memoryStrategies.addMemoryStrategies"));
  }
  if (b.description !== undefined) mem.description = str(b.description, "description", { min: 1, max: 4096 });
  if (b.eventExpiryDuration !== undefined) mem.eventExpiryDuration = int(b.eventExpiryDuration, "eventExpiryDuration", 3, 3650, mem.eventExpiryDuration);
  mem.updatedAt = now;
  assertMemoryLimits(mem);
  // Applied in the DO against the row we read (etag): only the mutable fields, never importedFrom or identity.
  const updated = yield* agentCoreCall(() => ctx.stub.updateMemoryMutable(mem.id, mem.etag ?? "", {
    description: mem.description, eventExpiryDuration: mem.eventExpiryDuration, strategies: mem.strategies, updatedAt: mem.updatedAt,
  }), mapLimit);
  if (!updated.ok) return yield* Effect.fail(mapLimit(new Error(updated.reason)));
  return { status: 202, body: { memory: memoryOut(updated.memory) } };
});

export const CONTROL_PLANE_HANDLERS: Record<string, { write: boolean; run: (ctx: OpContext) => Effect.Effect<OpResult, AwsError | DomainError> }> = {
  CreateMemory: { write: true, run: createMemory },
  GetMemory: { write: false, run: getMemory },
  ListMemories: { write: false, run: listMemories },
  UpdateMemory: { write: true, run: updateMemory },
  DeleteMemory: { write: true, run: deleteMemory },
};
