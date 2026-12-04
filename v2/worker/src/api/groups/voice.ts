import { createHmac } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Auth, assertAgentAccess, verifyAdminHeader } from "../../auth.ts";
import { WorkerEnv } from "../../effect/config.ts";
import { BadRequestError, ForbiddenError, fromPromise, fromSync, NotFoundError, PayloadTooLargeError, UnauthorizedError, type DomainError } from "../../effect/errors.ts";
import { assertScopeEffect } from "../../lib/scopes.ts";
import { getTenantStub } from "../../tenant-do.ts";
import type { AuthContext, Env } from "../../types.ts";
import { equalVoiceSecret, getVoiceCallStub } from "../../voice-call-do.ts";
import {
  elevenlabsCalls,
  VOICE_ELEVENLABS_INDEX_DO_NAME,
  type ElevenLabsPostCall,
} from "../../voice/elevenlabs.ts";
import {
  decodeVoiceInput,
  VoiceCall,
  VoiceCallCreated,
  VoiceCallEndInput,
  VoiceCallInput,
  VoiceCallUpdate,
  VoiceTranscriptInput,
} from "../../voice/schema.ts";
import type { CamelRunApi } from "../contract.ts";
import { apiErrors, decodeRequest, json as jsonResponse, optionalQuery, requestQuery, webRequest } from "../support.ts";

const NO_STORE = { "Cache-Control": "no-store" };
const json = (data: unknown, status = 200, headers = NO_STORE) => jsonResponse(data, status, headers);

const readBody = Effect.fn("VoiceApi.readBody")(function*(request: Request, maxBytes: number) {
  const body = yield* fromPromise(() => request.arrayBuffer());
  if (body.byteLength > maxBytes) {
    return yield* new PayloadTooLargeError({ code: "payload_too_large", message: "Request too large" });
  }
  return body;
});

const jsonBody = Schema.fromJsonString(Schema.Unknown);
const parseJson = (text: string) => decodeRequest(jsonBody, text, "Invalid JSON", "invalid_json");
const callState = Schema.NullOr(Schema.Literals(["live", "ended"]));
const isString = Schema.is(Schema.String);
const decodeTrimmed = Schema.decodeUnknownOption(Schema.Trim.check(Schema.isNonEmpty()));
const optionalTrimmed = (value: unknown) => Option.getOrUndefined(decodeTrimmed(value));

const readJsonBody = Effect.fn("VoiceApi.readJsonBody")(function*(request: Request, maxBytes = 64 * 1024, allowEmpty = true) {
  const text = new TextDecoder().decode(yield* readBody(request, maxBytes)).trim();
  if (text) return yield* parseJson(text);
  if (allowEmpty) return {};
  return yield* new BadRequestError({ code: "invalid_request", message: "Expected JSON body" });
});

const createCall = Effect.fn("VoiceApi.createCall")(function*(env: Env, request: Request) {
  const auth = yield* Auth.use((service) => service.authenticate(env, request));
  const options = yield* decodeVoiceInput(VoiceCallInput, yield* readJsonBody(request, 512 * 1024, false));
  const agentRow = yield* fromPromise(() => getTenantStub(env, auth.tenantId).resolveAgent(options.agent));
  if (!agentRow) {
    return yield* new NotFoundError({ code: "agent_not_found", message: `Unknown agent: ${options.agent}` });
  }
  yield* assertAgentAccess(auth, agentRow.id, "run");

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
  const created = yield* fromPromise(() => getVoiceCallStub(env, id).createCall({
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
  yield* Auth.use((service) => service.assertTenantScope(auth, ["voice:read", "agent:read"]));
  const query = requestQuery(request);
  const state = yield* decodeRequest(callState, query.get("state"), "state must be live or ended");
  const limit = Math.trunc(Math.min(100, Math.max(1, Number(query.get("limit")) || 50)));
  const calls = yield* fromPromise(async () => {
    const ids = await getTenantStub(env, auth.tenantId).listVoiceCallIds({ state, limit });
    return Promise.all(ids.map((id) => getVoiceCallStub(env, id).getCall(auth.tenantId)));
  });
  return json({ calls, next: null });
});

function scopedAgentId(auth: AuthContext): string | undefined {
  return auth.kind === "agent" ? (auth.agentId ?? "") : undefined;
}

const authorizeCall = Effect.fn("VoiceApi.authorizeCall")(function*(env: Env, request: Request, id: string, write: boolean) {
  const auth = yield* Auth.use((service) => service.authenticate(env, request));
  yield* assertScopeEffect(auth, write ? ["voice:write", "agent:run"] : ["voice:read", "agent:read"]);
  if (!id.startsWith("vc_")) {
    return yield* new NotFoundError({ code: "voice_call_not_found", message: "Voice call not found" });
  }
  const stub = yield* fromSync(() => getVoiceCallStub(env, id));
  return { stub, tenant: auth.tenantId, agent: scopedAgentId(auth) };
});

const getCall = Effect.fn("VoiceApi.getCall")(function*(env: Env, request: Request, id: string) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, false);
  return json(yield* fromPromise(() => stub.getCall(tenant, agent)));
});

const updateCall = Effect.fn("VoiceApi.updateCall")(function*(env: Env, request: Request, id: string) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, true);
  const patch = yield* decodeVoiceInput(VoiceCallUpdate, yield* readJsonBody(request));
  return json(yield* fromPromise(() => stub.updateCall(tenant, patch, agent)));
});

const endCall = Effect.fn("VoiceApi.endCall")(function*(env: Env, request: Request, id: string, withBody: boolean) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, true);
  const input: VoiceCallEndInput = withBody ? yield* decodeVoiceInput(VoiceCallEndInput, yield* readJsonBody(request)) : {};
  return json(yield* fromPromise(() => stub.endCall(tenant, input.reason ?? "requested", agent)));
});

const transcript = Effect.fn("VoiceApi.transcript")(function*(env: Env, request: Request, id: string) {
  const { stub, tenant, agent } = yield* authorizeCall(env, request, id, true);
  const input = yield* decodeVoiceInput(VoiceTranscriptInput, yield* readJsonBody(request, 64 * 1024, false));
  return json(yield* fromPromise(() => stub.recordTranscript(tenant, input, agent)), 202);
});

const elevenPostCall = Effect.fn("VoiceApi.elevenPostCall")(function*(env: Env, request: Request) {
  const raw = Buffer.from(yield* readBody(request, 1024 * 1024));
  const event = (yield* parseJson(raw.toString("utf8"))) as ElevenLabsPostCall;
  const provider = elevenlabsCalls(env, new URL(request.url).origin);
  const data = event?.data;
  const agent = isString(data?.agent_id) ? yield* fromPromise(() => provider.agentFor(data.agent_id)) : undefined;
  if (!agent) return yield* new NotFoundError({ code: "unknown_elevenlabs_agent", message: "Unknown ElevenLabs agent" });
  const secret = yield* fromPromise(() => provider.webhookSecret(agent.keyHash));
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
    isString(data.conversation_id)
  ) {
    const conv = yield* fromPromise(() => getTenantStub(env, VOICE_ELEVENLABS_INDEX_DO_NAME).findElevenLabsConversation(
      data.conversation_id,
      false,
    ));
    if (conv) yield* fromPromise(() => getVoiceCallStub(env, conv.callId).postCall(event));
  }
  return json({});
});

const elevenTool = Effect.fn("VoiceApi.elevenTool")(function*(env: Env, request: Request, tool: string) {
  if (tool !== "ask_agent" && tool !== "stay_silent") return json({}, 404);
  const secret = request.headers.get("X-Voice-Tool-Secret");
  const input = (yield* readJsonBody(request)) as { conversation_id?: unknown; request?: unknown } | null;
  const conversationId = input?.conversation_id;
  const toolRequest = input?.request;
  if (secret && isString(conversationId)) {
    const conv = yield* fromPromise(() =>
      getTenantStub(env, VOICE_ELEVENLABS_INDEX_DO_NAME).findElevenLabsConversation(conversationId, true));
    if (conv) {
      const result = yield* fromPromise(() => getVoiceCallStub(env, conv.callId).elevenTool(
        tool,
        isString(toolRequest) ? toolRequest : "",
        secret,
      ));
      if (result) return json(result);
    }
  }
  return json({}, 404);
});

const authorizeAdmin = (env: Env, request: Request) => verifyAdminHeader(env, request)
  ? Effect.void
  : new UnauthorizedError({ code: "unauthorized", message: "Invalid or missing X-Admin-Key" });

const diagnostics = Effect.fn("VoiceApi.diagnostics")(function*(env: Env, request: Request) {
  yield* authorizeAdmin(env, request);
  const query = requestQuery(request);
  const conversationsParam = query.get("conversations") ?? query.get("pageSize");
  const conversationsPageSize = conversationsParam ? Number(conversationsParam) : undefined;
  const cursor = query.get("cursor") || undefined;
  const provider = elevenlabsCalls(env, new URL(request.url).origin);
  return json(yield* fromPromise(() => provider.diagnose(env.ELEVENLABS_API_KEY, { conversationsPageSize, cursor })));
});

const reset = Effect.fn("VoiceApi.reset")(function*(env: Env, request: Request) {
  yield* authorizeAdmin(env, request);
  const body = (yield* readJsonBody(request, 16 * 1024)) as {
    agentId?: unknown;
    model?: unknown;
    includeWebhooks?: unknown;
  };
  const agentId = optionalTrimmed(body?.agentId);
  const model = optionalTrimmed(body?.model);
  const includeWebhooks = body?.includeWebhooks === true;
  const provider = elevenlabsCalls(env, new URL(request.url).origin);
  const result = yield* fromPromise(() => provider.resetCache({ agentId, model, includeWebhooks }));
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

export function voiceHandlers(api: typeof CamelRunApi) {
  return HttpApiBuilder.group(api, "voice", (handlers) => handlers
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
