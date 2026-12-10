import { defineSearch, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl, seg } from '../api';
import { agentSample } from '../samples';
import { flattenAgent, type FlatAgent } from '../shape';

/** `GET /v2/agents/:idOrKey`: the agent with that key or ID, or nothing (a 404 is "not found", not an error). */
export async function findAgent(z: ZObject, bundle: Bundle<{ agent: string }>): Promise<FlatAgent[]> {
  const agent = String(bundle.inputData.agent ?? '').trim();
  if (!agent) throw new z.errors.Error('Agent Key or ID is required.', 'invalid_request', 400);
  const response = await z.request({
    url: apiUrl(`/v2/agents/${seg(agent, 'Agent')}`),
    method: 'GET',
    skipThrowForStatus: true,
  });
  if (response.status === 404) return [];
  response.throwForStatus();
  return [flattenAgent(response.data as Record<string, unknown>)];
}

export default defineSearch({
  key: 'find_agent',
  noun: 'Agent',
  display: {
    label: 'Find Agent',
    description: 'Finds a camelRun agent by its key or ID.',
  },
  operation: {
    perform: findAgent,
    inputFields: [
      {
        key: 'agent',
        label: 'Agent Key or ID',
        required: true,
        helpText: 'The agent key (such as `support-triage`) or agent ID (such as `agt_3f9c2a71`).',
      },
    ],
    sample: agentSample,
    outputFields: [
      { key: 'id', label: 'Agent ID' },
      { key: 'key', label: 'Agent Key' },
      { key: 'model', label: 'Model' },
      { key: 'instructions', label: 'Instructions' },
      { key: 'definition', label: 'Definition' },
      { key: 'repo_id', label: 'Repository ID' },
      { key: 'branch', label: 'Branch' },
      { key: 'status', label: 'Status' },
      { key: 'running', label: 'Running', type: 'boolean' },
      { key: 'message_count', label: 'Message Count', type: 'integer' },
      { key: 'latest_run_id', label: 'Latest Run ID' },
      { key: 'latest_run_status', label: 'Latest Run Status' },
      { key: 'latest_run_at', label: 'Latest Run At', type: 'datetime' },
      { key: 'created_at', label: 'Created At', type: 'datetime' },
      { key: 'updated_at', label: 'Updated At', type: 'datetime' },
    ],
  },
});
