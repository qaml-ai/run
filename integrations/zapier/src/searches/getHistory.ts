import { defineSearch, type Bundle, type ZObject } from 'zapier-platform-core';
import { apiUrl, optionalNumber, seg } from '../api';
import { historySample } from '../samples';
import { flattenMessage } from '../shape';

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;

/**
 * `GET /v2/agents/:idOrKey/history?before=latest&limit=N`: the agent's latest messages, oldest first, as one result with
 * a plain-text transcript, the last replies, and the messages as line items.
 */
export async function getHistory(z: ZObject, bundle: Bundle<{ agent: string; limit?: number | string | null }>) {
  const agent = String(bundle.inputData.agent ?? '').trim();
  if (!agent) throw new z.errors.Error('Agent is required.', 'invalid_request', 400);
  const raw = optionalNumber(bundle.inputData.limit) ?? DEFAULT_LIMIT;
  const limit = Number.isFinite(raw) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(raw))) : DEFAULT_LIMIT;
  const response = await z.request({
    url: apiUrl(`/v2/agents/${seg(agent, 'Agent')}/history`),
    method: 'GET',
    params: { before: 'latest', limit: String(limit) },
    skipThrowForStatus: true,
  });
  if (response.status === 404) return [];
  response.throwForStatus();
  const page = response.data as { messages?: Record<string, unknown>[] };
  const messages = (page.messages ?? []).map(flattenMessage).sort((a, b) => a.seq - b.seq);
  const withText = messages.filter((m) => m.text);
  const lastAssistant = [...withText].reverse().find((m) => m.role === 'assistant');
  return [
    {
      id: agent,
      agent,
      message_count: messages.length,
      last_message_text: withText.at(-1)?.text ?? null,
      last_assistant_text: lastAssistant?.text ?? null,
      last_run_id: messages.at(-1)?.run_id ?? null,
      transcript: withText
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => `${m.role}: ${m.text}`)
        .join('\n\n'),
      messages,
    },
  ];
}

export default defineSearch({
  key: 'get_history',
  noun: 'History',
  display: {
    label: 'Get Agent History',
    description: "Finds a camelRun agent's latest conversation messages, with a transcript and its last reply.",
  },
  operation: {
    perform: getHistory,
    inputFields: [
      {
        key: 'agent',
        label: 'Agent',
        required: true,
        dynamic: 'agent_list.id.key',
        helpText: 'The agent whose conversation to read: pick one, or enter an agent key or ID.',
      },
      {
        key: 'limit',
        label: 'Number of Messages',
        type: 'integer',
        required: false,
        default: '20',
        helpText: 'How many of the latest messages to return, from 1 to 100. Defaults to 20.',
      },
    ],
    sample: historySample,
    outputFields: [
      { key: 'id', label: 'ID' },
      { key: 'agent', label: 'Agent' },
      { key: 'message_count', label: 'Message Count', type: 'integer' },
      { key: 'last_message_text', label: 'Last Message Text' },
      { key: 'last_assistant_text', label: 'Last Agent Reply' },
      { key: 'last_run_id', label: 'Last Run ID' },
      { key: 'transcript', label: 'Transcript' },
      { key: 'messages[]seq', label: 'Message Sequence', type: 'integer' },
      { key: 'messages[]role', label: 'Message Role' },
      { key: 'messages[]text', label: 'Message Text' },
      { key: 'messages[]run_id', label: 'Message Run ID' },
      { key: 'messages[]tool_name', label: 'Message Tool Name' },
      { key: 'messages[]created_at', label: 'Message Created At', type: 'datetime' },
    ],
  },
});
