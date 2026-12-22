import { createHmac } from "node:crypto";
import { requestTraceParent } from "./lib/traceparent.ts";
import type { Context } from "hono";
import { assertScope, assertTenantScope, authenticateRequest, verifyAdminHeader } from "./auth.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";
import { equalVoiceSecret, getVoiceCallStub } from "./voice-call-do.ts";
import {
  elevenlabsCalls,
  VOICE_ELEVENLABS_INDEX_DO_NAME,
  type ElevenLabsPostCall,
} from "./voice/elevenlabs.ts";
import {
  createVoiceCall,
  endVoiceCall,
  getVoiceCall,
  listVoiceCalls,
  recordVoiceCallTranscript,
  updateVoiceCall,
} from "./voice-service.ts";

const NO_STORE = { "Cache-Control": "no-store" };

async function readJsonBody(req: Request, maxBytes = 64 * 1024, allowEmpty = true): Promise<unknown> {
  const buf = await req.arrayBuffer();
  if (buf.byteLength > maxBytes) throw new ApiError(413, "payload_too_large", "Request too large");
  const text = new TextDecoder().decode(buf).trim();
  if (!text) {
    if (allowEmpty) return {};
    throw new ApiError(400, "invalid_request", "Expected JSON body");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Invalid JSON");
  }
}

export async function handleCreateVoiceCall(c: Context<{ Bindings: Env }>): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  if (auth.kind === "repo") {
    throw new ApiError(403, "forbidden", "Repository-scoped tokens cannot access voice endpoints");
  }
  const raw = await readJsonBody(c.req.raw, 512 * 1024, false);
  const { onceSecret, ...callCreated } = await createVoiceCall(c.env, auth, raw, new URL(c.req.url).origin);

  const headers: Record<string, string> = { ...NO_STORE };
  if (onceSecret && c.req.header("idempotency-key")) {
    headers["Idempotency-Secret"] = "once";
  }
  return c.json(callCreated, 201, headers);
}

export async function handleListVoiceCalls(c: Context<{ Bindings: Env }>): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth, ["voice:read", "agent:read"]);
  const { calls } = await listVoiceCalls(c.env, auth, {
    state: c.req.query("state"),
    limit: Number(c.req.query("limit")) || 50,
  });
  return c.json({ calls, next: null }, 200, NO_STORE);
}

export async function handleGetVoiceCall(c: Context<{ Bindings: Env }>): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertScope(auth, ["voice:read", "agent:read"]);
  const call = await getVoiceCall(c.env, auth, c.req.param("id") ?? "");
  return c.json(call, 200, NO_STORE);
}

export async function handleUpdateVoiceCall(c: Context<{ Bindings: Env }>): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertScope(auth, ["voice:write", "agent:run"]);
  const call = await updateVoiceCall(c.env, auth, c.req.param("id") ?? "", await readJsonBody(c.req.raw));
  return c.json(call, 200, NO_STORE);
}

export async function handleEndVoiceCall(c: Context<{ Bindings: Env }>, withBody: boolean): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertScope(auth, ["voice:write", "agent:run"]);
  const call = await endVoiceCall(
    c.env,
    auth,
    c.req.param("id") ?? "",
    withBody ? await readJsonBody(c.req.raw) : undefined,
  );
  return c.json(call, 200, NO_STORE);
}

export async function handleVoiceCallTranscript(c: Context<{ Bindings: Env }>): Promise<Response> {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertScope(auth, ["voice:write", "agent:run"]);
  const out = await recordVoiceCallTranscript(
    c.env,
    auth,
    c.req.param("id") ?? "",
    await readJsonBody(c.req.raw, 64 * 1024, false),
  );
  return c.json(out, 202, NO_STORE);
}

export async function handleElevenLabsPostCall(c: Context<{ Bindings: Env }>): Promise<Response> {
  const buf = await c.req.raw.arrayBuffer();
  if (buf.byteLength > 1024 * 1024) throw new ApiError(413, "payload_too_large", "Request too large");
  const raw = Buffer.from(buf);
  let event: ElevenLabsPostCall;
  try {
    event = JSON.parse(raw.toString("utf8")) as ElevenLabsPostCall;
  } catch {
    throw new ApiError(400, "invalid_json", "Invalid JSON");
  }
  const provider = elevenlabsCalls(c.env, new URL(c.req.url).origin);
  const data = event?.data;
  const agent = typeof data?.agent_id === "string" ? await provider.agentFor(data.agent_id) : undefined;
  if (!agent) throw new ApiError(404, "unknown_elevenlabs_agent", "Unknown ElevenLabs agent");
  const secret = await provider.webhookSecret(agent.keyHash);
  const fields = (c.req.header("ElevenLabs-Signature") ?? "").split(",").map((field) => field.trim());
  const timestamp = fields.find((field) => /^t=\d+$/.test(field))?.slice(2);
  const digest = fields.find((field) => /^v0=[0-9a-f]{64}$/.test(field))?.slice(3);
  if (
    !secret ||
    !timestamp ||
    !digest ||
    Math.abs(Date.now() - Number(timestamp) * 1000) > 30 * 60_000 ||
    !equalVoiceSecret(
      Buffer.from(digest, "hex"),
      createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest(),
    )
  ) {
    throw new ApiError(400, "invalid_signature", "Invalid ElevenLabs signature");
  }
  if (
    (event.type === "post_call_transcription" || event.type === "call_initiation_failure") &&
    typeof data.conversation_id === "string"
  ) {
    const conv = await getTenantStub(c.env, VOICE_ELEVENLABS_INDEX_DO_NAME).findElevenLabsConversation(
      data.conversation_id,
      false,
    );
    if (conv) {
      await getVoiceCallStub(c.env, conv.callId).postCall(event);
    }
  }
  return c.json({}, 200, NO_STORE);
}

export async function handleElevenLabsTool(c: Context<{ Bindings: Env }>): Promise<Response> {
  const tool = c.req.param("tool");
  if (tool !== "ask_agent" && tool !== "stay_silent") {
    return c.json({}, 404, NO_STORE);
  }
  const secret = c.req.header("X-Voice-Tool-Secret");
  const input = (await readJsonBody(c.req.raw, 64 * 1024, true)) as {
    conversation_id?: unknown;
    request?: unknown;
  } | null;
  if (secret && typeof input?.conversation_id === "string") {
    const conv = await getTenantStub(c.env, VOICE_ELEVENLABS_INDEX_DO_NAME).findElevenLabsConversation(
      input.conversation_id,
      true,
    );
    if (conv) {
      const result = await getVoiceCallStub(c.env, conv.callId).elevenTool(
        tool,
        typeof input.request === "string" ? input.request : "",
        secret,
        requestTraceParent(),
      );
      if (result) return c.json(result, 200, NO_STORE);
    }
  }
  return c.json({}, 404, NO_STORE);
}

export async function handleAdminElevenLabsDiagnostics(c: Context<{ Bindings: Env }>): Promise<Response> {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const conversationsParam = c.req.query("conversations") ?? c.req.query("pageSize");
  const conversationsPageSize = conversationsParam ? Number(conversationsParam) : undefined;
  const cursor = c.req.query("cursor") || undefined;
  const provider = elevenlabsCalls(c.env, new URL(c.req.url).origin);
  const report = await provider.diagnose(c.env.ELEVENLABS_API_KEY, {
    conversationsPageSize,
    cursor,
  });
  return c.json(report, 200, NO_STORE);
}

export async function handleAdminElevenLabsReset(c: Context<{ Bindings: Env }>): Promise<Response> {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await readJsonBody(c.req.raw, 16 * 1024, true)) as {
    agentId?: unknown;
    model?: unknown;
    includeWebhooks?: unknown;
  };
  const agentId = typeof body?.agentId === "string" && body.agentId.trim() ? body.agentId.trim() : undefined;
  const model = typeof body?.model === "string" && body.model.trim() ? body.model.trim() : undefined;
  const includeWebhooks = body?.includeWebhooks === true;
  const provider = elevenlabsCalls(c.env, new URL(c.req.url).origin);
  const result = await provider.resetCache({ agentId, model, includeWebhooks });
  return c.json({ ok: true, ...result }, 200, NO_STORE);
}
