import type { AgentConfig, BuiltinSuite, WebProviders } from "../../types.ts";
import { defaultOrder } from "./registry.ts";

export interface WebState { settings?: WebProviders; context: boolean; firecrawl: boolean; search?: import("./search.ts").DirectSearchProviderId }
export const webNames = ["web_search", "web_fetch", "web_extract", "web_screenshot", "web_satellite"] as const;
export type WebTool = typeof webNames[number];

export function webAccess(cfg: Pick<AgentConfig, "builtins" | "builtinTools" | "webProviders" | "parentAgentId" | "history">, state: WebState, facade: boolean) {
  const order = (cfg.webProviders?.order ?? state.settings?.order ?? defaultOrder).filter(id => state[id]);
  const enabled = cfg.webProviders?.enabled !== false && state.settings?.enabled !== false;
  const tools = webNames.filter(name => {
    if (!enabled || (cfg.builtinTools && !cfg.builtinTools.includes(name))) return false;
    const explicit = cfg.builtins.includes(name);
    if ((cfg.parentAgentId || facade) && !explicit) return false;
    // Avoid creating a codemode surface solely for satellite on an otherwise tool-less agent.
    if (name === "web_satellite") return explicit || cfg.builtins.length > 0 || cfg.history?.enabled !== false ||
      !!cfg.builtinTools?.includes(name) || !!cfg.webProviders?.enabled || order.length > 0;
    if (order.length) return true;
    return name === "web_search" ? explicit || !!state.search : name === "web_fetch" && explicit;
  });
  return { order, tools, search: state.search };
}

export function effectiveBuiltins(builtins: BuiltinSuite[], tools: WebTool[]): BuiltinSuite[] {
  return [...builtins.filter(name => !webNames.some(web => name === web)), ...tools];
}
