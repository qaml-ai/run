/**
 * Pure Response-free core service for tenant and agent voice calls, shared by
 * `voice-api.ts` (REST adapters) and `hosted-mcp-media.ts` (Hosted MCP tools).
 */
import { assertAgentAccess, assertScope } from "./auth.ts";
import { apiError } from "./lib/reliable.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";
import { getVoiceCallStub } from "./voice-call-do.ts";
import {
  voiceSchemas,
  type VoiceCall,
  type VoiceCallCreated,
  type VoiceCallInput,
} from "./voice/schema.ts";

function parseVoiceSchema<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
  },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ApiError(400, "invalid_request", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "Invalid request"}`);
}

function scopedAgentId(auth: AuthContext): string | undefined {
  return auth.kind === "agent" ? (auth.agentId ?? "") : undefined;
}

export function parseOffsetCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  const trimmed = String(cursor).trim();
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw apiError("invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
}

export async function createVoiceCall(
  env: Env,
  auth: AuthContext,
  rawInput: unknown,
  origin: string,
  opts?: { enforceScope?: boolean },
): Promise<VoiceCallCreated & { onceSecret?: boolean }> {
  if (auth.kind === "repo") {
    throw new ApiError(403, "forbidden", "Repository-scoped tokens cannot access voice endpoints");
  }
  const options = parseVoiceSchema(voiceSchemas().VoiceCallInput, rawInput);
  const enforceScope = opts?.enforceScope !== false;

  if (enforceScope) {
    assertScope(auth, "agent:run");
  }
  const tenantStub = getTenantStub(env, auth.tenantId);
  const agentRow = await tenantStub.resolveAgent(options.agent);
  if (!agentRow) {
    throw new ApiError(404, "agent_not_found", `Unknown agent: ${options.agent}`);
  }
  if (enforceScope) {
    assertAgentAccess(auth, agentRow.id, "run");
  } else if (auth.kind === "agent" && auth.agentId !== agentRow.id) {
    throw new ApiError(403, "forbidden", "Agent token is scoped to a different agent");
  }

  if (auth.kind === "agent") {
    if (options.keyScope !== undefined) {
      throw new ApiError(403, "forbidden", "A tenant credential is required to override voice call keyScope");
    }
    if (options.subject !== undefined) {
      throw new ApiError(403, "forbidden", "A tenant credential is required to set the voice call subject");
    }
  } else if (options.subject === undefined) {
    throw new ApiError(400, "invalid_request", "subject: subject is required");
  }

  const agentKeyScope = agentRow.keyScope?.trim() || undefined;
  const effectiveKeyScope = auth.kind === "agent" ? agentKeyScope : (options.keyScope ?? agentKeyScope);
  const effectiveOptions: VoiceCallInput = {
    ...options,
    subject: options.subject ?? `agent:${agentRow.id}`,
    ...(effectiveKeyScope !== undefined ? { keyScope: effectiveKeyScope } : {}),
  };

  const id = "vc_" + crypto.randomUUID().replaceAll("-", "").slice(0, 24);
  const created = await getVoiceCallStub(env, id).createCall({
    id,
    tenant: auth.tenantId,
    v2AgentId: agentRow.id,
    options: effectiveOptions,
    origin,
    trustedActor: auth.kind !== "agent",
  });

  return { ...created.call, connect: created.connect, ...(created.onceSecret ? { onceSecret: true } : {}) };
}

export async function listVoiceCalls(
  env: Env,
  auth: AuthContext,
  opts: { state?: unknown; limit?: number; cursor?: string; paged?: boolean } = {},
): Promise<{ calls: VoiceCall[]; nextCursor?: string }> {
  if (opts.state !== undefined && opts.state !== null && opts.state !== "live" && opts.state !== "ended") {
    throw new ApiError(400, "invalid_request", "state must be live or ended");
  }
  const state = opts.state ?? null;
  const limit = Math.trunc(Math.min(100, Math.max(1, Number(opts.limit) || 50)));
  const offset = parseOffsetCursor(opts.cursor);
  const tenantStub = getTenantStub(env, auth.tenantId);

  if (!opts.paged && offset === 0) {
    const ids = await tenantStub.listVoiceCallIds({ state, limit });
    const calls = await Promise.all(ids.map((id) => getVoiceCallStub(env, id).getCall(auth.tenantId)));
    return { calls };
  }

  const fetchLimit = Math.min(100, offset + limit + 1);
  const allIds = await tenantStub.listVoiceCallIds({ state, limit: fetchLimit });
  const pageIds = allIds.slice(offset, offset + limit);
  const nextCursor = allIds.length > offset + limit ? String(offset + limit) : undefined;
  const calls = await Promise.all(pageIds.map((id) => getVoiceCallStub(env, id).getCall(auth.tenantId)));
  return { calls, ...(nextCursor ? { nextCursor } : {}) };
}

export async function getVoiceCall(env: Env, auth: AuthContext, id: string): Promise<VoiceCall> {
  if (!id.startsWith("vc_")) throw new ApiError(404, "voice_call_not_found", "Voice call not found");
  return getVoiceCallStub(env, id).getCall(auth.tenantId, scopedAgentId(auth));
}

export async function updateVoiceCall(
  env: Env,
  auth: AuthContext,
  id: string,
  rawPatch: unknown,
): Promise<VoiceCall> {
  if (!id.startsWith("vc_")) throw new ApiError(404, "voice_call_not_found", "Voice call not found");
  const patch = parseVoiceSchema(voiceSchemas().VoiceCallUpdate, rawPatch);
  return getVoiceCallStub(env, id).updateCall(auth.tenantId, patch, scopedAgentId(auth));
}

export async function endVoiceCall(
  env: Env,
  auth: AuthContext,
  id: string,
  rawInput?: unknown,
): Promise<VoiceCall> {
  if (!id.startsWith("vc_")) throw new ApiError(404, "voice_call_not_found", "Voice call not found");
  const input = rawInput !== undefined ? parseVoiceSchema(voiceSchemas().VoiceCallEndInput, rawInput) : {};
  return getVoiceCallStub(env, id).endCall(auth.tenantId, input.reason ?? "requested", scopedAgentId(auth));
}

export async function recordVoiceCallTranscript(
  env: Env,
  auth: AuthContext,
  id: string,
  rawInput: unknown,
): Promise<{ seq: number }> {
  if (!id.startsWith("vc_")) throw new ApiError(404, "voice_call_not_found", "Voice call not found");
  const input = parseVoiceSchema(voiceSchemas().VoiceTranscriptInput, rawInput);
  return getVoiceCallStub(env, id).recordTranscript(auth.tenantId, input, scopedAgentId(auth));
}
