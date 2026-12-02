import { getAgentStub } from "../agent-do.ts";
import { openSecret, vaultSecret } from "../crypto.ts";
import { ApiError, extractApiError, type ChannelWebhookSettings, type Env, type QueueMessagePayload } from "../types.ts";
import { getTenantStub } from "../tenant-do.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import { endUserAgentKey, ensureChannelAgent, legacyAgentKey } from "./agents.ts";
import { httpDeliveryKey, parseHttpInbound, verifyChannelSignature } from "./adapters/http.ts";
import type { ChannelOrigin, ChannelRuntimeConfig } from "./types.ts";

/** The fields of a channel the http path reads (a legacy row has no scope: it is "thread"). */
export interface HttpChannelRecord {
  id: string;
  tenantId: string;
  kind: string;
  name: string;
  definition: string | null;
  agentConfigJson: string;
  outboundUrl: string | null;
  sealedSecret: string | null;
  webhookSettings?: ChannelWebhookSettings;
  scope?: ChannelRuntimeConfig["scope"];
}

export interface HttpInboundDeps {
  /** Claim a delivery key for 7 days; false when it was already claimed (a retry). */
  claim(key: string): Promise<boolean>;
  release(key: string): Promise<void>;
  log(outcome: string, fields: { eventId?: string; conversation?: string; detail?: string }): void;
}

/**
 * The `http` kind (and the legacy slack-webhook and email-webhook rows), with v2's existing semantics kept exactly:
 * verification by `webhookSettings`, the `ch_<channel>_<thread>` agent key, the delivery-key dedupe, the reply
 * through `outboundUrl`, and the response body. `wait: false` acknowledges first and runs after.
 */
export async function processHttpInbound(
  env: Env,
  record: HttpChannelRecord,
  input: { rawBody: string; headers: Headers; authenticatedTenantId?: string; wait: boolean },
  deps: HttpInboundDeps,
): Promise<Record<string, unknown>> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(input.rawBody);
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    throw new ApiError(400, "invalid_json", "Expected JSON inbound payload");
  }
  // Slack's setup handshake only echoes the challenge and never starts a run.
  if (record.kind === "slack" && body.type === "url_verification" && typeof body.challenge === "string") {
    return { challenge: body.challenge };
  }
  let signatureVerified = false;
  if (!input.authenticatedTenantId && record.sealedSecret) {
    try {
      await verifyChannelSignature(input.rawBody, input.headers, await openSecret(record.sealedSecret, vaultSecret(env)), record.webhookSettings);
    } catch (error) {
      deps.log("rejected", { detail: extractApiError(error)?.code ?? "invalid_signature" });
      throw error;
    }
    signatureVerified = true;
  }
  const parsed = parseHttpInbound(env, record, input.rawBody, body, Boolean(record.sealedSecret && signatureVerified));
  if (!parsed.promptText.trim()) throw new ApiError(400, "invalid_request", "Inbound channel message has empty text");

  const deliveryKey = httpDeliveryKey(input.headers, record.webhookSettings);
  if (deliveryKey && !(await deps.claim(deliveryKey))) {
    deps.log("duplicate", { eventId: deliveryKey });
    return { ok: true, accepted: true, duplicate: true, channelId: record.id };
  }
  // The tenant's own end user: with `scope: "user"` each gets an agent of its own.
  const conversationKey = record.scope === "user" && parsed.endUser
    ? `u_${parsed.endUser}`
    : record.scope === "shared" ? "shared" : parsed.threadId;
  try {
    const agentKey = record.scope === "user" && parsed.endUser
      ? await scopedUserAgentKey(env, record, parsed.endUser)
      : legacyAgentKey(record.id, conversationKey);
    const { agentId } = await ensureChannelAgent(env, {
      id: record.id, tenantId: record.tenantId, name: record.name, kind: record.kind, definition: record.definition,
      agentConfigJson: record.agentConfigJson, bindChannel: false,
    }, agentKey);
    const agentStub = getAgentStub(env, agentId);
    const actor = parsed.endUser ? `channel:http:${parsed.endUser}` : record.webhookSettings?.sender;
    const origin: ChannelOrigin | undefined = parsed.endUser
      ? {
          channel: { id: record.id, kind: "http" },
          conversation: { id: conversationKey, type: "dm" },
          // The tenant's own server names its end user over an authenticated or signed request.
          from: { id: parsed.endUser, verified: Boolean(input.authenticatedTenantId || signatureVerified) },
          public: false,
        }
      : undefined;
    const runRecord = await agentStub.startRun({
      prompt: parsed.promptText,
      ...(actor ? { actor } : {}),
      ...(deliveryKey ? { idempotencyKey: `channel:${record.id}:${deliveryKey}` } : {}),
      ...(origin ? { origin } : {}),
      wait: input.wait,
    });
    if (parsed.replyUrl) {
      const replyBase: Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText"> = {
        kind: "channel_reply", tenantId: record.tenantId, channelId: record.id, channelKind: record.kind,
        outboundUrl: parsed.replyUrl, sealedSecret: record.sealedSecret, threadId: parsed.threadId, agentId, runId: runRecord.id,
        ...(parsed.endUser ? { meta: { endUser: parsed.endUser } } : {}),
      };
      if (runRecord.text) {
        // The run already ran and was billed: the reply goes on the agent's durable outbox, which retries it.
        await agentStub.enqueueOutboundDelivery({ ...replyBase, replyText: runRecord.text });
      } else if (runRecord.status === "queued" || runRecord.status === "running" || runRecord.status === "input_required") {
        // Async delivery: persist the reply destination in AgentDO so run settlement enqueues it.
        await agentStub.registerChannelReplyOnRunComplete(runRecord.id, replyBase);
      }
    }
    deps.log("run_started", { eventId: deliveryKey, conversation: conversationKey, detail: runRecord.status });
    return {
      ok: true, accepted: true, channelId: record.id, threadId: parsed.threadId, agentId, agentKey,
      runId: runRecord.id, status: runRecord.status, reply: runRecord.text,
      ...(parsed.endUser ? { endUser: parsed.endUser } : {}),
    };
  } catch (error) {
    // startRun's durable idempotency key protects the run if the RPC response was lost. Releasing the claim lets a
    // failed delivery retry preparation.
    if (deliveryKey) await deps.release(deliveryKey);
    deps.log("failed", { eventId: deliveryKey, detail: extractApiError(error)?.code ?? "error" });
    throw error;
  }
}

/**
 * The agent of a `scope: "user"` end user. One whose agent predates the digest key keeps it when the old key is exactly
 * `u_<endUser>` (nothing replaced or cut) and every run on that agent came from this end user.
 */
async function scopedUserAgentKey(env: Env, record: HttpChannelRecord, endUser: string): Promise<string> {
  const key = await endUserAgentKey(record.id, endUser);
  const tenantStub = getTenantStub(env, record.tenantId);
  if (!/^[A-Za-z0-9_-]{1,62}$/.test(endUser) || await tenantStub.resolveAgent(key)) return key;
  const legacy = await tenantStub.resolveAgent(legacyAgentKey(record.id, `u_${endUser}`));
  if (!legacy) return key;
  let recorded: { runs: number; actors: Array<string | null> };
  try {
    recorded = await getAgentStub(env, legacy.id).getRunActors();
  } catch (error) {
    if (isMissingRpcMethod(error, "getRunActors")) {
      throw new ApiError(503, "agent_update_pending", "This end user's agent is finishing an update; retry the request shortly");
    }
    throw error;
  }
  const own = recorded.runs > 0 && recorded.actors.length === 1 && recorded.actors[0] === `channel:http:${endUser}`;
  return own ? legacy.key : key;
}
