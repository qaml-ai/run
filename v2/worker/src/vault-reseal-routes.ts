import type { Context, Hono } from "hono";
import { vaultKeyStatus } from "./crypto.ts";
import { gcControl } from "./camelfs/object-index.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "./tenant/shared.ts";
import { apiError } from "./lib/reliable.ts";
import type { AgentCoreDO } from "./compat/agentcore/store.ts";
import type { Env } from "./types.ts";

type C = Context<{ Bindings: Env }>;
type Admin = (fn: (c: C) => Promise<Response>) => (c: C) => Response | Promise<Response>;

export function registerVaultResealRoute(app: Hono<{ Bindings: Env }>, adminRoute: Admin) {
  app.post("/v2/admin/vault-reseal", adminRoute(async c => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (body?.op === "status") {
      const readStatus = async (read: () => ReturnType<typeof vaultKeyStatus>) => {
        try { return await read(); }
        catch { return { error: "status unavailable" }; }
      };
      const [api, tenant, camelfs] = await Promise.all([
        vaultKeyStatus(c.env),
        readStatus(() => getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).vaultKeyStatus()),
        c.env.CAMELFS_OBJECT_INDEX_DO ? readStatus(() => gcControl(c.env).vaultKeyStatus()) : { error: "not bound" },
      ]);
      return c.json({ api, tenant, camelfs });
    }
    if (body?.op !== "object") throw apiError("invalid_request", "Expected a vault reseal operation");
    const { objectId, namespace, limit, cursor, dryRun, scan, scanRows, expectSealing } = body;
    if (typeof objectId !== "string" || !/^[a-f0-9]{64}$/i.test(objectId)) throw apiError("invalid_request", "Expected a 64-hex Durable Object id");
    if ((limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1000))
      || (scan !== undefined && typeof scan !== "boolean")
      || (expectSealing !== undefined && (typeof expectSealing !== "string" || !/^[a-f0-9]{16}$/.test(expectSealing)))
      || (scanRows !== undefined && (typeof scanRows !== "number" || !Number.isSafeInteger(scanRows) || scanRows < 1 || scanRows > 10000))
      || (cursor !== undefined && typeof cursor !== "string") || (dryRun !== undefined && typeof dryRun !== "boolean")) {
      throw apiError("invalid_request", "Invalid vault reseal step options");
    }
    const namespaces = { TenantDO: c.env.TENANT_DO, AgentDO: c.env.AGENT_DO, ChannelDO: c.env.CHANNEL_DO,
      AgentCoreDO: (c.env as Env & { AGENTCORE_DO?: DurableObjectNamespace<AgentCoreDO> }).AGENTCORE_DO };
    if (typeof namespace !== "string" || !Object.hasOwn(namespaces, namespace)) throw apiError("invalid_request", "Unknown vault reseal namespace");
    const ns = namespaces[namespace as keyof typeof namespaces];
    if (!ns) throw apiError("invalid_request", "Vault reseal namespace is unbound");
    const stub = ns.get(ns.idFromString(objectId));
    return c.json(await stub.vaultResealStep({ dryRun, limit, cursor, scan, scanRows, expectSealing }));
  }));
}
