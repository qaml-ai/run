import * as Effect from "effect/Effect";
import { NotFoundError, toApiError } from "../effect/errors.ts";
import type { AgentDO } from "../agent-do.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError, type AgentConfig, type Env, type StoredMessage } from "../types.ts";

/** runtime_kv `import_source:<sourceAgentId>`: how far `importHistory` got appending that source agent's history. */
interface SourceImportProgress {
  state: "pending" | "done";
  /** The last source seq appended; null before the first chunk. */
  lastSeq: number | null;
  /** The source's compaction summary is in. */
  compacted: boolean;
  /** This agent's message count after the last recorded chunk; null before the append started. */
  count: number | null;
}

/**
 * Splits messages exactly as `PiAgentEngine.importV1Messages` batches them (100 rows or 2 MB, never before a tool
 * result), so each chunk passed to it commits in one transaction.
 */
function importChunks(messages: readonly StoredMessage[]): StoredMessage[][] {
  const chunks: StoredMessage[][] = [];
  let current: StoredMessage[] = [];
  let bytes = 0;
  for (const msg of messages) {
    const size = JSON.stringify(msg.content ?? {}).length;
    if (current.length > 0 && msg.role !== "tool" && (current.length >= 100 || bytes + size > 2 * 1024 * 1024)) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(msg);
    bytes += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export interface ImportHistoryInput {
  messages?: StoredMessage[];
  append?: boolean;
  compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
  appendFromAgentId?: string | null;
}

export interface ImportHistoryResult {
  imported: number;
  appendedFromSource: number;
  alreadyImported: boolean;
  messageCount: number;
  sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null;
}

interface ImportHost {
  env: Env;
  sql(): SqlStorage;
  engine(): PiAgentEngine;
  source(id: string): Pick<AgentDO, "getHistory">;
}

export class AgentHistoryImport {
  private readonly host: ImportHost;

  constructor(host: ImportHost) {
    this.host = host;
  }

  run(cfg: AgentConfig, body: ImportHistoryInput): Promise<ImportHistoryResult> {
    return Effect.runPromise(this.importHistory(cfg, body).pipe(Effect.mapError(toApiError)));
  }

  /**
   * The source half of `importHistory` is tracked in runtime_kv under `import_source:<sourceAgentId>`, apart from the
   * supplied messages: `pending` once this agent has committed to appending that source, with the last source seq
   * appended and the destination message count after it; `done` when the whole source is in. A retry finishes a
   * pending append from where it stopped and never appends a done one again.
   */
  private readonly importHistory = Effect.fn("AgentHistory.import")(function*(
    this: AgentHistoryImport, cfg: AgentConfig, body: ImportHistoryInput,
  ): Effect.fn.Return<ImportHistoryResult, NotFoundError> {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const engine = this.host.engine();

    // Resolve the source before anything is written: an unknown source is a 404 with this agent unchanged.
    const sourceRef = body.appendFromAgentId?.trim();
    let sourceId: string | null = null;
    if (sourceRef && sourceRef !== cfg.id && sourceRef !== cfg.key) {
      const sourceEntry = yield* Effect.promise(() => getTenantStub(this.host.env, cfg.tenantId).resolveAgent(sourceRef));
      if (!sourceEntry) {
        return yield* new NotFoundError({ code: "not_found", message: `Source agent '${sourceRef}' not found` });
      }
      if (sourceEntry.id !== cfg.id) sourceId = sourceEntry.id;
    }

    const sourceKey = sourceId ? `import_source:${sourceId}` : null;
    let progress = sourceKey ? this.readSourceImport(sourceKey) : null;
    const sourceOnly = messages.length === 0 && !body.compaction;
    if (sourceKey && !progress) {
      // This call writes fresh history (an empty agent, append: true or a source-only call), so it owns the source
      // append from here on. A non-append import onto existing history leaves it untracked (see below).
      const existing = (yield* Effect.promise(() => engine.getMessageCount())) ?? 0;
      if (sourceOnly || body.append || existing === 0) {
        progress = { state: "pending", lastSeq: null, compacted: false, count: null };
        this.writeSourceImport(sourceKey, progress);
      }
    }

    const first = !sourceOnly || !body.appendFromAgentId
      ? yield* Effect.promise(() => engine.importV1Messages(cfg, messages, {
          append: Boolean(body.append),
          compaction: body.compaction ?? null,
        }))
      : {
          imported: 0,
          alreadyImported: false,
          messageCount: (yield* Effect.promise(() => engine.getMessageCount())) ?? 0,
        };

    let appendedFromSource = 0;
    let messageCount = first.messageCount;
    let sourceAppend: "appended" | "already_appended" | "skipped_existing_history" | null = null;
    if (sourceId && sourceKey) {
      if (!progress) {
        // History was here before this call and nothing records an append from this source: appending now could
        // duplicate one an earlier import made, so it is reported, not done. `append: true` appends it explicitly.
        sourceAppend = "skipped_existing_history";
      } else if (progress.state === "done") {
        sourceAppend = "already_appended";
      } else {
        const out = yield* Effect.promise(() => this.appendSourceHistory(cfg, sourceId, sourceKey, progress, messageCount));
        appendedFromSource = out.imported;
        messageCount = out.messageCount;
        sourceAppend = "appended";
      }
    }

    return {
      imported: first.imported,
      appendedFromSource,
      alreadyImported: first.alreadyImported,
      messageCount,
      sourceAppend,
    };
  });

  private readSourceImport(key: string): SourceImportProgress | null {
    const row = this.host.sql().exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, key).toArray()[0];
    return row ? (JSON.parse(row.v) as SourceImportProgress) : null;
  }

  private writeSourceImport(key: string, progress: SourceImportProgress): void {
    this.host.sql().exec(
      `INSERT INTO runtime_kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      key,
      JSON.stringify(progress),
    );
  }

  /**
   * Appends the source agent's history after `progress.lastSeq`, one single-commit chunk at a time, recording the
   * progress after each. A retry resumes after the last recorded chunk; if this agent's message count no longer
   * matches the recorded one (a chunk committed but its progress was not recorded, or a run added turns), it stops
   * with 409 rather than risk appending a message twice.
   */
  private async appendSourceHistory(
    cfg: AgentConfig,
    sourceId: string,
    key: string,
    progress: SourceImportProgress,
    currentCount: number,
  ): Promise<{ imported: number; messageCount: number }> {
    if (progress.count !== null && progress.count !== currentCount) {
      throw new ApiError(
        409,
        "import_source_conflict",
        `This agent has ${currentCount} messages but the interrupted append from source agent '${sourceId}' recorded ${progress.count}; it cannot be resumed without duplicating messages`,
      );
    }
    const engine = this.host.engine();
    const sourceStub = this.host.source(sourceId);
    const collected: StoredMessage[] = [];
    let sourceCompaction: { id: string; upToSeq: number; summary: string } | null = null;
    let after = 0;
    for (let pageIdx = 0; pageIdx < 200; pageIdx++) {
      const page = await sourceStub.getHistory({ after, limit: 500 });
      if (page.compaction) sourceCompaction = page.compaction;
      if (!page.messages.length) break;
      for (const m of page.messages) {
        collected.push({
          seq: m.seq,
          // Source run rows live in the source AgentDO's `runs` table; clear runId so readers never 404 looking up source runs on this DO.
          runId: null,
          role: m.role,
          content: m.content as StoredMessage["content"],
          tokensEst: m.tokensEst,
          createdAt: m.createdAt,
        });
      }
      if (page.nextAfter <= after || page.messages.length < 500) break;
      after = page.nextAfter;
    }

    let imported = 0;
    let messageCount = currentCount;
    const state: SourceImportProgress = { ...progress, count: currentCount };
    this.writeSourceImport(key, state);
    const remaining = state.lastSeq === null ? collected : collected.filter((m) => m.seq > state.lastSeq!);
    const commit = async (chunk: StoredMessage[], compaction: { id: string; upToSeq: number; summary: string; createdAt: number } | null) => {
      const res = await engine.importV1Messages(cfg, chunk, { append: true, compaction });
      imported += res.imported;
      messageCount = res.messageCount;
      if (chunk.length) state.lastSeq = chunk[chunk.length - 1]!.seq;
      if (compaction) state.compacted = true;
      state.count = res.messageCount;
      this.writeSourceImport(key, state);
    };
    if (collected.length > 0) {
      const upTo = sourceCompaction?.upToSeq;
      const before = upTo === undefined ? remaining : remaining.filter((m) => m.seq <= upTo);
      for (const chunk of importChunks(before)) await commit(chunk, null);
      if (sourceCompaction && !state.compacted) {
        const afterCompaction = remaining.filter((m) => m.seq > sourceCompaction!.upToSeq);
        const lastBefore = collected.filter((m) => m.seq <= sourceCompaction!.upToSeq).at(-1);
        const chunks = importChunks(afterCompaction);
        await commit(chunks[0] ?? [], {
          id: sourceCompaction.id,
          upToSeq: sourceCompaction.upToSeq,
          summary: sourceCompaction.summary,
          createdAt: lastBefore?.createdAt ?? afterCompaction[0]?.createdAt ?? Date.now(),
        });
        for (const chunk of chunks.slice(1)) await commit(chunk, null);
      } else if (sourceCompaction) {
        for (const chunk of importChunks(remaining.filter((m) => m.seq > sourceCompaction!.upToSeq))) await commit(chunk, null);
      }
    }
    this.writeSourceImport(key, { ...state, state: "done" });
    return { imported, messageCount };
  }
}
