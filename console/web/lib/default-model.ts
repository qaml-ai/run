import { useApi, type Me } from "@/lib/api";
import { retiredModelForInput } from "../../../v2/shared/model-retirements";

/** Show the model that a saved setup will use. Keep the original id for history and expectedModel. */
export function modelForDraft(id?: string | null): string {
  return id ? retiredModelForInput(id)?.replacement ?? id : "";
}

/** The model id an agent stores to follow the account default (V2-L15). */
export const FOLLOW_DEFAULT = "camelrun/default";

/** True for an agent (or a definition) that follows the account default: it names `camelrun/default`, or no model. */
export const followsDefault = (model: string | null | undefined) => !model?.trim() || model.trim() === FOLLOW_DEFAULT;

/** What the account default runs on today, from `/v2/me` (undefined while it loads). */
export function useAccountDefault(): string | undefined {
  return useApi<Me>("/v2/me").data?.defaultModel;
}
