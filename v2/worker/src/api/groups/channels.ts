import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { getAgentStub } from "../../agent-do.ts";
import {
  channelEmailDomain,
  channelEvents,
  channelUsesAuthorizationSignature,
  createChannelRecord,
  deleteChannelRecord,
  getChannelRecord,
  handleAdapterInbound,
  handleChannelInbound,
  listChannelRecords,
  pairChannel,
  testChannel,
  updateChannelRecord,
  wantsStream,
  type ChannelCreateBody,
} from "../../channels.ts";
import { bridgeEvents } from "../../sse-bridge.ts";
import { ApiError, type Env } from "../../types.ts";
import { route, tenantAuth, type RouteInput } from "../routes.ts";
import { readBoundedRequestText, readJson, requestQuery, webJson } from "../support.ts";

async function channelAuth(env: Env, request: Request) {
  const auth = await tenantAuth(env, request, undefined, { allowAdmin: true });
  if (!auth.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  return auth;
}

const MAX_CHANNEL_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB

async function receiveInbound(env: Env, request: Request, channelId: string, isLegacyWebhook: boolean) {
  const rawBody = await readBoundedRequestText(request, MAX_CHANNEL_WEBHOOK_BYTES);
  let authedTenantId: string | undefined;
  if (request.headers.get("Authorization")) {
    try {
      authedTenantId = (await tenantAuth(env, request)).tenantId;
    } catch (error) {
      // A webhook may use Authorization for its own token or HMAC. Invalid
      // CamelRun credentials retain their error on every other channel.
      if (!(await channelUsesAuthorizationSignature(env, channelId))) throw error;
    }
  }
  // Telegram, Slack: verified, recorded and acknowledged by the ChannelDO, then run.
  const adapterResponse = await handleAdapterInbound(env, channelId, rawBody, request, authedTenantId);
  if (adapterResponse) return adapterResponse;
  const stream = !isLegacyWebhook && wantsStream(request);
  const out = await handleChannelInbound(
    env,
    channelId,
    rawBody,
    request.headers,
    authedTenantId,
    // Legacy v1 webhook receivers (e.g. external cron/NAS radars) expect an
    // immediate 202 Accepted while multi-agent runs execute durably in AgentDO.
    // A streamed reply starts the run without waiting and returns its events.
    { wait: !isLegacyWebhook && !stream },
  );
  if (stream && typeof out.agentId === "string" && typeof out.runId === "string" && out.duplicate !== true) {
    const upstream = await bridgeEvents(getAgentStub(env, out.agentId), { after: 0, runId: out.runId, follow: true }, request.signal);
    const streamed = new Response(upstream.body, upstream);
    streamed.headers.set("X-CamelRun-Run", out.runId);
    streamed.headers.set("X-CamelRun-Agent-Key", String(out.agentKey ?? ""));
    return streamed;
  }
  // Preserve Slack's challenge response; accepted deliveries use HTTP 202 on both URLs.
  return webJson(out, typeof out.challenge === "string" ? 200 : 202);
}

type ChannelAuth = Awaited<ReturnType<typeof channelAuth>>;

function channelRoute<const Path extends `/v2/channels${"" | `/${string}`}`>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: Path,
  handle: (input: RouteInput<Path> & { auth: ChannelAuth }) => Response | Promise<Response>,
) {
  return route(method, path, async (input) =>
    handle({ ...input, auth: await channelAuth(input.env, input.request) }));
}

const isDigits = Schema.is(Schema.String.check(Schema.isPattern(/^\d+$/)));

export const channelsRoutes = Layer.mergeAll(
  channelRoute("POST", "/v2/channels", async ({ request, env, auth }) => {
    const body = await readJson<ChannelCreateBody>(request);
    if (body.id !== undefined && auth.kind !== "admin") {
      throw new ApiError(403, "forbidden", "Only an admin can specify a channel ID");
    }
    const created = await createChannelRecord(env, auth.tenantId, body, request);
    return webJson(created, 201);
  }),
  channelRoute("GET", "/v2/channels", async ({ request, env, auth }) => {
    const channels = await listChannelRecords(env, auth.tenantId, request);
    return webJson({ channels, emailDomain: channelEmailDomain(env) });
  }),
  channelRoute("GET", "/v2/channels/:id", async ({ request, env, params, auth }) => {
    return webJson(await getChannelRecord(env, auth.tenantId, params.id, request));
  }),
  channelRoute("PATCH", "/v2/channels/:id", async ({ request, env, params, auth }) => {
    const body = await readJson<ChannelCreateBody & { status?: "active" | "disabled" }>(request);
    return webJson(await updateChannelRecord(env, auth.tenantId, params.id, body, request));
  }),
  channelRoute("DELETE", "/v2/channels/:id", async ({ env, params, auth }) => {
    const result = await deleteChannelRecord(env, auth.tenantId, params.id);
    if (!result.deleted) {
      throw new ApiError(404, "not_found", "Channel not found");
    }
    return webJson(result);
  }),
  channelRoute("POST", "/v2/channels/:id/pair", async ({ env, params, auth }) => {
    return webJson(await pairChannel(env, auth.tenantId, params.id), 201);
  }),
  channelRoute("GET", "/v2/channels/:id/events", async ({ request, env, params, auth }) => {
    const search = requestQuery(request);
    const limit = Number(search.get("limit") ?? "100");
    const before = search.get("before");
    return webJson(await channelEvents(env, auth.tenantId, params.id, {
      limit: Number.isFinite(limit) ? limit : 100,
      ...(isDigits(before) ? { before: Number(before) } : {}),
    }));
  }),
  channelRoute("POST", "/v2/channels/:id/test", async ({ request, env, params, auth }) => {
    const body = await readJson<{ text?: unknown }>(request).catch((): { text?: unknown } => ({}));
    return webJson(await testChannel(env, auth.tenantId, params.id, body.text));
  }),
  route("POST", "/channels/webhook/:id", ({ request, env, params }) => receiveInbound(env, request, params.id, true)),
  route("POST", "/v2/channels/:id/inbound", ({ request, env, params }) => receiveInbound(env, request, params.id, false)),
);
