import type { FlatAgent, FlatMessage, FlatRun, FlatRunCompleted, FlatUpsertedAgent } from './shape';

export const agentSample: FlatAgent = {
  id: 'agt_3f9c2a71',
  key: 'support-triage',
  model: 'azure/gpt-6-luna',
  instructions: 'Read each support ticket and reply with a one-line summary and a priority.',
  definition: null,
  repo_id: 'repo_8d1e04b2',
  branch: 'refs/heads/main',
  status: 'idle',
  running: false,
  message_count: 12,
  created_at: '2026-12-09T18:04:11.000Z',
  updated_at: '2026-12-09T18:04:11.000Z',
  latest_run_id: 'run_5b7a90de',
  latest_run_status: 'completed',
  latest_run_at: '2026-12-09T18:05:02.000Z',
};

export const upsertedAgentSample: FlatUpsertedAgent = {
  id: 'agt_3f9c2a71',
  key: 'support-triage',
  model: 'camelrun/default',
  effective_model: 'azure/gpt-6-luna',
  repo_id: 'repo_8d1e04b2',
  branch: 'refs/heads/main',
  created: true,
};

export const runSample: FlatRun = {
  id: 'run_5b7a90de',
  run_id: 'run_5b7a90de',
  agent_id: 'agt_3f9c2a71',
  status: 'completed',
  text: 'Summary: customer cannot log in after a password reset. Priority: high.',
  output: null,
  idempotency_key: 'zp-6f1d2c0e9a8b7c6d5e4f3a2b1c0d9e8f',
  error_code: null,
  error_message: null,
  cost_usd: 0.000412,
  input_tokens: 1830,
  output_tokens: 41,
  queue_position: null,
  started_at: '2026-12-09T18:04:58.000Z',
  ended_at: '2026-12-09T18:05:02.000Z',
};

export const sendMessageSample = {
  id: 'run_5b7a90de',
  run_id: 'run_5b7a90de',
  agent: 'support-triage',
  agent_id: 'agt_3f9c2a71',
  status: 'running',
  idempotency_key: 'zp-6f1d2c0e9a8b7c6d5e4f3a2b1c0d9e8f',
  queue_position: null as number | null,
  started_at: '2026-12-09T18:04:58.000Z',
};

export const runCompletedSample: FlatRunCompleted = {
  id: 'evt_4c1d8e2f6a7b9c0d',
  event_type: 'run.completed',
  created_at: '2026-12-09T18:05:02.000Z',
  agent_id: 'agt_3f9c2a71',
  agent_key: 'support-triage',
  run_id: 'run_5b7a90de',
  text: 'Summary: customer cannot log in after a password reset. Priority: high.',
  output: null,
  actor: null,
  cost_usd: 0.000412,
  input_tokens: 1830,
  output_tokens: 41,
};

export const messageSample: FlatMessage = {
  seq: 12,
  run_id: 'run_5b7a90de',
  role: 'assistant',
  text: 'Summary: customer cannot log in after a password reset. Priority: high.',
  tool_name: null,
  created_at: '2026-12-09T18:05:02.000Z',
};

export const historySample = {
  id: 'agt_3f9c2a71',
  agent: 'support-triage',
  message_count: 2,
  last_message_text: messageSample.text,
  last_assistant_text: messageSample.text,
  last_run_id: 'run_5b7a90de',
  transcript:
    'user: Ticket #4411: I reset my password and now I cannot log in.\n\nassistant: Summary: customer cannot log in after a password reset. Priority: high.',
  messages: [
    { ...messageSample, seq: 11, role: 'user', text: 'Ticket #4411: I reset my password and now I cannot log in.', created_at: '2026-12-09T18:04:58.000Z' },
    messageSample,
  ],
};
