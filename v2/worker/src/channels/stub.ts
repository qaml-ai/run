import type { ChannelDO } from "./channel-do.ts";
import { ApiError, type Env } from "../types.ts";

export function getChannelStub(env: Env, channelId: string): DurableObjectStub<ChannelDO> {
  if (!env.CHANNEL_DO) {
    throw new ApiError(503, "channels_unavailable", "This deployment has no CHANNEL_DO binding; channels need it");
  }
  return env.CHANNEL_DO.get(env.CHANNEL_DO.idFromName(channelId)) as DurableObjectStub<ChannelDO>;
}
