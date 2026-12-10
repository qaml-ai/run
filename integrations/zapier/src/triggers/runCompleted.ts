import { defineTrigger, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl, seg } from '../api';
import { runCompletedSample } from '../samples';
import { flattenRunCompletedEvent, runAsCompletedEvent, type FlatRunCompleted } from '../shape';

type Input = { agent?: string };

/**
 * `POST /v2/webhooks { url, events: ["run.completed"] }`. A webhook is account-wide: it gets every agent's completed
 * runs, and `perform` keeps the chosen agent's. The secret in the answer is dropped (Zapier cannot check the
 * `X-CamelRun-Signature` on deliveries), so it is never stored with the Zap.
 */
export async function subscribeHook(z: ZObject, bundle: Bundle<Input>) {
  const response = await z.request({
    url: apiUrl('/v2/webhooks'),
    method: 'POST',
    body: { url: bundle.targetUrl, events: ['run.completed'] },
  });
  const { secret: _secret, ...hook } = response.data as Record<string, unknown>;
  return hook;
}

/** `DELETE /v2/webhooks/:id`; a webhook already gone (404) counts as unsubscribed. */
export async function unsubscribeHook(z: ZObject, bundle: Bundle<Input>) {
  const id = String((bundle.subscribeData as { id?: string } | undefined)?.id ?? '').trim();
  if (!id) return { deleted: false };
  const response = await z.request({
    url: apiUrl(`/v2/webhooks/${seg(id, 'Webhook ID')}`),
    method: 'DELETE',
    skipThrowForStatus: true,
  });
  if (response.status === 404) return { deleted: false };
  response.throwForStatus();
  return response.data;
}

function matchesAgent(item: FlatRunCompleted, agent: string | undefined): boolean {
  const wanted = String(agent ?? '').trim();
  return !wanted || item.agent_id === wanted || item.agent_key === wanted;
}

/** One delivery: the envelope from the request body, flattened, when it is a `run.completed` of the chosen agent. */
export async function perform(z: ZObject, bundle: Bundle<Input>): Promise<FlatRunCompleted[]> {
  const body = (bundle.cleanedRequest ?? {}) as Record<string, unknown>;
  if (body.type !== 'run.completed' || !body.data) return [];
  const item = flattenRunCompletedEvent(body);
  return matchesAgent(item, bundle.inputData.agent) ? [item] : [];
}

const SAMPLE_RUNS = 3;
/** Per request in `performList`, which can make up to 4 (the list, then the runs in parallel). */
const SAMPLE_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Sample data when the trigger is tested: the latest completed runs, read from the API (there is no list of runs
 * across agents). With an agent chosen, `GET /v2/agents/:idOrKey/runs`; otherwise the most recently active agents
 * (`GET /v2/agents?order=recent`) whose latest run completed, each run read with `GET .../runs/:runId`.
 */
export async function performList(z: ZObject, bundle: Bundle<Input>): Promise<FlatRunCompleted[]> {
  const agent = String(bundle.inputData.agent ?? '').trim();
  if (agent) {
    const [agentRes, runsRes] = await Promise.all([
      z.request({ url: apiUrl(`/v2/agents/${seg(agent, 'Agent')}`), method: 'GET', timeout: SAMPLE_REQUEST_TIMEOUT_MS }),
      z.request({ url: apiUrl(`/v2/agents/${seg(agent, 'Agent')}/runs`), method: 'GET', timeout: SAMPLE_REQUEST_TIMEOUT_MS }),
    ]);
    const info = agentRes.data as { id?: string; key?: string };
    const runs = ((runsRes.data as { runs?: Record<string, any>[] })?.runs ?? [])
      .filter((r) => r.status === 'completed')
      .sort((a, b) => Number(b.endedAt ?? b.startedAt ?? 0) - Number(a.endedAt ?? a.startedAt ?? 0))
      .slice(0, SAMPLE_RUNS);
    return runs.map((r) => runAsCompletedEvent(r, info));
  }
  const list = await z.request({
    url: apiUrl('/v2/agents'),
    method: 'GET',
    params: { limit: '20', order: 'recent' },
    timeout: SAMPLE_REQUEST_TIMEOUT_MS,
  });
  const agents = ((list.data as { agents?: Record<string, any>[] })?.agents ?? [])
    .filter((a) => a.latestRun?.status === 'completed' && a.latestRun?.id)
    .slice(0, SAMPLE_RUNS);
  const runs = await Promise.all(
    agents.map(async (a) => {
      const res = await z.request({
        url: apiUrl(`/v2/agents/${seg(a.id)}/runs/${seg(a.latestRun.id)}`),
        method: 'GET',
        skipThrowForStatus: true,
        timeout: SAMPLE_REQUEST_TIMEOUT_MS,
      });
      if (res.status === 404) return null;
      res.throwForStatus();
      return runAsCompletedEvent(res.data as Record<string, unknown>, a);
    }),
  );
  return runs.filter((r): r is FlatRunCompleted => r !== null);
}

export default defineTrigger({
  key: 'run_completed',
  noun: 'Run',
  display: {
    label: 'Run Completed',
    description: 'Triggers when a camelRun agent finishes a run successfully.',
  },
  operation: {
    type: 'hook',
    performSubscribe: subscribeHook,
    performUnsubscribe: unsubscribeHook,
    perform,
    performList,
    inputFields: [
      {
        key: 'agent',
        label: 'Agent',
        required: false,
        dynamic: 'agent_list.id.key',
        helpText: "Optional: only this agent's runs. Left empty, every agent's completed runs trigger.",
      },
    ],
    sample: runCompletedSample,
    outputFields: [
      { key: 'id', label: 'Event ID' },
      { key: 'event_type', label: 'Event Type' },
      { key: 'created_at', label: 'Completed At', type: 'datetime' },
      { key: 'agent_id', label: 'Agent ID' },
      { key: 'agent_key', label: 'Agent Key' },
      { key: 'run_id', label: 'Run ID' },
      { key: 'text', label: 'Reply Text' },
      { key: 'output', label: 'Structured Output (JSON)' },
      { key: 'actor', label: 'Actor' },
      { key: 'cost_usd', label: 'Cost (USD)', type: 'number' },
      { key: 'input_tokens', label: 'Input Tokens', type: 'integer' },
      { key: 'output_tokens', label: 'Output Tokens', type: 'integer' },
    ],
  },
});
