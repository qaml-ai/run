import { Buffer } from "node:buffer";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ServiceUnavailableError, ValidationError, toApiError } from "./effect/errors.ts";
import type { TenantDO } from "./tenant-do.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

export const DEFAULT_BILLING_LIMIT = 50;
export const MAX_BILLING_LIMIT = 200;

export interface BillingActivityEntry {
  id: string;
  refId: string;
  amountUsd: number;
  kind: string;
  note: string | null;
  createdAt: number;
  agentId?: string;
  agentKey?: string | null;
}

interface BillingActivityPage {
  recent: BillingActivityEntry[];
  nextCursor: string | null;
}

type BillingView = Omit<Awaited<ReturnType<TenantDO["getBillingSummary"]>>, "recent"> & {
  recent: BillingActivityEntry[];
  nextCursor?: string | null;
  infraCreditUsd?: number;
};

const isBillingLimit = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_BILLING_LIMIT })));
const limitError = () => new ValidationError({ code: "invalid_request", message: "limit must be an integer from 1 to 200" });
const cursorError = () => new ValidationError({
  code: "invalid_cursor", message: "cursor must be the nextCursor of a previous billing page",
});

export function validateBillingLimit(limit: number): number {
  if (!isBillingLimit(limit)) throw toApiError(limitError());
  return limit;
}

export function parseBillingLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_BILLING_LIMIT;
  return validateBillingLimit(/^\d+$/.test(raw) ? Number(raw) : NaN);
}

export function encodeBillingCursor(seq: number): string {
  return Buffer.from(`ledger:${seq}`).toString("base64url");
}

function billingCursor(cursor: string | undefined): number | undefined | null {
  if (cursor === undefined) return undefined;
  if (typeof cursor === "string") {
    const match = /^ledger:([1-9][0-9]*)$/.exec(Buffer.from(cursor, "base64url").toString());
    if (match) {
      const seq = Number(match[1]);
      if (Number.isSafeInteger(seq) && encodeBillingCursor(seq) === cursor) return seq;
    }
  }
  return null;
}

export function decodeBillingCursor(cursor: string | undefined): number | undefined {
  const seq = billingCursor(cursor);
  if (seq === null) throw toApiError(cursorError());
  return seq;
}

/**
 * The ledger records an agent only in a usage note: `Agent <key> (<id>)`, optionally followed by `generation <id>` or
 * `unpriced response`, and `Workflow VM`, `Web search (...)`, `Browser (...)`, `Compaction` and `Dream` notes that
 * end the same way. An operator's settlement note is free text, so it never names the agent.
 */
function noteAgentId(note: string): string | undefined {
  if (note.startsWith("Pending cost settled by ")) return undefined;
  return /\((agt_[A-Za-z0-9_-]+)\)(?: generation \S+| unpriced response)?$/.exec(note)?.[1];
}

/** A voice call's charge is noted `voice:<callId>`; its agent is in voice_calls. */
function voiceCallId(note: string): string | undefined {
  return /^voice:([^:\s]+)$/.exec(note)?.[1];
}

// DO SQLite accepts at most 100 bindings per statement.
function lookupIds(sql: SqlStorage, select: string, ids: Set<string>): Map<string, string> {
  const values = new Map<string, string>();
  const unique = [...ids];
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    const rows = sql.exec<{ id: string; value: string }>(
      `${select} WHERE id IN (${batch.map(() => "?").join(", ")})`, ...batch,
    );
    for (const { id, value } of rows) values.set(id, value);
  }
  return values;
}

function readActivity(
  sql: SqlStorage,
  { limit, before }: { limit: number; before?: number },
  ensureVoiceTables: () => void,
): BillingActivityPage {
  // V2-L18: every writer stamps created_at with the time it inserts (a tenant's first BYOK charge can be a few ms
  // early: it takes the time before reading its legacy infra credit), so rowid order is the ledger's time order, and
  // a rowid cursor seeks straight to its page. Ordering by created_at would scan and sort the whole ledger: it has no index of
  // its own, and adding one would cost a write on every charge.
  const rows = sql.exec<{
    seq: number;
    id: string;
    ref_id: string;
    amount_usd: number;
    kind: string;
    note: string | null;
    created_at: number;
  }>(`SELECT rowid AS seq, id, ref_id, amount_usd, kind, note, created_at FROM credit_ledger
      ${before === undefined ? "" : "WHERE rowid < ?"} ORDER BY rowid DESC LIMIT ?`,
    ...(before === undefined ? [limit + 1] : [before, limit + 1]),
  ).toArray();
  const nextCursor = rows.length > limit ? encodeBillingCursor(rows[limit - 1].seq) : null;
  const voiceRows = new Map<BillingActivityEntry, string>();
  const recent = rows.slice(0, limit).map((row) => {
    const entry: BillingActivityEntry = {
      id: row.id, refId: row.ref_id, amountUsd: Number(row.amount_usd),
      kind: row.kind, note: row.note, createdAt: Number(row.created_at),
    };
    if (row.kind !== "usage" || !row.note) return entry;
    if (row.note.startsWith("voice:")) {
      const callId = voiceCallId(row.note);
      if (callId) voiceRows.set(entry, callId);
    } else {
      const agentId = noteAgentId(row.note);
      if (agentId) entry.agentId = agentId;
    }
    return entry;
  });
  if (voiceRows.size) {
    ensureVoiceTables();
    const calls = lookupIds(sql, "SELECT id, agent_id AS value FROM voice_calls", new Set(voiceRows.values()));
    for (const [entry, id] of voiceRows) {
      const agentId = calls.get(id);
      if (agentId) entry.agentId = agentId;
    }
  }
  const ids = new Set(recent.flatMap(entry => entry.agentId ? [entry.agentId] : []));
  const keys = lookupIds(sql, "SELECT id, agent_key AS value FROM agents_index", ids);
  for (const entry of recent) {
    if (entry.agentId) entry.agentKey = keys.get(entry.agentId) ?? null;
  }
  return { recent, nextCursor };
}

class BillingActivityReadError extends Schema.TaggedError<BillingActivityReadError>()("BillingActivityReadError", {
  cause: Schema.Unknown,
}) {}

const readError = (cause: unknown) => new BillingActivityReadError({ cause });

type BillingViewError = BillingActivityReadError | ServiceUnavailableError | ValidationError;
interface BillingActivityMethods {
  readBillingActivity(...args: Parameters<typeof readActivity>): Effect.Effect<BillingActivityPage, BillingActivityReadError>;
  readBillingView(env: Env, tenantId: string, input: { limit: number; cursor?: string }): Effect.Effect<BillingView, BillingViewError>;
}

const readBillingActivityEffect: BillingActivityMethods["readBillingActivity"] = Effect.fn(
  "BillingActivity.readBillingActivity", { captureStackTrace: false },
)(
  (...args: Parameters<typeof readActivity>) => Effect.try({ try: () => readActivity(...args), catch: readError }),
);

/**
 * GET /v2/billing and Hosted MCP get_billing. An older TenantDO has no getBillingPage: the first page falls back to
 * its 50 newest entries without nextCursor (unknown), and a cursor is refused, since that object would ignore it and
 * answer page one again.
 */
const readBillingViewEffect = Effect.fn("BillingActivity.readBillingView")(function*(
  env: Env, tenantId: string, input: { limit: number; cursor?: string },
): Effect.fn.Return<BillingView, BillingViewError> {
  if (!isBillingLimit(input.limit)) return yield* limitError();
  if (billingCursor(input.cursor) === null) return yield* cursorError();
  yield* Effect.annotateCurrentSpan("billing.read_at_ms", yield* Clock.currentTimeMillis);
  const tenant = yield* Effect.try({ try: () => getTenantStub(env, tenantId), catch: readError });
  const page = Effect.tryPromise({ try: () => tenant.getBillingPage(input), catch: readError }).pipe(
    Effect.catch(Effect.fnUntraced(function*(error: BillingActivityReadError) {
      if (!isMissingRpcMethod(error.cause, "getBillingPage")) return yield* error;
      if (input.cursor !== undefined) return yield* new ServiceUnavailableError({
        code: "billing_paging_unavailable",
        message: "Paging billing activity isn't available on this account yet. Try again later today.",
      });
      const legacy = yield* Effect.tryPromise({ try: () => tenant.getBillingSummary(), catch: readError });
      return { ...legacy, recent: legacy.recent.slice(0, input.limit) };
    })),
  );
  const [summary, infra] = yield* Effect.all([
    page, Effect.tryPromise({ try: () => tenant.getInfraCredit(), catch: readError }),
  ], { concurrency: 2 });
  return { ...summary, ...(infra ? { infraCreditUsd: infra.remainingUsd } : {}) };
});

export class BillingActivityService extends Context.Service<BillingActivityService, BillingActivityMethods>()("camelrun/BillingActivityService") {
  static readonly layer = Layer.succeed(this)({
    readBillingActivity: readBillingActivityEffect, readBillingView: readBillingViewEffect,
  });
}

export function readBillingActivity(
  sql: SqlStorage, input: { limit: number; before?: number }, ensureVoiceTables: () => void,
): BillingActivityPage {
  return Effect.runSync(BillingActivityService.use((service) => service.readBillingActivity(sql, input, ensureVoiceTables)).pipe(
    Effect.provide(BillingActivityService.layer), Effect.mapError((error) => error.cause),
  ));
}

export async function readBillingView(env: Env, tenantId: string, input: { limit: number; cursor?: string }): Promise<BillingView> {
  return Effect.runPromise(BillingActivityService.use((service) => service.readBillingView(env, tenantId, input)).pipe(
    Effect.provide(BillingActivityService.layer),
    Effect.mapError((error) => error instanceof BillingActivityReadError ? error.cause : toApiError(error)),
  ));
}
