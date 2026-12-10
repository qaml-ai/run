import { validateAppDefinition } from 'zapier-platform-schema';
import { describe, expect, it } from 'vitest';
import { App } from './helpers';
import pkg from '../package.json';

const FORBIDDEN = /\b(zapier|zap|zaps|no-code|workflow automation|connect apps)\b/i;

function operations() {
  return [
    ...Object.values(App.triggers ?? {}),
    ...Object.values(App.creates ?? {}),
    ...Object.values(App.searches ?? {}),
  ] as any[];
}

describe('app definition', () => {
  it('validates against zapier-platform-schema', () => {
    const result = validateAppDefinition(JSON.parse(JSON.stringify(App, (_k, v) => (typeof v === 'function' ? '$func$2$f$' : v))));
    expect(result.errors.map((e: any) => `${e.property} ${e.message}`)).toEqual([]);
  });

  it('every operation has a noun, label, description, sample, output fields and help text on each input', () => {
    for (const op of operations()) {
      expect(op.noun, op.key).toBeTruthy();
      expect(op.display.label, op.key).toMatch(/^[A-Z][A-Za-z]*( [A-Z][A-Za-z]*| to| or)*$/);
      expect(op.display.description, op.key).toMatch(/\.$/);
      expect(op.operation.sample, op.key).toBeTruthy();
      expect(op.operation.outputFields?.length, op.key).toBeGreaterThan(0);
      for (const field of op.operation.inputFields ?? []) {
        expect(field.helpText, `${op.key}.${field.key}`).toBeTruthy();
      }
    }
  });

  it('output field labels are unique within each operation', () => {
    for (const op of operations()) {
      const labels = (op.operation.outputFields ?? []).map((f: any) => f.label);
      expect(new Set(labels).size, `${op.key}: ${labels.join(', ')}`).toBe(labels.length);
    }
  });

  it('samples carry the keys their output fields name', () => {
    for (const op of operations()) {
      for (const field of op.operation.outputFields ?? []) {
        if (field.key.includes('[]')) continue;
        expect(op.operation.sample, `${op.key}.${field.key}`).toHaveProperty(field.key);
      }
    }
  });

  it('trigger descriptions start "Triggers when"', () => {
    for (const trigger of Object.values(App.triggers ?? {}) as any[]) {
      expect(trigger.display.description).toMatch(/^Triggers when .*\.$/);
    }
  });

  it('agent fields use the agent dropdown and the model field the model dropdown', () => {
    expect((App.creates!.send_message.operation.inputFields as any[])[0].dynamic).toBe('agent_list.id.key');
    expect((App.searches!.find_run.operation.inputFields as any[])[0].dynamic).toBe('agent_list.id.key');
    expect((App.searches!.get_history.operation.inputFields as any[])[0].dynamic).toBe('agent_list.id.key');
    expect((App.triggers!.run_completed.operation.inputFields as any[])[0].dynamic).toBe('agent_list.id.key');
    expect((App.creates!.upsert_agent.operation.inputFields as any[]).find((f) => f.key === 'model').dynamic).toBe('model_list.id.name');
  });

  it('samples use ISO-8601 dates', () => {
    const isoish = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    for (const op of operations()) {
      for (const [key, value] of Object.entries(op.operation.sample)) {
        if (key.endsWith('_at') && value !== null) expect(value, `${op.key}.${key}`).toMatch(isoish);
      }
    }
  });

  it('is framed as a developer runtime: no destructive actions, no automation-product wording', () => {
    const keys = operations().map((op) => op.key);
    expect(keys.some((k) => /delete|remove|destroy/.test(k))).toBe(false);
    expect(pkg.description).toMatch(/^camelRun is a /);
    const text = JSON.stringify([pkg.description, App.authentication, operations().map((op) => [op.display, op.operation.inputFields])]);
    expect(text).not.toMatch(FORBIDDEN);
  });
});
