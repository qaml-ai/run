import type { Authentication, Bundle, ZObject } from 'zapier-platform-core';
import { apiUrl } from './api';

type Me = {
  tenantId?: string;
  name?: string;
  team?: { name?: string };
};

/** The connection test: `GET /v2/me`, a read of the account the key belongs to. */
export async function testAuth(z: ZObject, bundle: Bundle): Promise<Me> {
  const response = await z.request({ url: apiUrl('/v2/me'), method: 'GET' });
  const me = response.data as Me;
  return { tenantId: me.tenantId, name: me.name, team: me.team?.name ? { name: me.team.name } : undefined };
}

/** The account (or team) name, else its id: never the key (check D003). */
export async function connectionLabel(z: ZObject, bundle: Bundle): Promise<string> {
  const me = (bundle.inputData ?? {}) as Me;
  return me.team?.name || me.name || me.tenantId || 'camelRun account';
}

const authentication = {
  type: 'custom',
  fields: [
    {
      key: 'apiKey',
      label: 'API Key',
      type: 'password',
      required: true,
      helpText:
        'Your camelRun API key. Create one under API keys in the [camelRun console](https://run.camelai.com/console/api-keys); it starts with `cr_live_`. Use a full-access key: webhooks for the Run Completed trigger need one.',
    },
  ],
  test: testAuth,
  connectionLabel,
} satisfies Authentication;

export default authentication;
