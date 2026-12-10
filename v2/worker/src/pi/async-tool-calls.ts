// Async client tool calls (`AgentConfig.asyncTools.enabled`): a client custom tool (`spec.client`) answers its pi
// round at once with a "still running" result, and the client's real result reaches the model later, as a user-role
// input (a steer into the active run, or a new run). One `async_tool_calls` row per call is the call's state, the
// idempotency record for answers and the delivery outbox: answering writes the row, delivery stamps a `delivery_key`
// on the rows it carries and marks them `delivered` only once pi holds the input that carries them.
//
// Rows are never garbage-collected: they are bounded by the model's tool calls and go with the agent's storage.
// Everything here is plain SQL on the object's own SQLite, so it works in any isolate and code version that created
// the table (`CREATE TABLE IF NOT EXISTS`, see `agent/storage.ts`).
import type { ToolExecutionResult } from "@earendil-works/pi-durable";

export const ASYNC_TOOL_CALLS_DDL = `
      CREATE TABLE IF NOT EXISTS async_tool_calls (
        call_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'client',
        status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'delivered')),
        closed_by TEXT CHECK (closed_by IN ('client', 'interrupt', 'tool_removed')),
        result_json TEXT,
        delivery_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_async_tool_calls_status ON async_tool_calls(status);
`;

/** The result a call closed by the server (an interrupt, its tool removed) gets. */
export const ASYNC_STOPPED_TEXT = "This tool call was stopped before it finished. Its outcome is unknown.";

/**
 * `delivery_key` of a call the client answered before the tool's `execute` ran (it read the tool call from the
 * transcript first). `execute` returns that answer as the call's own result; no late delivery carries it.
 */
export const EARLY_KEY = "early";

/** `delivery_key` prefix of rows carried by a run's own prompt (`takeForRun`); the rest of the key is the run id. */
export const RUN_KEY_PREFIX = "run:";

/** `delivery_key` prefix (and the delivery run's idempotency key) of a batch `claimForDelivery` stamped. */
export const DELIVERY_KEY_PREFIX = "async:";

export type AsyncToolCallRow = {
  call_id: string;
  run_id: string;
  tool_name: string;
  kind: string;
  status: "open" | "answered" | "delivered";
  closed_by: "client" | "interrupt" | "tool_removed" | null;
  result_json: string | null;
  delivery_key: string | null;
  created_at: number;
  updated_at: number;
};

/** What the call's tool result says while the client runs it. Plain text: every provider reads it the same way. */
export function runningText(toolName: string, callId: string): string {
  return (
    `Started: tool '${toolName}' (call ${callId}) is running on the client and has not finished. ` +
    "Its result will arrive later as a message. Do not call it again to check on it; do other work, or end your turn."
  );
}

/** The prompt section of an agent with async tools on. */
export const ASYNC_TOOLS_PROMPT_SECTION =
  "Some tools run asynchronously. When a tool answers that it started and is still running, its result is delivered " +
  "to you later as a message that starts with \"Result of tool call\". Do not call the tool again to check on it. " +
  "Do other work in the meantime, or end your turn if there is nothing else to do.";

export function openCall(sql: SqlStorage, call: { callId: string; runId: string; toolName: string }, now = Date.now()): AsyncToolCallRow {
  // INSERT OR IGNORE: pi may run `execute` again after a restart, and an early answer may already be here.
  sql.exec(
    `INSERT OR IGNORE INTO async_tool_calls (call_id, run_id, tool_name, kind, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'client', 'open', ?4, ?4)`,
    call.callId, call.runId, call.toolName, now,
  );
  return readCall(sql, call.callId)!;
}

export function readCall(sql: SqlStorage, callId: string): AsyncToolCallRow | null {
  return sql.exec<AsyncToolCallRow>(`SELECT * FROM async_tool_calls WHERE call_id = ?1`, callId).toArray()[0] ?? null;
}

/**
 * The client's answer to a call. `answered`: the row was open and now holds it (deliver it). `duplicate`: the client
 * answered it before with the same body. `conflict`: it answered with a different body (400 `not_waiting`).
 * `closed`: the server closed the call (an interrupt, its tool removed), and the answer has no effect. `missing`: no row.
 */
export function answerCall(sql: SqlStorage, callId: string, resultJson: string, now = Date.now()): "answered" | "duplicate" | "conflict" | "closed" | "missing" {
  const row = readCall(sql, callId);
  if (!row) return "missing";
  if (row.status === "open") {
    const res = sql.exec(
      `UPDATE async_tool_calls SET status = 'answered', closed_by = 'client', result_json = ?2, updated_at = ?3
         WHERE call_id = ?1 AND status = 'open'`,
      callId, resultJson, now,
    );
    return res.rowsWritten > 0 ? "answered" : answerCall(sql, callId, resultJson, now);
  }
  if (row.closed_by !== "client") return "closed";
  return row.result_json === resultJson ? "duplicate" : "conflict";
}

/** An answer that came before the tool's `execute`: `execute` takes it (`EARLY_KEY`). */
export function insertEarlyAnswer(sql: SqlStorage, call: { callId: string; runId: string; toolName: string }, resultJson: string, now = Date.now()): boolean {
  const res = sql.exec(
    `INSERT OR IGNORE INTO async_tool_calls (call_id, run_id, tool_name, kind, status, closed_by, result_json, delivery_key, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'client', 'answered', 'client', ?4, ?5, ?6, ?6)`,
    call.callId, call.runId, call.toolName, resultJson, EARLY_KEY, now,
  );
  return res.rowsWritten > 0;
}

/** `execute` returned the early answer as the call's result. */
export function markEarlyDelivered(sql: SqlStorage, callId: string, now = Date.now()): void {
  sql.exec(
    `UPDATE async_tool_calls SET status = 'delivered', updated_at = ?2 WHERE call_id = ?1 AND delivery_key = ?3`,
    callId, now, EARLY_KEY,
  );
}

/**
 * Close open calls: they become answered with `ASYNC_STOPPED_TEXT` and wait for the next run's prompt (no run is
 * started for them). With `toolNames`, only calls of those tools. An early answer whose `execute` never ran (the
 * run was stopped first) is handed to the next run's prompt too.
 */
export function closeOpenCalls(sql: SqlStorage, reason: "interrupt" | "tool_removed", toolNames?: readonly string[], now = Date.now()): number {
  const stopped = JSON.stringify({ answer: { is_error: true, error: ASYNC_STOPPED_TEXT } });
  const filter = toolNames ? ` AND tool_name IN (${toolNames.map((_, i) => `?${i + 4}`).join(", ")})` : "";
  if (toolNames && toolNames.length === 0) return 0;
  const res = sql.exec(
    `UPDATE async_tool_calls SET status = 'answered', closed_by = ?1, result_json = ?2, updated_at = ?3
       WHERE status = 'open'${filter}`,
    reason, stopped, now, ...(toolNames ?? []),
  );
  if (reason === "interrupt") {
    sql.exec(
      `UPDATE async_tool_calls SET delivery_key = NULL, updated_at = ?1 WHERE status = 'answered' AND delivery_key = ?2`,
      now, EARLY_KEY,
    );
  }
  return res.rowsWritten;
}

/** Open calls (any tool), for the config update that removes tools. */
export function openCallToolNames(sql: SqlStorage): string[] {
  return sql
    .exec<{ tool_name: string }>(`SELECT DISTINCT tool_name FROM async_tool_calls WHERE status = 'open'`)
    .toArray()
    .map((r) => r.tool_name);
}

/** Stamp every answered row no delivery holds with a new key, and return the batch (null: nothing to deliver). */
export function claimForDelivery(sql: SqlStorage, key: string, now = Date.now()): AsyncToolCallRow[] | null {
  const res = sql.exec(
    `UPDATE async_tool_calls SET delivery_key = ?1, updated_at = ?2 WHERE status = 'answered' AND delivery_key IS NULL`,
    key, now,
  );
  if (res.rowsWritten === 0) return null;
  return rowsForKey(sql, key);
}

/** In a new run's insert transaction: the answered rows no delivery holds go into that run's prompt. */
export function takeForRun(sql: SqlStorage, runId: string, now = Date.now()): AsyncToolCallRow[] {
  return claimForDelivery(sql, RUN_KEY_PREFIX + runId, now) ?? [];
}

export function rowsForKey(sql: SqlStorage, key: string): AsyncToolCallRow[] {
  return sql
    .exec<AsyncToolCallRow>(`SELECT * FROM async_tool_calls WHERE delivery_key = ?1 AND status = 'answered' ORDER BY updated_at, rowid`, key)
    .toArray();
}

/** The undelivered rows of a run's own prompt (`takeForRun`) or of the delivery batch it was started for. */
export function rowsForRun(sql: SqlStorage, runId: string, idempotencyKey: string | null): AsyncToolCallRow[] {
  const keys = [RUN_KEY_PREFIX + runId, ...(idempotencyKey?.startsWith(DELIVERY_KEY_PREFIX) ? [idempotencyKey] : [])];
  return keys.flatMap((k) => rowsForKey(sql, k));
}

export function markDelivered(sql: SqlStorage, keys: readonly string[], now = Date.now()): void {
  for (const key of keys) {
    sql.exec(
      `UPDATE async_tool_calls SET status = 'delivered', updated_at = ?2 WHERE delivery_key = ?1 AND status = 'answered'`,
      key, now,
    );
  }
}

/** A delivery that will not happen: its rows go back to waiting for the next delivery or run. */
export function releaseKey(sql: SqlStorage, key: string, now = Date.now()): void {
  sql.exec(
    `UPDATE async_tool_calls SET delivery_key = NULL, updated_at = ?2 WHERE delivery_key = ?1 AND status = 'answered'`,
    key, now,
  );
}

/** Keys of batches a delivery claimed and has not delivered, oldest first, with when they were last touched. */
export function pendingDeliveryKeys(sql: SqlStorage): Array<{ key: string; updatedAt: number }> {
  return sql
    .exec<{ key: string; updated_at: number }>(
      `SELECT delivery_key AS key, MAX(updated_at) AS updated_at FROM async_tool_calls
         WHERE status = 'answered' AND delivery_key IS NOT NULL AND delivery_key != ?1
         GROUP BY delivery_key ORDER BY updated_at`,
      EARLY_KEY,
    )
    .toArray()
    .map((r) => ({ key: r.key, updatedAt: r.updated_at }));
}

/** True when some answered row waits for a delivery (none claimed it yet). */
export function hasUnclaimedAnswers(sql: SqlStorage): boolean {
  return sql.exec(`SELECT 1 FROM async_tool_calls WHERE status = 'answered' AND delivery_key IS NULL LIMIT 1`).toArray().length > 0;
}

// ---- What the model reads ----

interface StoredAnswer {
  answer?: unknown;
  approved?: boolean;
  message?: string;
}

/**
 * The tool result for a client's answer, as the synchronous client tool path makes it (`executeClientTool`): an
 * `is_error` answer fails the call, `{ is_error: true, error }` makes `error` the text, a decline (`approved: false`)
 * fails it with the client's reason.
 */
export function clientAnswerResult(name: string, stored: StoredAnswer, format: (result: unknown) => ToolExecutionResult): ToolExecutionResult {
  if (stored.approved === false) {
    const reason = typeof stored.message === "string" ? stored.message.trim() : "";
    const text = reason ? `Client tool '${name}' was declined by the client: ${reason}` : `Client tool '${name}' was declined by the client.`;
    return { isError: true, output: [{ type: "text", text }] };
  }
  const answer = stored.answer;
  const isError = Boolean(answer && typeof answer === "object" && (answer as { is_error?: unknown }).is_error === true);
  const error = isError ? (answer as { error?: unknown }).error : undefined;
  if (isError && (answer as { content?: unknown }).content === undefined && typeof error === "string") {
    return { isError: true, output: [{ type: "text", text: error || `Client tool '${name}' failed.` }] };
  }
  const formatted = format(answer ?? null);
  return isError ? { ...formatted, isError: true } : formatted;
}

export function parseStoredAnswer(json: string | null): StoredAnswer {
  if (!json) return {};
  try {
    const v = JSON.parse(json) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as StoredAnswer) : {};
  } catch {
    return {};
  }
}

function resultText(result: ToolExecutionResult): string {
  const parts = (result.output ?? []).map((block) => {
    if (block.type === "text") return block.text;
    if (block.type === "image") return "[image]";
    return "";
  });
  return parts.join("\n").trim() || "(no output)";
}

/** One block per call, results in answer order: plain text, the same for every provider. */
export function formatLateResults(rows: readonly AsyncToolCallRow[], format: (result: unknown) => ToolExecutionResult): string {
  return rows
    .map((row) => {
      const result = clientAnswerResult(row.tool_name, parseStoredAnswer(row.result_json), format);
      const head = result.isError
        ? `Result of tool call ${row.call_id} (${row.tool_name}): it failed.`
        : `Result of tool call ${row.call_id} (${row.tool_name}):`;
      return `${head}\n${resultText(result)}`;
    })
    .join("\n\n");
}

/** `CamelRunUserEntry.data.asyncResults`: which calls an input carries. */
export function asyncResultsData(rows: readonly AsyncToolCallRow[], format: (result: unknown) => ToolExecutionResult): Array<{ callId: string; toolName: string; isError: boolean }> {
  return rows.map((row) => ({
    callId: row.call_id,
    toolName: row.tool_name,
    isError: clientAnswerResult(row.tool_name, parseStoredAnswer(row.result_json), format).isError === true,
  }));
}

/** A run's prompt with the late results it carries in front: tool results come before the user's text. */
export function withLateResults(prompt: string, results: string): string {
  if (!results) return prompt;
  return prompt ? `${results}\n\n${prompt}` : results;
}
