import * as Layer from "effect/Layer";
import { getAgentStub } from "../../agent-do.ts";
import { assertTenantScope, authenticateRequest } from "../../auth.ts";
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
import { route } from "../routes.ts";
import { readBoundedRequestText, readJson, webJson } from "../support.ts";

async function channelAuth(env: Env, request: Request) {
  const auth = await authenticateRequest(env, request, { allowAdmin: true });
  assertTenantScope(auth);
  if (!auth.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  return auth;
}

const MAX_CHANNEL_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB

async function receiveInbound(env: Env, request: Request, channelId: string, isLegacyWebhook: boolean) {
  const rawBody = await readBoundedRequestText(request, MAX_CHANNEL_WEBHOOK_BYTES);
  let authedTenantId: string | undefined;
  if (request.headers.get("Authorization")) {
    try {
      const auth = await authenticateRequest(env, request);
      assertTenantScope(auth);
      authedTenantId = auth.tenantId;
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

export const channelsRoutes = Layer.mergeAll(
  route("POST", "/v2/channels", async ({ request, env }) => {
    const auth = await channelAuth(env, request);
    const body = await readJson<ChannelCreateBody>(request);
    if (body.id !== undefined && auth.kind !== "admin") {
      throw new ApiError(403, "forbidden", "Only an admin can specify a channel ID");
    }
    const created = await createChannelRecord(env, auth.tenantId, body, request);
    return webJson(created, 201);
  }),
  route("GET", "/v2/channels", async ({ request, env }) => {
    const auth = await channelAuth(env, request);
    const channels = await listChannelRecords(env, auth.tenantId, request);
    return webJson({ channels, emailDomain: channelEmailDomain(env) });
  }),
  route("GET", "/v2/channels/:id", async ({ request, env, params }) => {
    const auth = await channelAuth(env, request);
    return webJson(await getChannelRecord(env, auth.tenantId, params.id, request));
  }),
  route("PATCH", "/v2/channels/:id", async ({ request, env, params }) => {
    const auth = await channelAuth(env, request);
    const body = await readJson<ChannelCreateBody & { status?: "active" | "disabled" }>(request);
    return webJson(await updateChannelRecord(env, auth.tenantId, params.id, body, request));
  }),
  route("DELETE", "/v2/channels/:id", async ({ request, env, params }) => {
    const auth = await channelAuth(env, request);
    const result = await deleteChannelRecord(env, auth.tenantId, params.id);
    if (!result.deleted) {
      throw new ApiError(404, "not_found", "Channel not found");
    }
    return webJson(result);
  }),
  route("POST", "/v2/channels/:id/pair", async ({ request, env, params }) => {
    const auth = await channelAuth(env, request);
    return webJson(await pairChannel(env, auth.tenantId, params.id), 201);
  }),
  route("GET", "/v2/channels/:id/events", async ({ request, env, params }) => {
    const auth = await channelAuth(env, request);
    const search = new URL(request.url).searchParams;
    const limit = Number(search.get("limit") ?? "100");
    const before = search.get("before");
    return webJson(await channelEvents(env, auth.tenantId, params.id, {
      limit: Number.isFinite(limit) ? limit : 100,
      ...(before && /^\d+$/.test(before) ? { before: Number(before) } : {}),
    }));
  }),
  route("POST", "/v2/channels/:id/test", async ({ request, env, params }) => {
    const auth = await channelAuth(env, request);
    const body = await readJson<{ text?: unknown }>(request).catch((): { text?: unknown } => ({}));
    return webJson(await testChannel(env, auth.tenantId, params.id, body.text));
  }),
  route("POST", "/channels/webhook/:id", ({ request, env, params }) => receiveInbound(env, request, params.id, true)),
  route("POST", "/v2/channels/:id/inbound", ({ request, env, params }) => receiveInbound(env, request, params.id, false)),
);
