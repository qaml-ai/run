import { API } from "./paths";
import { request, useRead } from "./request";
import type { Me, Poll } from "./types";
import type * as Wire from "./wire";

export async function getMe(_query?: undefined, signal?: AbortSignal): Promise<Me> {
  const { busyAgents, ...row } = await request<Wire.Me>(API.me, signal);
  return { ...row, busySessions: busyAgents };
}
export const useMe = (options?: Poll) => useRead(getMe, undefined, options);
