import { AgentDO as CurrentAgentDO } from "../../worker/src/agent-do.ts";

export * from "../../worker/src/index.ts";
export { default } from "../../worker/src/index.ts";

/**
 * An AgentDO as code from before sandbox policies behaves (a Durable Object still on old code during a deferred
 * rollout), chosen by the OLD_AGENT_MODE var:
 *   - "no-method": it has no `sandboxPolicySupport` (the Worker's probe fails);
 *   - "drop-fields": it answers the probe but stores the config without `network` and `workspace` (the post-check).
 */
export class AgentDO extends CurrentAgentDO {
  private mode(): string {
    return (this.env as unknown as { OLD_AGENT_MODE?: string }).OLD_AGENT_MODE ?? "";
  }
  override async sandboxPolicySupport(): Promise<{ version: number }> {
    if (this.mode() === "no-method") throw new TypeError("The RPC receiver does not implement the method \"sandboxPolicySupport\".");
    return super.sandboxPolicySupport();
  }
  override async initAgent(...args: Parameters<CurrentAgentDO["initAgent"]>): ReturnType<CurrentAgentDO["initAgent"]> {
    if (this.mode() === "drop-fields") {
      const [incoming, ...rest] = args;
      const { network: _n, workspace: _w, ...kept } = incoming as Record<string, unknown>;
      return super.initAgent(kept as typeof incoming, ...rest);
    }
    return super.initAgent(...args);
  }
}
