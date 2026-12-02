import { seedOpenRouterPrices } from "../../worker/src/pi/openrouter-prices.ts";
import { getAgentStub } from "../../worker/src/agent-do.ts";
import { getTenantStub } from "../../worker/src/tenant-rpc.ts";
import { requestsDefaultModel } from "../../worker/src/starter-credit.ts";
import runtime, { AgentDO as CurrentAgentDO, TenantDO as CurrentTenantDO } from "../../worker/src/index.ts";
import type { Env, StartRunHints } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

export class TenantDO extends CurrentTenantDO {
  private get skew() { return (this.env as Env & { SETTINGS_SKEW?: string }).SETTINGS_SKEW; }

  override async getSettings() {
    if (this.skew === "old-tenant") throw new Error('RPC receiver does not implement the method "getSettings"');
    return super.getSettings();
  }

  override async updateSettings(...args: Parameters<CurrentTenantDO["updateSettings"]>) {
    if (this.skew === "old-tenant") throw new Error('RPC receiver does not implement the method "updateSettings"');
    return super.updateSettings(...args);
  }

  override async getMe() {
    await this.ctx.storage.put("getMeCalls", ((await this.ctx.storage.get<number>("getMeCalls")) ?? 0) + 1);
    return super.getMe();
  }

  override async getProfile() {
    await this.ctx.storage.put("profileCalls", ((await this.ctx.storage.get<number>("profileCalls")) ?? 0) + 1);
    const profile = await super.getProfile();
    if (profile && this.skew === "old-tenant") delete profile.effectiveDefaultModel;
    return profile;
  }

  override async acquireSlot(...args: Parameters<CurrentTenantDO["acquireSlot"]>) {
    const slot = await super.acquireSlot(...args);
    if (this.skew) {
      // Old producer, or old consumer ignoring the new fields.
      delete slot.defaultModel;
      delete slot.prefetchedProvider;
    }
    return slot;
  }

  override async settleUsage(input: Parameters<CurrentTenantDO["settleUsage"]>[0]) {
    const result = await super.settleUsage(input);
    await this.ctx.storage.put(input.refId, { model: input.model, byok: input.byok === true });
    return result;
  }

  async observation(key: string) {
    return await this.ctx.storage.get(key) ?? null;
  }

  /** An index row from before key scopes reached it: the agent has a scope, the index says none. */
  async forgetIndexScope(agentId: string) {
    this.ctx.storage.sql.exec("UPDATE agents_index SET key_scope = NULL WHERE id = ?1", agentId);
  }

  private async oldPrefetch(agentId: string, hint: StartRunHints["prefetchedProvider"]) {
    const provider = (this.env as Env & { OLD_TENANT_PREFETCH?: string }).OLD_TENANT_PREFETCH;
    if (!provider || !hint) return hint;
    const agent = await this.resolveAgent(agentId);
    if (agent?.model !== "camelrun/fast") return hint;
    return { model: agent.model, keyScope: hint.keyScope, credentials: await super.getProviderSecret(provider, hint.keyScope) };
  }

  /** Counts the AgentDO's own key lookups: a prefetch it accepted needs none. */
  override async getProviderSecret(...args: Parameters<CurrentTenantDO["getProviderSecret"]>) {
    await this.ctx.storage.put("providerLookups", ((await this.ctx.storage.get<number>("providerLookups")) ?? 0) + 1);
    return super.getProviderSecret(...args);
  }

  async providerLookups() {
    return (await this.ctx.storage.get<number>("providerLookups")) ?? 0;
  }

  override async authorizeAndPrepareRun(...args: Parameters<CurrentTenantDO["authorizeAndPrepareRun"]>) {
    const prep = await super.authorizeAndPrepareRun(...args);
    if (this.skew === "changed-default" && args[0].preacquireRunId) {
      // The actual prefetch was made before the settings edit. An old producer omits the default hint.
      await this.updateSettings({ defaultModel: "camelrun/fast" });
      delete prep.defaultModel;
    }
    if (this.skew === "old-tenant") delete prep.defaultModel;
    return { ...prep, prefetchedProvider: await this.oldPrefetch(prep.agentId, prep.prefetchedProvider) };
  }

  override async authorizeAndPrepareAgent(...args: Parameters<CurrentTenantDO["authorizeAndPrepareAgent"]>) {
    const [params] = args;
    if (this.skew === "old-tenant") {
      const definition = params.input.definition ? await this.getDefinition(params.input.definition) : null;
      const existing = await this.resolveAgent(params.key);
      if (requestsDefaultModel(params.input.model ?? definition?.config.model ?? existing?.model)) {
        params.input = { ...params.input, model: (await super.getMe()).defaultModel };
      }
    }
    const prep = await super.authorizeAndPrepareAgent(...args);
    if (this.skew === "old-tenant") {
      delete prep.defaultModel;
      delete prep.effectiveModel;
      delete prep.followsDefault;
    }
    return { ...prep, prefetchedProvider: await this.oldPrefetch(prep.agentId, prep.prefetchedProvider) };
  }
}

export class AgentDO extends CurrentAgentDO {
  private get oldAgent() { return (this.env as Env & { SETTINGS_SKEW?: string }).SETTINGS_SKEW === "old-agent"; }

  private ignoreNewHint(hints?: StartRunHints) {
    if (hints && this.oldAgent) delete hints.defaultModel;
  }

  private recordHint(hints?: StartRunHints) {
    const hint = hints?.prefetchedProvider;
    return this.ctx.storage.put("receivedHint", {
      model: hint?.model ?? null, keyScope: hint?.keyScope ?? null, provider: hint?.credentials?.provider ?? null,
    });
  }

  override async initAgent(...args: Parameters<CurrentAgentDO["initAgent"]>) {
    if (this.oldAgent) delete args[0].followsDefault;
    if (args[1]) {
      this.ignoreNewHint(args[1].hints);
      await this.recordHint(args[1].hints);
    }
    return super.initAgent(...args);
  }

  override async updateModelIfIdle(...args: Parameters<CurrentAgentDO["updateModelIfIdle"]>) {
    if (this.oldAgent) return super.updateModelIfIdle(args[0], args[1], args[2]);
    return super.updateModelIfIdle(...args);
  }

  override async seedFork(payload: Parameters<CurrentAgentDO["seedFork"]>[0]) {
    if (this.oldAgent) delete payload.followsDefault;
    return super.seedFork(payload);
  }

  override async startRun(...args: Parameters<CurrentAgentDO["startRun"]>) {
    this.ignoreNewHint(args[1]);
    await this.recordHint(args[1]);
    return super.startRun(...args);
  }

  async receivedHint() {
    return await this.ctx.storage.get("receivedHint") ?? null;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname.startsWith("/_test/old-worker/") && request.method === "POST") {
      const tenantId = pathname.slice("/_test/old-worker/".length);
      const tenant = getTenantStub(env, tenantId);
      const key = "rollback";
      const prep = await tenant.authorizeAndPrepareAgent({
        key, input: {}, credKind: "admin", candidateAgentId: "agt_rollback", candidateTokenHash: "fixture",
        candidateSealedToken: "fixture", defaultModel: env.DEFAULT_MODEL!,
      });
      // This is main's upsert: an old Worker only knows about the initialModel argument.
      const result = await getAgentStub(env, prep.agentId).initAgent({
        id: prep.agentId, key, tenantId, initialModel: prep.model,
      });
      return Response.json({ prepared: prep.model, stored: result.config.model, followsDefault: prep.followsDefault });
    }
    if (pathname.startsWith("/_test/forget-index-scope/")) {
      const tenant = env.TENANT_DO.getByName(pathname.slice("/_test/forget-index-scope/".length));
      const fixture = tenant as typeof tenant & Pick<TenantDO, "forgetIndexScope">;
      await fixture.forgetIndexScope(searchParams.get("agent")!);
      return Response.json({ ok: true });
    }
    if (pathname.startsWith("/_test/observations/")) {
      const tenant = env.TENANT_DO.getByName(pathname.slice("/_test/observations/".length));
      const fixture = tenant as typeof tenant & Pick<TenantDO, "observation">;
      return Response.json(await fixture.observation(searchParams.get("key")!));
    }
    seedOpenRouterPrices({}); // Catalog availability is deterministic in this fixture.
    if (pathname.startsWith("/_test/hint/")) {
      const agent = env.AGENT_DO.getByName(pathname.slice("/_test/hint/".length));
      const fixture = agent as typeof agent & Pick<AgentDO, "receivedHint">;
      return Response.json(await fixture.receivedHint());
    }
    if (pathname.startsWith("/_test/lookups/")) {
      const tenant = env.TENANT_DO.get(env.TENANT_DO.idFromName(pathname.slice("/_test/lookups/".length)));
      const fixture = tenant as typeof tenant & Pick<TenantDO, "providerLookups">;
      return Response.json(await fixture.providerLookups());
    }
    return runtime.fetch(request, env, ctx);
  },
};
