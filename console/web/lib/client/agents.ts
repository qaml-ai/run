import { API, detail } from "./paths";
import { request, useRead } from "./request";
import type { Agent, Poll } from "./types";
import type { Definition, Definitions, Roster } from "./wire";

export const mapRoster = ({ definitions, inline }: Roster) => ({ agents: definitions, inline });

function mapAgent({ config, ...row }: Definition): Agent {
  const { definition, delegateRoster, workflowRoster, ...settings } = config;
  return {
    ...row,
    config: {
      ...settings,
      ...(definition !== undefined && { agent: definition }),
      ...(delegateRoster !== undefined && { delegateRoster: delegateRoster && mapRoster(delegateRoster) }),
      ...(workflowRoster !== undefined && { workflowRoster: workflowRoster && mapRoster(workflowRoster) }),
    },
  };
}

export async function listAgents(_query?: undefined, signal?: AbortSignal): Promise<Agent[]> {
  const { definitions } = await request<Definitions>(API.definitions, signal);
  return definitions.map(mapAgent);
}
export const useAgents = (options?: Poll) => useRead(listAgents, undefined, options);

export async function getAgent(slug: string, signal?: AbortSignal): Promise<Agent> {
  return mapAgent(await request<Definition>(detail(API.definitions, slug), signal));
}
export const useAgent = (slug: string, options?: Poll) => useRead(getAgent, slug, options);
