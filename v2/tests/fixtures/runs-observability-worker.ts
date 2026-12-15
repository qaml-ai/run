import { AgentDO as RuntimeAgentDO } from "../../worker/src/agent-do.ts";
import { TenantDO as RuntimeTenantDO } from "../../worker/src/tenant-do.ts";
import type { CamelRunAnalyticsRecord } from "../../worker/src/analytics.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "./worker-with-codemode.ts";
export { default } from "./worker-with-codemode.ts";

// Capture the real producers at the pipeline boundary, separately for each DO.
function capture(records: CamelRunAnalyticsRecord[]) {
  return { ANALYTICS_PIPELINE_ENABLED: "true", ANALYTICS_PIPELINE: {
    async send(batch: CamelRunAnalyticsRecord[]) { records.push(...batch); },
  } };
}

export class TenantDO extends RuntimeTenantDO {
  private readonly records: CamelRunAnalyticsRecord[];

  constructor(ctx: DurableObjectState, env: Env) {
    const records: CamelRunAnalyticsRecord[] = [];
    super(ctx, { ...env, ...capture(records) });
    this.records = records;
  }

  override async getUser(id: string) {
    return { ...await super.getUser(id), records: this.records.filter(r => r.user_id === id) };
  }
}

// Let the test compare the public response with actual SQLite and WAE values in the same isolate.
export class AgentDO extends RuntimeAgentDO {
  private readonly records: CamelRunAnalyticsRecord[];
  private readonly stamps: Record<string, string>;

  constructor(ctx: DurableObjectState, env: Env) {
    const stamps: Record<string, string> = {};
    const records: CamelRunAnalyticsRecord[] = [];
    super(ctx, { ...env, ...capture(records), ANALYTICS: { writeDataPoint(point) {
      const b = point?.blobs;
      if (b?.[18]) stamps[String(b[3] || b[0])] = String(b[18]);
    } } });
    this.stamps = stamps;
    this.records = records;
  }

  override async getState(defaultModel?: string) {
    const state = await super.getState(defaultModel);
    const hashes = this.ctx.storage.sql.exec("SELECT id, config_hash FROM runs").toArray();
    return { ...state, hashes, records: this.records, stamps: this.stamps };
  }
}
