import { TenantDO } from "../../worker/src/tenant-do.ts";
import { AgentDO } from "../../worker/src/agent-do.ts";
import { handleChannelInbound } from "../../worker/src/channels.ts";
import { emptyUsage, extractApiError, type ChannelWebhookSettings, type Env, type RpcStub, type RunRecord, type StartRunInput } from "../../worker/src/types.ts";

export class ScheduleStorageAgent extends AgentDO {
  private fired: string[] = [];

  readStoredConfig() {
    return JSON.parse(this.ctx.storage.sql.exec<{ config_json: string }>("SELECT config_json FROM config LIMIT 1").one().config_json);
  }

  seedLegacySchedules() {
    this.ctx.storage.sql.exec(`CREATE TABLE schedules (
      id TEXT PRIMARY KEY, interval_seconds INTEGER, cron_expr TEXT, prompt TEXT NOT NULL,
      next_due_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
    )`);
    this.ctx.storage.sql.exec("INSERT INTO schedules (id, cron_expr, prompt, next_due_at, enabled) VALUES ('legacy', '0 8 * * *', 'Legacy UTC', 2000000000000, 0)");
  }

  override async startRun(body: StartRunInput): Promise<RunRecord> {
    this.fired.push(body.prompt);
    return {
      id: "test-run", agentId: "schedule-agent", idempotencyKey: null, startedAt: Date.now(),
      status: "completed", text: "", output: null, batchedInto: null, inputs: [], toolCalls: [],
      filesChanged: [], usage: emptyUsage(), error: null,
    };
  }

  async forceScheduleAlarm(id: string) {
    this.ctx.storage.sql.exec("UPDATE schedules SET next_due_at = 0 WHERE id = ?", id);
    const from = Date.now();
    await this.alarm();
    return { from, until: Date.now(), fired: this.fired, ...await this.listSchedules() };
  }

  seedInvalidLegacySchedule(id: string, cronExpr: string) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO schedules (id, interval_seconds, cron_expr, time_zone, prompt, next_due_at, enabled) VALUES (?1, NULL, ?2, NULL, 'Invalid legacy', 0, 1)",
      id,
      cronExpr,
    );
  }
}

export class ChannelStorageTenant extends TenantDO {
  private deletedSignal?: Promise<void>;
  private signalDeleted?: () => void;
  private deletionGate?: Promise<void>;
  private releaseDeletion?: () => void;

  pauseNextDeletion() {
    this.deletedSignal = new Promise(resolve => { this.signalDeleted = resolve; });
    this.deletionGate = new Promise(resolve => { this.releaseDeletion = resolve; });
  }

  async waitForPausedDeletion() {
    await this.deletedSignal;
  }

  resumeDeletion() {
    this.releaseDeletion?.();
  }

  override async deleteChannel(channelId: string): Promise<boolean> {
    const deleted = await super.deleteChannel(channelId);
    if (this.deletionGate) {
      this.signalDeleted?.();
      await this.deletionGate;
      this.deletionGate = undefined;
    }
    return deleted;
  }

  async seedRepository(id: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO repos (id, name, lineage, created_at) VALUES (?1, ?1, ?2, ?3)",
      id, `lineage-${id}`, Date.now(),
    );
  }

  async seedLegacyChannel(id: string) {
    this.ctx.storage.sql.exec(`CREATE TABLE channels (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, definition_slug TEXT,
      agent_config_json TEXT NOT NULL DEFAULT '{}', outbound_url TEXT, sealed_secret TEXT,
      created_at INTEGER NOT NULL
    )`);
    this.ctx.storage.sql.exec("INSERT INTO channels (id, kind, name, created_at) VALUES (?1, 'http', 'legacy', 1)", id);
  }

  async expireDeliveries() {
    this.ctx.storage.sql.exec("UPDATE channel_deliveries SET created_at = 0");
  }

  async pinLegacyChannelModel(id: string, model: string) {
    this.ctx.storage.sql.exec(
      "UPDATE channels SET agent_config_json = json_set(agent_config_json, '$.model', ?2) WHERE id = ?1 RETURNING id",
      id, model,
    ).one();
  }
}

export default {
  async fetch(request: Request, env: {
    TEST_TENANT: DurableObjectNamespace;
    AGENT_DO: DurableObjectNamespace;
  }) {
    const [, action, name] = new URL(request.url).pathname.split("/");
    const stub = env.TEST_TENANT.getByName(name) as unknown as RpcStub<ChannelStorageTenant>;
    const agentStub = (id: string) => env.AGENT_DO.getByName(id) as unknown as RpcStub<ScheduleStorageAgent>;
    const body = await request.json<{
      id: string; tenantId: string; key: string; secret?: string; webhookSettings?: ChannelWebhookSettings;
      agentId: string; repoId: string; branch: string; model: string; agentConfig?: { model: string };
    }>();
    try {
      if (action.startsWith("schedule-")) {
        const agent = agentStub(name);
        switch (action) {
          case "schedule-seed": await agent.seedLegacySchedules(); return Response.json(null);
          case "schedule-init": return Response.json(await agent.initAgent({
            id: name, tenantId: "tenant-a", key: name, model: "azure/gpt-6.1-terra",
          }));
          case "schedule-create": return Response.json(await agent.createSchedule(
            body as unknown as Parameters<AgentDO["createSchedule"]>[0],
          ));
          case "schedule-list": return Response.json(await agent.listSchedules());
          case "schedule-alarm": return Response.json(await agent.forceScheduleAlarm(body.id));
          case "schedule-seed-invalid":
            await agent.seedInvalidLegacySchedule(body.id, (body as unknown as { cronExpr: string }).cronExpr);
            return Response.json(null);
        }
      }
      switch (action) {
        case "seed-repo": await stub.seedRepository(body.id); return Response.json(null);
        case "channel-deliver": return Response.json(await handleChannelInbound(
          { ...env, TENANT_DO: env.TEST_TENANT } as unknown as Env,
          body.id, JSON.stringify({ text: "workspace fixture" }), new Headers(), name,
        ));
        case "channel-workspace": {
          await stub.updateAgentRepo(body.agentId, body.repoId, body.branch);
          return Response.json(await agentStub(body.agentId).initAgent({
            id: body.agentId, tenantId: name, key: body.key,
            repoId: body.repoId, lineage: `lineage-${body.repoId}`, branch: body.branch,
          }));
        }
        case "channel-config": return Response.json(await agentStub(body.agentId).readStoredConfig());
        case "pin-channel-model": await stub.pinLegacyChannelModel(body.id, body.model); return Response.json(null);
        case "channel-update": return Response.json(await stub.updateChannel(body.id, { agentConfig: body.agentConfig }));
        case "seed": await stub.seedLegacyChannel(body.id); return Response.json(null);
        case "init": return Response.json(await stub.initTenant({
          tenantId: name, name, keyId: "test-key", keyPrefix: "test", keyHash: "test-hash",
        }));
        case "create": return Response.json(await stub.createChannel(body));
        case "routed-create": return Response.json(await stub.createRoutedChannel(body));
        case "routed-delete": return Response.json(await stub.deleteRoutedChannel(body.id));
        case "pause-delete": await stub.pauseNextDeletion(); return Response.json(null);
        case "wait-delete": await stub.waitForPausedDeletion(); return Response.json(null);
        case "resume-delete": await stub.resumeDeletion(); return Response.json(null);
        case "list": return Response.json(await stub.listChannels());
        case "get": return Response.json(await stub.getChannelInternal(body.id));
        case "delete": return Response.json(await stub.deleteChannel(body.id));
        case "claim": return Response.json(await stub.claimChannelDelivery(body.id, body.key));
        case "release": await stub.releaseChannelDelivery(body.id, body.key); return Response.json(null);
        case "expire": await stub.expireDeliveries(); return Response.json(null);
        case "register": return Response.json(await stub.registerChannelRoute(body.id, body.tenantId));
        case "resolve": return Response.json(await stub.resolveChannelRoute(body.id));
        case "unregister": return Response.json(await stub.deleteChannelRoute(body.id, body.tenantId));
        default: return new Response(null, { status: 404 });
      }
    } catch (error) {
      const info = extractApiError(error);
      return Response.json({ code: info?.code ?? "fixture_error" }, { status: info?.status ?? 500 });
    }
  },
};
