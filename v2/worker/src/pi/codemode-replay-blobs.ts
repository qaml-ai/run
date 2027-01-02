/**
 * V2-L108. Pi journals every global argument and outcome, and keeps every nested
 * tool's arguments in `pi.live.nestedTools` until the parent script finishes.
 * Recovery `copyJson`s the journal. A Worker isolate has 128 MiB; a bulk
 * download that journals fetch pages and retains write arguments can exhaust it.
 */
import { Buffer } from "node:buffer";

/** Spill a global argument or outcome once its JSON is larger than one fetch page of metadata. */
export const CODEMODE_REPLAY_SPILL_BYTES = 8 * 1024;

/**
 * Nested arguments stay in `pi.live` for the whole script. The conversation watch
 * and progress events copy that document, and each nested task stores the
 * arguments again. 8 MiB leaves room beside the 32 MiB concurrent-download cap
 * inside the 128 MiB isolate. One nested call may already be 4 MB (V2-L98).
 */
export const CODEMODE_NESTED_ARGS_BUDGET_BYTES = 8 * 1024 * 1024;

/**
 * Pi `copyJson`s the journal before the sandbox starts. A leftover inline
 * 15 MiB fetch is about 21 MiB of base64; 32 MiB still recovers that download
 * and refuses a larger leftover journal without loading it.
 */
export const CODEMODE_JOURNAL_RECOVERY_BYTES = 32 * 1024 * 1024;

/** Journals larger than this still hold inline payloads from before V2-L108. */
export const CODEMODE_LEGACY_JOURNAL_BYTES = 2 * 1024 * 1024;

export const CODEMODE_REPLAY_BLOB_KEY = "__camelReplayBlob";

export type ReplayBlobSlot = "args" | "outcome";

export interface CodemodeReplayBlobStore {
  put(taskId: number, callId: number, slot: ReplayBlobSlot, payload: string): void;
  get(taskId: number, callId: number, slot: ReplayBlobSlot): string | undefined;
  deleteTask(taskId: number): void;
}

export function jsonBytes(value: unknown): number {
  if (value === undefined) return 0;
  return Buffer.byteLength(JSON.stringify(value) ?? "");
}

export function replayBlobStub(callId: number): { [CODEMODE_REPLAY_BLOB_KEY]: number } {
  return { [CODEMODE_REPLAY_BLOB_KEY]: callId };
}

export function replayBlobCallId(value: unknown): number | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== CODEMODE_REPLAY_BLOB_KEY) return undefined;
  const id = (value as { [CODEMODE_REPLAY_BLOB_KEY]: unknown })[CODEMODE_REPLAY_BLOB_KEY];
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : undefined;
}

export function memoryReplayBlobStore(): CodemodeReplayBlobStore {
  const rows = new Map<string, string>();
  const key = (taskId: number, callId: number, slot: ReplayBlobSlot) => `${taskId}:${callId}:${slot}`;
  return {
    put(taskId, callId, slot, payload) {
      rows.set(key(taskId, callId, slot), payload);
    },
    get(taskId, callId, slot) {
      return rows.get(key(taskId, callId, slot));
    },
    deleteTask(taskId) {
      const prefix = `${taskId}:`;
      for (const id of rows.keys()) if (id.startsWith(prefix)) rows.delete(id);
    },
  };
}

export function sqlReplayBlobStore(sql: SqlStorage): CodemodeReplayBlobStore {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    sql.exec(`CREATE TABLE IF NOT EXISTS codemode_replay_blobs (
      task_id INTEGER NOT NULL,
      call_id INTEGER NOT NULL,
      slot TEXT NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (task_id, call_id, slot)
    )`);
    ready = true;
  };
  return {
    put(taskId, callId, slot, payload) {
      ensure();
      sql.exec(
        `INSERT INTO codemode_replay_blobs (task_id, call_id, slot, payload) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(task_id, call_id, slot) DO UPDATE SET payload = excluded.payload`,
        taskId, callId, slot, payload,
      );
    },
    get(taskId, callId, slot) {
      ensure();
      const row = sql.exec<{ payload: string }>(
        `SELECT payload FROM codemode_replay_blobs WHERE task_id = ?1 AND call_id = ?2 AND slot = ?3`,
        taskId, callId, slot,
      ).toArray()[0];
      return row?.payload;
    },
    deleteTask(taskId) {
      ensure();
      sql.exec(`DELETE FROM codemode_replay_blobs WHERE task_id = ?1`, taskId);
    },
  };
}

export function measureJournalBytes(sql: Pick<SqlStorage, "exec">, taskId: number): number {
  try {
    const row = sql.exec<{ bytes: number }>(
      `SELECT COALESCE(SUM(LENGTH(r.content)), 0) AS bytes
         FROM pi_documents d
         JOIN pi_document_revisions r ON r.document_id = d.id
        WHERE d.kind = 'pi.codemode.journal'
          AND d.scope_kind = 'task'
          AND d.owner_id = ?1
          AND d.retired_at IS NULL`,
      taskId,
    ).toArray()[0];
    return Number(row?.bytes ?? 0);
  } catch {
    return 0;
  }
}

export function nestedArgsBudgetMessage(used: number, next: number): string {
  return `This script's tool arguments exceed the Worker memory budget for replay (${CODEMODE_NESTED_ARGS_BUDGET_BYTES.toLocaleString("en-US")} bytes of nested arguments; this script already holds ${used.toLocaleString("en-US")} and the next call adds ${next.toLocaleString("en-US")}). Write fewer files per script, or use fs.writeFile so binary data is not kept in every write call.`;
}

export function journalRecoveryMessage(bytes: number): string {
  return `This script recorded ${bytes.toLocaleString("en-US")} bytes of fetch or file data for replay, over the ${CODEMODE_JOURNAL_RECOVERY_BYTES.toLocaleString("en-US")} byte recovery budget. The Worker isolate has 128 MiB and recovery copies that journal. Write fewer files per script, or fetch and write large files in smaller batches.`;
}

export function spillIfLarge(
  store: CodemodeReplayBlobStore,
  taskId: number,
  callId: number,
  slot: ReplayBlobSlot,
  value: unknown,
): unknown {
  if (jsonBytes(value) <= CODEMODE_REPLAY_SPILL_BYTES) return value;
  store.put(taskId, callId, slot, JSON.stringify(value));
  return replayBlobStub(callId);
}

export function hydrateBlob(
  store: CodemodeReplayBlobStore,
  taskId: number,
  slot: ReplayBlobSlot,
  value: unknown,
): unknown {
  const callId = replayBlobCallId(value);
  if (callId === undefined) return value;
  const payload = store.get(taskId, callId, slot);
  if (payload === undefined) {
    throw new Error("Codemode replay data expired. Run the script again.");
  }
  return JSON.parse(payload) as unknown;
}

/** Progress events copy nested arguments. Keep large write bodies out of that copy. */
export function progressNestedArgs(args: unknown): unknown {
  if (args === undefined) return {};
  const bytes = jsonBytes(args);
  return bytes <= CODEMODE_REPLAY_SPILL_BYTES ? args : { truncated: true, bytes };
}
