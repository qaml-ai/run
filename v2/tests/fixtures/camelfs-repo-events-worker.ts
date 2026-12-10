import app, {
  CamelfsLineageDO as RuntimeCamelfsLineageDO,
  TenantDO as RuntimeTenantDO,
} from "../../worker/src/index.ts";
import type { CamelFsWriteRequest } from "../../worker/src/camelfs.ts";
import type { SealedRepoEvent } from "../../worker/src/camelfs/repo-events.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

/**
 * Runtime `CamelfsLineageDO` plus test-only hooks for shortening coalescing windows in KV, simulating isolate
 * eviction (`ctx.abort`), waking alarms, flushing due repo events, inspecting the outbox, and suppressed writes.
 */
export class CamelfsLineageDO extends RuntimeCamelfsLineageDO {
  protected override checkpointCoalesceMs(): number {
    return this.ctx.storage.kv.get<number>("test:coalesce_ms") ?? super.checkpointCoalesceMs();
  }

  protected override checkpointCoalesceMaxWaitMs(): number {
    return this.ctx.storage.kv.get<number>("test:coalesce_max_ms") ?? super.checkpointCoalesceMaxWaitMs();
  }

  testSetCoalesce(coalesceMs: number, maxWaitMs: number): void {
    this.ctx.storage.kv.put("test:coalesce_ms", coalesceMs);
    this.ctx.storage.kv.put("test:coalesce_max_ms", maxWaitMs);
  }

  testReset(): void {
    this.ctx.abort("test lineage isolate reset");
  }

  testMakeRepoEventsDue(): void {
    this.ctx.storage.sql.exec("UPDATE repo_event_outbox SET due_at = 0, next_attempt_at = 0");
  }

  async testWake(): Promise<void> {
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
