import { api } from "./api";
import { useRead } from "./request";
import type { Poll } from "./types";

export const { listAgents, getAgent } = api;
export const useAgents = (options?: Poll) => useRead(listAgents, undefined, options);
export const useAgent = (slug: string, options?: Poll) => useRead(getAgent, slug, options);
