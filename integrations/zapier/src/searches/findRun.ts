import { defineSearch, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl, seg } from '../api';
import { runSample } from '../samples';
import { flattenRun, type FlatRun } from '../shape';

/** `GET /v2/agents/:idOrKey/runs/:runId`: the run's status, reply, usage and error, or nothing on a 404. */
export async function findRun(z: ZObject, bundle: Bundle<{ agent: string; run_id: string }>): Promise<FlatRun[]> {
  const agent = String(bundle.inputData.agent ?? '').trim();
  const runId = String(bundle.inputData.run_id ?? '').trim();
  if (!agent || !runId) throw new z.errors.Error('Agent and Run ID are required.', 'invalid_request', 400);
  const response = await z.request({
    url: apiUrl(`/v2/agents/${seg(agent, 'Agent')}/runs/${seg(runId, 'Run ID')}`),
    method: 'GET',
    skipThrowForStatus: true,
  });
  if (response.status === 404) return [];
  response.throwForStatus();
  return [flattenRun(response.data as Record<string, unknown>)];
}

export default defineSearch({
  key: 'find_run',
  noun: 'Run',
  display: {
    label: 'Find Run',
    description: "Finds a camelRun agent's run by its ID, with its status, reply, usage and error.",
  },
  operation: {
    perform: findRun,
    inputFields: [
      {
        key: 'agent',
        label: 'Agent',
        required: true,
        dynamic: 'agent_list.id.key',
        helpText: 'The agent the run belongs to: pick one, or enter an agent key or ID.',
      },
      {
        key: 'run_id',
        label: 'Run ID',
        required: true,
        helpText: 'The run ID, such as `run_5b7a90de`, from Send Message to Agent or Run Completed.',
      },
    ],
    sample: runSample,
    outputFields: [
      { key: 'id', label: 'ID' },
      { key: 'run_id', label: 'Run ID' },
      { key: 'agent_id', label: 'Agent ID' },
      { key: 'status', label: 'Status' },
      { key: 'text', label: 'Reply Text' },
      { key: 'output', label: 'Structured Output (JSON)' },
      { key: 'idempotency_key', label: 'Idempotency Key' },
      { key: 'error_code', label: 'Error Code' },
      { key: 'error_message', label: 'Error Message' },
      { key: 'cost_usd', label: 'Cost (USD)', type: 'number' },
      { key: 'input_tokens', label: 'Input Tokens', type: 'integer' },
      { key: 'output_tokens', label: 'Output Tokens', type: 'integer' },
      { key: 'queue_position', label: 'Queue Position', type: 'integer' },
      { key: 'started_at', label: 'Started At', type: 'datetime' },
      { key: 'ended_at', label: 'Ended At', type: 'datetime' },
    ],
  },
});
