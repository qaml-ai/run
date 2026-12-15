import app, { ChannelDO as RuntimeChannelDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";
import { deliverWebhookMessage } from "../../worker/src/webhooks.ts";

export { AgentDO, SignupGuardDO, VoiceCallDO } from "../../worker/src/index.ts";

export class TenantDO extends RuntimeTenantDO {
  setWebhookEvents(id: string, json: string) {
    this.ctx.storage.sql.exec("UPDATE webhooks SET events_json = ?1 WHERE id = ?2", json, id);
  }
}

const DAY = 86_400_000;
interface QuietState {
  eventDays: number[];
  outbox: { state: string; days: number }[];
  alarm?: number;
}

export class ChannelDO extends RuntimeChannelDO {
  private alarmRuns = 0;

  override async alarm() {
    this.alarmRuns++;
    await super.alarm();
  }

  async finishRunWithPendingReply(tenantId: string, channelId: string, nextAt: number) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("INSERT INTO threads (target_key, conversation, updated_at) VALUES ('42|', '42', ?1)", now);
    sql.exec("INSERT INTO outbox (target_key, body_json, attempts, next_at, created_at) VALUES ('42|', ?1, 2, ?2, ?3)",
      JSON.stringify({ op: "send", part: { type: "text", markdown: "Held retry" } }), nextAt, now);
    sql.exec(`INSERT INTO turns (run_id, agent_id, target_key, asker, status, started_at)
      VALUES ('run_fixture', 'agent_fixture', '42|', '42', 'running', ?1)`, now);
    await this.onRunEvent({ channelId, tenantId, agentId: "agent_fixture", runId: "run_fixture", type: "completed", text: "Finished while disabled" });
  }

  async outboxState() {
    return {
      rows: this.ctx.storage.sql.exec<{ state: string; attempts: number; next_at: number }>(
        "SELECT state, attempts, next_at FROM outbox ORDER BY id",
      ).toArray(),
      alarm: await this.ctx.storage.getAlarm(),
      alarmRuns: this.alarmRuns,
    };
  }

  /** An inbound message whose turn failed transiently: pending, waiting out its backoff until `nextAt`. */
  async seedRetryingInbox(nextAt: number) {
    const event = {
      id: "tg:retry_fixture", kind: "message", conversation: { id: "42", type: "dm" }, sender: { id: "42", verified: true },
      text: "retry me", files: [], mentionsBot: true,
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO inbox (event_id, event_json, attempts, next_at, created_at) VALUES (?1, ?2, 2, ?3, ?4)",
      event.id, JSON.stringify(event), nextAt, Date.now(),
    );
    await this.ctx.storage.setAlarm(nextAt);
  }

  async inboxState() {
    const sql = this.ctx.storage.sql;
    return {
      rows: sql.exec<{ state: string; attempts: number }>("SELECT state, attempts FROM inbox ORDER BY id").toArray(),
      dropped: sql.exec<{ n: number }>("SELECT count(*) AS n FROM events WHERE type = 'inbound' AND outcome = 'dropped' AND detail = 'channel_disabled'").one().n,
      alarm: await this.ctx.storage.getAlarm(),
    };
  }

  async seedQuiet(seed: QuietState) {
    await this.ctx.storage.deleteAlarm();
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM events");
    sql.exec("DELETE FROM outbox");
    const now = Date.now();
    for (const days of seed.eventDays) {
      sql.exec("INSERT INTO events (at, type, outcome) VALUES (?1, ?2, 'logged')", now - days * DAY, `day-${days}`);
    }
    for (const { state, days } of seed.outbox) {
      sql.exec("INSERT INTO outbox (target_key, body_json, state, next_at, created_at) VALUES ('fixture', '{}', ?1, ?2, ?3)",
        state, now + DAY, now - days * DAY);
    }
    if (seed.alarm !== undefined) await this.ctx.storage.setAlarm(seed.alarm);
    (this as unknown as { retentionArmed: boolean }).retentionArmed = false;
  }

  async retentionState() {
    const sql = this.ctx.storage.sql;
    return {
      events: sql.exec<{ type: string }>("SELECT type FROM events ORDER BY id").toArray().map(row => row.type),
      outbox: sql.exec<{ state: string }>("SELECT state FROM outbox ORDER BY id").toArray().map(row => row.state),
      alarm: await this.ctx.storage.getAlarm(),
    };
  }

  storedStatus() {
    const config = this.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM kv WHERE k = 'config'").one();
    const { status, statusReason } = JSON.parse(config.v);
    return { status, statusReason };
  }

  ageRemainingRows() {
    const at = Date.now() - 15 * DAY;
    this.ctx.storage.sql.exec("UPDATE events SET at = ?1", at);
    this.ctx.storage.sql.exec("UPDATE outbox SET created_at = ?1", at);
  }

  async fireAlarm() {
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/__test\/([^/]+)\/([^/]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const [, tenantId, action] = match;
    const tenant = env.TENANT_DO.getByName(tenantId) as DurableObjectStub<TenantDO>;
    const body = await request.json<{ id: string; url: string; json: string; seed: QuietState; nextAt: number }>();
    const channel = () => env.CHANNEL_DO!.getByName(body.id) as DurableObjectStub<ChannelDO>;
    try {
      switch (action) {
        case "create-direct":
          await tenant.createWebhook({ url: body.url, events: "run.completed" });
          break;
        case "set-events":
          await tenant.setWebhookEvents(body.id, body.json);
          break;
        case "targets":
          return Response.json((await tenant.listEnabledWebhookTargets()).map(({ id, events }) => ({ id, events })));
        case "deliver":
          await deliverWebhookMessage(env, { kind: "webhook", tenantId, eventId: "evt_fixture",
            eventType: "fixture.event", createdAt: Date.now(), payload: {} }, true);
          break;
        case "disable":
          await tenant.setChannelStatus(body.id, "disabled", "disabled_by_owner");
          await channel().configure((await tenant.getChannelRuntime(body.id))!);
          break;
        case "status": return Response.json(await channel().storedStatus());
        case "finish-run": await channel().finishRunWithPendingReply(tenantId, body.id, body.nextAt); break;
        case "outbox": return Response.json(await channel().outboxState());
        case "seed": await channel().seedQuiet(body.seed); break;
        case "retrying-inbox": await channel().seedRetryingInbox(body.nextAt); break;
        case "inbox": return Response.json(await channel().inboxState());
        case "state": return Response.json(await channel().retentionState());
        case "record-test": await channel().recordTest({ runId: "run_fixture", status: "completed", ms: 1 }); break;
        case "age": await channel().ageRemainingRows(); break;
        case "alarm": await channel().fireAlarm(); break;
        default: return new Response(null, { status: 404 });
      }
      return Response.json(null);
    } catch (error) {
      return toApiErrorResponse(error);
    }
  },
};
