import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { App, api, appTester, bundle } from './helpers';

afterEach(() => nock.cleanAll());

const findAgent = App.searches!.find_agent.operation.perform as any;

describe('error mapping', () => {
  it('429 is a ThrottledError with the Retry-After delay', async () => {
    api()
      .get('/v2/agents/a1')
      .reply(429, { error: { code: 'rate_limited', message: 'Too many requests' } }, { 'Retry-After': '17' });
    const err: any = await appTester(findAgent, bundle({ agent: 'a1' })).catch((e) => e);
    expect(err.name).toBe('ThrottledError');
    expect(err.message).toContain('Too many requests');
    expect(JSON.parse(err.message).delay ?? err.delay).toBe(17);
  });

  it('a 400 carries the API message and code', async () => {
    api()
      .put('/v2/agents/bad')
      .reply(400, { error: { code: 'model_unavailable', message: 'Model foo/bar is not available to this account' } });
    const err: any = await appTester(App.creates!.upsert_agent.operation.perform as any, bundle({ key: 'bad', model: 'foo/bar' })).catch((e) => e);
    expect(err.name).toBe('AppError');
    const parsed = JSON.parse(err.message);
    expect(parsed.message).toBe('camelRun API error 400 (model_unavailable): Model foo/bar is not available to this account');
    expect(parsed.code).toBe('model_unavailable');
    expect(parsed.status).toBe(400);
  });

  it('a 500 without JSON still reports its status', async () => {
    api().get('/v2/agents/a1').reply(502, 'Bad gateway');
    const err: any = await appTester(findAgent, bundle({ agent: 'a1' })).catch((e) => e);
    expect(err.message).toContain('camelRun API error 502 (http_502): Bad gateway');
  });

  it('a 404 is an error where the step needs the object', async () => {
    api().post('/v2/agents/missing/runs').reply(404, { error: { code: 'agent_not_found', message: "No agent 'missing'" } });
    const err: any = await appTester(App.creates!.send_message.operation.perform as any, bundle({ agent: 'missing', prompt: 'hi' })).catch((e) => e);
    expect(err.message).toContain("404 (agent_not_found): No agent 'missing'");
  });
});
