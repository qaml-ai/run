import { createHmac } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { apiErrors, json as jsonResponse, legacy, optionalQuery, runLegacy, webRequest } from "./api/support.ts";
import { Auth, assertAgentAccess, assertScope, assertTenantScope, verifyAdminHeader } from "./auth.ts";
import { WorkerEnv } from "./effect/config.ts";
import { BadRequestError, ForbiddenError, NotFoundError, PayloadTooLargeError, UnauthorizedError, type DomainError } from "./effect/errors.ts";
import { getTenantStub } from "./tenant-do.ts";
import type { AuthContext, Env } from "./types.ts";
import { equalVoiceSecret, getVoiceCallStub } from "./voice-call-do.ts";
import {
  elevenlabsCalls,
  VOICE_ELEVENLABS_INDEX_DO_NAME,
  type ElevenLabsPostCall,
} from "./voice/elevenlabs.ts";
import {
  decodeVoiceInput,
  VoiceCall,
  VoiceCallCreated,
  VoiceCallEndInput,
  VoiceCallInput,
  VoiceCallUpdate,
  VoiceTranscriptInput,
} from "./voice/schema.ts";

const NO_STORE = { "Cache-Control": "no-store" };
const json = (data: unknown, status = 200, headers = NO_STORE) => jsonResponse(data, status, headers);

const readBody = Effect.fn("VoiceApi.readBody")(function*(request: Request, maxBytes: number) {
  const body = yield* legacy(() => request.arrayBuffer());
  if (body.byteLength > maxBytes) {
    return yield* new PayloadTooLargeError({ code: "payload_too_large", message: "Request too large" });
  }
  return body;
});

const parseJson = (text: string) => Effect.try({
  try: () => JSON.parse(text) as unknown,
  catch: () => new BadRequestError({ code: "invalid_json", message: "Invalid JSON" }),
});

const readJsonBody = Effect.fn("VoiceApi.readJsonBody")(function*(request: Request, maxBytes = 64 * 1024, allowEmpty = true) {
  const text = new TextDecoder().decode(yield* readBody(request, maxBytes)).trim();
  if (text) return yield* parseJson(text);
  if (allowEmpty) return {};
  return yield* new BadRequestError({ code: "invalid_request", message: "Expected JSON body" });
});

const createCall = Effect.fn("VoiceApi.createCall")(function*(env: Env, request: Request) {
  const auth = yield* Auth.use((service) => service.authenticate(env, request));
  const options = yield* decodeVoiceInput(VoiceCallInput, yield* readJsonBody(request, 512 * 1024, false));
  const agentRow = yield* legacy(() => getTenantStub(env, auth.tenantId).resolveAgent(options.agent));
  if (!agentRow) {
    return yield* new NotFoundError({ code: "agent_not_found", message: `Unknown agent: ${options.agent}` });
  }
  yield* legacy(() => assertAgentAccess(auth, agentRow.id, "run"));

  if (auth.kind === "agent") {
    if (options.keyScope !== undefined) {
      return yield* new ForbiddenError({ code: "forbidden", message: "A tenant credential is required to override voice call keyScope" });
    }
    if (options.subject !== undefined) {
      return yield* new ForbiddenError({ code: "forbidden", message: "A tenant credential is required to set the voice call subject" });
    }
  } else if (options.subject === undefined) {
    return yield* new BadRequestError({ code: "invalid_request", message: "subject: subject is required" });
  }

  const agentKeyScope = agentRow.keyScope?.trim() || undefined;
  const effectiveKeyScope = auth.kind === "agent" ? agentKeyScope : (options.keyScope ?? agentKeyScope);
  const effectiveOptions: VoiceCallInput = {
    ...options,
    subject: options.subject ?? `agent:${agentRow.id}`,
    ...(effectiveKeyScope !== undefined ? { keyScope: effectiveKeyScope } : {}),
  };

  const id = "vc_" + crypto.randomUUID().replaceAll("-", "").slice(0, 24);
  const created = yield* legacy(() => getVoiceCallStub(env, id).createCall({
    id,
    tenant: auth.tenantId,
    v2AgentId: agentRow.id,
    options: effectiveOptions,
    origin: new URL(request.url).origin,
    trustedActor: auth.kind !== "agent",
  }));

  const headers = created.onceSecret && request.headers.get("idempotency-key")
    ? { ...NO_STORE, "Idempotency-Secret": "once" }
    : NO_STORE;
  return json({ ...created.call, connect: created.connect }, 201, headers);
});

const listCalls = Effect.fn("VoiceApi.listCalls")(function*(env: Env, request: Request) {
  const auth = yield* Auth.use((service) => service.authenticate(env, request));
  yield* legacy(() => assertTenantScope(auth, ["voice:read", "agent:read"]));
  const query = new URL(request.url).searchParams;
  const state = query.get("state");
  if (state !== null && state !== "live" && state !== "ended") {
    return yield* new BadRequestError({ code: "invalid_request", message: "state must be live or ended" });
  }
  const limit = Math.trunc(Math.min(100, Math.max(1, Number(query.get("limit")) || 50)));
  const ids = yield* legacy(() => getTenantStub(env, auth.tenantId).listVoiceCallIds({ state, limit }));
  const calls = yield* legacy(() => Promise.all(ids.map((id) => getVoiceCallStub(env, id).getCall(auth.tenantId))));
  return json({ calls, next: null });
});

function scopedAgentId(auth: AuthContext): string | undefined {
  return auth.kind === "agent" ? (auth.agentId ?? "") : undefined;
}

const authorizeCall = Effect.fn("VoiceApi.authorizeCall")(function*(env: Env, request: Request, id: string, write: boolean) {
  const auth = yield* Auth.use((service) => service.authenticate(env, request));
  yield* legacy(() => assertScope(auth, write ? ["voice:write", "agent:run"] : ["voice:read", "agent:read"]));
  if (!id.startsWith("vc_")) {
    return yield* new NotFoundError({ code: "voice_call_not_found", message: "Voice call not found" });
  }
  const stub = yield* legacy(() => getVoiceCallStub(env, id));
  return { stub, tenant: auth.tenantId, agent: scopedAgentId(auth) };
});

const getCall = Effect.fn("VoiceApi.getCall")(function*(env: Env, request: Request, id: string) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, false);
  return json(yield* legacy(() => stub.getCall(tenant, agent)));
});

const updateCall = Effect.fn("VoiceApi.updateCall")(function*(env: Env, request: Request, id: string) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, true);
  const patch = yield* decodeVoiceInput(VoiceCallUpdate, yield* readJsonBody(request));
  return json(yield* legacy(() => stub.updateCall(tenant, patch, agent)));
});

const endCall = Effect.fn("VoiceApi.endCall")(function*(env: Env, request: Request, id: string, withBody: boolean) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, true);
  const input: VoiceCallEndInput = withBody ? yield* decodeVoiceInput(VoiceCallEndInput, yield* readJsonBody(request)) : {};
  return json(yield* legacy(() => stub.endCall(tenant, input.reason ?? "requested", agent)));
});

const transcript = Effect.fn("VoiceApi.transcript")(function*(env: Env, request: Request, id: string) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, true);
  const input = yield* decodeVoiceInput(VoiceTranscriptInput, yield* readJsonBody(request, 64 * 1024, false));
  return json(yield* legacy(() => stub.recordTranscript(tenant, input, agent)), 202);
});

const elevenPostCall = Effect.fn("VoiceApi.elevenPostCall")(function*(env: Env, request: Request) {
  const raw = Buffer.from(yield* readBody(request, 1024 * 1024));
  const event = (yield* parseJson(raw.toString("utf8"))) as ElevenLabsPostCall;
  const provider = elevenlabsCalls(env, new URL(request.url).origin);
  const data = event?.data;
  const agent = typeof data?.agent_id === "string" ? yield* legacy(() => provider.agentFor(data.agent_id)) : undefined;
  if (!agent) return yield* new NotFoundError({ code: "unknown_elevenlabs_agent", message: "Unknown ElevenLabs agent" });
  const secret = yield* legacy(() => provider.webhookSecret(agent.keyHash));
  const fields = (request.headers.get("ElevenLabs-Signature") ?? "").split(",").map((field) => field.trim());
  const timestamp = fields.find((field) => /^t=\d+$/.test(field))?.slice(2);
  const digest = fields.find((field) => /^v0=[0-9a-f]{64}$/.test(field))?.slice(3);
  if (
    !secret ||
    !timestamp ||
    !digest ||
    Math.abs((yield* Clock.currentTimeMillis) - Number(timestamp) * 1000) > 30 * 60_000 ||
    !equalVoiceSecret(
      Buffer.from(digest, "hex"),
      createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest(),
    )
  ) {
    return yield* new BadRequestError({ code: "invalid_signature", message: "Invalid ElevenLabs signature" });
  }
  if (
    (event.type === "post_call_transcription" || event.type === "call_initiation_failure") &&
    typeof data.conversation_id === "string"
  ) {
    const conv = yield* legacy(() => getTenantStub(env, VOICE_ELEVENLABS_INDEX_DO_NAME).findElevenLabsConversation(
      data.conversation_id,
      false,
    ));
    if (conv) yield* legacy(() => getVoiceCallStub(env, conv.callId).postCall(event));
  }
  return json({});
});

const elevenTool = Effect.fn("VoiceApi.elevenTool")(function*(env: Env, request: Request, tool: string) {
  if (tool !== "ask_agent" && tool !== "stay_silent") return json({}, 404);
  const secret = request.headers.get("X-Voice-Tool-Secret");
  const input = (yield* readJsonBody(request)) as { conversation_id?: unknown; request?: unknown } | null;
  const conversationId = input?.conversation_id;
  if (secret && typeof conversationId === "string") {
    const conv = yield* legacy(() =>
      getTenantStub(env, VOICE_ELEVENLABS_INDEX_DO_NAME).findElevenLabsConversation(conversationId, true));
    if (conv) {
      const result = yield* legacy(() => getVoiceCallStub(env, conv.callId).elevenTool(
        tool,
        typeof input?.request === "string" ? input.request : "",
        secret,
      ));
      if (result) return json(result);
    }
  }
  return json({}, 404);
});

const adminAuth = (env: Env, request: Request) => verifyAdminHeader(env, request)
  ? Effect.void
  : Effect.fail(new UnauthorizedError({ code: "unauthorized", message: "Invalid or missing X-Admin-Key" }));

const diagnostics = Effect.fn("VoiceApi.diagnostics")(function*(env: Env, request: Request) {
  yield* adminAuth(env, request);
  const query = new URL(request.url).searchParams;
  const conversationsParam = query.get("conversations") ?? query.get("pageSize");
  const conversationsPageSize = conversationsParam ? Number(conversationsParam) : undefined;
  const cursor = query.get("cursor") || undefined;
  const provider = elevenlabsCalls(env, new URL(request.url).origin);
  return json(yield* legacy(() => provider.diagnose(env.ELEVENLABS_API_KEY, { conversationsPageSize, cursor })));
});

const reset = Effect.fn("VoiceApi.reset")(function*(env: Env, request: Request) {
  yield* adminAuth(env, request);
  const body = (yield* readJsonBody(request, 16 * 1024)) as {
    agentId?: unknown;
    model?: unknown;
    includeWebhooks?: unknown;
  };
  const agentId = typeof body?.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : undefined;
  const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  const includeWebhooks = body?.includeWebhooks === true;
  const provider = elevenlabsCalls(env, new URL(request.url).origin);
  const result = yield* legacy(() => provider.resetCache({ agentId, model, includeWebhooks }));
  return json({ ok: true, ...result });
});

const id = { id: Schema.String };
const callErrors = apiErrors(400, 401, 402, 403, 404, 409, 413, 429, 500, 502, 503, 504);
const callsPath = "/v2/voice/calls";
const callPath = "/v2/voice/calls/:id";
const elevenPath = "/v2/voice/providers/elevenlabs";
const adminPath = "/v2/admin/voice/elevenlabs";

export const VoiceGroup = HttpApiGroup.make("voice").add(
  HttpApiEndpoint.post("create", callsPath, {
    payload: VoiceCallInput,
    success: VoiceCallCreated.pipe(HttpApiSchema.status(201)),
    error: callErrors,
  }),
  HttpApiEndpoint.get("list", callsPath, {
    query: optionalQuery("state", "limit"),
    success: Schema.Struct({ calls: Schema.Array(VoiceCall), next: Schema.Null }),
    error: callErrors,
  }),
  HttpApiEndpoint.get("get", callPath, { params: id, success: VoiceCall, error: callErrors }),
  HttpApiEndpoint.patch("update", callPath, { params: id, payload: VoiceCallUpdate, success: VoiceCall, error: callErrors }),
  HttpApiEndpoint.delete("delete", callPath, { params: id, success: VoiceCall, error: callErrors }),
  HttpApiEndpoint.post("end", `${callPath}/end`, { params: id, payload: VoiceCallEndInput, success: VoiceCall, error: callErrors }),
  HttpApiEndpoint.post("transcript", `${callPath}/transcript`, {
    params: id,
    payload: VoiceTranscriptInput,
    success: Schema.Struct({ seq: Schema.Number }).pipe(HttpApiSchema.status(202)),
    error: callErrors,
  }),
  HttpApiEndpoint.post("elevenPostCall", `${elevenPath}/post-call`, { success: Schema.Unknown, error: callErrors }),
  HttpApiEndpoint.post("elevenTool", `${elevenPath}/tools/:tool`, {
    params: { tool: Schema.String }, success: Schema.Unknown, error: callErrors,
  }),
  HttpApiEndpoint.get("diagnostics", adminPath, {
    query: optionalQuery("conversations", "pageSize", "cursor"), success: Schema.Unknown, error: callErrors,
  }),
  HttpApiEndpoint.post("reset", `${adminPath}/reset`, { success: Schema.Unknown, error: callErrors }),
);

type VoiceResponse = Effect.Effect<HttpServerResponse.HttpServerResponse, DomainError, Auth>;
type VoiceRequest = { request: HttpServerRequest.HttpServerRequest };
const requestHandler = (op: (env: Env, request: Request) => VoiceResponse) =>
  ({ request }: VoiceRequest) =>
    Effect.flatMap(WorkerEnv, (env) => op(env, webRequest(request))).pipe(Effect.provide(Auth.layer));
const pathHandler = <const K extends string>(key: K, op: (env: Env, request: Request, param: string) => VoiceResponse) =>
  ({ request, params }: VoiceRequest & { params: Record<K, string> }) =>
    requestHandler((env, web) => op(env, web, params[key]))({ request });

export function voiceHandlers<Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups> & { readonly groups: { readonly voice: { readonly identifier: "voice" } } },
) {
  // The builder uses only this group's routes when it receives a composed API.
  const voice = api as unknown as HttpApi.HttpApi<Id, typeof VoiceGroup>;
  return HttpApiBuilder.group(voice, "voice", (handlers) => handlers
    .handleRaw("create", requestHandler(createCall))
    .handleRaw("list", requestHandler(listCalls))
    .handleRaw("get", pathHandler("id", getCall))
    .handleRaw("update", pathHandler("id", updateCall))
    .handleRaw("delete", pathHandler("id", (env, request, id) => endCall(env, request, id, false)))
    .handleRaw("end", pathHandler("id", (env, request, id) => endCall(env, request, id, true)))
    .handleRaw("transcript", pathHandler("id", transcript))
    .handleRaw("elevenPostCall", requestHandler(elevenPostCall))
    .handleRaw("elevenTool", pathHandler("tool", elevenTool))
    .handleRaw("diagnostics", requestHandler(diagnostics))
    .handleRaw("reset", requestHandler(reset)));
}

type VoiceContext = { env: Env; req: { raw: Request } };
type VoicePathContext = { env: Env; req: { raw: Request; param(name: string): string | undefined } };
const run = (effect: VoiceResponse) => runLegacy(effect.pipe(Effect.provide(Auth.layer), Effect.map(HttpServerResponse.toWeb)));

export const handleCreateVoiceCall = (c: VoiceContext) => run(createCall(c.env, c.req.raw));
export const handleListVoiceCalls = (c: VoiceContext) => run(listCalls(c.env, c.req.raw));
export const handleGetVoiceCall = (c: VoicePathContext) => run(getCall(c.env, c.req.raw, c.req.param("id") ?? ""));
export const handleUpdateVoiceCall = (c: VoicePathContext) => run(updateCall(c.env, c.req.raw, c.req.param("id") ?? ""));
export const handleEndVoiceCall = (c: VoicePathContext, withBody: boolean) => run(endCall(c.env, c.req.raw, c.req.param("id") ?? "", withBody));
export const handleVoiceCallTranscript = (c: VoicePathContext) => run(transcript(c.env, c.req.raw, c.req.param("id") ?? ""));
export const handleElevenLabsPostCall = (c: VoiceContext) => run(elevenPostCall(c.env, c.req.raw));
export const handleElevenLabsTool = (c: VoicePathContext) => run(elevenTool(c.env, c.req.raw, c.req.param("tool") ?? ""));
export const handleAdminElevenLabsDiagnostics = (c: VoiceContext) => run(diagnostics(c.env, c.req.raw));
export const handleAdminElevenLabsReset = (c: VoiceContext) => run(reset(c.env, c.req.raw));
