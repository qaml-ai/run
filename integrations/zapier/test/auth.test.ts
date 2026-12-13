import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { API_KEY, App, api, appTester, bundle } from './helpers';

afterEach(() => nock.cleanAll());

describe('authentication', () => {
  it('tests the key with GET /v2/me and labels the connection with the account name', async () => {
    api()
      .get('/v2/me')
      .reply(200, { tenantId: 'ten_0a1b2c3d', name: 'Acme Robotics', balanceUsd: 12.5, defaultModel: 'azure/gpt-6-luna' });
    const me = await appTester(App.authentication!.test as any, bundle({}));
    expect(me).toEqual({ tenantId: 'ten_0a1b2c3d', name: 'Acme Robotics', team: undefined });
    const label = await appTester(App.authentication!.connectionLabel as any, bundle(me as any));
    expect(label).toBe('Acme Robotics');
    expect(label).not.toContain(API_KEY);
    expect(nock.isDone()).toBe(true);
  });

  it('prefers the team name, and never falls back to the key', async () => {
    const label = await appTester(App.authentication!.connectionLabel as any, bundle({ tenantId: 'ten_1', name: 'x', team: { name: 'Team A' } }));
    expect(label).toBe('Team A');
    const bare = await appTester(App.authentication!.connectionLabel as any, bundle({}));
    expect(bare).toBe('camelRun account');
  });

  it('a rejected key is an expired connection whose message hides the key', async () => {
    api()
      .get('/v2/me')
      .reply(401, { error: { code: 'unauthorized', message: `Invalid API key ${API_KEY}` } });
    const err = await appTester(App.authentication!.test as any, bundle({})).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('ExpiredAuthError');
    expect((err as Error).message).toContain('camelRun rejected the API key');
    expect((err as Error).message).not.toContain(API_KEY);
    expect((err as Error).message).not.toContain('cr_live_');
  });

  it('the API key field is a required password field', () => {
    const field = (App.authentication as any).fields[0];
    expect(field).toMatchObject({ key: 'apiKey', type: 'password', required: true });
    expect(field.helpText).toContain('https://run.camelai.com/console/api-keys');
  });
});
