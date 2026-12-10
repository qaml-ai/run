import { defineTrigger, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl } from '../api';

type Model = {
  id: string;
  provider?: string;
  available?: boolean;
  reasoning?: boolean;
};

/** `GET /v2/models`: the models this account can run now (the API lists only available ones by default). */
export async function listModels(z: ZObject, bundle: Bundle): Promise<Array<{ id: string; name: string; provider: string | null }>> {
  const response = await z.request({ url: apiUrl('/v2/models'), method: 'GET' });
  const models = (Array.isArray(response.data) ? response.data : []) as Model[];
  return models
    .filter((m) => m && typeof m.id === 'string' && m.available !== false)
    .map((m) => ({ id: m.id, name: m.id, provider: m.provider ?? null }));
}

/** Hidden: feeds the model dropdown (`model_list.id.name`). */
export default defineTrigger({
  key: 'model_list',
  noun: 'Model',
  display: {
    label: 'List Models',
    description: 'Triggers when a model becomes available to your camelRun account (used for the model dropdown).',
    hidden: true,
  },
  operation: {
    type: 'polling',
    perform: listModels,
    sample: { id: 'azure/gpt-6-luna', name: 'azure/gpt-6-luna', provider: 'azure' },
    outputFields: [
      { key: 'id', label: 'Model ID' },
      { key: 'name', label: 'Model' },
      { key: 'provider', label: 'Provider' },
    ],
  },
});
