import runtime, { ChannelDO as CurrentChannelDO } from "../../worker/src/index.ts";
import { getTenantStub } from "../../worker/src/tenant-rpc.ts";
import { extractApiError, type Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

export class ChannelDO extends CurrentChannelDO {
  async seedEvent(at: number) {
    // The old schema, before a production method opens storage for the first time.
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, event_id TEXT,
      conversation TEXT, outcome TEXT NOT NULL, detail TEXT)`);
    this.ctx.storage.sql.exec("INSERT INTO events (at, type, outcome) VALUES (?, 'fixture', 'seeded')", at);
  }

  async seedNames() {
    await this.summary(); // Initialize the schema without writing an event.
    this.ctx.storage.sql.exec("INSERT INTO names VALUES ('u:fresh', NULL, ?1), ('u:USLOW', 'expired', ?2)", Date.now(), Date.now() - 2 * 86_400_000);
  }

  async storageInfo() {
    await this.summary();
    const count = (table: string) => this.ctx.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n;
    return { alarm: await this.ctx.storage.getAlarm(), events: count("events"), names: count("names") };
  }

  async runAlarm() {
    await this.ctx.storage.deleteAlarm();
    await this.alarm();
  }
}

export default {
  ...runtime,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { pathname, searchParams } = new URL(request.url);
    if (!pathname.startsWith("/__test/")) return runtime.fetch(request, env, ctx);
    const [, , channelId, action] = pathname.split("/");
    const namespace = env.CHANNEL_DO!;
    const stub = namespace.get(namespace.idFromName(channelId!)) as DurableObjectStub<ChannelDO>;
    switch (action) {
      case "seed-event": await stub.seedEvent(Number(searchParams.get("at"))); break;
      case "seed-names": await stub.seedNames(); break;
      case "storage": return Response.json(await stub.storageInfo());
      case "alarm": await stub.runAlarm(); break;
      case "events": return Response.json(await stub.listEvents());
      case "configure-without-owner": {
        const cfg = await getTenantStub(env, searchParams.get("tenant")!).getChannelRuntime(channelId!);
        if (!cfg) throw new Error("Missing fixture channel");
        delete cfg.access.owner;
        return Response.json(await stub.configure(cfg));
      }
      case "record-test": await stub.recordTest({ runId: "fixture", status: "ok", ms: 1 }); break;
      case "reject": return Response.json(await stub.recordInboundRejected(await request.json()));
      case "ingest-http": {
        try {
          return Response.json(await stub.ingestHttp({
            tenantId: searchParams.get("tenant")!, channelId: channelId!, rawBody: "{}", headers: {}, wait: false,
          }));
        } catch (error) {
          const api = extractApiError(error);
          if (!api) throw error;
          return Response.json({ code: api.code }, { status: api.status });
        }
      }
      default: return new Response(null, { status: 404 });
    }
    return Response.json({ ok: true });
  },
};
