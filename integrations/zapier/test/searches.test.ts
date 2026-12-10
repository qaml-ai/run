import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { App, api, appTester, bundle, completedRun } from './helpers';

afterEach(() => nock.cleanAll());

describe('Find Agent', () => {
  const perform = App.searches!.find_agent.operation.perform as any;

  /** `GET /v2/agents/:idOrKey` as the Worker answers it: `AgentDO.getState()` (agent/lifecycle.ts) through the route in index.ts. */
  const getAgentResponse = {
    id: 'agt_3f9c2a71',
    key: 'support-triage',
    tenantId: 'ten_0a1b2c3d',
    engine: 'pi',
    model: 'camelrun/default',
    keyScope: null,
    instructions: 'Be concise.',
    language: null,
    definition: null,
    tools: [],
    mcpServers: [],
    builtins: ['files', 'bash'],
    approvalRequired: [],
    skills: [],
    queue: { mode: 'each', windowMs: 0 },
    repoId: 'repo_8d1e04b2',
    lineage: 'lin_1',
    branch: 'refs/heads/main',
    spendLimitUsd: null,
    idleTtlSeconds: 86400,
    history: { enabled: true },
    status: 'idle',
    activeRunId: null,
    messageCount: 4,
    lastRun: completedRun,
    createdAt: 1765303451000,
    updatedAt: 1765303451000,
    sandbox: { instanceType: 'standard-2' },
  };

  it('looks an agent up by key and maps the single-agent shape', async () => {
    api().get('/v2/agents/support-triage').reply(200, getAgentResponse);
    const out: any = await appTester(perform, bundle({ agent: 'support-triage' }));
    expect(out).toEqual([
      {
        id: 'agt_3f9c2a71',
        key: 'support-triage',
        model: 'camelrun/default',
        instructions: 'Be concise.',
        definition: null,
        repo_id: 'repo_8d1e04b2',
        branch: 'refs/heads/main',
        status: 'idle',
        running: false,
        message_count: 4,
        created_at: '2025-12-09T18:04:11.000Z',
        updated_at: '2025-12-09T18:04:11.000Z',
        latest_run_id: 'run_5b7a90de',
        latest_run_status: 'completed',
        latest_run_at: '2025-12-09T18:05:02.000Z',
      },
    ]);
    expect(JSON.stringify(out)).not.toContain('ten_0a1b2c3d');
  });

  it('a running agent reports running', async () => {
    api().get('/v2/agents/busy').reply(200, { ...getAgentResponse, key: 'busy', status: 'running', activeRunId: 'run_x', lastRun: null });
    const [out]: any = await appTester(perform, bundle({ agent: 'busy' }));
    expect(out).toMatchObject({ status: 'running', running: true, latest_run_id: null, latest_run_at: null });
  });

  it('looks an agent up by id', async () => {
    api().get('/v2/agents/agt_3f9c2a71').reply(200, { id: 'agt_3f9c2a71', key: 'support-triage' });
    const out: any = await appTester(perform, bundle({ agent: 'agt_3f9c2a71' }));
    expect(out[0].key).toBe('support-triage');
  });

  it('returns nothing for an unknown agent', async () => {
    api().get('/v2/agents/nope').reply(404, { error: { code: 'agent_not_found', message: "No agent 'nope'" } });
    expect(await appTester(perform, bundle({ agent: 'nope' }))).toEqual([]);
  });
});

describe('Find Run', () => {
  const perform = App.searches!.find_run.operation.perform as any;

  it('returns status, reply, usage and error', async () => {
    api().get('/v2/agents/support-triage/runs/run_5b7a90de').reply(200, completedRun);
    const out: any = await appTester(perform, bundle({ agent: 'support-triage', run_id: 'run_5b7a90de' }));
    expect(out).toEqual([
      {
        id: 'run_5b7a90de',
        run_id: 'run_5b7a90de',
        agent_id: 'agt_3f9c2a71',
        status: 'completed',
        text: completedRun.text,
        output: null,
        idempotency_key: null,
        error_code: null,
        error_message: null,
        cost_usd: 0.000412,
        input_tokens: 1830,
        output_tokens: 41,
        queue_position: null,
        started_at: '2025-12-09T18:04:58.000Z',
        ended_at: '2025-12-09T18:05:02.000Z',
      },
    ]);
  });

  it('flattens a failed run and structured output', async () => {
    api().get('/v2/agents/a/runs/r1').reply(200, {
      ...completedRun,
      id: 'r1',
      status: 'failed',
      output: { priority: 'high' },
      error: { code: 'spend_limit', message: 'Run spend limit exceeded' },
    });
    const [run]: any = await appTester(perform, bundle({ agent: 'a', run_id: 'r1' }));
    expect(run).toMatchObject({ status: 'failed', output: '{"priority":"high"}', error_code: 'spend_limit', error_message: 'Run spend limit exceeded' });
  });

  it('returns nothing for an unknown run', async () => {
    api().get('/v2/agents/a/runs/missing').reply(404, { error: { code: 'run_not_found', message: 'Run not found' } });
    expect(await appTester(perform, bundle({ agent: 'a', run_id: 'missing' }))).toEqual([]);
  });
});

describe('Get Agent History', () => {
  const perform = App.searches!.get_history.operation.perform as any;

  it('reads the latest page and flattens it into a transcript', async () => {
    api()
      .get('/v2/agents/support-triage/history')
      .query({ before: 'latest', limit: '5' })
      .reply(200, {
        messages: [
          { seq: 11, runId: 'run_5b7a90de', role: 'user', content: { text: 'Ticket #4411: cannot log in.' }, tokensEst: 9, createdAt: 1765303498000 },
          { seq: 12, runId: 'run_5b7a90de', role: 'assistant', content: { toolCalls: [{ id: 'c1', name: 'web_search', args: {} }] }, tokensEst: 4, createdAt: 1765303499000 },
          { seq: 13, runId: 'run_5b7a90de', role: 'tool', content: { toolName: 'web_search', text: 'results' }, tokensEst: 4, createdAt: 1765303500000 },
          { seq: 14, runId: 'run_5b7a90de', role: 'assistant', content: { text: 'Priority: high.' }, tokensEst: 4, createdAt: 1765303502000 },
        ],
        compaction: null,
        nextAfter: 14,
        nextBefore: null,
      });
    const [out]: any = await appTester(perform, bundle({ agent: 'support-triage', limit: '5' }));
    expect(out).toMatchObject({
      id: 'support-triage',
      message_count: 4,
      last_message_text: 'Priority: high.',
      last_assistant_text: 'Priority: high.',
      last_run_id: 'run_5b7a90de',
      transcript: 'user: Ticket #4411: cannot log in.\n\nassistant: Priority: high.',
    });
    expect(out.messages[1]).toEqual({ seq: 12, run_id: 'run_5b7a90de', role: 'assistant', text: null, tool_name: 'web_search', created_at: '2025-12-09T18:04:59.000Z' });
  });

  it.each([undefined, null, '', '  '])('defaults an empty limit (%j) to 20', async (blank) => {
    api().get('/v2/agents/a/history').query({ before: 'latest', limit: '20' }).reply(200, { messages: [], compaction: null, nextAfter: 0 });
    const [out]: any = await appTester(perform, bundle({ agent: 'a', limit: blank }));
    expect(out.message_count).toBe(0);
  });

  it('returns nothing for an unknown agent', async () => {
    api().get('/v2/agents/nope/history').query(true).reply(404, { error: { code: 'agent_not_found', message: "No agent 'nope'" } });
    expect(await appTester(perform, bundle({ agent: 'nope' }))).toEqual([]);
  });

  it('clamps the limit to 100', async () => {
    api().get('/v2/agents/a/history').query({ before: 'latest', limit: '100' }).reply(200, { messages: [], compaction: null, nextAfter: 0 });
    const [out]: any = await appTester(perform, bundle({ agent: 'a', limit: '5000' }));
    expect(out.message_count).toBe(0);
    expect(out.transcript).toBe('');
  });
});

describe('hidden dropdown triggers', () => {
  it('List Agents reads GET /v2/agents?limit=200&order=recent', async () => {
    api()
      .get('/v2/agents')
      .query({ limit: '200', order: 'recent' })
      .reply(200, {
        agents: [
          { id: 'agt_1', key: 'one', model: 'camelrun/default', running: false, latestRun: { id: 'run_1', status: 'completed', at: 1765303502000 } },
          { id: 'agt_2', key: 'two', model: 'azure/gpt-6-luna', running: true, latestRun: null },
        ],
        total: 2,
      });
    const out: any = await appTester((App.triggers!.agent_list.operation as any).perform, bundle({}));
    expect(out.map((a: any) => [a.id, a.key, a.status, a.latest_run_status, a.latest_run_at])).toEqual([
      ['agt_1', 'one', 'idle', 'completed', '2025-12-09T18:05:02.000Z'],
      ['agt_2', 'two', 'running', null, null],
    ]);
  });

  it('List Models keeps the available models from GET /v2/models', async () => {
    api().get('/v2/models').reply(200, [
      { id: 'azure/gpt-6-luna', provider: 'azure', available: true },
      { id: 'anthropic/claude-haiku-4-5', provider: 'anthropic', available: false, unavailableReason: 'provider_key_missing' },
    ]);
    const out = await appTester((App.triggers!.model_list.operation as any).perform, bundle({}));
    expect(out).toEqual([{ id: 'azure/gpt-6-luna', name: 'azure/gpt-6-luna', provider: 'azure' }]);
  });
});
