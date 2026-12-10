import { useApi, type Me } from "@/lib/api";

/** The model id an agent stores to follow the account default (V2-L15). */
export const FOLLOW_DEFAULT = "camelrun/default";

/** True for an agent (or a definition) that follows the account default: it names `camelrun/default`, or no model. */
export const followsDefault = (model: string | null | undefined) => !model?.trim() || model.trim() === FOLLOW_DEFAULT;

/** What the account default runs on today, from `/v2/me` (undefined while it loads). */
export function useAccountDefault(): string | undefined {
  return useApi<Me>("/v2/me").data?.defaultModel;
}
