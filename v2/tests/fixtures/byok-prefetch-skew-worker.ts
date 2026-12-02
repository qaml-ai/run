import runtime, { AgentDO as CurrentAgentDO, TenantDO as CurrentTenantDO } from "../../worker/src/index.ts";
import type { Env, StartRunHints } from "../../worker/src/types.ts";

export * from "../../worker/src/index.ts";

export class TenantDO extends CurrentTenantDO {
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
    return { ...prep, prefetchedProvider: await this.oldPrefetch(prep.agentId, prep.prefetchedProvider) };
  }

  override async authorizeAndPrepareAgent(...args: Parameters<CurrentTenantDO["authorizeAndPrepareAgent"]>) {
    const prep = await super.authorizeAndPrepareAgent(...args);
    return { ...prep, prefetchedProvider: await this.oldPrefetch(prep.agentId, prep.prefetchedProvider) };
  }
}

export class AgentDO extends CurrentAgentDO {
  private recordHint(hints?: StartRunHints) {
    const hint = hints?.prefetchedProvider;
    return this.ctx.storage.put("receivedHint", {
      model: hint?.model ?? null, keyScope: hint?.keyScope ?? null, provider: hint?.credentials?.provider ?? null,
    });
  }

  override async initAgent(...args: Parameters<CurrentAgentDO["initAgent"]>) {
    if (args[1]) await this.recordHint(args[1].hints);
    return super.initAgent(...args);
  }

  override async startRun(...args: Parameters<CurrentAgentDO["startRun"]>) {
    await this.recordHint(args[1]);
    return super.startRun(...args);
  }

  async receivedHint() {
    return await this.ctx.storage.get("receivedHint") ?? null;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const { pathname } = new URL(request.url);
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
