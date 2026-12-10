import app, {
  CamelfsLineageDO as RuntimeCamelfsLineageDO,
  TenantDO as RuntimeTenantDO,
} from "../../worker/src/index.ts";
import type { CamelFsWriteRequest } from "../../worker/src/camelfs.ts";
import { bytesToBase64, DEFAULT_FILE_MODE, DEFAULT_REF, hashObject } from "../../worker/src/camelfs/objects.ts";
import type { ContainerDeltaResponse } from "../../worker/src/camelfs/delta-wire.ts";
import type { EmitRepoEventsResult, SealedRepoEvent } from "../../worker/src/camelfs/repo-events.ts";
import { TENANT_WEBHOOK_OUTBOX_JOB } from "../../worker/src/tenant/shared.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

interface TestRpcFault {
  mode: "missing_method" | "throw" | "hang";
  remaining?: number;
  delayMs?: number;
}

/**
 * Runtime `CamelfsLineageDO` plus test-only hooks for shortening coalescing/TTL/retry windows in KV, injecting
 * TenantDO RPC faults, driving synthetic VM delta commits (`commitStagedDeltaLocked`), resetting isolates, waking
 * alarms, inspecting state/signals, and injecting corrupt outbox rows.
 */
const TEST_TIMING_KEYS = [
  "test:coalesce_ms",
  "test:coalesce_max_ms",
  "test:no_sub_ttl_ms",
  "test:missing_retry_ms",
  "test:missing_max_age_ms",
  "test:handoff_timeout_ms",
  "test:delete_flush_timeout_ms",
];

export class CamelfsLineageDO extends RuntimeCamelfsLineageDO {
  protected override repoEventMs(index: number): number {
    return this.ctx.storage.kv.get<number>(TEST_TIMING_KEYS[index]) ?? super.repoEventMs(index);
  }

  protected override async deliverRepoEventsToTenant(
    tenantId: string,
    events: SealedRepoEvent[],
  ): Promise<EmitRepoEventsResult> {
    const calls = Number(this.ctx.storage.kv.get<number>("test:tenant_rpc_calls") ?? 0);
    this.ctx.storage.kv.put("test:tenant_rpc_calls", calls + 1);
    const fault = this.ctx.storage.kv.get<TestRpcFault>("test:tenant_rpc_fault");
    if (fault && (fault.remaining === undefined || fault.remaining > 0)) {
      if (fault.remaining !== undefined) {
        if (fault.remaining <= 1) this.ctx.storage.kv.delete("test:tenant_rpc_fault");
        else this.ctx.storage.kv.put("test:tenant_rpc_fault", { ...fault, remaining: fault.remaining - 1 });
      }
      if (fault.mode === "hang") {
        await new Promise((r) => setTimeout(r, fault.delayMs ?? 5_000));
        throw new Error("injected hung TenantDO RPC");
      }
      if (fault.mode === "missing_method") {
        throw new Error('The RPC receiver does not implement the method "emitRepoEvents".');
      }
      throw new Error("injected TenantDO RPC failure");
    }
    return super.deliverRepoEventsToTenant(tenantId, events);
  }

  protected override recordRepoEventCriticalSignal(tenantId: string, detail: string): void {
    const existing = this.ctx.storage.kv.get<Array<{ tenantId: string; detail: string }>>("test:critical_signals") ?? [];
    existing.push({ tenantId, detail });
    this.ctx.storage.kv.put("test:critical_signals", existing);
    super.recordRepoEventCriticalSignal(tenantId, detail);
  }

  testSetCoalesce(coalesceMs: number, maxWaitMs: number): void {
    this.ctx.storage.kv.put("test:coalesce_ms", coalesceMs);
    this.ctx.storage.kv.put("test:coalesce_max_ms", maxWaitMs);
  }

  testSetNoSubscriberTtl(ttlMs: number): void {
    this.ctx.storage.kv.put("test:no_sub_ttl_ms", ttlMs);
  }

  testExpireNoSubscriberTtl(): void {
    this.ctx.storage.kv.delete("repo_events_off_until:checkpoint");
    this.ctx.storage.kv.delete("repo_events_off_until:restored");
    this.ctx.storage.kv.delete("repo_events_off_until");
  }

  testSetTenantRpcFault(
    fault: TestRpcFault | null,
    timings?: { retryMs?: number; maxAgeMs?: number; handoffTimeoutMs?: number; deleteFlushTimeoutMs?: number },
  ): void {
    if (fault === null) this.ctx.storage.kv.delete("test:tenant_rpc_fault");
    else this.ctx.storage.kv.put("test:tenant_rpc_fault", fault);
    if (timings?.retryMs !== undefined) this.ctx.storage.kv.put("test:missing_retry_ms", timings.retryMs);
    if (timings?.maxAgeMs !== undefined) this.ctx.storage.kv.put("test:missing_max_age_ms", timings.maxAgeMs);
    if (timings?.handoffTimeoutMs !== undefined) this.ctx.storage.kv.put("test:handoff_timeout_ms", timings.handoffTimeoutMs);
    if (timings?.deleteFlushTimeoutMs !== undefined) this.ctx.storage.kv.put("test:delete_flush_timeout_ms", timings.deleteFlushTimeoutMs);
  }

  async testClearAlarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
  }

  testSetCheckpointMute(ttlMs: number | null): void {
    if (ttlMs === null) this.ctx.storage.kv.delete("repo_events_off_until:checkpoint");
    else this.ctx.storage.kv.put("repo_events_off_until:checkpoint", Date.now() + ttlMs);
  }

  async testGetRepoEventsMeta(): Promise<{
    mode: string | null;
    offUntilCheckpoint: number | null;
    offUntilRestored: number | null;
    handoffBlockedUntil: number | null;
    alarm: number | null;
    rpcCalls: number;
    criticalSignals: Array<{ tenantId: string; detail: string }>;
  }> {
    return {
      mode: this.ctx.storage.kv.get<string>("repo_events") ?? null,
      offUntilCheckpoint: this.ctx.storage.kv.get<number>("repo_events_off_until:checkpoint") ?? null,
      offUntilRestored: this.ctx.storage.kv.get<number>("repo_events_off_until:restored") ?? null,
      handoffBlockedUntil: this.ctx.storage.kv.get<number>("repo_events_handoff_blocked_until") ?? null,
      alarm: await this.ctx.storage.getAlarm(),
      rpcCalls: Number(this.ctx.storage.kv.get<number>("test:tenant_rpc_calls") ?? 0),
      criticalSignals: this.ctx.storage.kv.get<Array<{ tenantId: string; detail: string }>>("test:critical_signals") ?? [],
    };
  }

  protected override async vmDaemon<T>(vmId: string, path: string, payload: unknown): Promise<T> {
    if (!vmId.startsWith("vm_mock_")) return super.vmDaemon<T>(vmId, path, payload);
    if (path === "/exec") {
      const key = `test:mock_exec:${vmId}`;
      const delta = this.ctx.storage.kv.get<ContainerDeltaResponse>(key);
      this.ctx.storage.kv.delete(key);
      return {
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        cwd: "/workspace",
        timedOut: false,
        ...(delta ? { delta } : {}),
      } as T;
    }
    if (path === "/check_delta") return { stale: [], unknown: [] } as T;
    if (path === "/ack_delta") return { acked: 1, unknown: 0 } as T;
    if (path === "/apply_ops" || path === "/apply_blob_ops") return { ok: true } as T;
    throw new Error(`unhandled mock vmDaemon route: ${path}`);
  }

  protected override async collectDeltaChunk(vmId: string, afterPath: string): Promise<ContainerDeltaResponse> {
    if (!vmId.startsWith("vm_mock_")) return super.collectDeltaChunk(vmId, afterPath);
    const key = `test:mock_collect:${vmId}`;
    const delta = this.ctx.storage.kv.get<ContainerDeltaResponse>(key);
    this.ctx.storage.kv.delete(key);
    return delta ?? { puts: [], deletes: [], deltaId: `delta_empty_${Date.now()}` };
  }

  protected override async stopVmContainer(
    vmId: string,
    mode: "destroy" | "unmount_and_destroy" | "strict" | "strict_tolerate_unavailable",
    logLabel: string,
  ): Promise<void> {
    if (vmId.startsWith("vm_mock_")) return;
    return super.stopVmContainer(vmId, mode, logLabel);
  }

  async testExecVmDelta(input: {
    holder: string;
    ref?: string;
    command?: string;
    path: string;
    content: string;
  }) {
    const refName = (input.ref ?? "").trim() || DEFAULT_REF;
    const lease = await this.leaseRef({ ref: refName, holder: input.holder, ttlMs: 600_000 });
    const vmId = `vm_mock_${refName.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO vms (vm_id, ref, holder, lease_epoch, state, head_commit, vcpus, memory_mib, idle_timeout_s, created_at, last_active_at, lease_expires_at, root_users)
       VALUES (?, ?, ?, ?, 'running', ?, 2, 1024, 60, ?, ?, ?, 1)`,
      vmId,
      refName,
      input.holder,
      lease.epoch,
      lease.commit,
      now,
      now,
      lease.expiresAt,
    );
    const bytes = new TextEncoder().encode(input.content);
    this.ctx.storage.kv.put<ContainerDeltaResponse>(`test:mock_exec:${vmId}`, {
      puts: [{ path: input.path, mode: DEFAULT_FILE_MODE, base64: bytesToBase64(bytes) }],
      deletes: [],
      deltaId: `delta_exec_${now}_${Math.random().toString(36).slice(2, 8)}`,
    });
    const execResult = await this.execVm(vmId, {
      execId: `exec_${now}_${Math.random().toString(36).slice(2, 8)}`,
      command: input.command ?? `printf ok > ${input.path}`,
    });
    return { vmId, execResult };
  }

  async testStopVmWithDelta(input: { vmId: string; path: string; content: string }) {
    const bytes = new TextEncoder().encode(input.content);
    const now = Date.now();
    this.ctx.storage.kv.put<ContainerDeltaResponse>(`test:mock_collect:${input.vmId}`, {
      puts: [{ path: input.path, mode: DEFAULT_FILE_MODE, base64: bytesToBase64(bytes) }],
      deletes: [],
      deltaId: `delta_stop_${now}_${Math.random().toString(36).slice(2, 8)}`,
    });
    return this.stopVm(input.vmId);
  }

  testInjectReadyEvents(count: number): { inserted: number; eventIds: string[] } {
    const meta = this.ctx.storage.sql
      .exec<{ lineage: string; tenant_id: string }>(`SELECT lineage, tenant_id FROM lineage_meta WHERE id = 1 LIMIT 1`)
      .toArray()[0];
    if (!meta) throw new Error("missing lineage_meta");
    let seq = this.ctx.storage.kv.get<number>("repo_event_seq") ?? 100;
    const now = Date.now();
    const eventIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const curSeq = seq++;
      const commit = curSeq.toString(16).padStart(64, "a");
      const eventId = `evt_repo_chk_${meta.lineage}_${curSeq}_${commit.slice(0, 12)}`;
      const sealed: SealedRepoEvent = {
        eventId,
        eventType: "repo.checkpoint",
        tenantId: meta.tenant_id,
        lineage: meta.lineage,
        createdAt: now,
        data: {
          lineage: meta.lineage,
          tenantId: meta.tenant_id,
          ref: DEFAULT_REF,
          commit,
          parentCommit: null,
          commitCount: 1,
          seq: curSeq,
          source: "api",
          changes: { added: 1, modified: 0, deleted: 0 },
          coalesced: false,
        },
      };
      this.ctx.storage.kv.put(`re:r:${String(curSeq).padStart(10, "0")}:${eventId}`, {
        o: now,
        at: 0,
        n: 0,
        e: sealed,
      });
      eventIds.push(eventId);
    }
    this.ctx.storage.kv.put("repo_event_seq", seq);
    this.ctx.storage.kv.delete("repo_event_next_at");
    return { inserted: count, eventIds };
  }

  async testCommitVmDelta(input: {
    holder: string;
    ref?: string;
    path: string;
    content: string;
    author?: string;
    message?: string;
    eventSource?: "agent" | "auto_checkpoint";
  }) {
    const refName = (input.ref ?? "").trim() || DEFAULT_REF;
    const refRow = this.ctx.storage.sql
      .exec<{ commit_hash: string; lease_epoch: number }>(
        "SELECT commit_hash, lease_epoch FROM refs WHERE name = ? LIMIT 1",
        refName,
      )
      .toArray()[0];
    if (!refRow) throw new Error(`missing ref ${refName}`);

    const vmId = `vm_test_${refName}`;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO vms (vm_id, ref, holder, lease_epoch, state, head_commit, vcpus, memory_mib, idle_timeout_s, created_at, last_active_at, lease_expires_at)
       VALUES (?, ?, ?, ?, 'running', ?, 2, 1024, 60, ?, ?, ?)`,
      vmId,
      refName,
      input.holder,
      Number(refRow.lease_epoch),
      refRow.commit_hash,
      now,
      now,
      now + 600_000,
    );

    const bytes = new TextEncoder().encode(input.content);
    const hash = await hashObject("blob", bytes);
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)",
      hash,
      bytes,
      bytes.byteLength,
      now,
    );
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)",
      hash,
      bytes,
      now,
    );
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO blob_index (hash) VALUES (?)", hash);

    return this.commitStagedDeltaLocked(
      vmId,
      input.author ?? `agent:${input.holder}`,
      input.message ?? "vm delta",
      {
        updates: [
          {
            path: input.path,
            entry: { path: input.path, type: "file", size: bytes.byteLength, mode: DEFAULT_FILE_MODE, hash },
          },
        ],
        deltaIds: [],
        chunks: 1,
        twoPhase: false,
        timing: {
          daemonCollectMs: 0,
          daemonEncodeMs: 0,
          collectWaitMs: 0,
          decodeHashMs: 0,
          admitMs: 0,
          largePutMs: 0,
          blobCopyMs: 0,
          hotWriteMs: 0,
          blobUploads: 0,
          blobParts: 0,
          files: 1,
          bytes: bytes.byteLength,
          blobs: 0,
          blobBytes: 0,
        },
        more: false,
        skipped: [],
      },
      false,
      undefined,
      input.eventSource ?? "agent",
    );
  }

  testForkInternal(sourceRef?: string) {
    return this.forkLineage({ ...(sourceRef ? { sourceRef } : {}), internal: true });
  }

  testInjectCorruptOutboxRow(rowKey = "corrupt:1"): void {
    this.ctx.storage.kv.put(`re:r:0000000000:${rowKey}`, "{not-json");
    this.ctx.storage.kv.delete("repo_event_next_at");
  }

  testReset(): void {
    this.ctx.abort("test lineage isolate reset");
  }

  testMakeRepoEventsDue(): void {
    this.ctx.storage.kv.delete("repo_events_handoff_blocked_until");
    this.ctx.storage.kv.delete("repo_event_next_at");
    for (const [k, v] of [...this.ctx.storage.kv.list<Record<string, unknown>>({ prefix: "re:" })]) {
      if (v && typeof v === "object") this.ctx.storage.kv.put(k, { ...v, at: 0 });
    }
  }

  async testWake(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }

  async testFlushRepoEvents(now?: number): Promise<void> {
    await this.flushDueRepoEvents(now);
  }

  testRepoEventOutboxRows(): Array<Record<string, SqlStorageValue>> {
    return [...this.ctx.storage.kv.list<{
      o?: number;
      at?: number;
      n?: number;
      d?: { ref?: string };
      e?: SealedRepoEvent;
    }>({ prefix: "re:" })]
      .sort((a, b) => (typeof a[1]?.o === "number" ? a[1].o : 0) - (typeof b[1]?.o === "number" ? b[1].o : 0))
      .map(([k, v]) => {
        if (k.startsWith("re:c:")) {
          const at = typeof v?.at === "number" ? v.at : 0;
          return {
            row_key: k,
            event_id: null,
            event_type: "repo.checkpoint",
            ref: v?.d?.ref ?? k.slice(5),
            status: "coalescing",
            seq: null,
            attempts: 0,
            due_at: at,
            next_attempt_at: at,
          };
        }
        const ev = v && typeof v === "object" ? v.e : undefined;
        const at = typeof v?.at === "number" ? v.at : 0;
        const seq = ev?.data && typeof ev.data.seq === "number" ? ev.data.seq : null;
        return {
          row_key: k,
          event_id: ev?.eventId ?? null,
          event_type: ev?.eventType ?? "repo.checkpoint",
          ref: ev?.data?.ref ?? DEFAULT_REF,
          status: "ready",
          seq,
          attempts: typeof v?.n === "number" ? v.n : 0,
          due_at: at,
          next_attempt_at: at,
        };
      });
  }
}

/**
 * Runtime `TenantDO` plus test-only hooks for driving `tenant_webhook_deliveries` retries via alarm and inspecting
 * queued webhook outbox rows.
 */
export class TenantDO extends RuntimeTenantDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const origPush = this.alarmJobs.push.bind(this.alarmJobs);
    this.alarmJobs.push = async (job) => {
      if (job.id === TENANT_WEBHOOK_OUTBOX_JOB) {
        const rem = Number(this.ctx.storage.kv.get<number>("test:fail_webhook_kick") ?? 0);
        if (rem > 0) {
          if (rem <= 1) this.ctx.storage.kv.delete("test:fail_webhook_kick");
          else this.ctx.storage.kv.put("test:fail_webhook_kick", rem - 1);
          throw new Error("injected webhook alarmJobs.push failure");
        }
      }
      return origPush(job);
    };
  }

  testFailNextWebhookKick(remaining: number): void {
    if (remaining <= 0) this.ctx.storage.kv.delete("test:fail_webhook_kick");
    else this.ctx.storage.kv.put("test:fail_webhook_kick", remaining);
  }

  testDelayAdmitStorageMs(ms: number): void {
    if (ms <= 0) this.ctx.storage.kv.delete("test:delay_admit_storage_ms");
    else this.ctx.storage.kv.put("test:delay_admit_storage_ms", ms);
  }

  override async admitAbuseStorage(objects: Array<{ key: string; bytes: number }>): Promise<void> {
    const delay = Number(this.ctx.storage.kv.get<number>("test:delay_admit_storage_ms") ?? 0);
    if (delay > 0) {
      this.ctx.storage.kv.delete("test:delay_admit_storage_ms");
      await new Promise((r) => setTimeout(r, delay));
    }
    return super.admitAbuseStorage(objects);
  }

  testFailFinishAbuseWrites(remaining: number): void {
    if (remaining <= 0) this.ctx.storage.kv.delete("test:fail_finish_abuse_writes");
    else this.ctx.storage.kv.put("test:fail_finish_abuse_writes", remaining);
  }

  override async beginAbuseStorageWrites(objects: Array<{ key: string; bytes: number }>): Promise<string[]> {
    const tokens = await super.beginAbuseStorageWrites(objects);
    const rem = Number(this.ctx.storage.kv.get<number>("test:fail_finish_abuse_writes") ?? 0);
    if (rem > 0 && tokens.length === 0) return ["test_abuse_reservation"];
    return tokens;
  }

  override async finishAbuseStorageWrites(tokens: string[]): Promise<void> {
    const rem = Number(this.ctx.storage.kv.get<number>("test:fail_finish_abuse_writes") ?? 0);
    if (rem > 0) {
      if (rem <= 1) this.ctx.storage.kv.delete("test:fail_finish_abuse_writes");
      else this.ctx.storage.kv.put("test:fail_finish_abuse_writes", rem - 1);
      throw new Error("injected finishAbuseStorageWrites failure");
    }
    return super.finishAbuseStorageWrites(tokens);
  }

  async testWakeWebhookOutbox(): Promise<void> {
    try {
      this.ctx.storage.sql.exec("UPDATE tenant_webhook_deliveries SET next_attempt_at = 0");
    } catch {
      // Table not yet initialized if the tenant hasn't handled any state write.
    }
    await this.makeAlarmJobsDue();
    await this.alarm();
  }

  testWebhookOutboxRows(): Array<Record<string, SqlStorageValue>> {
    try {
      return this.ctx.storage.sql
        .exec<Record<string, SqlStorageValue>>(
          "SELECT id, attempts, next_attempt_at, required FROM tenant_webhook_deliveries ORDER BY created_at",
        )
        .toArray();
    } catch {
      return [];
    }
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    try {
      const lineageMatch = /^\/_test\/lineage\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (lineageMatch) {
        const lineage = decodeURIComponent(lineageMatch[1]!);
        const action = lineageMatch[2]!;
        const ns = env.CAMELFS_LINEAGE_DO!;
        const stub = ns.get(ns.idFromName(lineage)) as unknown as DurableObjectStub<CamelfsLineageDO>;

        if (action === "coalesce" && request.method === "POST") {
          const body = (await request.json()) as { coalesceMs: number; maxWaitMs: number };
          await stub.testSetCoalesce(body.coalesceMs, body.maxWaitMs);
          return Response.json({ ok: true });
        }
        if (action === "no-sub-ttl" && request.method === "POST") {
          const body = (await request.json()) as { ttlMs: number };
          await stub.testSetNoSubscriberTtl(body.ttlMs);
          return Response.json({ ok: true });
        }
        if (action === "expire-ttl" && request.method === "POST") {
          await stub.testExpireNoSubscriberTtl();
          return Response.json({ ok: true });
        }
        if (action === "rpc-fault" && request.method === "POST") {
          const body = (await request.json()) as {
            fault: TestRpcFault | null;
            retryMs?: number;
            maxAgeMs?: number;
            handoffTimeoutMs?: number;
            deleteFlushTimeoutMs?: number;
          };
          await stub.testSetTenantRpcFault(body.fault, {
            retryMs: body.retryMs,
            maxAgeMs: body.maxAgeMs,
            handoffTimeoutMs: body.handoffTimeoutMs,
            deleteFlushTimeoutMs: body.deleteFlushTimeoutMs,
          });
          return Response.json({ ok: true });
        }
        if (action === "clear-alarm" && request.method === "POST") {
          await stub.testClearAlarm();
          return Response.json({ ok: true });
        }
        if (action === "set-checkpoint-mute" && request.method === "POST") {
          const body = (await request.json()) as { ttlMs: number | null };
          await stub.testSetCheckpointMute(body.ttlMs ?? null);
          return Response.json({ ok: true });
        }
        if (action === "meta" && request.method === "GET") {
          return Response.json(await stub.testGetRepoEventsMeta());
        }
        if (action === "commit-vm-delta" && request.method === "POST") {
          const body = (await request.json()) as Parameters<CamelfsLineageDO["testCommitVmDelta"]>[0];
          return Response.json(await stub.testCommitVmDelta(body));
        }
        if (action === "fork-internal" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { sourceRef?: string };
          return Response.json(await stub.testForkInternal(body.sourceRef));
        }
        if (action === "inject-corrupt" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { rowKey?: string };
          await stub.testInjectCorruptOutboxRow(body.rowKey);
          return Response.json({ ok: true });
        }
        if (action === "reset" && request.method === "POST") {
          try {
            await stub.testReset();
          } catch {
            // ctx.abort() terminates the DO isolate and rejects the RPC; expected.
          }
          return Response.json({ ok: true });
        }
        if (action === "make-due" && request.method === "POST") {
          await stub.testMakeRepoEventsDue();
          return Response.json({ ok: true });
        }
        if (action === "wake" && request.method === "POST") {
          await stub.testWake();
          return Response.json({ ok: true });
        }
        if (action === "flush" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as { now?: number };
          await stub.testFlushRepoEvents(body.now);
          return Response.json({ ok: true });
        }
        if (action === "outbox" && request.method === "GET") {
          return Response.json({ rows: await stub.testRepoEventOutboxRows() });
        }
        if (action === "write-suppressed" && request.method === "POST") {
          const body = (await request.json()) as Partial<CamelFsWriteRequest>;
          const out = await stub.write({
            ref: "refs/heads/main",
            ...body,
            suppressEvent: true,
          });
          return Response.json(out);
        }
        if (action === "exec-vm-delta" && request.method === "POST") {
          const body = (await request.json()) as Parameters<CamelfsLineageDO["testExecVmDelta"]>[0];
          return Response.json(await stub.testExecVmDelta(body));
        }
        if (action === "stop-vm-delta" && request.method === "POST") {
          const body = (await request.json()) as Parameters<CamelfsLineageDO["testStopVmWithDelta"]>[0];
          return Response.json(await stub.testStopVmWithDelta(body));
        }
        if (action === "inject-ready" && request.method === "POST") {
          const body = (await request.json()) as { count: number };
          return Response.json(await stub.testInjectReadyEvents(body.count));
        }
      }

      const tenantMatch = /^\/_test\/tenant\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (tenantMatch) {
        const tenantId = decodeURIComponent(tenantMatch[1]!);
        const action = tenantMatch[2]!;
        const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as DurableObjectStub<TenantDO>;

        if (action === "wake-webhooks" && request.method === "POST") {
          await stub.testWakeWebhookOutbox();
          return Response.json({ ok: true });
        }
        if (action === "outbox" && request.method === "GET") {
          return Response.json({ rows: await stub.testWebhookOutboxRows() });
        }
        if (action === "emit-repo-events" && request.method === "POST") {
          const body = (await request.json()) as { events: SealedRepoEvent[] };
          return Response.json(await stub.emitRepoEvents(body.events));
        }
        if (action === "fail-finish-abuse-writes" && request.method === "POST") {
          const body = (await request.json()) as { remaining: number };
          await stub.testFailFinishAbuseWrites(body.remaining);
          return Response.json({ ok: true });
        }
        if (action === "fail-webhook-kick" && request.method === "POST") {
          const body = (await request.json()) as { remaining: number };
          await stub.testFailNextWebhookKick(body.remaining);
          return Response.json({ ok: true });
        }
        if (action === "delay-admit-storage" && request.method === "POST") {
          const body = (await request.json()) as { ms: number };
          await stub.testDelayAdmitStorageMs(body.ms);
          return Response.json({ ok: true });
        }
      }
    } catch (error) {
      return toApiErrorResponse(error);
    }

    return app.fetch(request, env, ctx);
  },
};
