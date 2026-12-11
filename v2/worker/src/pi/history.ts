import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  ROOT_CONVERSATION_ID,
  SystemEntry,
  ToolResultEntry,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { readNestedCallsByParent } from "./codemode-attachments.ts";
import {
  CamelRunUserEntry,
  mapPiHistoryCompaction,
  mapPiHistoryMessage,
  type MappedHistoryResult,
} from "./migrate.ts";

function entryConditions(record: string) {
  const kind = `json_extract(${record}, '$.kind')`;
  const role = `json_extract(${record}, '$.model[0].role')`;
  const markerKinds = `'${CompactionEntry.kind}', '${ResetEntry.kind}'`;
  const marker = `${kind} IN (${markerKinds})`;
  const user = `(${role} = 'user' AND ${kind} NOT IN ('${SystemEntry.kind}', ${markerKinds}))`;
  const response = `((${kind} = '${AssistantEntry.kind}' AND ${role} = 'assistant')
                  OR (${kind} = '${ToolResultEntry.kind}' AND ${role} = 'toolResult'))`;
  return { kind, marker, user, response };
}

const entries = entryConditions("record");
const isHistoryMessage = `(${entries.user} OR ${entries.response})`;
const isRunBoundary = `(${entries.user} OR ${entries.marker})`;

/**
 * Pi 1.6 stores the root transcript in pi_entries (id, conversation_id, head,
 * commit_seq, record). Its (conversation_id, id) index supports cursor seeks.
 * These partial indexes also skip non-messages and find run/compaction markers
 * without reading arbitrarily long gaps. SQLite builds them once per existing DO.
 */
export function ensurePiHistoryIndexes(sql: SqlStorage): void {
  sql.exec(`
    CREATE INDEX IF NOT EXISTS camelrun_history_messages
      ON pi_entries (conversation_id, id) WHERE ${isHistoryMessage};
    CREATE INDEX IF NOT EXISTS camelrun_history_run_boundaries
      ON pi_entries (conversation_id, id) WHERE ${isRunBoundary};
    CREATE INDEX IF NOT EXISTS camelrun_history_compactions
      ON pi_entries (conversation_id, id) WHERE ${entries.marker};
  `);
}

interface PiHistoryOptions {
  after?: number;
  before?: number;
  limit?: number;
  /**
   * Adds each assistant message's model usage (`content.usage`: pi-ai's uncached `input`, `output`, `cacheRead`,
   * `cacheWrite`), `content.stopReason` and `content.thinking` (the number of thinking blocks, when any). Opt-in: the
   * Managed Agents facade builds `span.model_request_end` and `agent.thinking` from it, the OpenAI facade its traces.
   */
  usage?: boolean;
}

export function readPiHistoryPage(
  sql: Pick<SqlStorage, "exec">,
  opts?: PiHistoryOptions,
): MappedHistoryResult {
  const after = Math.max(0, Number(opts?.after ?? 0));
  const before = opts?.before;
  const newest = before !== undefined;
  const cursor = newest ? Number(before) : after;
  const clampedLimit = Math.floor(Math.max(1, Math.min(500, Number(opts?.limit ?? 50))));
  // The old backward slice treated NaN as 0 and returned every matching row.
  const limit = Number.isNaN(clampedLimit) ? (newest ? 50 : 0) : clampedLimit;
  const ids = limit > 0 && !Number.isNaN(cursor)
    ? sql.exec<{ id: number }>(
        `SELECT id FROM pi_entries INDEXED BY camelrun_history_messages
         WHERE conversation_id = ? AND ${isHistoryMessage} AND id ${newest ? "<" : ">"} ?
         ORDER BY id ${newest ? "DESC" : "ASC"} LIMIT ?`,
        ROOT_CONVERSATION_ID,
        Math.max(0, Math.min(Number.MAX_SAFE_INTEGER + 1, cursor)),
        limit + (newest ? 1 : 0),
      ).toArray()
    : [];
  const hasOlder = ids.length > limit;
  if (hasOlder) ids.pop();

  const page = entryConditions("entry.record");
  const prior = entryConditions("prior.record");
  const messages: MappedHistoryResult["messages"] = [];
  if (ids.length > 0) {
    const rows = sql.exec<{
        record: string;
        run_id: string | null;
        meta_json: string | null;
        inherited_run_id: string | null;
      }>(
        `SELECT entry.record, meta.run_id, meta.meta_json,
           CASE WHEN meta.run_id IS NULL AND ${page.response} THEN (
             SELECT CASE
               WHEN ${prior.kind} = '${CamelRunUserEntry.kind}'
                 AND json_type(prior.record, '$.data.runId') IS NOT NULL
               THEN json_extract(prior.record, '$.data.runId')
               WHEN ${prior.user}
               THEN (SELECT run_id FROM pi_entry_meta WHERE entry_id = prior.id)
             END
             FROM pi_entries AS prior INDEXED BY camelrun_history_run_boundaries
             WHERE prior.conversation_id = entry.conversation_id AND prior.id < entry.id
               AND (${prior.user} OR ${prior.marker})
             ORDER BY prior.id DESC LIMIT 1
           ) END AS inherited_run_id
         FROM pi_entries AS entry
         LEFT JOIN pi_entry_meta AS meta ON meta.entry_id = entry.id
         WHERE entry.id IN (SELECT value FROM json_each(?))
         ORDER BY entry.id ASC`,
        JSON.stringify(ids.map(({ id }) => id)),
      );
    const codemodeParentIds: string[] = [];
    const codemodeMessages: typeof messages = [];
    const lastAssistantByRun = opts?.usage ? null : new Map<string, (typeof messages)[number]>();
    for (const { record, run_id, meta_json, inherited_run_id } of rows) {
      const entry = JSON.parse(record) as EntryRecord;
      const message = mapPiHistoryMessage(
        entry,
        { runId: run_id, ...(meta_json ? { meta: JSON.parse(meta_json) as Record<string, unknown> } : {}) },
        inherited_run_id,
      );
      if (!message) continue;
      if (opts?.usage && message.role === "assistant") {
        const model = (entry as { model?: Array<{ usage?: Record<string, unknown>; stopReason?: unknown; content?: unknown }> }).model?.[0];
        const u = model?.usage;
        // How many thinking blocks the response had (their text stays private): the facade's `agent.thinking`.
        let thinking = 0;
        if (Array.isArray(model?.content)) {
          for (const b of model.content as Array<{ type?: unknown }>) {
            if (b?.type === "thinking") thinking++;
          }
        }
        if (thinking > 0) message.content.thinking = thinking;
        const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
        if (u) {
          message.content.usage = { input: n(u.input), output: n(u.output), cacheRead: n(u.cacheRead), cacheWrite: n(u.cacheWrite) };
        }
        if (typeof model?.stopReason === "string") message.content.stopReason = model.stopReason;
      }
      if (message.role === "assistant") {
        if (lastAssistantByRun && message.runId) lastAssistantByRun.set(message.runId, message);
        if (Array.isArray(message.content.toolCalls)) {
          let hasCodemode = false;
          for (const call of message.content.toolCalls as Array<{ id?: unknown; name?: unknown }>) {
            if (call?.name === "codemode" && typeof call.id === "string") {
              codemodeParentIds.push(call.id);
              hasCodemode = true;
            }
          }
          if (hasCodemode) codemodeMessages.push(message);
        }
      } else if (message.role === "tool" && message.content.toolName === "codemode" && typeof message.content.toolCallId === "string") {
        codemodeParentIds.push(message.content.toolCallId);
        codemodeMessages.push(message);
      }
      messages.push(message);
    }

    const nestedByParent = codemodeParentIds.length > 0 ? readNestedCallsByParent(sql, codemodeParentIds) : null;
    if (nestedByParent && nestedByParent.size > 0) {
      for (const m of codemodeMessages) {
        if (m.role === "assistant") {
          for (const call of m.content.toolCalls as Array<{ id?: unknown; name?: unknown; nestedCalls?: unknown }>) {
            if (call?.name === "codemode" && typeof call.id === "string") {
              const nested = nestedByParent.get(call.id);
              if (nested?.length) call.nestedCalls = nested;
            }
          }
        } else {
          const nested = nestedByParent.get(m.content.toolCallId as string);
          if (nested?.length) m.content.nestedCalls = nested;
        }
      }
    }

    if (lastAssistantByRun && lastAssistantByRun.size > 0) {
      const missingStopReasonRunIds: string[] = [];
      for (const [runId, msg] of lastAssistantByRun) {
        if (!msg.content.stopReason) missingStopReasonRunIds.push(runId);
      }
      if (missingStopReasonRunIds.length > 0) {
        try {
          const terminalRuns = sql.exec<{ id: string; status: string; error_json: string | null }>(
            `SELECT id, status, error_json FROM runs
             WHERE id IN (SELECT value FROM json_each(?)) AND status IN ('cancelled', 'failed')`,
            JSON.stringify(missingStopReasonRunIds),
          ).toArray();
          for (const row of terminalRuns) {
            let err: { code?: unknown; message?: unknown } | null = null;
            if (row.error_json) {
              try {
                err = JSON.parse(row.error_json) as { code?: unknown; message?: unknown };
              } catch {
                err = null;
              }
            }
            if (row.status === "failed" && err?.code === "turn_limit") continue;
            const msg = lastAssistantByRun.get(row.id);
            if (!msg) continue;
            const hasLaterAssistant = sql.exec<{ ok: number }>(
              `SELECT 1 AS ok FROM pi_entries INDEXED BY camelrun_history_messages
               WHERE conversation_id = ? AND ${isHistoryMessage} AND ${entries.kind} = '${AssistantEntry.kind}'
                 AND id > ? AND id < COALESCE(
                   (SELECT MIN(id) FROM pi_entries INDEXED BY camelrun_history_run_boundaries
                    WHERE conversation_id = ? AND ${isRunBoundary} AND id > ?),
                   9223372036854775807
                 )
               LIMIT 1`,
              ROOT_CONVERSATION_ID,
              msg.seq,
              ROOT_CONVERSATION_ID,
              msg.seq,
            ).toArray().length > 0;
            if (hasLaterAssistant) continue;
            msg.content.stopReason = row.status === "cancelled" ? "aborted" : "error";
            if (row.status === "failed" && typeof err?.message === "string" && err.message) {
              msg.content.errorMessage = err.message;
            }
          }
        } catch {
          // Minimal test fixtures may omit the `runs` table; ignore cleanly.
        }
      }
    }
  }

  // The response describes the latest compaction/reset of the whole
  // conversation, even when the selected messages precede it.
  const marker = sql.exec<{ record: string }>(
    `SELECT record FROM pi_entries INDEXED BY camelrun_history_compactions
     WHERE conversation_id = ? AND ${entries.marker}
     ORDER BY id DESC LIMIT 1`,
    ROOT_CONVERSATION_ID,
  ).toArray()[0];
  return {
    messages,
    compaction: marker ? mapPiHistoryCompaction(JSON.parse(marker.record) as EntryRecord) : null,
    nextAfter: messages.at(-1)?.seq ?? after,
    ...(newest ? { nextBefore: hasOlder ? messages[0]!.seq : null } : {}),
  };
}
