import app, {
  CamelfsLineageDO as RuntimeCamelfsLineageDO,
  TenantDO as RuntimeTenantDO,
} from "../../worker/src/index.ts";
import type { CamelFsWriteRequest } from "../../worker/src/camelfs.ts";
import { DEFAULT_FILE_MODE, DEFAULT_REF, hashObject } from "../../worker/src/camelfs/objects.ts";
import type { EmitRepoEventsResult, SealedRepoEvent } from "../../worker/src/camelfs/repo-events.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

interface TestRpcFault {
  mode: "missing_method" | "throw";
  remaining?: number;
}

/**
 * Runtime `CamelfsLineageDO` plus test-only hooks for shortening coalescing/TTL/retry windows in KV, injecting
 * TenantDO RPC faults, driving synthetic VM delta commits (`commitStagedDeltaLocked`), resetting isolates, waking
 * alarms, inspecting state/signals, and injecting corrupt outbox rows.
 */
export class CamelfsLineageDO extends RuntimeCamelfsLineageDO {
  protected override checkpointCoalesceMs(): number {
    return this.ctx.storage.kv.get<number>("test:coalesce_ms") ?? super.checkpointCoalesceMs();
  }

  protected override checkpointCoalesceMaxWaitMs(): number {
    return this.ctx.storage.kv.get<number>("test:coalesce_max_ms") ?? super.checkpointCoalesceMaxWaitMs();
  }

  protected override repoEventsNoSubscriberTtlMs(): number {
    return this.ctx.storage.kv.get<number>("test:no_sub_ttl_ms") ?? super.repoEventsNoSubscriberTtlMs();
  }

  protected override repoEventMissingMethodRetryMs(): number {
    return this.ctx.storage.kv.get<number>("test:missing_retry_ms") ?? super.repoEventMissingMethodRetryMs();
  }

  protected override repoEventMissingMethodMaxAgeMs(): number {
    return this.ctx.storage.kv.get<number>("test:missing_max_age_ms") ?? super.repoEventMissingMethodMaxAgeMs();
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
    this.ctx.storage.kv.delete("repo_events_off_until");
  }

  testSetTenantRpcFault(
    fault: TestRpcFault | null,
    timings?: { retryMs?: number; maxAgeMs?: number },
  ): void {
    if (fault === null) this.ctx.storage.kv.delete("test:tenant_rpc_fault");
    else this.ctx.storage.kv.put("test:tenant_rpc_fault", fault);
    if (timings?.retryMs !== undefined) this.ctx.storage.kv.put("test:missing_retry_ms", timings.retryMs);
    if (timings?.maxAgeMs !== undefined) this.ctx.storage.kv.put("test:missing_max_age_ms", timings.maxAgeMs);
  }

  async testGetRepoEventsMeta(): Promise<{
    mode: string | null;
    offUntil: number | null;
    alarm: number | null;
    rpcCalls: number;
    criticalSignals: Array<{ tenantId: string; detail: string }>;
  }> {
    return {
      mode: this.ctx.storage.kv.get<string>("repo_events") ?? null,
      offUntil: this.ctx.storage.kv.get<number>("repo_events_off_until") ?? null,
      alarm: await this.ctx.storage.getAlarm(),
      rpcCalls: Number(this.ctx.storage.kv.get<number>("test:tenant_rpc_calls") ?? 0),
      criticalSignals: this.ctx.storage.kv.get<Array<{ tenantId: string; detail: string }>>("test:critical_signals") ?? [],
    };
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
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO repo_event_outbox (row_key, event_id, event_type, ref, status, seq, payload_json, opened_at, due_at, attempts, next_attempt_at)
       VALUES (?, NULL, 'repo.checkpoint', 'refs/heads/main', 'ready', NULL, '{not-json', 0, 0, 0, 0)`,
      rowKey,
    );
  }

  testReset(): void {
    this.ctx.abort("test lineage isolate reset");
  }

  testMakeRepoEventsDue(): void {
    this.ctx.storage.sql.exec("UPDATE repo_event_outbox SET due_at = 0, next_attempt_at = 0");
  }

  async testWake(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }

  async testFlushRepoEvents(now?: number): Promise<void> {
    await this.flushDueRepoEvents(now);
  }

  testRepoEventOutboxRows(): Array<Record<string, SqlStorageValue>> {
    return this.ctx.storage.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT row_key, event_id, event_type, ref, status, seq, attempts, due_at, next_attempt_at FROM repo_event_outbox ORDER BY opened_at",
      )
      .toArray();
  }
}

/**
 * Runtime `TenantDO` plus test-only hooks for driving `tenant_webhook_deliveries` retries via alarm and inspecting
 * queued webhook outbox rows.
 */
export class TenantDO extends RuntimeTenantDO {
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
          const body = (await request.json()) as { fault: TestRpcFault | null; retryMs?: number; maxAgeMs?: number };
          await stub.testSetTenantRpcFault(body.fault, { retryMs: body.retryMs, maxAgeMs: body.maxAgeMs });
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
      }
    } catch (error) {
      return toApiErrorResponse(error);
    }

    return app.fetch(request, env, ctx);
  },
};
