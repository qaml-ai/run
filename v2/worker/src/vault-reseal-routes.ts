import type { Context, Hono } from "hono";
import { sealingSecret, vaultKeyId, vaultKeys } from "./crypto.ts";
import { apiError } from "./lib/reliable.ts";
import type { AgentCoreDO } from "./compat/agentcore/store.ts";
import type { Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type Admin = (fn: (c: C) => Promise<Response>) => (c: C) => Response | Promise<Response>;

export function registerVaultResealRoute(app: Hono<{ Bindings: Env }>, adminRoute: Admin) {
  app.post("/v2/admin/vault-reseal", adminRoute(async c => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (body?.op === "status") {
      const keys = vaultKeys(c.env);
      return c.json({ current: await vaultKeyId(keys.current), next: keys.next && await vaultKeyId(keys.next),
        sealing: await vaultKeyId(sealingSecret(keys)), ...(keys.warning && { warning: keys.warning }) });
    }
    if (body?.op !== "object") throw apiError("invalid_request", "Expected a vault reseal operation");
    const { objectId, namespace, limit, cursor, dryRun } = body;
    if (typeof objectId !== "string" || !/^[a-f0-9]{64}$/i.test(objectId)) throw apiError("invalid_request", "Expected a 64-hex Durable Object id");
    if ((limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1000))
      || (cursor !== undefined && typeof cursor !== "string") || (dryRun !== undefined && typeof dryRun !== "boolean")) {
      throw apiError("invalid_request", "Invalid vault reseal step options");
    }
    const namespaces = { TenantDO: c.env.TENANT_DO, AgentDO: c.env.AGENT_DO, ChannelDO: c.env.CHANNEL_DO,
      AgentCoreDO: (c.env as Env & { AGENTCORE_DO?: DurableObjectNamespace<AgentCoreDO> }).AGENTCORE_DO };
    if (typeof namespace !== "string" || !Object.hasOwn(namespaces, namespace)) throw apiError("invalid_request", "Unknown vault reseal namespace");
    const ns = namespaces[namespace as keyof typeof namespaces];
    if (!ns) throw apiError("invalid_request", "Vault reseal namespace is unbound");
    const stub = ns.get(ns.idFromString(objectId));
    return c.json(await stub.vaultResealStep({ dryRun, limit, cursor }));
  }));
}
