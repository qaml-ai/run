import { AgentDO as RuntimeAgentDO } from "../../worker/src/agent-do.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "./worker-with-codemode.ts";
export { default } from "./worker-with-codemode.ts";

// Let the test compare the public response with actual SQLite and WAE values in the same isolate.
export class AgentDO extends RuntimeAgentDO {
  private readonly stamps: Record<string, string>;

  constructor(ctx: DurableObjectState, env: Env) {
    const stamps: Record<string, string> = {};
    super(ctx, { ...env, ANALYTICS: { writeDataPoint(point) {
      const b = point?.blobs;
      if (b?.[18]) stamps[String(b[3] || b[0])] = String(b[18]);
    } } });
    this.stamps = stamps;
  }

  override async getState(defaultModel?: string) {
    const state = await super.getState(defaultModel);
    const hashes = this.ctx.storage.sql.exec("SELECT id, config_hash FROM runs").toArray();
    return { ...state, hashes, stamps: this.stamps };
  }
}
