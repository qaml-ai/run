import { AgentDO as CurrentAgentDO, TenantDO as CurrentTenantDO } from "../../worker/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";
export { default } from "../../worker/src/index.ts";

type FixtureEnv = Env & { OLD_TENANT?: string; FAIL_INIT?: string };

export class TenantDO extends CurrentTenantDO {
  override async authorizeAndPrepareNewAgent(...args: Parameters<CurrentTenantDO["authorizeAndPrepareNewAgent"]>) {
    if ((this.env as FixtureEnv).OLD_TENANT) throw new Error('RPC receiver does not implement the method "authorizeAndPrepareNewAgent"');
    return super.authorizeAndPrepareNewAgent(...args);
  }

  override async createDefinition(...args: Parameters<CurrentTenantDO["createDefinition"]>) {
    if ((this.env as FixtureEnv).OLD_TENANT) throw new Error('RPC receiver does not implement the method "createDefinition"');
    return super.createDefinition(...args);
  }
}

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
