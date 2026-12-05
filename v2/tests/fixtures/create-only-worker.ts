import { AgentDO as CurrentAgentDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";
export { default } from "../../worker/src/index.ts";

type FixtureEnv = Env & { FAIL_INIT?: string };

// A retried create gets a fresh object id, so remember failures by key across agent instances.
const failedKeys = new Set<string>();

export class AgentDO extends CurrentAgentDO {
  private refuseDeletion = false;

  override async initAgent(...args: Parameters<CurrentAgentDO["initAgent"]>) {
    const result = await super.initAgent(...args);
    const { key } = args[0];
    if ((this.env as FixtureEnv).FAIL_INIT && key.startsWith("fail-init-") && !failedKeys.has(key)) {
      failedKeys.add(key);
      this.refuseDeletion = key === "fail-init-refuse-destroy";
      throw new Error("Injected failure after initAgent");
    }
    return result;
  }

  override async beginDeletion(...args: Parameters<CurrentAgentDO["beginDeletion"]>) {
    if (this.refuseDeletion) throw new Error("Injected failure during beginDeletion");
    return super.beginDeletion(...args);
  }
}
