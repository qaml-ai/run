import { Buffer } from "node:buffer";
import { maskBillingControls, readBillingControls } from "./billing-controls.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";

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

export function validateBillingLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BILLING_LIMIT) {
    throw new ApiError(400, "invalid_request", "limit must be an integer from 1 to 200");
  }
  return limit;
}

export function parseBillingLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_BILLING_LIMIT;
  return validateBillingLimit(/^\d+$/.test(raw) ? Number(raw) : NaN);
}

export function encodeBillingCursor(seq: number): string {
  return Buffer.from(`ledger:${seq}`).toString("base64url");
}

export function decodeBillingCursor(cursor: string | undefined): number | undefined {
  if (cursor === undefined) return undefined;
  if (typeof cursor === "string") {
    const match = /^ledger:([1-9][0-9]*)$/.exec(Buffer.from(cursor, "base64url").toString());
    if (match) {
      const seq = Number(match[1]);
      if (Number.isSafeInteger(seq) && encodeBillingCursor(seq) === cursor) return seq;
    }
  }
  throw new ApiError(400, "invalid_cursor", "cursor must be the nextCursor of a previous billing page");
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

export function readBillingActivity(
  sql: SqlStorage,
  { limit, before }: { limit: number; before?: number },
  ensureVoiceTables: () => void,
): { recent: BillingActivityEntry[]; nextCursor: string | null } {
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

/**
 * GET /v2/billing and Hosted MCP get_billing. An older TenantDO has no getBillingPage: the first page falls back to
 * its 50 newest entries without nextCursor (unknown), and a cursor is refused, since that object would ignore it and
 * answer page one again.
 */
export async function readBillingView(env: Env, tenantId: string, input: { limit: number; cursor?: string },
  includeControls = env.STRIPE_AUTO_TOP_UP === "on") {
  validateBillingLimit(input.limit);
  decodeBillingCursor(input.cursor);
  const tenant = getTenantStub(env, tenantId);
  async function readPage() {
    if (includeControls) {
      try {
        const { page, controls } = await tenant.getBillingPageWithControls(input);
        return { ...page, ...maskBillingControls(env, controls) };
      } catch (error) {
        if (!isMissingRpcMethod(error, "getBillingPageWithControls")) throw error;
      }
    }
    const page = await tenant.getBillingPage(input).catch(async error => {
      if (!isMissingRpcMethod(error, "getBillingPage")) throw error;
      if (input.cursor !== undefined) {
        throw new ApiError(503, "billing_paging_unavailable", "Paging billing activity isn't available on this account yet. Try again later today.");
      }
      const legacy = await tenant.getBillingSummary();
      return { ...legacy, recent: legacy.recent.slice(0, input.limit) };
    });
    const controls = includeControls ? await readBillingControls(env, tenantId, true) : undefined;
    return { ...page, ...controls };
  }
  const [page, infra] = await Promise.all([readPage(), tenant.getInfraCredit()]);
  return { ...page, ...(infra ? { infraCreditUsd: infra.remainingUsd } : {}) };
}
