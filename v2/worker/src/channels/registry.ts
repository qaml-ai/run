import type { ChannelAdapter } from "./contract.ts";
import { emailAdapter } from "./adapters/email.ts";
import { httpAdapter } from "./adapters/http.ts";
import { slackAdapter } from "./adapters/slack.ts";
import { telegramAdapter } from "./adapters/telegram.ts";
import { ApiError } from "../types.ts";

/** The channel kinds that have an adapter on the core. */
export const ADAPTER_IDS = ["telegram", "slack", "email", "http"] as const;
export type AdapterId = (typeof ADAPTER_IDS)[number];

/** The first-party adapters. `CHANNEL_ADAPTERS=first-party` is the only mode this build implements. */
const ADAPTERS: Partial<Record<AdapterId, ChannelAdapter>> = {
  http: httpAdapter,
  telegram: telegramAdapter,
  slack: slackAdapter,
  email: emailAdapter,
};

export function isAdapterId(value: unknown): value is AdapterId {
  return typeof value === "string" && (ADAPTER_IDS as readonly string[]).includes(value);
}

export function getAdapter(id: string): ChannelAdapter {
  const adapter = isAdapterId(id) ? ADAPTERS[id] : undefined;
  if (!adapter) throw new ApiError(400, "unknown_adapter", `No channel adapter '${id}' in this build; available: ${Object.keys(ADAPTERS).join(", ")}`);
  return adapter;
}
