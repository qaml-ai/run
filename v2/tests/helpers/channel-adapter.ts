import type { ChannelAdapter, Ctx } from "../../worker/src/channels/contract.ts";
import { createEgressFetch } from "../../worker/src/channels/egress.ts";

type Call = { url: string; method: string; headers: Headers; body: string };

/** A stub platform: records every request (after the egress gateway substituted secrets) and answers from `reply`. */
export function stubFetch(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const call = { url: request.url, method: request.method, headers: request.headers, body: request.body ? await request.text() : "" };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { calls, fetcher };
}

export function ctxFor(adapter: ChannelAdapter, secrets: Record<string, string>, fetcher: typeof fetch, extra: Partial<Ctx> = {}): Ctx {
  return {
    channelId: "ch_t.1",
    settings: {},
    account: {},
    secret: name => `{{secret.${name}}}`,
    fetch: createEgressFetch({ manifest: adapter.manifest, secrets, fetcher }),
    log: () => {},
    ...extra,
  };
}

export const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
