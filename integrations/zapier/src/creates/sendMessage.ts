import { createHash } from 'node:crypto';
import { defineCreate, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl, seg } from '../api';
import { sendMessageSample } from '../samples';
import { iso } from '../shape';

type Input = {
  agent: string;
  prompt: string;
  idempotency_key?: string;
  spend_limit_usd?: number | string;
};

/**
 * The run's `idempotencyKey`: a hash of the step's own key (scoped to the Zap, when Zapier says which), so a retried
 * step returns the run it already started instead of sending the message twice. Without a key nothing is deduplicated:
 * camelRun keeps idempotency keys for good, so a key derived from the message alone would block sending it again.
 */
export function idempotencyKeyFor(bundle: Bundle<Input>): string | undefined {
  const own = String(bundle.inputData.idempotency_key ?? '').trim();
  if (!own) return undefined;
  const scope = String(bundle.meta?.zap?.id ?? '').trim();
  return `zp-${createHash('sha256').update(`${scope}\n${own}`).digest('hex').slice(0, 32)}`;
}

/** `POST /v2/agents/:idOrKey/runs` with `wait: false`: answers as soon as the run is accepted. */
export async function sendMessage(z: ZObject, bundle: Bundle<Input>) {
  const agent = String(bundle.inputData.agent ?? '').trim();
  const prompt = String(bundle.inputData.prompt ?? '');
  if (!agent) throw new z.errors.Error('Agent is required.', 'invalid_request', 400);
  if (!prompt.trim()) throw new z.errors.Error('Message is required.', 'invalid_request', 400);
  const body: Record<string, unknown> = { prompt, wait: false, admission: 'queue' };
  const key = idempotencyKeyFor(bundle);
  if (key) body.idempotencyKey = key;
  const limit = bundle.inputData.spend_limit_usd;
  if (limit !== undefined && limit !== '') {
    const value = Number(limit);
    if (!Number.isFinite(value) || value < 0) {
      throw new z.errors.Error('Spend Limit (USD) must be a number of 0 or more.', 'invalid_request', 400);
    }
    body.spendLimitUsd = value;
    body.whileRunning = 'queue';
  }
  const response = await z.request({
    url: apiUrl(`/v2/agents/${seg(agent, 'Agent')}/runs`),
    method: 'POST',
    body,
    timeout: 25_000,
  });
  const run = response.data as Record<string, any>;
  return {
    id: String(run.id),
    run_id: String(run.id),
    agent,
    agent_id: run.agentId ?? null,
    status: run.status ?? null,
    idempotency_key: run.idempotencyKey ?? key ?? null,
    queue_position: typeof run.queuePosition === 'number' ? run.queuePosition : null,
    started_at: iso(run.startedAt),
  };
}

export default defineCreate({
  key: 'send_message',
  noun: 'Run',
  display: {
    label: 'Send Message to Agent',
    description:
      'Sends a message to a camelRun agent and starts a run without waiting for it. Use Run Completed or Find Run for the reply.',
  },
  operation: {
    perform: sendMessage,
    inputFields: [
      {
        key: 'agent',
        label: 'Agent',
        required: true,
        dynamic: 'agent_list.id.key',
        helpText: 'The agent to message: pick one, or enter an agent key or ID.',
      },
      {
        key: 'prompt',
        label: 'Message',
        type: 'text',
        required: true,
        helpText: 'The message the agent works on, as a user would write it.',
      },
      {
        key: 'idempotency_key',
        label: 'Idempotency Key',
        required: false,
        helpText:
          'Optional but recommended: a value unique to this message, such as the ID of the record that started this step. A retry with the same key returns the run already started instead of sending the message twice. Never reuse a key for a different message.',
      },
      {
        key: 'spend_limit_usd',
        label: 'Spend Limit (USD)',
        type: 'number',
        required: false,
        helpText: 'Optional: the most this run may spend, in US dollars, such as `0.50`. The run waits behind any run already in progress on the agent.',
      },
    ],
    sample: sendMessageSample,
    outputFields: [
      { key: 'id', label: 'Run ID' },
      { key: 'run_id', label: 'Run ID' },
      { key: 'agent', label: 'Agent' },
      { key: 'agent_id', label: 'Agent ID' },
      { key: 'status', label: 'Status' },
      { key: 'idempotency_key', label: 'Idempotency Key' },
      { key: 'queue_position', label: 'Queue Position', type: 'integer' },
      { key: 'started_at', label: 'Started At', type: 'datetime' },
    ],
  },
});
