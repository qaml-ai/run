/**
 * Funding at setup: the Managed Agents and OpenAI Agents facades create a session's v2 agent only when its first run
 * could be admitted, so a brand-new account learns at session create (402 `insufficient_credits`, the same refusal the
 * run would give) that its model needs credit or its own key, not on the first message after everything was set up.
 *
 * The rule is the run's own (`pi/engine-runs.ts`, `stateless-run.ts`): a model on the tenant's own provider key (BYOK)
 * is not checked here (its admission is agent time and VM, which signup infra credit and starter credit pay for); a
 * platform-billed model needs cash, or starter credit when it is the starter credit's model (`assertPlatformFunds`).
 * Mock models and the configured first-party reserve tenants are never refused.
 */
import { withFundingReport } from "./funding-guard.ts";
import { isMockModel } from "./lib/runtime-env.ts";
import { concreteModelId } from "./model-ids.ts";
import { resolveTenantByokProvider } from "./pi/models.ts";
import { assertPlatformFunds } from "./starter-credit.ts";
import { platformCreditReserve } from "./tenant/shared.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

export async function assertSetupFunding(
  env: Env,
  tenantId: string,
  rawModel: string,
  opts: { surface: string; keyScope?: string | null },
): Promise<void> {
  const model = concreteModelId(rawModel, env);
  if (isMockModel(model) || platformCreditReserve(env, tenantId)) return;
  // Both reads at once: session create is on the facades' latency path.
  const [{ isByok }, billing] = await Promise.all([
    resolveTenantByokProvider(env, tenantId, model, undefined, opts.keyScope ?? null),
    getTenantStub(env, tenantId).getProfile(),
  ]);
  if (isByok) return;
  await withFundingReport(env, { tenantId, model, billing: "platform", surface: opts.surface }, () => assertPlatformFunds(billing, model));
}
