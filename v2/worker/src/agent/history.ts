// AgentDO history: import, reads, compaction, reset and fork.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import { asyncCallsExist } from "./async-tools.ts";
import { closeForReset } from "../pi/async-tool-calls.ts";
import type { Agent } from "./context.ts";
import { CamelFsClient, resolveForkSourceCommit } from "../camelfs.ts";
import { mintAgentToken, randomId, sealSecret, vaultKeys } from "../crypto.ts";
import type { ForkPage } from "../pi/agent-engine.ts";
import { importChunks } from "../pi/migrate.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, type AgentConfig, type StoredMessage } from "../types.ts";
import { startAgentDeletion } from "../agent-deletion.ts";
import { type SourceImportProgress, getAgentStub } from "./shared.ts";
import { assertNotDeleting } from "./deletion.ts";
import { trackAuxiliaryWork } from "./maintenance.ts";
import { configForRpc } from "./storage.ts";

export interface ImportHistoryBody {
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

export { importChunks };

export async function importHistory(t: Agent, body: ImportHistoryBody): Promise<ImportHistoryResult> {
  assertNotDeleting(t);
  t.ensureSql();
  const cfg = t.requireConfig();
  const pending =
    t.ctx.storage.sql
      .exec("SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1")
      .toArray().length > 0;
  if (t.destroying || t.activeRunId || t.queueDrain || t.inputResumeWork || pending) {
    throw new ApiError(409, "agent_busy", "The agent has work in progress");
  }

  if (t.importingHistory) {
    throw new ApiError(409, "agent_busy", "Another history import is in progress on this agent");
  }
  t.importingHistory = true;
  try {
    return await importHistoryLocked(t, cfg, body);
  } finally {
    t.importingHistory = false;
  }
}

/**
 * The source half of `importHistory` is tracked in runtime_kv under `import_source:<sourceAgentId>`, apart from the
 * supplied messages: `pending` once this agent has committed to appending that source, with the last source seq
 * appended and the destination message count after it; `done` when the whole source is in. A retry finishes a
 * pending append from where it stopped and never appends a done one again.
 */
export async function importHistoryLocked(t: Agent, cfg: AgentConfig, body: ImportHistoryBody): Promise<ImportHistoryResult> {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const engine = t.ensurePiEngine();

  // Resolve the source before anything is written: an unknown source is a 404 with this agent unchanged.
  const sourceRef = body.appendFromAgentId?.trim();
  let sourceId: string | null = null;
  if (sourceRef && sourceRef !== cfg.id && sourceRef !== cfg.key) {
    const sourceEntry = await getTenantStub(t.env, cfg.tenantId).resolveAgent(sourceRef);
    if (!sourceEntry) {
      throw new ApiError(404, "not_found", `Source agent '${sourceRef}' not found`);
    }
    if (sourceEntry.id !== cfg.id) sourceId = sourceEntry.id;
  }

  const sourceKey = sourceId ? `import_source:${sourceId}` : null;
  let progress = sourceKey ? readSourceImport(t, sourceKey) : null;
  const sourceOnly = messages.length === 0 && !body.compaction;
  if (sourceKey && !progress) {
    // This call writes fresh history (an empty agent, append: true or a source-only call), so it owns the source
    // append from here on. A non-append import onto existing history leaves it untracked (see below).
    const existing = (await engine.getMessageCount()) ?? 0;
    if (sourceOnly || body.append || existing === 0) {
      progress = { state: "pending", lastSeq: null, compacted: false, count: null };
      writeSourceImport(t, sourceKey, progress);
    }
  }

  const first = !sourceOnly || !body.appendFromAgentId
    ? await engine.importV1Messages(cfg, messages, {
        append: Boolean(body.append),
        compaction: body.compaction ?? null,
      })
    : {
        imported: 0,
        alreadyImported: false,
        messageCount: (await engine.getMessageCount()) ?? 0,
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
      const out = await appendSourceHistory(t, cfg, sourceId, sourceKey, progress, messageCount);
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
}

/** The run count and up to two distinct run actors (null for a run with none): who has talked to this agent. */
export async function getRunActors(t: Agent): Promise<{ runs: number; actors: Array<string | null> }> {
  t.ensureSql();
  const runs = Number(t.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM runs").one().n);
  const actors = t.ctx.storage.sql
    .exec<{ actor: string | null }>("SELECT DISTINCT actor FROM runs LIMIT 2")
    .toArray()
    .map(row => row.actor);
  return { runs, actors };
}

export function readSourceImport(t: Agent, key: string): SourceImportProgress | null {
  const row = t.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, key).toArray()[0];
  return row ? (JSON.parse(row.v) as SourceImportProgress) : null;
}

export function writeSourceImport(t: Agent, key: string, progress: SourceImportProgress): void {
  t.ctx.storage.sql.exec(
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
export async function appendSourceHistory(t: Agent, cfg: AgentConfig, sourceId: string, key: string, progress: SourceImportProgress, currentCount: number): Promise<{ imported: number; messageCount: number }> {
  if (progress.count !== null && progress.count !== currentCount) {
    throw new ApiError(
      409,
      "import_source_conflict",
      `This agent has ${currentCount} messages but the interrupted append from source agent '${sourceId}' recorded ${progress.count}; it cannot be resumed without duplicating messages`,
    );
  }
  const engine = t.ensurePiEngine();
  const sourceStub = getAgentStub(t.env, sourceId);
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
  writeSourceImport(t, key, state);
  const remaining = state.lastSeq === null ? collected : collected.filter((m) => m.seq > state.lastSeq!);
  const commit = async (chunk: StoredMessage[], compaction: { id: string; upToSeq: number; summary: string; createdAt: number } | null) => {
    const res = await engine.importV1Messages(cfg, chunk, { append: true, compaction });
    imported += res.imported;
    messageCount = res.messageCount;
    if (chunk.length) state.lastSeq = chunk[chunk.length - 1]!.seq;
    if (compaction) state.compacted = true;
    state.count = res.messageCount;
    writeSourceImport(t, key, state);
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
  writeSourceImport(t, key, { ...state, state: "done" });
  return { imported, messageCount };
}

export async function getHistory(t: Agent, opts?: { after?: number; before?: number; limit?: number; usage?: boolean }): Promise<{
    messages: Array<{
      seq: number;
      runId: string | null;
      role: StoredMessage["role"];
      content: Record<string, unknown>;
      tokensEst: number;
      createdAt: number;
    }>;
    compaction: { id: string; upToSeq: number; summary: string } | null;
    nextAfter: number;
    nextBefore?: number | null;
  }> {
  t.ensureSql();
  const piHistory = await t.ensurePiEngine().getHistory(opts);
  if (piHistory !== null) return piHistory;
  const after = Math.max(0, Number(opts?.after ?? 0));
  return {
    messages: [],
    compaction: null,
    nextAfter: after,
    ...(opts?.before !== undefined ? { nextBefore: null } : {}),
  };
}

export async function compactHistory(t: Agent, body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ summary: string; upToSeq: number; compactedCount: number }> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  return trackAuxiliaryWork(t, () => t.ensurePiEngine().compactHistory(body));
}

export async function resetContext(t: Agent, body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ ok: true; upToSeq: number; summary: string }> {
  t.ensureSql();
  const res = await t.ensurePiEngine().resetContext(body);
  // The async tool calls leave the model's context with it: nothing about them is delivered afterwards.
  if (asyncCallsExist(t)) closeForReset(t.ctx.storage.sql);
  return res;
}

export async function forkAgent(t: Agent, body?: {
    key?: string;
    atSeq?: number;
    atCommit?: string;
    forkRepo?: boolean;
    instructions?: string;
    toolIdentity?: AgentConfig["toolIdentity"];
  }): Promise<{
    id: string;
    key: string;
    agentToken: string;
    repoId: string | null;
    lineage: string | null;
    branch: string;
    commit: string;
    forkedFrom: { agentId: string; atSeq: number; atCommit?: string };
  }> {
  assertNotDeleting(t);
  t.ensureSql();
  const sourceCfg = t.requireConfig();
  const tenantStub = getTenantStub(t.env, sourceCfg.tenantId);

  const activeRow = t.ctx.storage.sql
    .exec<{ id: string }>(
      "SELECT id FROM runs WHERE status IN ('running', 'input_required') ORDER BY started_at DESC LIMIT 1",
    )
    .toArray()[0];
  const activeRunId = t.activeRunId ?? activeRow?.id ?? null;

  const forkPlan = await t.ensurePiEngine().planFork(body?.atSeq, activeRunId);
  const { targetSeq, repoCommit } = forkPlan;

  const explicitAtCommit = body?.atCommit?.trim() || undefined;
  const resolvedAtCommit =
    explicitAtCommit ?? (body?.atSeq !== undefined ? (repoCommit ?? undefined) : undefined);

  const newKey =
    body?.key?.trim() || `${sourceCfg.key}-fork-${randomId("f", 3).slice(2)}`;
  const existingWithKey = await tenantStub.resolveAgent(newKey);
  if (existingWithKey) {
    throw new ApiError(409, "conflict", `Agent with key '${newKey}' already exists`);
  }

  const followsDefault = requestsDefaultModel(sourceCfg.model);
  const model = followsDefault ? (await t.ensurePiEngine().resolveDefaultConfig(sourceCfg)).model : sourceCfg.model;
  let forkedRepoId: string | null = null;
  let forkedLineage: string | null = null;
  let forkedBranch = sourceCfg.branch || "refs/heads/main";
  let forkedCommit = "";

  const shouldForkRepo = body?.forkRepo !== false;
  const sourceLineage = shouldForkRepo
    ? (sourceCfg.lineage ??
      (sourceCfg.repoId ? (await tenantStub.getRepo(sourceCfg.repoId)).lineage : null))
    : null;

  if (sourceLineage) {
    const cfs = new CamelFsClient(t.env, sourceCfg.tenantId);
    const forkedLin = await cfs.forkLineage(sourceLineage, {
      sourceRef: sourceCfg.branch,
      ...(resolvedAtCommit ? { atCommit: resolvedAtCommit } : {}),
    });
    const sourceCommit = await resolveForkSourceCommit(cfs, sourceLineage, sourceCfg.branch, forkedLin, resolvedAtCommit);
    const repoRec = await tenantStub.createRepo({
      name: `${newKey}-repo`,
      existingLineage: forkedLin.lineage,
      defaultRef: forkedLin.ref,
      commit: forkedLin.commit,
      forkedFrom: {
        repoId: sourceCfg.repoId ?? null,
        lineage: sourceLineage,
        sourceRef: sourceCfg.branch,
        atCommit: sourceCommit,
        source: "agent",
        actor: `agent:${sourceCfg.id}`,
      },
    });
    forkedRepoId = repoRec.repoId;
    forkedLineage = repoRec.lineage;
    forkedBranch = repoRec.defaultRef;
    forkedCommit = repoRec.commit;
  }

  const newAgentId = randomId("agt", 8);
  const { token: agentToken, tokenHash } = await mintAgentToken(
    sourceCfg.tenantId,
    newAgentId,
  );
  const sealedToken = await sealSecret(agentToken, vaultKeys(t.env));
  const now = Date.now();

  await tenantStub.upsertAgentIndex({
    id: newAgentId,
    key: newKey,
    tokenHash,
    sealedToken,
    model: sourceCfg.model,
    keyScope: sourceCfg.keyScope,
    repoId: forkedRepoId,
    branch: forkedBranch,
    definitionSlug: sourceCfg.definition ?? null,
  });

  // Header values travel opened (the child may still run code from before sealing) and the child seals its own.
  // GitHub repos are not carried over: their sealed tokens belong to the source agent (one owner per token row). The
  // fork's workspace keeps the clones; attaching them again (`githubRepos`) gives the fork tokens of its own.
  // Every github binding stays with its owner, a Managed Agents session's included (its tokens are the session's).
  const { githubRepos: _sourceRepos, ...sourceRest } = await configForRpc(t, sourceCfg);
  const forkSecrets = (sourceRest.egressSecrets ?? []).filter((b) => b.kind !== "github");
  const forkedConfig: AgentConfig = {
    ...sourceRest,
    ...(sourceRest.egressSecrets ? { egressSecrets: forkSecrets.length ? forkSecrets : undefined } : {}),
    model,
    id: newAgentId,
    key: newKey,
    engine: "pi",
    language: sourceCfg.language ?? null,
    ...(body?.instructions !== undefined ? { instructions: body.instructions } : {}),
    ...(body?.toolIdentity !== undefined ? { toolIdentity: body.toolIdentity } : {}),
    repoId: forkedRepoId,
    lineage: forkedLineage,
    branch: forkedBranch,
    createdAt: now,
    updatedAt: now,
  };

  // The history streams into the forked DO one bounded page per RPC; the whole conversation is
  // never in this DO's memory or in one RPC payload.
  const forkedStub = getAgentStub(t.env, newAgentId);
  try {
    let pending: ForkPage | null = null;
    let first = true;
    for await (const page of t.ensurePiEngine().exportForkPages(forkPlan)) {
      if (pending) {
        await forkedStub.seedFork({ config: forkedConfig, followsDefault, piEntries: pending.entries, entryMeta: pending.entryMeta, page: { first, last: false } });
        first = false;
      }
      pending = page;
    }
    await forkedStub.seedFork({
      config: forkedConfig,
      followsDefault,
      piEntries: pending?.entries ?? [],
      entryMeta: pending?.entryMeta ?? [],
      page: { first, last: true },
    });
  } catch (error) {
    // A half-seeded child must not be served: it carries `fork_seeding` until its last page
    // commits, and is removed here (best effort, each step independent).
    await startAgentDeletion(t.env, { tenantId: sourceCfg.tenantId, agentId: newAgentId }).catch(() => {});
    await tenantStub.deleteAgentIndex(newAgentId).catch(() => {});
    if (forkedRepoId) await tenantStub.deleteRepo(forkedRepoId).catch(() => {});
    throw error;
  }

  return {
    id: newAgentId,
    key: newKey,
    agentToken,
    repoId: forkedRepoId,
    lineage: forkedLineage,
    branch: forkedBranch,
    commit: forkedCommit,
    forkedFrom: {
      agentId: sourceCfg.id,
      atSeq: targetSeq,
      ...(resolvedAtCommit ? { atCommit: resolvedAtCommit } : {}),
    },
  };
}

export async function searchTranscript(
  t: Agent,
  args: { query: string; limit?: number; role?: string; after?: string; before?: string },
) {
  assertNotDeleting(t);
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg || cfg.history?.enabled === false) {
    return { hits: [], coverage: { scannedThrough: 0, newest: 0 } };
  }
  return t.ensurePiEngine().searchTranscript(args);
}

export async function readTranscript(
  t: Agent,
  args: { position?: number; runId?: string; before?: number; limit?: number; maxCharsPerMessage?: number },
): Promise<string> {
  assertNotDeleting(t);
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg) throw new ApiError(404, "agent_not_found", "Agent not initialized");
  return t.ensurePiEngine().readTranscript(args);
}
