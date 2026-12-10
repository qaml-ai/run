import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { App, api, appTester, bundle, completedRun, runCompletedEnvelope } from './helpers';

afterEach(() => nock.cleanAll());

const op = App.triggers!.run_completed.operation as any;
const TARGET = 'https://hooks.example.com/hooks/standard/1/abc/';

describe('Run Completed (REST hook)', () => {
  it('subscribes one run.completed webhook and does not keep its secret', async () => {
    let body: any;
    api()
      .post('/v2/webhooks', (b) => ((body = b), true))
      .reply(201, { id: 'wh_1a2b3c4d', url: TARGET, events: ['run.completed'], enabled: true, createdAt: 1765303400000, secret: 'whsec_should_not_be_kept' });
    const out: any = await appTester(op.performSubscribe, bundle({}, { targetUrl: TARGET }));
    expect(body).toEqual({ url: TARGET, events: ['run.completed'] });
    expect(out).toEqual({ id: 'wh_1a2b3c4d', url: TARGET, events: ['run.completed'], enabled: true, createdAt: 1765303400000 });
    expect(JSON.stringify(out)).not.toContain('whsec_');
  });

  it('a refused subscribe surfaces the API message', async () => {
    api().post('/v2/webhooks').reply(400, { error: { code: 'invalid_webhook_url', message: 'Webhook URL must be https' } });
    const err: any = await appTester(op.performSubscribe, bundle({}, { targetUrl: 'http://x' })).catch((e) => e);
    expect(err.message).toContain('400 (invalid_webhook_url): Webhook URL must be https');
  });

  it('unsubscribes by deleting the stored webhook id, and a webhook already gone is fine', async () => {
    api().delete('/v2/webhooks/wh_1a2b3c4d').reply(200, { deleted: true });
    expect(await appTester(op.performUnsubscribe, bundle({}, { subscribeData: { id: 'wh_1a2b3c4d' } }))).toEqual({ deleted: true });
    api().delete('/v2/webhooks/wh_gone').reply(404, { error: { code: 'not_found', message: 'Webhook not found' } });
    expect(await appTester(op.performUnsubscribe, bundle({}, { subscribeData: { id: 'wh_gone' } }))).toEqual({ deleted: false });
  });

  it('perform flattens a delivered envelope into one item keyed by the event id', async () => {
    const out = await appTester(op.perform, bundle({}, { cleanedRequest: runCompletedEnvelope }));
    expect(out).toEqual([
      {
        id: 'evt_8f2c1a9d4e7b6c3a',
        event_type: 'run.completed',
        created_at: '2025-12-09T18:05:02.000Z',
        agent_id: 'agt_3f9c2a71',
        agent_key: 'support-triage',
        run_id: 'run_5b7a90de',
        text: runCompletedEnvelope.data.text,
        output: null,
        actor: null,
        cost_usd: 0.000412,
        input_tokens: 1830,
        output_tokens: 41,
      },
    ]);
    expect(JSON.stringify(out)).not.toContain('ten_0a1b2c3d');
  });

  it('perform filters by the chosen agent (key or id); webhooks are account-wide', async () => {
    const byKey = await appTester(op.perform, bundle({ agent: 'support-triage' }, { cleanedRequest: runCompletedEnvelope }));
    const byId = await appTester(op.perform, bundle({ agent: 'agt_3f9c2a71' }, { cleanedRequest: runCompletedEnvelope }));
    const other = await appTester(op.perform, bundle({ agent: 'billing-bot' }, { cleanedRequest: runCompletedEnvelope }));
    expect((byKey as any[]).length).toBe(1);
    expect((byId as any[]).length).toBe(1);
    expect(other).toEqual([]);
  });

  it('perform maps a run started with an actor (no usage, context left out)', async () => {
    const actorEnvelope = {
      ...runCompletedEnvelope,
      id: 'evt_actor',
      data: { agentId: 'agt_3f9c2a71', agentKey: 'support-triage', runId: 'run_a1', actor: 'user_42', context: { plan: 'pro' }, text: 'ok' },
    };
    const [out]: any = await appTester(op.perform, bundle({}, { cleanedRequest: actorEnvelope }));
    expect(out).toMatchObject({ id: 'evt_actor', actor: 'user_42', text: 'ok', cost_usd: null, input_tokens: null, output_tokens: null });
    expect(JSON.stringify(out)).not.toContain('pro');
  });

  it('unsubscribe without a stored webhook id calls nothing', async () => {
    nock.disableNetConnect();
    expect(await appTester(op.performUnsubscribe, bundle({}, { subscribeData: {} }))).toEqual({ deleted: false });
    nock.enableNetConnect();
  });

  it('perform ignores other event types', async () => {
    const out = await appTester(op.perform, bundle({}, { cleanedRequest: { ...runCompletedEnvelope, type: 'webhook.test', data: { webhookId: 'wh_1' } } }));
    expect(out).toEqual([]);
  });

  it('performList samples the latest completed runs across agents', async () => {
    api()
      .get('/v2/agents')
      .query({ limit: '20', order: 'recent' })
      .reply(200, {
        agents: [
          { id: 'agt_3f9c2a71', key: 'support-triage', latestRun: { id: 'run_5b7a90de', status: 'completed', at: 1765303502000 } },
          { id: 'agt_2', key: 'busy', latestRun: { id: 'run_x', status: 'running', at: 1765303502000 } },
          { id: 'agt_3', key: 'new', latestRun: null },
        ],
      });
    api().get('/v2/agents/agt_3f9c2a71/runs/run_5b7a90de').reply(200, completedRun);
    const out: any = await appTester(op.performList, bundle({}));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'run_5b7a90de', run_id: 'run_5b7a90de', agent_key: 'support-triage', text: completedRun.text, created_at: '2025-12-09T18:05:02.000Z' });
    // The same fields as a live delivery, so mapped steps work with both.
    const live: any = await appTester(op.perform, bundle({}, { cleanedRequest: runCompletedEnvelope }));
    expect(Object.keys(out[0]).sort()).toEqual(Object.keys(live[0]).sort());
  });

  it('performList skips a run that is gone (404)', async () => {
    api()
      .get('/v2/agents')
      .query({ limit: '20', order: 'recent' })
      .reply(200, {
        agents: [
          { id: 'agt_1', key: 'one', latestRun: { id: 'run_gone', status: 'completed', at: 1765303502000 } },
          { id: 'agt_3f9c2a71', key: 'support-triage', latestRun: { id: 'run_5b7a90de', status: 'completed', at: 1765303502000 } },
        ],
      });
    api().get('/v2/agents/agt_1/runs/run_gone').reply(404, { error: { code: 'run_not_found', message: 'Run not found' } });
    api().get('/v2/agents/agt_3f9c2a71/runs/run_5b7a90de').reply(200, completedRun);
    const out: any = await appTester(op.performList, bundle({}));
    expect(out.map((r: any) => r.id)).toEqual(['run_5b7a90de']);
  });

  it("performList with an agent reads that agent's runs", async () => {
    api().get('/v2/agents/support-triage').reply(200, { id: 'agt_3f9c2a71', key: 'support-triage' });
    api()
      .get('/v2/agents/support-triage/runs')
      .reply(200, {
        activeRunId: null,
        runs: [
          { ...completedRun, id: 'run_old', endedAt: 1765300000000 },
          { ...completedRun, id: 'run_failed', status: 'failed' },
          completedRun,
        ],
      });
    const out: any = await appTester(op.performList, bundle({ agent: 'support-triage' }));
    expect(out.map((r: any) => r.id)).toEqual(['run_5b7a90de', 'run_old']);
  });
});
