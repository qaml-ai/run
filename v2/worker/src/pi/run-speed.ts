// A run's speed marks (RunUsage.firstToolMs, firstTokenMs, vmBootSource; speed.ts reads them from Analytics Engine).
// Type imports only, so the tests load it without the Worker runtime.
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

/** V2-L42. Save once at the source, even if nobody ever subscribes to progress. */
export function markRunSpeed(sql: SqlStorage, tracker: Pick<ActiveRunTracker, "runId" | "usage" | "startedAt">,
  mark: "firstToolMs" | "firstTokenMs", now = Date.now()): void {
  if (tracker.usage[mark] !== undefined) return;
  const [row] = sql.exec<{ ms: number }>(
    `UPDATE runs SET usage_json = json_insert(usage_json, ?1, ?2)
       WHERE id = ?3 AND status IN ('running', 'input_required')
       RETURNING json_extract(usage_json, ?1) AS ms`,
    `$.${mark}`, Math.max(0, now - tracker.startedAt), tracker.runId,
  ).toArray();
  if (row) tracker.usage[mark] = row.ms;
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
