import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { idempotencyKeyFor } from '../src/creates/sendMessage';
import { App, api, appTester, bundle } from './helpers';

afterEach(() => nock.cleanAll());

const upsert = App.creates!.upsert_agent.operation.perform as any;
const send = App.creates!.send_message.operation.perform as any;

describe('Create or Update Agent', () => {
  it('PUTs the given fields to /v2/agents/:key and never returns the agent token', async () => {
    let body: any;
    api()
      .put('/v2/agents/support-triage', (b) => ((body = b), true))
      .reply(201, {
        id: 'agt_3f9c2a71',
        key: 'support-triage',
        agentToken: 'agt_tok_secret_value_123',
        repoId: 'repo_8d1e04b2',
        branch: 'refs/heads/main',
        model: 'azure/gpt-6-luna',
        effectiveModel: 'azure/gpt-6-luna',
        language: null,
        engine: 'pi',
        created: true,
        sandbox: { instanceType: 'standard-2' },
      });
    const out = await appTester(
      upsert,
      bundle({
        key: 'support-triage',
        instructions: 'Be concise.',
        model: 'azure/gpt-6-luna',
        builtins: ['files', 'web_search'],
        spend_limit_usd: '5',
      }),
    );
    expect(body).toEqual({ instructions: 'Be concise.', model: 'azure/gpt-6-luna', builtins: ['files', 'web_search'], spendLimitUsd: 5 });
    expect(out).toEqual({
      id: 'agt_3f9c2a71',
      key: 'support-triage',
      model: 'azure/gpt-6-luna',
      effective_model: 'azure/gpt-6-luna',
      repo_id: 'repo_8d1e04b2',
      branch: 'refs/heads/main',
      created: true,
    });
    expect(JSON.stringify(out)).not.toContain('agt_tok');
  });

  it('sends an empty body when only the key is given (the agent keeps its config)', async () => {
    let body: any;
    api().put('/v2/agents/k%20x', (b) => ((body = b), true)).reply(200, { id: 'agt_1', key: 'k x', created: false });
    const out = await appTester(upsert, bundle({ key: 'k x' }));
    expect(body).toEqual({});
    expect(out).toMatchObject({ id: 'agt_1', created: false });
  });

  it.each([null, '', '   '])('omits a blank spend limit (%j) instead of sending 0', async (blank) => {
    let body: any;
    api().put('/v2/agents/a', (b) => ((body = b), true)).reply(200, { id: 'agt_1', key: 'a', created: false });
    await appTester(upsert, bundle({ key: 'a', spend_limit_usd: blank }));
    expect(body).toEqual({});
  });

  it('keeps an explicit 0 spend limit', async () => {
    let body: any;
    api().put('/v2/agents/a', (b) => ((body = b), true)).reply(200, { id: 'agt_1', key: 'a', created: false });
    await appTester(upsert, bundle({ key: 'a', spend_limit_usd: '0' }));
    expect(body).toEqual({ spendLimitUsd: 0 });
  });

  it('refuses a negative spend limit before calling the API', async () => {
    const err: any = await appTester(upsert, bundle({ key: 'a', spend_limit_usd: '-1' })).catch((e) => e);
    expect(err.message).toContain('Spend Limit (USD) must be a number of 0 or more.');
  });
});

describe('Send Message to Agent', () => {
  const accepted = {
    id: 'run_5b7a90de',
    agentId: 'agt_3f9c2a71',
    idempotencyKey: null,
    startedAt: 1765303498000,
    status: 'running',
    text: '',
    output: null,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 },
    error: null,
  };

  it('starts a run with wait:false and returns at once with the run id', async () => {
    let body: any;
    api().post('/v2/agents/support-triage/runs', (b) => ((body = b), true)).reply(200, accepted);
    const started = Date.now();
    const out = await appTester(send, bundle({ agent: 'support-triage', prompt: 'Say ok' }));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(body).toEqual({ prompt: 'Say ok', wait: false, admission: 'queue' });
    expect(out).toEqual({
      id: 'run_5b7a90de',
      run_id: 'run_5b7a90de',
      agent: 'support-triage',
      agent_id: 'agt_3f9c2a71',
      status: 'running',
      idempotency_key: null,
      queue_position: null,
      started_at: '2025-12-09T18:04:58.000Z',
    });
  });

  it('sends a stable idempotency key scoped to the Zap, so a retry gets the same run', async () => {
    const bodies: any[] = [];
    api()
      .post('/v2/agents/agt_3f9c2a71/runs', (b) => (bodies.push(b), true))
      .times(2)
      .reply(200, () => ({ ...accepted, idempotencyKey: bodies.at(-1).idempotencyKey }));
    const b = bundle({ agent: 'agt_3f9c2a71', prompt: 'Summarize ticket 4411', idempotency_key: 'ticket-4411' }, { meta: { zap: { id: '987654' } } });
    const first: any = await appTester(send, b);
    const second: any = await appTester(send, b);
    expect(bodies[0].idempotencyKey).toMatch(/^zp-[0-9a-f]{32}$/);
    expect(bodies[1].idempotencyKey).toBe(bodies[0].idempotencyKey);
    expect(first.idempotency_key).toBe(bodies[0].idempotencyKey);
    expect(second.run_id).toBe(first.run_id);
    // Another Zap with the same value gets another key.
    const other = idempotencyKeyFor(bundle({ agent: 'x', prompt: 'p', idempotency_key: 'ticket-4411' }, { meta: { zap: { id: '111' } } }));
    expect(other).not.toBe(bodies[0].idempotencyKey);
  });

  it('a queued run (202) reports its queue position; a spend limit queues behind a running turn', async () => {
    let body: any;
    api()
      .post('/v2/agents/a/runs', (b) => ((body = b), true))
      .reply(202, { ...accepted, status: 'queued', queuedAt: 1765303498000, queuePosition: 3 });
    const out: any = await appTester(send, bundle({ agent: 'a', prompt: 'p', spend_limit_usd: 0.5 }));
    expect(body).toMatchObject({ spendLimitUsd: 0.5, whileRunning: 'queue', wait: false });
    expect(out).toMatchObject({ status: 'queued', queue_position: 3 });
  });

  it.each([null, '', ' \t '])('a blank spend limit (%j) is omitted, not 0', async (blank) => {
    let body: any;
    api().post('/v2/agents/a/runs', (b) => ((body = b), true)).reply(200, accepted);
    await appTester(send, bundle({ agent: 'a', prompt: 'p', spend_limit_usd: blank }));
    expect(body).toEqual({ prompt: 'p', wait: false, admission: 'queue' });
  });

  it('refuses a spend limit that is not a number', async () => {
    const err: any = await appTester(send, bundle({ agent: 'a', prompt: 'p', spend_limit_usd: 'lots' })).catch((e) => e);
    expect(err.message).toContain('Spend Limit (USD) must be a number of 0 or more.');
  });

  it('requires a message', async () => {
    const err: any = await appTester(send, bundle({ agent: 'a', prompt: '  ' })).catch((e) => e);
    expect(err.message).toContain('Message is required.');
  });
});
