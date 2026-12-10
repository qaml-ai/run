import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_TIMEOUT_MS, includeApiKey, retryAfter } from '../src/api';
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

  it('429 Retry-After: 0 waits at least a second; the body\'s retryAfterSeconds is the fallback', async () => {
    api().get('/v2/agents/a1').reply(429, { error: { code: 'concurrency_limit_exceeded', message: 'busy' } }, { 'Retry-After': '0' });
    const zero: any = await appTester(findAgent, bundle({ agent: 'a1' })).catch((e) => e);
    expect(JSON.parse(zero.message).delay).toBe(1);
    api().get('/v2/agents/a1').reply(429, { error: { code: 'rate_limited', message: 'slow down', retryAfterSeconds: 42 } });
    const body: any = await appTester(findAgent, bundle({ agent: 'a1' })).catch((e) => e);
    expect(JSON.parse(body.message)).toEqual({ message: 'camelRun rate limit (rate_limited): slow down', delay: 42 });
    api().get('/v2/agents/a1').reply(429, 'Too Many Requests');
    const none: any = await appTester(findAgent, bundle({ agent: 'a1' })).catch((e) => e);
    expect(JSON.parse(none.message).delay).toBe(60);
  });

  it('an HTTP-date Retry-After is turned into seconds', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    const at = new Date(now + 30_000).toUTCString();
    expect(retryAfter({ getHeader: () => at } as any, undefined, now)).toBe(30);
    expect(retryAfter({ getHeader: () => new Date(now - 5_000).toUTCString() } as any, undefined, now)).toBe(1);
  });

  it('every request gets a 25 s timeout unless it sets one', () => {
    const req: any = includeApiKey({ url: 'x' } as any, {} as any, { authData: { apiKey: ' k ' } } as any);
    expect(req.timeout).toBe(DEFAULT_TIMEOUT_MS);
    expect(DEFAULT_TIMEOUT_MS).toBe(25_000);
    expect(req.headers.Authorization).toBe('Bearer k');
    expect(includeApiKey({ url: 'x', timeout: 10_000 } as any, {} as any, { authData: {} } as any).timeout).toBe(10_000);
  });

  it.each([401, 429, 500])('skipThrowForStatus only lets a 404 through, not a %i', async (status) => {
    api().get('/v2/agents/a/runs/r').reply(status, { error: { code: 'x', message: 'nope' } });
    const err: any = await appTester(App.searches!.find_run.operation.perform as any, bundle({ agent: 'a', run_id: 'r' })).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe(status === 401 ? 'ExpiredAuthError' : status === 429 ? 'ThrottledError' : 'AppError');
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
