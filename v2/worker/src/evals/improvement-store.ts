// Owned by evals:<tenant>. Only the patch and evidence references survive the request.
import type { Agent } from "../agent/context.ts";
import { getAgentStub } from "../agent/shared.ts";
import { canonicalJson } from "../lib/config-hash.ts";
import { apiError } from "../lib/error-codes.ts";
import { callTenantRpcOrPending, getTenantStub } from "../tenant-rpc.ts";
import type { AgentConfig } from "../types.ts";
import type { Suggestion, Target } from "./mine.ts";
import { rankImprovements } from "./improvement-ranking.ts";
import { completedRuns, getEvalRun, getEvalSet, readSlimResults } from "./store.ts";

export type Patch = Partial<Pick<AgentConfig, "instructions" | "skills" | "tools" | "model">>;
export type Base = { configHash: string; updatedAt: number; model: string; skillsHash: string };
export type Ref = { id: string; revision: number };
export type Improvement = Ref & {
  target: Target; configHash: string; base: Base;
  kind: keyof Patch; patch: Patch; reason: string; benefit: string; risk: string;
  evidence: Array<{ runId: string; agentId: string; url: string; suggestionId?: string; accepted?: Suggestion["accepted"] }>;
  state: "draft" | "applied" | "dismissed"; evalRunId?: string; skillHash?: string; edited?: boolean; canUndo?: boolean;
};

function storage(t: Agent) {
  t.ensureSql();
  const sql = t.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS improvements(id TEXT PRIMARY KEY, target TEXT NOT NULL, body TEXT);
    CREATE INDEX IF NOT EXISTS improvement_target ON improvements(target)`);
  return sql;
}

export function saveImprovements(t: Agent, items: Improvement[]) {
  const sql = storage(t);
  return t.ctx.storage.transactionSync(() => {
    let created = 0;
    for (const item of items) {
      const row = sql.exec<{ body: string | null }>("SELECT body FROM improvements WHERE id = ?", item.id).toArray()[0];
      if (!row) {
        sql.exec("INSERT INTO improvements VALUES (?,?,?)", item.id, JSON.stringify(item.target), JSON.stringify(item));
        created++;
      } else if (row.body) {
        // A later scan can add newly accepted case links. Freeze evidence once reviewed or tested.
        const prior = JSON.parse(row.body) as Improvement;
        if (!prior.edited && !prior.evalRunId && canonicalJson(prior.evidence) !== canonicalJson(item.evidence)) {
          update(t, { ...item, revision: prior.revision });
        }
      }
    }
    return created;
  });
}

export function listImprovements(t: Agent, target?: Target, cursor?: string) {
  const rows = storage(t).exec<{ rowid: number; body: string }>(`SELECT rowid, body FROM improvements
    WHERE body IS NOT NULL AND (?1 IS NULL OR target = ?1) AND rowid < ?2 ORDER BY rowid DESC LIMIT 11`,
    target ? JSON.stringify(target) : null, cursor ? Number(cursor) : Number.MAX_SAFE_INTEGER).toArray();
  const page = rows.slice(0, 10).map(row => JSON.parse(row.body) as Improvement);
  const ids = page.flatMap(d => d.evalRunId ?? []);
  const tested = ids.length ? completedRuns(t, ids) : [];
  const improvements = page.map(({ patch, evidence, base, skillHash, ...summary }) => {
    const lifecycle = summary.state === "applied" ? "Applied" : tested.includes(summary.evalRunId ?? "") ? "Tested" : "Draft";
    return { ...summary, lifecycle, runId: evidence[0].runId };
  });
  return { improvements, nextCursor: rows.length > 10 ? String(rows[9].rowid) : null };
}

// Serialize edits and new tests with an in-flight conditional write to a different DO.
const applying = new WeakMap<Agent, Set<string>>();

export function readImprovement(t: Agent, id: string, revision?: number, expected: Improvement["state"] = "draft"): Improvement {
  const row = storage(t).exec<{ body: string | null }>("SELECT body FROM improvements WHERE id = ?", id).toArray()[0];
  if (!row?.body) throw apiError(row && revision !== undefined ? "conflict" : "not_found", "Improvement unavailable");
  const d = JSON.parse(row.body) as Improvement;
  if (revision !== undefined && (d.state !== expected || revision !== d.revision || applying.get(t)?.has(id))) {
    throw apiError("conflict", "Review the latest improvement revision");
  }
  return d;
}

function update(t: Agent, d: Improvement) {
  d.revision++;
  storage(t).exec("UPDATE improvements SET body = ? WHERE id = ?", d.state === "dismissed" ? null : JSON.stringify(d), d.id);
  return d;
}

// Called in the transaction registering a run, before any paid work starts.
export function linkTest(t: Agent, refs: Ref[], evalRunId: string) {
  for (const { id, revision } of refs) update(t, { ...readImprovement(t, id, revision), evalRunId });
}

export function improvementResult(t: Agent, id: string, runId: string) {
  const run = getEvalRun(t, runId, { results: false });
  if (!run) return { status: "expired", canApply: false };
  const { status, evalSet, evalSetVersion: version } = run;
  const set = run.endedAt !== null && getEvalSet(t, evalSet, version, { includeDeleted: true });
  const ranking = set ? rankImprovements(run, readSlimResults(t, runId), set.cases) : undefined;
  const arm = ranking?.find(a => a.name === id);
  const canApply = status === "completed" && !!arm && arm.lift !== null && !arm.protectedRegressions.length;
  return { status, evalSet, version, ranking, canApply };
}

export type Review = Ref & (
  | { action: "edit"; patch: Patch; skillHash?: string }
  | { action: "dismiss" }
  | { action: "apply" | "undo"; tenantId: string; evalRunId: string }
);

export async function reviewImprovement(t: Agent, review: Review) {
  const d = readImprovement(t, review.id, review.revision, review.action === "undo" ? "applied" : "draft");
  if (review.action === "dismiss") d.state = "dismissed";
  if (review.action === "edit") {
    d.edited = true;
    d.patch = review.patch;
    d.skillHash = review.skillHash;
    delete d.evalRunId;
  }
  if (review.action === "apply" || review.action === "undo") {
    const undo = review.action === "undo";
    if (!d.evalRunId || d.evalRunId !== review.evalRunId || (undo ? !d.canUndo : !improvementResult(t, d.id, d.evalRunId).canApply)) {
      throw apiError("conflict", "Test this revision to completion without protected regressions before applying");
    }
    const busy = applying.get(t) ?? new Set<string>();
    applying.set(t, busy);
    busy.add(d.id);
    try {
      const { tenantId } = review;
      const { agent, definitionSlug } = d.target;
      if (undo) {
        const restored = agent
          ? await callTenantRpcOrPending("undoApply", () => getAgentStub(t.env, agent).undoApply(tenantId, d.id), "Agent")
          : await callTenantRpcOrPending("undoDefinitionApply", () => getTenantStub(t.env, tenantId).undoDefinitionApply(definitionSlug!, d.id));
        d.base.updatedAt = restored.updatedAt;
        d.state = "draft";
        delete d.canUndo;
      } else {
        if (agent) {
          await callTenantRpcOrPending("confirmImprovement", () =>
            getAgentStub(t.env, agent).confirmImprovement(tenantId, d.base, d.patch, d.id), "Agent");
        } else {
          await callTenantRpcOrPending("confirmDefinitionImprovement", () =>
            getTenantStub(t.env, tenantId).confirmDefinitionImprovement(definitionSlug!, d.base, d.patch, d.id));
        }
        d.state = "applied";
        d.canUndo = true;
      }
    } finally {
      busy.delete(d.id);
    }
  }
  return update(t, d);
}
