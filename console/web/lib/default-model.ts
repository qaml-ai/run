import { useApi, type Me } from "@/lib/api";

/** The model id an agent stores to follow the account default (V2-L15). */
export const FOLLOW_DEFAULT = "camelrun/default";

/** True for an agent (or a definition) that follows the account default: it names `camelrun/default`, or no model. */
export function followsDefault(model: string | null | undefined) {
  const value = model?.trim() ?? "";
  return value === "" || value === FOLLOW_DEFAULT;
}

/** The model to show for an agent: what it runs on now (`effectiveModel`, from newer servers), else what it stores. */
export const runsOn = (agent: { model: string; effectiveModel?: string }) => agent.effectiveModel ?? agent.model;

/** What the account default runs on today, from `/v2/me` (undefined while it loads). */
export function useAccountDefault(): string | undefined {
  return useApi<Me>("/v2/me").data?.defaultModel;
}
