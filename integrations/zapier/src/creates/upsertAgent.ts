import { defineCreate, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl, seg } from '../api';
import { upsertedAgentSample } from '../samples';
import { flattenUpsertedAgent, type FlatUpsertedAgent } from '../shape';

/** Tool suites an agent can be given (`builtins` on `PUT /v2/agents/:key`). */
export const BUILTIN_CHOICES = {
  files: 'Files (read and write files in its workspace)',
  bash: 'Bash (run commands on its computer)',
  codemode: 'Code Mode (write code that calls its tools)',
  delegate: 'Delegate (hand tasks to sub-agents)',
  web_search: 'Web Search',
  web_fetch: 'Web Fetch',
  skills: 'Skills',
};

type Input = {
  key: string;
  instructions?: string;
  model?: string;
  definition?: string;
  builtins?: string[];
  spend_limit_usd?: number | string;
};

/** `PUT /v2/agents/:key`: creates the agent, or updates the fields given on the one with that key. */
export async function upsertAgent(z: ZObject, bundle: Bundle<Input>): Promise<FlatUpsertedAgent> {
  const input = bundle.inputData;
  const key = String(input.key ?? '').trim();
  if (!key) throw new z.errors.Error('Agent Key is required.', 'invalid_request', 400);
  const body: Record<string, unknown> = {};
  if (input.instructions?.trim()) body.instructions = input.instructions;
  if (input.model?.trim()) body.model = input.model.trim();
  if (input.definition?.trim()) body.definition = input.definition.trim();
  const builtins = (input.builtins ?? []).map((b) => String(b).trim()).filter(Boolean);
  if (builtins.length) body.builtins = builtins;
  if (input.spend_limit_usd !== undefined && input.spend_limit_usd !== '') {
    const limit = Number(input.spend_limit_usd);
    if (!Number.isFinite(limit) || limit < 0) {
      throw new z.errors.Error('Spend Limit (USD) must be a number of 0 or more.', 'invalid_request', 400);
    }
    body.spendLimitUsd = limit;
  }
  const response = await z.request({ url: apiUrl(`/v2/agents/${seg(key, 'Agent Key')}`), method: 'PUT', body });
  const out = response.data as Record<string, unknown>;
  return flattenUpsertedAgent({ key, ...out });
}

export default defineCreate({
  key: 'upsert_agent',
  noun: 'Agent',
  display: {
    label: 'Create or Update Agent',
    description: 'Creates a camelRun agent with the given key, or updates the agent that already has it.',
  },
  operation: {
    perform: upsertAgent,
    inputFields: [
      {
        key: 'key',
        label: 'Agent Key',
        required: true,
        helpText:
          'Your name for the agent, unique in your account, such as `support-triage`. An existing agent with this key is updated; otherwise a new one is created.',
      },
      {
        key: 'instructions',
        label: 'Instructions',
        type: 'text',
        required: false,
        helpText: 'The system instructions the agent follows on every run. Left empty, an existing agent keeps its instructions.',
      },
      {
        key: 'model',
        label: 'Model',
        required: false,
        dynamic: 'model_list.id.name',
        altersDynamicFields: false,
        helpText: 'The model the agent runs on. Left empty, a new agent follows your account default model and an existing agent keeps its model.',
      },
      {
        key: 'definition',
        label: 'Definition',
        required: false,
        helpText: 'Optional: the slug of a saved agent definition in your camelRun account to build the agent from.',
      },
      {
        key: 'builtins',
        label: 'Built-in Tools',
        required: false,
        list: true,
        choices: BUILTIN_CHOICES,
        helpText: 'Optional: the built-in tool suites the agent can use. Left empty, the agent keeps its tools (a new agent gets the defaults).',
      },
      {
        key: 'spend_limit_usd',
        label: 'Spend Limit (USD)',
        type: 'number',
        required: false,
        helpText: 'Optional: the most this agent may spend in total, in US dollars, such as `5`.',
      },
    ],
    sample: upsertedAgentSample,
    outputFields: [
      { key: 'id', label: 'Agent ID' },
      { key: 'key', label: 'Agent Key' },
      { key: 'model', label: 'Model' },
      { key: 'effective_model', label: 'Effective Model' },
      { key: 'repo_id', label: 'Repository ID' },
      { key: 'branch', label: 'Branch' },
      { key: 'created', label: 'Created', type: 'boolean' },
    ],
  },
});
