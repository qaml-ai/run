// All review decisions and set versions live in the same evals:<tenant> object.
import { evidenceUrl } from "../../../shared/run-link.ts";
import type { Agent } from "../agent/context.ts";
import { apiError } from "../lib/error-codes.ts";
import { normalizeEvalSetInput } from "./graders.ts";
import type { Suggestion, Target } from "./mine.ts";
import { getEvalSet, putEvalSet, setLifecycle } from "./store.ts";

function storage(t: Agent) {
  t.ensureSql();
  const sql = t.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS eval_suggestions (
    id TEXT PRIMARY KEY, target TEXT NOT NULL, state TEXT NOT NULL, body TEXT, expected_version INTEGER
  );
  CREATE INDEX IF NOT EXISTS eval_inbox ON eval_suggestions(state, target);`);
  return sql;
}

function linkEvidence(draft: Suggestion) {
  const source = draft.case.source;
  for (const run of draft.evidence) {
    const turn = run.runId === source?.runId ? source.turn : run.turn;
    run.url = evidenceUrl(run, turn);
    run.turn = turn;
  }
  return draft;
}

function read(sql: SqlStorage, id: string, writing = false) {
  const row = sql.exec<{ body: string | null; expected_version: number | null }>(
    "SELECT body, expected_version FROM eval_suggestions WHERE id = ?", id).toArray()[0];
  if (writing && row?.body === null) throw apiError("conflict", "Suggestion already dismissed");
  if (!row?.body) throw apiError("not_found", "No such suggestion");
  return { draft: linkEvidence(JSON.parse(row.body)), expectedVersion: row.expected_version };
}

export function saveDrafts(t: Agent, drafts: Suggestion[]): number {
  const sql = storage(t);
  return t.ctx.storage.transactionSync(() => {
    let created = 0;
    for (const d of drafts.toReversed()) {
      const prior = sql.exec<{ body: string | null }>("SELECT body FROM eval_suggestions WHERE id = ?", d.id).toArray()[0];
      if (!prior) {
        sql.exec("INSERT INTO eval_suggestions(id,target,state,body) VALUES (?,?,?,?)",
          d.id, JSON.stringify(d.target), d.state, JSON.stringify(d));
        created++;
      } else if (prior.body) {
        const prev = JSON.parse(prior.body) as Suggestion;
        // Keep reviewed text and its source together. Never refresh an edited or closed draft.
        if (prev.state === "draft" && !prev.edited && prev.coverage.until <= d.coverage.until &&
            !(prev.direction === "prevent" && d.direction === "preserve" && !prev.eventMissOnly) &&
            (prev.reason !== d.reason || prev.sampleSize !== d.sampleSize || JSON.stringify(prev.evidence) !== JSON.stringify(d.evidence) ||
             JSON.stringify(prev.case.graders) !== JSON.stringify(d.case.graders))) {
          d.revision = prev.revision + 1;
          sql.exec("UPDATE eval_suggestions SET body = ? WHERE id = ?", JSON.stringify(d), d.id);
        }
      }
    }
    return created;
  });
}

export function defaultSlug(draft: Suggestion) {
  return "suggested-" + draft.evidence[0].agentId;
}

export function preview(draft: Suggestion) {
  const { source, graders = [] } = draft.case;
  const task = source ? `Replay ${source.agentId} / ${source.runId} / turn ${source.turn}` : "Run prompt";
  const checks = graders.map(g => {
    const check = g.type === "tool_call" ? `${g.name} (${g.status})` : g.type === "llm" ? "LLM rubric" : g.type;
    return g.required === false ? check + " (optional)" : check;
  }).join(", ").replace(/\s+/g, " ");
  return {
    summary: `${task} · ${checks.length > 200 ? checks.slice(0, 199) + "…" : checks}`,
    defaultSlug: defaultSlug(draft),
  };
}

export function listDrafts(t: Agent, target?: Target, cursor?: string) {
  const sql = storage(t);
  const rows = sql.exec<{ rowid: number; body: string }>(`SELECT rowid, body FROM eval_suggestions
    WHERE state = 'draft' AND (?1 IS NULL OR target = ?1) AND rowid < ?2 ORDER BY rowid DESC LIMIT 11`,
    target ? JSON.stringify(target) : null, cursor ? Number(cursor) : Number.MAX_SAFE_INTEGER).toArray();
  const suggestions = rows.slice(0, 10).map(row => {
    const draft = JSON.parse(row.body) as Suggestion;
    const { id, revision, direction, reason, sampleSize, target, goal, evidence } = draft;
    return { lifecycle: "Draft", id, revision, direction, reason, sampleSize, target, goal, ...preview(draft),
      exampleRunId: evidence[0].runId, sourceAgentId: evidence[0].agentId };
  });
  return { suggestions, nextCursor: rows.length > 10 ? String(rows[9].rowid) : null };
}

export function getDraft(t: Agent, id: string, writing: boolean) {
  const { draft } = read(storage(t), id, writing);
  const saved = draft.accepted;
  return { ...draft, lifecycle: saved ? setLifecycle(t, saved.slug, saved.version) : "Draft" };
}

export type Decision = { revision: number } & (
  | { action: "accept"; slug: string; expectedVersion?: number }
  | { action: "edit"; case: unknown }
  | { action: "dismiss" }
);

export function reviewDraft(t: Agent, id: string, decision: Decision): Suggestion {
  const sql = storage(t);
  const { draft, expectedVersion } = read(sql, id, true);
  if (decision.action === "accept" && draft.accepted?.slug === decision.slug &&
      (decision.expectedVersion ?? null) === expectedVersion && decision.revision === draft.revision - 1) return draft;
  if (draft.state !== "draft" || decision.revision !== draft.revision) {
    throw apiError("conflict", "Suggestion changed. Review the latest revision.");
  }
  draft.revision++;
  function save(expected: number | null = null) {
    // A dismissal needs only the fingerprint to prevent future scans from reopening it.
    sql.exec("UPDATE eval_suggestions SET state = ?, body = ?, expected_version = ? WHERE id = ?",
      draft.state, draft.state === "dismissed" ? null : JSON.stringify(draft), expected, id);
  }
  if (decision.action === "accept") {
    const { slug, expectedVersion } = decision;
    const set = getEvalSet(t, slug);
    if ((expectedVersion !== undefined && (set?.version ?? 0) !== expectedVersion) || set?.cases.some(c => c.id === id)) {
      throw apiError("eval_set_version_mismatch", "Set changed or case already exists. Review the current set.");
    }
    // Read the actual stored graders, including any masked env, inside the object. Nothing is
    // sent back to the client except this suggestion. No await between reads and transaction.
    const input = normalizeEvalSetInput({
      name: set?.name, description: set?.description, defaults: set?.defaults, cases: [...(set?.cases ?? []), draft.case],
    });
    putEvalSet(t, slug, input, version => {
      draft.state = "accepted";
      draft.accepted = { slug, version, caseId: id };
      save(expectedVersion);
    });
  } else {
    if (decision.action === "edit") {
      const c = normalizeEvalSetInput({ cases: [decision.case] }).cases[0];
      if (c.id !== id || c.graders?.some(g => g.type === "code") ||
          (c.source && (c.source.agentId !== draft.case.source?.agentId || c.source.runId !== draft.case.source.runId))) {
        throw apiError("invalid_request", "Keep the case id, agent and run. Code graders are unavailable.");
      }
      draft.case = { ...c, source: c.source ?? draft.case.source };
      linkEvidence(draft);
      draft.edited = true;
    } else {
      draft.state = "dismissed";
    }
    save();
  }
  return draft;
}

// Project just the observation and any link to an accepted case. Never transfer prompts or graders.
export function observations(t: Agent, target: Target, goal?: string) {
  const sql = storage(t);
  const rows = sql.exec<{ body: string }>(`SELECT body FROM eval_suggestions
    WHERE target = ? AND state IN ('accepted','draft') AND json_extract(body,'$.direction') = 'prevent'
    AND (?2 IS NULL OR json_extract(body,'$.goal') = ?2) ORDER BY rowid DESC LIMIT 50`,
    JSON.stringify(target), goal ?? null);
  return Array.from(rows, row => {
    const { id, reason, evidence, accepted } = linkEvidence(JSON.parse(row.body));
    return { id, reason, evidence, accepted };
  });
}
