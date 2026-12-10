import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { seg } from '../src/api';
import { App, appTester, bundle } from './helpers';

afterEach(() => nock.cleanAll());

describe('path segments', () => {
  it('encodes ids and keys', () => {
    expect(seg(' support triage ')).toBe('support%20triage');
    expect(seg('a/b')).toBe('a%2Fb');
    expect(seg('...')).toBe('...');
  });

  it.each(['', '  ', '.', '..', ' .. '])('refuses %j', (value) => {
    expect(() => seg(value, 'Agent')).toThrow(/Agent must not be empty, \\"\.\\" or \\"\.\.\\"/);
  });

  it('a ".." agent or run never reaches the API', async () => {
    // No interceptor: any request would fail with a nock "no match" error instead of this one.
    nock.disableNetConnect();
    const find: any = await appTester(App.searches!.find_agent.operation.perform as any, bundle({ agent: '..' })).catch((e) => e);
    expect(find.message).toContain('Agent must not be empty');
    const send: any = await appTester(App.creates!.send_message.operation.perform as any, bundle({ agent: '..', prompt: 'hi' })).catch((e) => e);
    expect(send.message).toContain('Agent must not be empty');
    const run: any = await appTester(App.searches!.find_run.operation.perform as any, bundle({ agent: 'a', run_id: '.' })).catch((e) => e);
    expect(run.message).toContain('Run ID must not be empty');
    expect(JSON.parse(run.message).status).toBe(400);
    nock.enableNetConnect();
  });
});
