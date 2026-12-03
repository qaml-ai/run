import * as Effect from "effect/Effect";
import { testOverrideUrl } from "../lib/runtime-env.ts";
import { ApiError, type Env } from "../types.ts";
import type { ChannelAdapter, Ctx, OutgoingEmail } from "./contract.ts";
import { createEgressFetch } from "./egress.ts";

const readStored = Effect.fn("ChannelAdapter.readStored")((bucket: R2Bucket, key: string) => Effect.tryPromise({
  try: async () => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  },
  catch: (error) => error,
}));

const sendEmail = Effect.fn("ChannelAdapter.sendEmail")((mail: NonNullable<Env["CHANNEL_EMAIL"]>, message: OutgoingEmail) =>
  Effect.tryPromise({ try: () => mail.send(message), catch: (error) => error }),
);

/**
 * A test stub's API base for an adapter (`CHANNEL_TELEGRAM_API_URL`, `CHANNEL_SLACK_API_URL`): honoured only off
 * production and only for a loopback http URL. Set anywhere else, it is an error, never quietly ignored.
 */
export function adapterApiBase(env: Env, adapterId: string): string | undefined {
  const name = `CHANNEL_${adapterId.toUpperCase()}_API_URL`;
  const value = (env as unknown as Record<string, string | undefined>)[name];
  if (!value?.trim()) return undefined;
  const allowed = testOverrideUrl(env, value);
  if (!allowed) throw new ApiError(500, "invalid_test_override", `${name} is for tests: a loopback http URL on a non-production runtime`);
  return allowed;
}

/** The context an adapter runs with: placeholder secrets, the egress gateway, and the deployment's bindings. */
export function buildAdapterCtx(
  env: Env,
  adapter: ChannelAdapter,
  input: {
    channelId: string;
    credentials: Record<string, string>;
    settings: Record<string, unknown>;
    account: Record<string, string>;
    log: (event: string, fields?: Record<string, string | number | boolean>) => void;
  },
): Ctx {
  const apiBase = adapterApiBase(env, adapter.manifest.id);
  const extraHosts = apiBase ? [new URL(apiBase).host] : [];
  const bucket = env.MEDIA_BUCKET;
  const mail = env.CHANNEL_EMAIL;
  return {
    channelId: input.channelId,
    settings: input.settings,
    account: input.account,
    secret: name => `{{secret.${name}}}`,
    fetch: createEgressFetch({ manifest: adapter.manifest, secrets: input.credentials, extraHosts }),
    log: input.log,
    ...(apiBase ? { apiBase } : {}),
    stored: key => bucket ? Effect.runPromise(readStored(bucket, key)) : Promise.resolve(null),
    ...(mail ? { sendEmail: message => Effect.runPromise(sendEmail(mail, message)) } : {}),
  };
}
