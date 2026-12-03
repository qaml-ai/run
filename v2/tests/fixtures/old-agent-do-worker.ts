import { AgentDO as CurrentAgentDO } from "../../worker/src/agent-do.ts";

export * from "../../worker/src/index.ts";
export { default } from "../../worker/src/index.ts";

/**
 * An AgentDO as code from before sandbox policies behaves (a Durable Object still on old code during a deferred
 * rollout), chosen by the OLD_AGENT_MODE var:
 *   - "no-method": it has no `sandboxPolicySupport` (the Worker's probe fails);
 *   - "drop-fields": it answers the probe but stores the config without `network` and `workspace` (the post-check).
 *   - "v3": it answers the probe with version 3 (sessionDir, but no holder policy in the lineage);
 *   - "v4": it answers the probe with version 4 (holder policy, but no memoryDir);
 *   - "v7": it answers the probe with version 7 (instance types, but no network denylist);
 *   - "old-children": an agent whose key starts with `old-child` answers version 3 once it has a config (a known
 *     child on older code); others are current;
 *   - "drop-child-fields": an agent whose key starts with `drop-child` stores its config without `network` and
 *     `workspace`; others are current.
 */
export class AgentDO extends CurrentAgentDO {
  private storedKey(): string | undefined {
    return (this as unknown as { readConfigOrNull(): { key: string } | null }).readConfigOrNull()?.key;
  }
  private mode(): string {
    return (this.env as unknown as { OLD_AGENT_MODE?: string }).OLD_AGENT_MODE ?? "";
  }
  override async sandboxPolicySupport(): Promise<{ version: number }> {
    if (this.mode() === "no-method") throw new TypeError("The RPC receiver does not implement the method \"sandboxPolicySupport\".");
    if (this.mode() === "v3") return { version: 3 };
    if (this.mode() === "v4") return { version: 4 };
    if (this.mode() === "v7") return { version: 7 };
    if (this.mode() === "old-children" && this.storedKey()?.startsWith("old-child")) return { version: 3 };
    return super.sandboxPolicySupport();
  }
  override async initAgent(...args: Parameters<CurrentAgentDO["initAgent"]>): ReturnType<CurrentAgentDO["initAgent"]> {
    if (this.mode() === "drop-fields" || (this.mode() === "drop-child-fields" && args[0].key.startsWith("drop-child"))) {
      const [incoming, ...rest] = args;
      const { network: _n, workspace: _w, ...kept } = incoming as Record<string, unknown>;
      return super.initAgent(kept as typeof incoming, ...rest);
    }
    return super.initAgent(...args);
  }
}
