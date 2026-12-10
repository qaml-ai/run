import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import App from '../src/index';

const require = createRequire(__filename);
const built = existsSync(join(__dirname, '..', 'dist', 'index.js'));

describe('package entry point', () => {
  // CI builds before it tests; locally run `npm run build` first.
  it.skipIf(!built)('index.js loads the built app with the same operations', () => {
    const entry = require('../index.js');
    expect(entry.version).toBe(App.version);
    expect(entry.platformVersion).toBe(App.platformVersion);
    expect(Object.keys(entry.triggers).sort()).toEqual(Object.keys(App.triggers!).sort());
    expect(Object.keys(entry.creates).sort()).toEqual(Object.keys(App.creates!).sort());
    expect(Object.keys(entry.searches).sort()).toEqual(Object.keys(App.searches!).sort());
    expect(typeof entry.authentication.test).toBe('function');
    expect(entry.beforeRequest).toHaveLength(1);
    expect(entry.afterResponse).toHaveLength(1);
  });
});
