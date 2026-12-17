import type { Tenant } from "./context.ts";

export type IssueState = "open" | "resolved" | "ignored" | "regressed";
export type Change = { state: Exclude<IssueState, "regressed">; actor: string };
export type Observation = { group: string; first: number; latest: number };
type Transition = { state: IssueState; actor: string; at: number; version: number };

function storage(t: Tenant) {
  const sql = t.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS v3_issues (id TEXT PRIMARY KEY, fingerprint TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS v3_issue_history (
      id TEXT NOT NULL, version INTEGER NOT NULL, state TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (id, version)
    ) WITHOUT ROWID`);
  return sql;
}

export function issueGroup(t: Tenant, id: string) {
  return storage(t).exec<{ fingerprint: string }>("SELECT fingerprint FROM v3_issues WHERE id=?", id).toArray()[0]?.fingerprint;
}

export function issueSessions(t: Tenant, id: string) {
  return t.ctx.storage.sql.exec<{ id: string }>(`SELECT id FROM agents_index WHERE v3_agent_id=?
    UNION SELECT session_id FROM v3_deleted_sessions WHERE agent_id=?`, id, id).toArray().map(row => row.id);
}

// Only trusted tenant-scoped analytics rows reach this method. Re-read current state inside
// the transaction so a stale read cannot regress a newer resolution or undo an ignore.
export function observeIssues(t: Tenant, rows: Observation[], detail: boolean, change?: Change) {
  const sql = storage(t);
  return t.ctx.storage.transactionSync(() => rows.map(({ group, first, latest }) => {
    let id = sql.exec<{ id: string }>("SELECT id FROM v3_issues WHERE fingerprint=?", group).toArray()[0]?.id;
    if (!id) {
      id = "iss_" + crypto.randomUUID();
      sql.exec("INSERT INTO v3_issues VALUES (?,?)", id, group);
    }
    const history = sql.exec<Transition>(`SELECT state,actor,at,version FROM v3_issue_history WHERE id=?
      ORDER BY version DESC ${detail ? "" : "LIMIT 1"}`, id).toArray().reverse();
    function append(state: IssueState, actor: string, at: number) {
      const version = (history.at(-1)?.version ?? 0) + 1;
      sql.exec("INSERT INTO v3_issue_history VALUES (?,?,?,?,?)", id!, version, state, actor, at);
      history.push({ state, actor, at, version });
    }
    if (!history.length) append("open", "system", first);
    const current = history.at(-1)!;
    if (current.state === "resolved" && latest > current.at) append("regressed", "system", latest);
    if (change && history.at(-1)!.state !== change.state) append(change.state, change.actor, Date.now());
    return { id, ...history.at(-1)!, ...(detail && { history }) };
  }));
}
