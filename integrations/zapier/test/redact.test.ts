import { describe, expect, it } from 'vitest';
import { redact } from '../src/api';
import { API_KEY } from './helpers';

describe('redact', () => {
  it('removes a dotted tenant key whole, with or without the connection key', () => {
    const text = `Invalid API key ${API_KEY}.`;
    expect(redact(text, API_KEY)).toBe('Invalid API key [redacted].');
    expect(redact(text)).toBe('Invalid API key [redacted].');
    expect(redact(text, ` ${API_KEY}\n`)).toBe('Invalid API key [redacted].');
  });

  it('removes a two-dot agent token', () => {
    const token = 'agt_tok_ten0a1b2c3d.agt_3f9c2a71.Qw8eRt5yUi2oPa7sDf4gHj1k';
    const out = redact(`token ${token} rejected`);
    expect(out).toBe('token [redacted] rejected');
    expect(out).not.toContain('Qw8e');
  });

  it('removes webhook secrets and OAuth tokens', () => {
    expect(redact('secret whsec_a1b2c3d4e5f6a7b8 set')).toBe('secret [redacted] set');
    expect(redact('aro_abc.def arr_123 arc_xyz')).toBe('[redacted] [redacted] [redacted]');
  });

  it('removes an unusual connection key by exact match first', () => {
    const odd = 'cr_live_weird+key/with=chars';
    const out = redact(`bad ${odd}`, odd);
    expect(out).toBe('bad [redacted]');
  });
});
