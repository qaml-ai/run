import { LiveDoc, ROOT_CONVERSATION_ID, type Harness, type SubmissionId } from "@earendil-works/pi-durable";
import { logEvent } from "../lib/reliable.ts";
import { redactSecretPatterns } from "../lib/secret-patterns.ts";
import { BG } from "./engine-shared.ts";
import { scrubProviderError } from "./provider-errors.ts";

// V2-L98. Pi reports the first cause once, even if the caller got the original error
// instead of SessionFailed. Never serialize the thrown object or its arbitrary fields.
export function logPiStorageFailure(agentId: string, runId: string | null, cause: unknown): void {
  const scrub = (text: string, limit: number) => scrubProviderError(redactSecretPatterns(text), limit);
  const error = cause instanceof Error ? cause : undefined;
  logEvent("pi_storage_failed", {
    agentId, runId,
    cause: {
      name: error ? scrub(error.name, 100) : typeof cause,
      message: scrub(error?.message ?? (typeof cause === "string" ? cause : "Non-Error thrown"), 1000),
      stack: error?.stack && scrub(error.stack, 4000),
    },
  }, { level: "error" });
}

/**
 * V2-L98. A failed Session cannot abort its own work. Its last durable checkpoint
 * can outlive the camelRun failure and run again on every open. Check only open
 * root submissions, including steers whose parent owns the turn. Let Pi settle
 * them through its own abort handlers, preserving entries and tool call pairs.
 */
export async function recoverSubmissions(sql: SqlStorage, pi: Harness, isAborting: (runId: string) => boolean): Promise<void> {
  const pending = sql.exec<{ id: SubmissionId; status: string; owner: string; failed: number }>(
    `SELECT s.id, s.status, owner.id AS owner, owner.status = 'failed' AS failed
       FROM pi_submissions s
       JOIN runs r ON r.id = CASE WHEN s.request_id GLOB 'continue:*' THEN substr(s.request_id, 10) ELSE s.request_id END
       JOIN runs owner ON owner.id = coalesce(r.batched_into, r.id)
      WHERE s.status IN ('queued', 'placed') AND s.conversation_id = ?
        AND (owner.status = 'failed' OR (s.status = 'queued' AND r.id = owner.id AND r.status = 'running'))`,
    ROOT_CONVERSATION_ID,
  ).toArray();
  if (!pending.length) return;
  const placed = new Set<SubmissionId>();
  let followUp: string | undefined;
  for (const row of pending) {
    if (!row.failed) followUp = row.owner;
    else if (row.status === "queued") await pi.abortSubmission(row.id, BG, ROOT_CONVERSATION_ID);
    else placed.add(row.id);
  }
  if (!placed.size && !followUp) return;
  const run = (await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG))?.run;
  if (run) {
    if (!run.inputs.length || !run.inputs.every(id => placed.has(id))) return;
    // Conversation.abort also withdraws unrelated inputs. Mark just the
    // failed generation before waitForTask starts scheduling its abort.
    await pi.abortTask(run.taskId, BG);
    await pi.waitForTask(run.taskId, BG);
  }
  // An eviction can leave a new run already queued behind the failed one.
  // afterFailedRun: keep leaves it there even after the abort. A continue
  // places the existing prompt without adding an entry. Give the continue
  // the same owner on subsequent recovery, including a lost receipt.
  if (!followUp) return;
  const root = await pi.root(BG);
  // abortRuns opens Pi to withdraw queued input while the run still reads as running.
  if (isAborting(followUp)) return;
  if (!sql.exec("SELECT 1 FROM runs WHERE id = ? AND status = 'running'", followUp).toArray().length) return;
  await root.submit({ type: "continue", requestId: `continue:${followUp}` }, BG);
}
