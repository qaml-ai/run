import { defineTrigger, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl } from '../api';
import { agentSample } from '../samples';
import { flattenAgent, type FlatAgent } from '../shape';

/** `GET /v2/agents?limit=200&order=recent`: the account's 200 most recently active agents. */
export async function listAgents(z: ZObject, bundle: Bundle): Promise<FlatAgent[]> {
  const response = await z.request({
    url: apiUrl('/v2/agents'),
    method: 'GET',
    params: { limit: '200', order: 'recent' },
  });
  const agents = ((response.data as { agents?: unknown[] })?.agents ?? []) as Record<string, unknown>[];
  return agents.map(flattenAgent);
}

/** Hidden: feeds the agent dropdowns (`agent_list.id.key`). */
export default defineTrigger({
  key: 'agent_list',
  noun: 'Agent',
  display: {
    label: 'List Agents',
    description: 'Triggers when an agent is added to your camelRun account (used for agent dropdowns).',
    hidden: true,
  },
  operation: {
    type: 'polling',
    perform: listAgents,
    sample: agentSample,
    outputFields: [
      { key: 'id', label: 'Agent ID' },
      { key: 'key', label: 'Agent Key' },
      { key: 'model', label: 'Model' },
      { key: 'latest_run_status', label: 'Latest Run Status' },
    ],
  },
});
