/**
 * AgentCore Memory, data plane (`bedrock-agentcore`) and the memory part of the control plane
 * (`bedrock-agentcore-control`), backed by the tenant's AgentCoreDO. Request and response shapes follow the
 * botocore service models; see v2/docs/compat/agentcore.md for the coverage matrix.
 *
 * Long-term memory: records are stored and searched, but camelRun does not run AgentCore's managed extraction
 * strategies. Records arrive through BatchCreateMemoryRecords (self-managed strategies) or the importer, and
 * RetrieveMemoryRecords ranks them lexically (BM25), not by embeddings.
 */
import type { RpcStub } from "../../types.ts";
import { validation, notFound, AwsError } from "./errors.ts";
import {
  decodeToken,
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
const NAMESPACE_RE = /^[a-zA-Z0-9/*][a-zA-Z0-9\-_/*]*(?::[a-zA-Z0-9\-_/*]+)*[a-zA-Z0-9\-_/*]*$/;
const METADATA_KEY_RE = /^[a-zA-Z0-9\s._:/=+@-]{1,128}$/;

export function str(v: unknown, field: string, opts: { min?: number; max?: number; re?: RegExp; optional?: boolean } = {}): string {
  if (v === undefined || v === null) {
    if (opts.optional) return undefined as unknown as string;
    throw validation(`1 validation error detected: Value null at '${field}' failed to satisfy constraint: Member must not be null`);
  }
  if (typeof v !== "string") throw validation(`Value at '${field}' must be a string`, "CannotParse");
  if (opts.min !== undefined && v.length < opts.min) throw validation(`Value at '${field}' failed to satisfy constraint: Member must have length greater than or equal to ${opts.min}`);
  if (opts.max !== undefined && v.length > opts.max) throw validation(`Value at '${field}' failed to satisfy constraint: Member must have length less than or equal to ${opts.max}`);
  if (opts.re && !opts.re.test(v)) throw validation(`Value at '${field}' failed to satisfy constraint: Member must satisfy regular expression pattern: ${opts.re.source}`);
  return v;
}

function int(v: unknown, field: string, min: number, max: number, dflt: number): number {
  if (v === undefined || v === null) return dflt;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw validation(`Value at '${field}' must be an integer between ${min} and ${max}`);
  return n;
}

/** rest-json timestamps are epoch seconds; accept ISO strings too. Returns ms. */
export function parseTimestamp(v: unknown, field: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v * 1000);
  if (typeof v === "string") {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  throw validation(`Value at '${field}' must be a timestamp`, "CannotParse");
}

const secs = (ms: number) => ms / 1000;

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

async function requireMemory(ctx: OpContext): Promise<MemoryResource> {
  const mem = await ctx.stub.getMemory(memoryId(ctx));
  if (!mem) throw notFound(`Memory ${ctx.params.memoryId} not found`);
  return mem;
}

function memoryNotFound(ctx: OpContext): AwsError {
  return notFound(`Memory ${ctx.params.memoryId} not found`);
}

function isObj(v: unknown): v is JsonObject {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function validateMetadataMap(v: unknown, field: string, max: number): JsonObject | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw validation(`Value at '${field}' must be a map`, "CannotParse");
  const keys = Object.keys(v);
  if (keys.length > max) throw validation(`Value at '${field}' must have at most ${max} entries`);
  for (const k of keys) {
    if (!METADATA_KEY_RE.test(k)) throw validation(`Metadata key '${k}' is invalid`);
    const val = v[k];
    if (!isObj(val) || Object.keys(val).length !== 1) throw validation(`Metadata value for '${k}' must set exactly one member`);
    const sv = val.stringValue;
    if (sv !== undefined && (typeof sv !== "string" || sv.length > 256)) throw validation(`Metadata value for '${k}' is invalid`);
  }
  return v;
}

function validateFilters(v: unknown, field: string): MetadataFilter[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 5) throw validation(`Value at '${field}' must be a list of at most 5 filters`);
  return v as MetadataFilter[];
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
  if (JSON.stringify(v).length > LIMITS.eventPayloadBytes) {
    throw new AwsError(413, "ValidationException", `Event payload exceeds ${LIMITS.eventPayloadBytes} bytes`, "FieldValidationFailed");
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

function mapLimit(err: unknown): never {
  const msg = err instanceof Error ? err.message : "";
  if (msg.endsWith("_limit")) throw new AwsError(402, "ServiceQuotaExceededException", `camelRun limit reached: ${msg}`);
  if (msg === "invalid_token") throw validation("Invalid nextToken", "CannotParse");
  throw err;
}

// ---------------- data plane ----------------

async function createEvent(ctx: OpContext): Promise<OpResult> {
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
  const metadata = validateMetadataMap(b.metadata, "metadata", 15);
  const clientToken = b.clientToken === undefined ? undefined : str(b.clientToken, "clientToken", { min: 1, max: 256 });
  const res = await ctx.stub.putEvent({
    memoryId: memoryId(ctx), actorId, sessionId, eventId: newEventId(ts), eventTimestamp: ts, payload, branch, metadata, clientToken,
  }).catch(mapLimit);
  if (!res) throw memoryNotFound(ctx);
  return { status: 201, body: { event: eventOut(res.event) } };
}

async function listEvents(ctx: OpContext): Promise<OpResult> {
  const b = ctx.body;
  const filter = isObj(b.filter) ? b.filter : undefined;
  let branch: { name: string; includeParentBranches?: boolean } | undefined;
  if (filter && isObj(filter.branch)) {
    branch = { name: str(filter.branch.name, "filter.branch.name", { min: 1, max: 100 }), includeParentBranches: filter.branch.includeParentBranches === true };
  }
  const res = await ctx.stub.listEvents({
    memoryId: memoryId(ctx),
    actorId: str(ctx.params.actorId, "actorId", { min: 1, max: 255 }),
    sessionId: str(ctx.params.sessionId, "sessionId", { min: 1, max: 100 }),
    includePayloads: b.includePayloads !== false,
    maxResults: int(b.maxResults, "maxResults", 1, 100, 20),
    offset: token(b.nextToken),
    branch,
    metadata: validateFilters(filter?.eventMetadata, "filter.eventMetadata"),
  });
  if (!res) throw memoryNotFound(ctx);
  return { status: 200, body: withToken({ events: res.events.map(eventOut) }, res.nextToken) };
}

async function getEvent(ctx: OpContext): Promise<OpResult> {
  const e = await ctx.stub.getEvent(memoryId(ctx), ctx.params.actorId!, ctx.params.sessionId!, ctx.params.eventId!);
  if (!e) throw notFound(`Event ${ctx.params.eventId} not found`);
  return { status: 200, body: { event: eventOut(e) } };
}

async function deleteEvent(ctx: OpContext): Promise<OpResult> {
  await requireMemory(ctx);
  const ok = await ctx.stub.deleteEvent(memoryId(ctx), ctx.params.actorId!, ctx.params.sessionId!, ctx.params.eventId!);
  if (!ok) throw notFound(`Event ${ctx.params.eventId} not found`);
  return { status: 200, body: { eventId: ctx.params.eventId } };
}

async function listActors(ctx: OpContext): Promise<OpResult> {
  const res = await ctx.stub.listActors(memoryId(ctx), token(ctx.body.nextToken), int(ctx.body.maxResults, "maxResults", 1, 100, 20));
  if (!res) throw memoryNotFound(ctx);
  return { status: 200, body: withToken({ actorSummaries: res.actors.map((actorId) => ({ actorId })) }, res.nextToken) };
}

async function listSessions(ctx: OpContext): Promise<OpResult> {
  const actorId = str(ctx.params.actorId, "actorId", { min: 1, max: 255 });
  const res = await ctx.stub.listSessions(memoryId(ctx), actorId, token(ctx.body.nextToken), int(ctx.body.maxResults, "maxResults", 1, 100, 20));
  if (!res) throw memoryNotFound(ctx);
  return { status: 200, body: withToken({ sessionSummaries: res.sessions.map((s) => ({ sessionId: s.sessionId, actorId, createdAt: secs(s.createdAt) })) }, res.nextToken) };
}

function nsFilter(b: JsonObject): { namespace?: string; namespacePath?: string } {
  const namespace = b.namespace === undefined ? undefined : str(b.namespace, "namespace", { min: 1, max: 1024, re: NAMESPACE_RE });
  const namespacePath = b.namespacePath === undefined ? undefined : str(b.namespacePath, "namespacePath", { min: 1, max: 1024, re: NAMESPACE_RE });
  if (namespace === undefined && namespacePath === undefined) throw validation("Either namespace or namespacePath is required");
  return { namespace, namespacePath };
}

async function listMemoryRecords(ctx: OpContext): Promise<OpResult> {
  const b = ctx.body;
  const res = await ctx.stub.listRecords(memoryId(ctx), {
    ...nsFilter(b),
    memoryStrategyId: b.memoryStrategyId === undefined ? undefined : str(b.memoryStrategyId, "memoryStrategyId", { min: 1, max: 100 }),
    metadataFilters: validateFilters(b.metadataFilters, "metadataFilters"),
    offset: token(b.nextToken),
    maxResults: int(b.maxResults, "maxResults", 1, 100, 20),
  });
  if (!res) throw memoryNotFound(ctx);
  return { status: 200, body: withToken({ memoryRecordSummaries: res.records.map((r) => recordOut(r, false)) }, res.nextToken) };
}

async function retrieveMemoryRecords(ctx: OpContext): Promise<OpResult> {
  const b = ctx.body;
  if (!isObj(b.searchCriteria)) throw validation("searchCriteria is required");
  const sc = b.searchCriteria;
  const res = await ctx.stub.retrieveRecords(memoryId(ctx), {
    ...nsFilter(b),
    query: str(sc.searchQuery, "searchCriteria.searchQuery", { min: 1, max: 10_000 }),
    memoryStrategyId: sc.memoryStrategyId === undefined ? undefined : str(sc.memoryStrategyId, "searchCriteria.memoryStrategyId", { min: 1, max: 100 }),
    topK: int(sc.topK, "searchCriteria.topK", 1, 100, 10),
    metadataFilters: validateFilters(sc.metadataFilters, "searchCriteria.metadataFilters"),
    offset: token(b.nextToken),
    maxResults: int(b.maxResults, "maxResults", 1, 100, 20),
  });
  if (!res) throw memoryNotFound(ctx);
  return { status: 200, body: withToken({ memoryRecordSummaries: res.records.map((r) => recordOut(r, true)) }, res.nextToken) };
}

async function getMemoryRecord(ctx: OpContext): Promise<OpResult> {
  const r = await ctx.stub.getRecord(memoryId(ctx), ctx.params.memoryRecordId!);
  if (!r) throw notFound(`Memory record ${ctx.params.memoryRecordId} not found`);
  return { status: 200, body: { memoryRecord: recordOut(r, false) } };
}

async function deleteMemoryRecord(ctx: OpContext): Promise<OpResult> {
  const res = await ctx.stub.deleteRecords(memoryId(ctx), [ctx.params.memoryRecordId!]);
  if (!res) throw memoryNotFound(ctx);
  if (res.ok.length === 0) throw notFound(`Memory record ${ctx.params.memoryRecordId} not found`);
  return { status: 200, body: { memoryRecordId: ctx.params.memoryRecordId } };
}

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
    metadata: validateMetadataMap(raw.metadata, `records[${i}].metadata`, 20),
  };
}

function batchOut(res: { ok: Array<{ memoryRecordId: string; requestIdentifier?: string }>; failed: Array<{ memoryRecordId: string; requestIdentifier?: string; errorCode: number; errorMessage: string }> }) {
  return {
    successfulRecords: res.ok.map((r) => ({ memoryRecordId: r.memoryRecordId, status: "SUCCEEDED", ...(r.requestIdentifier ? { requestIdentifier: r.requestIdentifier } : {}) })),
    failedRecords: res.failed.map((r) => ({ memoryRecordId: r.memoryRecordId, status: "FAILED", errorCode: r.errorCode, errorMessage: r.errorMessage, ...(r.requestIdentifier ? { requestIdentifier: r.requestIdentifier } : {}) })),
  };
}

async function batchRecords(ctx: OpContext, mode: "create" | "update"): Promise<OpResult> {
  const list = ctx.body.records;
  if (!Array.isArray(list) || list.length > 100) throw validation("records must be a list of at most 100 items");
  const records = list.map((r, i) => recordInput(r, i, mode));
  const res = await ctx.stub.putRecords(memoryId(ctx), records, mode);
  if (!res) throw memoryNotFound(ctx);
  return { status: mode === "create" ? 201 : 200, body: batchOut(res) };
}

async function batchDeleteRecords(ctx: OpContext): Promise<OpResult> {
  const list = ctx.body.records;
  if (!Array.isArray(list) || list.length > 100) throw validation("records must be a list of at most 100 items");
  const ids = list.map((r, i) => str(isObj(r) ? r.memoryRecordId : undefined, `records[${i}].memoryRecordId`, { min: 40, max: 50 }));
  const res = await ctx.stub.deleteRecords(memoryId(ctx), ids);
  if (!res) throw memoryNotFound(ctx);
  return { status: 200, body: batchOut({ ok: res.ok.map((memoryRecordId) => ({ memoryRecordId })), failed: res.missing.map((memoryRecordId) => ({ memoryRecordId, errorCode: 404, errorMessage: "Memory record not found" })) }) };
}

export const DATA_PLANE_HANDLERS: Record<string, { write: boolean; run: (ctx: OpContext) => Promise<OpResult> }> = {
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

function strategiesFromInput(list: unknown, now: number): JsonObject[] {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 6) throw validation("memoryStrategies must be a list of at most 6 strategies");
  return list.map((item, i) => {
    if (!isObj(item) || Object.keys(item).length !== 1) throw validation(`memoryStrategies[${i}] must set exactly one strategy`);
    const [kind, cfg] = Object.entries(item)[0]!;
    const type = STRATEGY_KINDS[kind];
    if (!type || !isObj(cfg)) throw validation(`memoryStrategies[${i}]: unknown strategy ${kind}`);
    const name = str(cfg.name, `memoryStrategies[${i}].name`, { re: NAME_RE });
    const strategyId = newMemoryId(name);
    // AWS defaults (semantic and summary documented; user-preference and episodic assumed to match semantic).
    const fallback = type === "SUMMARIZATION" ? "/strategy/{memoryStrategyId}/actor/{actorId}/session/{sessionId}/" : "/strategy/{memoryStrategyId}/actors/{actorId}/";
    const namespaces = Array.isArray(cfg.namespaces) && cfg.namespaces.length > 0 ? (cfg.namespaces as Json[]) : [fallback];
    return {
      strategyId, name, type, namespaces, namespaceTemplates: Array.isArray(cfg.namespaceTemplates) ? cfg.namespaceTemplates : namespaces,
      ...(typeof cfg.description === "string" ? { description: cfg.description } : {}),
      status: "ACTIVE", createdAt: secs(now), updatedAt: secs(now),
    };
  });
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

async function createMemory(ctx: OpContext): Promise<OpResult> {
  const b = ctx.body;
  const name = str(b.name, "name", { re: NAME_RE });
  const days = int(b.eventExpiryDuration, "eventExpiryDuration", 3, 3650, -1);
  if (days < 0) throw validation("eventExpiryDuration is required");
  const description = b.description === undefined ? undefined : str(b.description, "description", { min: 1, max: 4096 });
  const existing = await ctx.stub.findMemoryByName(name);
  if (existing) throw new AwsError(409, "ConflictException", `Memory with name ${name} already exists`);
  const now = Date.now();
  const id = newMemoryId(name);
  const mem: MemoryResource = {
    id, arn: memoryArn(ctx.region, ctx.accountId, id), name, description, eventExpiryDuration: days,
    strategies: strategiesFromInput(b.memoryStrategies, now), status: "ACTIVE", createdAt: now, updatedAt: now,
  };
  const res = await ctx.stub.createMemory(mem).catch(mapLimit);
  return { status: 202, body: { memory: memoryOut(res.memory) } };
}

async function getMemory(ctx: OpContext): Promise<OpResult> {
  return { status: 200, body: { memory: memoryOut(await requireMemory(ctx)) } };
}

async function listMemories(ctx: OpContext): Promise<OpResult> {
  const all = await ctx.stub.listMemories();
  const offset = token(ctx.body.nextToken);
  const max = int(ctx.body.maxResults, "maxResults", 1, 100, 20);
  const items = all.slice(offset, offset + max).map((m) => ({ arn: m.arn, id: m.id, status: m.status, createdAt: secs(m.createdAt), updatedAt: secs(m.updatedAt) }));
  const body: JsonObject = { memories: items };
  if (offset + max < all.length) body.nextToken = btoa(JSON.stringify({ o: offset + max }));
  return { status: 200, body };
}

async function deleteMemory(ctx: OpContext): Promise<OpResult> {
  const id = memoryId(ctx);
  const had = await ctx.stub.deleteMemory(id);
  if (!had) throw memoryNotFound(ctx);
  return { status: 202, body: { memoryId: id, status: "DELETING" } };
}

async function updateMemory(ctx: OpContext): Promise<OpResult> {
  const mem = await requireMemory(ctx);
  const b = ctx.body;
  if (b.memoryStrategies !== undefined) {
    const mod = b.memoryStrategies;
    if (!isObj(mod)) throw validation("memoryStrategies must be an object", "CannotParse");
    if (Array.isArray(mod.addMemoryStrategies)) mem.strategies.push(...strategiesFromInput(mod.addMemoryStrategies, Date.now()));
    if (Array.isArray(mod.deleteMemoryStrategies)) {
      const drop = new Set(mod.deleteMemoryStrategies.map((d) => (isObj(d) ? String(d.memoryStrategyId) : "")));
      mem.strategies = mem.strategies.filter((s) => !drop.has(String(s.strategyId)));
    }
  }
  if (b.description !== undefined) mem.description = str(b.description, "description", { min: 1, max: 4096 });
  if (b.eventExpiryDuration !== undefined) mem.eventExpiryDuration = int(b.eventExpiryDuration, "eventExpiryDuration", 3, 3650, mem.eventExpiryDuration);
  mem.updatedAt = Date.now();
  await ctx.stub.updateMemory(mem);
  return { status: 202, body: { memory: memoryOut(mem) } };
}

export const CONTROL_PLANE_HANDLERS: Record<string, { write: boolean; run: (ctx: OpContext) => Promise<OpResult> }> = {
  CreateMemory: { write: true, run: createMemory },
  GetMemory: { write: false, run: getMemory },
  ListMemories: { write: false, run: listMemories },
  UpdateMemory: { write: true, run: updateMemory },
  DeleteMemory: { write: true, run: deleteMemory },
};
