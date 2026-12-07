import { AgentDO as CurrentAgentDO, getAgentStub } from "../../worker/src/agent-do.ts";
import { ensureChannelAgent } from "../../worker/src/channels/agents.ts";
import { ChannelDO as CurrentChannelDO } from "../../worker/src/channels/channel-do.ts";
import { getChannelStub } from "../../worker/src/channels/stub.ts";
import worker from "../../worker/src/index.ts";
import { TenantDO as CurrentTenantDO } from "../../worker/src/tenant-do.ts";
import type { Env } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";

type Raw = Record<string, unknown>;

/** The AgentDO, with test hooks that read and write its raw SQLite config row (as a storage export would see it). */
export class AgentDO extends CurrentAgentDO {
  async testRawConfig(): Promise<Raw | null> {
    return (this.ctx.storage.sql.exec("SELECT config_json, headers_sealed_by FROM config WHERE id = 1").toArray()[0] as Raw | undefined) ?? null;
  }
  /** Writes the config row as other code would have left it (pre-sealing plain values, a foreign key id). */
  async testWriteRawConfig(configJson: string, sealedBy: string | null): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE config SET config_json = ?1, headers_sealed_by = ?2 WHERE id = 1", configJson, sealedBy);
    (this as unknown as { cachedConfig: unknown }).cachedConfig = null;
  }
}

export class TenantDO extends CurrentTenantDO {
  async testRawDefinition(slug: string): Promise<Raw | null> {
    return (this.ctx.storage.sql.exec("SELECT config_json, headers_sealed_by FROM definitions WHERE slug = ?1", slug).toArray()[0] as Raw | undefined) ?? null;
  }
  async testWriteRawDefinition(slug: string, configJson: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE definitions SET config_json = ?2, headers_sealed_by = NULL WHERE slug = ?1", slug, configJson);
  }
  async testRawChannel(id: string): Promise<Raw | null> {
    return (this.ctx.storage.sql.exec("SELECT agent_config_json, headers_sealed_by FROM channels WHERE id = ?1", id).toArray()[0] as Raw | undefined) ?? null;
  }
  async testWriteRawChannel(id: string, configJson: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE channels SET agent_config_json = ?2, headers_sealed_by = NULL WHERE id = ?1", id, configJson);
  }
}

/** The ChannelDO, with a hook that reads the configuration it keeps in its own storage. */
export class ChannelDO extends CurrentChannelDO {
  async testRawConfig(): Promise<string | null> {
    return (this.ctx.storage.sql.exec("SELECT v FROM kv WHERE k = 'config'").toArray()[0]?.v as string | undefined) ?? null;
  }
}

type Hooks = {
  testRawConfig(): Promise<Raw | null>;
  testWriteRawConfig(json: string, sealedBy: string | null): Promise<void>;
  testRawDefinition(slug: string): Promise<Raw | null>;
  testWriteRawDefinition(slug: string, json: string): Promise<void>;
  testRawChannel(id: string): Promise<Raw | null>;
  testWriteRawChannel(id: string, json: string): Promise<void>;
};

function tenantHooks(env: Env, tenantId: string): Hooks {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as Hooks;
}

/** `POST /_test/<op>` with a JSON body: raw storage reads and writes, and RPC results, for the test in node. */
async function testOp(env: Env, op: string, body: Record<string, string>): Promise<unknown> {
  const agent = () => getAgentStub(env, body.agentId!) as unknown as Hooks & CurrentAgentDO;
  switch (op) {
    case "agent-raw": return agent().testRawConfig();
    case "agent-write-raw": return agent().testWriteRawConfig(body.json!, body.sealedBy ?? null);
    case "agent-state": return agent().getState();
    case "definition-raw": return tenantHooks(env, body.tenantId!).testRawDefinition(body.slug!);
    case "definition-write-raw": return tenantHooks(env, body.tenantId!).testWriteRawDefinition(body.slug!, body.json!);
    case "definition-rpc": return (tenantHooks(env, body.tenantId!) as unknown as CurrentTenantDO).getDefinition(body.slug!);
    case "channel-raw": return tenantHooks(env, body.tenantId!).testRawChannel(body.channelId!);
    case "channel-write-raw": return tenantHooks(env, body.tenantId!).testWriteRawChannel(body.channelId!, body.json!);
    case "channel-do-raw": return (getChannelStub(env, body.channelId!) as unknown as { testRawConfig(): Promise<string | null> }).testRawConfig();
    case "channel-runtime": return (tenantHooks(env, body.tenantId!) as unknown as CurrentTenantDO).getChannelRuntime(body.channelId!);
    case "channel-agent": {
      const record = await (tenantHooks(env, body.tenantId!) as unknown as CurrentTenantDO).getChannelInternal(body.channelId!);
      if (!record) throw new Error("no channel");
      const { agentId } = await ensureChannelAgent(env, {
        id: record.id, tenantId: body.tenantId!, name: record.name, kind: record.kind, definition: record.definition ?? null,
        agentConfigJson: record.agentConfigJson, bindChannel: false,
      }, body.agentKey!);
      return { agentId };
    }
    default: throw new Error(`unknown op ${op}`);
  }
}

export default {
  ...worker,
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/_test/")) return worker.fetch(request, env, ctx);
    try {
      const result = await testOp(env, path.slice("/_test/".length), await request.json() as Record<string, string>);
      return Response.json({ result: result ?? null });
    } catch (error) {
      const e = error as { message?: string; code?: string };
      return Response.json({ error: { message: e.message ?? String(error), code: e.code ?? null } }, { status: 500 });
    }
  },
};
