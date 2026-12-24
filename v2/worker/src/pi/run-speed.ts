// A run's speed marks (RunUsage.firstToolMs, firstTokenMs, vmBootSource; speed.ts reads them from Analytics Engine).
import { ROOT_CONVERSATION_ID, ToolTask } from "@earendil-works/pi-durable";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { VmBootSource } from "../types.ts";
import type { ActiveRunTracker } from "./engine-shared.ts";

/**
 * How a command got its VM: `warm` when the agent's cached session was still leased (no ensureVm call) or the lineage
 * DO handed back a running VM (`reused`), else a fresh boot from the environment's snapshot or the image. A backend
 * that does not report `reused` is `unknown`, never guessed.
 */
export function vmBootSourceOf(booted: { reused?: boolean } | null, environment: unknown): VmBootSource {
  if (!booted) return "warm";
  if (booted.reused === true) return "warm";
  if (booted.reused === false) return environment ? "snapshot" : "image";
  return "unknown";
}

// Pi passes the GenerationTask's signal to its stream. Compactions and graders use the same models.
export const generationTasks = new WeakMap<AbortSignal, { taskId: number; onOutput?: () => void }>();

/** A later grader call can reuse the same signal. Only the generation takes this binding. */
export function takeGeneration(signal?: AbortSignal) {
  if (!signal) return;
  const generation = generationTasks.get(signal);
  generationTasks.delete(signal);
  return generation;
}

/** V2-L42, V2-L44. Pi does not persist partial output. Save its time before an eviction can lose it. */
export function markFirstOutput(sql: SqlStorage, tracker: Pick<ActiveRunTracker, "runId" | "usage" | "agentSegStartedAt">,
  now = Date.now()): void {
  if (tracker.usage.firstTokenMs !== undefined) return;
  // V2-L95. Metering already closed every earlier segment, including before a park.
  const start = tracker.agentSegStartedAt;
  const activeMs = (tracker.usage.agentMs ?? 0) + (start === null ? 0 : Math.max(0, now - start));
  const [row] = sql.exec<{ ms: number }>(
    `UPDATE runs SET usage_json = json_insert(usage_json, '$.firstTokenMs', ?1)
       WHERE id = ?2 AND status IN ('running', 'input_required')
       RETURNING json_extract(usage_json, '$.firstTokenMs') AS ms`,
    activeMs, tracker.runId,
  ).toArray();
  if (row) tracker.usage.firstTokenMs = row.ms;
}

/** Read the first tool task's original start on dispatch and on reopen (a crash can split the
 * Pi commit and our usage write). Pi mints task and entry IDs in one sequence. Restrict the scan
 * to tasks after this prompt. Only a placed submission can still issue calls without an answer. */
export function readFirstToolMs(sql: SqlStorage, runId: string, startedAt: number): number | undefined {
  // Settlement can run before Pi migrates the old JSON-encoded indexes to plain text.
  const { start } = sql.exec<{ start: number | null }>(
    `SELECT min(json_extract(t.record, '$.startedAt')) AS start
       FROM pi_submissions s CROSS JOIN pi_tasks t
      WHERE s.conversation_id = ? AND s.request_id IN (?, ?)
        AND t.conversation_id = s.conversation_id AND t.kind IN (?, ?) AND t.abort_requested = 0
        AND t.id > json_extract(s.record, '$.entry')
        AND json_extract(t.record, '$.input.kind') = 'model'
        AND json_extract(t.record, '$.input.assistant') > json_extract(s.record, '$.entry')
        AND (s.status = 'placed' OR json_extract(t.record, '$.input.assistant') <= json_extract(s.record, '$.answer'))`,
    ROOT_CONVERSATION_ID, runId, JSON.stringify(runId), ToolTask.definition.name, JSON.stringify(ToolTask.definition.name),
  ).one();
  return start === null ? undefined : Math.max(0, start - startedAt);
}

/** Whether a (live or committed) assistant message holds any model output yet: text, thinking or a tool call. */
export function hasModelOutput(message: AssistantMessage | undefined): boolean {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.some((block) => {
    if (!block || typeof block !== "object") return false;
    if (block.type === "text") return typeof block.text === "string" && block.text.length > 0;
    if (block.type === "thinking") return (typeof block.thinking === "string" && block.thinking.length > 0) || !!block.thinkingSignature;
    return block.type === "toolCall";
  });
}
