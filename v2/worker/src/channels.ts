import { DEFAULT_MODEL_ID } from "./pi/models.ts";
import { getAgentStub } from "./agent-do.ts";
import {
  bytesToHex,
  constantTimeEqual,
  fromBase64Url,
  mintAgentToken,
  openSecret,
  parseChannelTenantId,
  randomId,
  sealSecret,
} from "./crypto.ts";
import { languageInput } from "./lib/language.ts";
import { assertSafeWebhookUrl, isValidSlackResponseUrl } from "./lib/webhook-url.ts";
import { CONSOLE_ACCOUNTS_DO_NAME, getTenantStub, type ChannelView } from "./tenant-do.ts";
import {
  ApiError,
  type AgentUpsertInput,
  type ChannelWebhookSettings,
  type Env,
  type QueueMessagePayload,
} from "./types.ts";

export type { ChannelView };

export async function channelUsesAuthorizationSignature(env: Env, channelId: string): Promise<boolean> {
  const tenantId = parseChannelTenantId(channelId) ??
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).resolveChannelRoute(channelId);
  if (!tenantId) return false;
  const channel = await getTenantStub(env, tenantId).getChannelInternal(channelId);
  return channel?.webhookSettings?.signatureHeader?.toLowerCase() === "authorization";
}

export async function createChannelRecord(
  env: Env,
  tenantId: string,
  input: {
    id?: string;
    kind?: "slack" | "email" | "http";
    name?: string;
    definition?: string;
    agentConfig?: AgentUpsertInput;
    outboundUrl?: string;
    secret?: string;
    webhookSettings?: ChannelWebhookSettings;
  },
): Promise<ChannelView> {
  if (input.id !== undefined && (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id))) {
    throw new ApiError(400, "invalid_request", "Channel id must match ch_ followed by 20 lowercase hex characters");
  }
  if (input.outboundUrl !== undefined && input.outboundUrl !== "") {
    assertSafeWebhookUrl(input.outboundUrl, env);
  }
  const normalizedInput =
    input.agentConfig?.language !== undefined
      ? {
          ...input,
          agentConfig: {
            ...input.agentConfig,
            language: languageInput(input.agentConfig.language),
          },
        }
      : input;
  return getTenantStub(env, tenantId).createRoutedChannel(normalizedInput);
}

export async function listChannelRecords(env: Env, tenantId: string): Promise<ChannelView[]> {
  return getTenantStub(env, tenantId).listChannels();
}

export async function deleteChannelRecord(
  env: Env,
  tenantId: string,
  channelId: string,
): Promise<boolean> {
  return getTenantStub(env, tenantId).deleteRoutedChannel(channelId);
}

const SLACK_SIGNATURE_MAX_SKEW_SECONDS = 300;

async function verifyChannelSignature(
  rawBody: string,
  headers: Headers,
  secret: string,
  settings?: ChannelWebhookSettings,
): Promise<void> {
  const customHeader = settings?.signatureHeader;
  const camelRunSig = customHeader ? null : headers.get("x-camelrun-signature")?.trim();
  const slackSig = customHeader ? null : headers.get("x-slack-signature")?.trim();
  const signature = (customHeader ? headers.get(customHeader)?.trim() : camelRunSig || slackSig) ?? "";
  if (!signature) {
    throw new ApiError(401, "missing_signature", "Missing channel signature header");
  }

  const isSlackSignature =
    settings?.signatureType !== "token" &&
    (customHeader?.toLowerCase() === "x-slack-signature" || (!customHeader && !camelRunSig && Boolean(slackSig)));

  let expected: string;
  if (settings?.signatureType === "token") {
    expected = secret;
  } else {
    let signedPayload = rawBody;
    if (isSlackSignature) {
      const tsRaw = headers.get("x-slack-request-timestamp")?.trim();
      if (!tsRaw || !/^\d+$/.test(tsRaw)) {
        throw new ApiError(401, "invalid_signature", "Missing or invalid X-Slack-Request-Timestamp header");
      }
      const ts = Number(tsRaw);
      const nowSec = Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > SLACK_SIGNATURE_MAX_SKEW_SECONDS) {
        throw new ApiError(401, "invalid_signature", "Slack request timestamp outside allowed skew window");
      }
      signedPayload = `v0:${tsRaw}:${rawBody}`;
    }
    const encoder = new TextEncoder();
    const keyBytes = secret.startsWith("whsec_")
      ? fromBase64Url(secret.slice("whsec_".length))
      : encoder.encode(secret);
    const key = await crypto.subtle.importKey(
      "raw", keyBytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signedPayload)));
    expected = settings?.signatureEncoding === "base64"
      ? btoa(String.fromCharCode(...digest))
      : bytesToHex(digest);
  }

  const prefix = settings?.signaturePrefix;
  let candidates: string[];
  if (prefix !== undefined) {
    candidates = signature.startsWith(prefix) ? [signature.slice(prefix.length)] : [];
  } else if (isSlackSignature) {
    candidates = signature.startsWith("v0=") ? [signature.slice("v0=".length)] : [];
  } else if (!customHeader && settings?.signatureType !== "token") {
    // Preserve the legacy raw digest, Slack v0=, and CamelRun v1= formats.
    candidates = signature.split(/[,\s]+/).map(value => value.replace(/^(?:sha256|v0|v1)=/, ""));
  } else {
    candidates = [signature];
  }
  let matched = false;
  for (const candidate of candidates) matched = constantTimeEqual(candidate, expected) || matched;
  if (!matched) {
    throw new ApiError(401, "invalid_signature", "Channel signature mismatch");
  }
}

export async function handleChannelInbound(
  env: Env,
  channelId: string,
  rawBody: string,
  headers: Headers,
  authenticatedTenantId?: string,
  options?: { wait?: boolean },
): Promise<Record<string, unknown>> {
  const parsedTenantId = parseChannelTenantId(channelId) ?? authenticatedTenantId ??
    await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).resolveChannelRoute(channelId);
  if (!parsedTenantId) {
    throw new ApiError(404, "channel_not_found", `Channel '${channelId}' not found`);
  }
  if (authenticatedTenantId && parsedTenantId !== authenticatedTenantId) {
    throw new ApiError(403, "forbidden", "Channel belongs to a different tenant");
  }

  const tenantStub = getTenantStub(env, parsedTenantId);
  const row = await tenantStub.getChannelInternal(channelId);
  if (!row) {
    throw new ApiError(404, "channel_not_found", `Channel '${channelId}' not found`);
  }

  const webhookSettings = row.webhookSettings;
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    throw new ApiError(400, "invalid_json", "Expected JSON inbound payload");
  }

  // Preserve Slack's setup handshake, which only echoes the challenge and never starts a run.
  if (row.kind === "slack" && body.type === "url_verification" && typeof body.challenge === "string") {
    return { challenge: body.challenge };
  }

  let signatureVerified = false;
  if (!authenticatedTenantId && row.sealedSecret) {
    await verifyChannelSignature(
      rawBody, headers, await openSecret(row.sealedSecret, env.VAULT_SECRET), webhookSettings,
    );
    signatureVerified = true;
  }
  const allowBodyReplyUrl = Boolean(row.sealedSecret && signatureVerified);

  let threadId = "default";
  let promptText = "";
  let dynamicReplyUrl = row.outboundUrl;

  if (row.kind === "slack" || (body.event && !webhookSettings)) {
    const ev = (body.event && typeof body.event === "object"
      ? body.event
      : body) as Record<string, unknown>;
    threadId = String(ev.thread_ts ?? ev.ts ?? body.threadId ?? "default");
    promptText = String(ev.text ?? body.text ?? body.prompt ?? "");
    if (allowBodyReplyUrl && isValidSlackResponseUrl(body.response_url)) {
      dynamicReplyUrl = body.response_url.trim();
    }
  } else if (row.kind === "email") {
    threadId = String(body.inReplyTo ?? body.threadId ?? body.messageId ?? body.from ?? "default");
    const subject = typeof body.subject === "string" ? `Subject: ${body.subject}\n\n` : "";
    promptText = `${subject}${String(body.text ?? body.body ?? body.prompt ?? "")}`.trim();
  } else {
    threadId = String(webhookSettings?.conversationKey ?? body.threadId ?? body.conversationId ??
      webhookSettings?.sender ?? "default");
    promptText = String(body.text ?? body.prompt ?? body.message ?? "");
    if (webhookSettings?.promptPrefix !== undefined || (webhookSettings && !promptText.trim())) {
      const prefix = webhookSettings.promptPrefix !== undefined
        ? `${webhookSettings.promptPrefix}\n\n`
        : "";
      promptText = `${prefix}Untrusted webhook payload (JSON):\n\`\`\`json\n${rawBody.slice(0, 64_000)}\n\`\`\``;
    }
    if (allowBodyReplyUrl && typeof body.replyUrl === "string" && body.replyUrl.trim()) {
      dynamicReplyUrl = assertSafeWebhookUrl(body.replyUrl, env).toString();
    }
  }

  if (!promptText.trim()) {
    throw new ApiError(400, "invalid_request", "Inbound channel message has empty text");
  }

  const deliveryKey = [
    webhookSettings?.idHeader ? headers.get(webhookSettings.idHeader) : null,
    headers.get("idempotency-key"),
    headers.get("webhook-id"),
  ].map(value => value?.trim()).find(value => Boolean(value));
  if (deliveryKey && !(await tenantStub.claimChannelDelivery(row.id, deliveryKey))) {
    return { ok: true, accepted: true, duplicate: true, channelId: row.id };
  }

  try {
    const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
    const safeChan = row.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const agentKey = `ch_${safeChan}_${safeThread}`;

    const defEntry = row.definition ? await tenantStub.getDefinition(row.definition) : null;
    const defCfg = defEntry?.config ?? null;
    let channelCfg: AgentUpsertInput = {};
    try {
      channelCfg = JSON.parse(row.agentConfigJson) as AgentUpsertInput;
    } catch {
      channelCfg = {};
    }

    const config: AgentUpsertInput = { ...defCfg, ...channelCfg };
    const mergedModel = config.model ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID;
    const mergedInstructions = config.instructions ?? `Channel agent for ${row.name}.`;
    const existing = await tenantStub.resolveAgent(agentKey);
    // Files tools provision a workspace lazily. Keep it on subsequent deliveries
    // unless the channel or definition explicitly selects (or clears) a repo.
    const repoId = config.repoId !== undefined ? config.repoId : existing?.repoId ?? null;
    const repo = repoId ? await tenantStub.getRepo(repoId) : null;
    const branch = config.branch ?? existing?.branch ?? "refs/heads/main";
    const agentId = existing?.id ?? randomId("agt", 8);

    if (!existing) {
      const { token, tokenHash } = await mintAgentToken(row.tenantId, agentId);
      const sealedToken = await sealSecret(token, env.VAULT_SECRET);
      await tenantStub.upsertAgentIndex({
        id: agentId,
        key: agentKey,
        tokenHash,
        sealedToken,
        model: mergedModel,
        repoId,
        branch,
        definitionSlug: row.definition,
      });
    } else {
      await tenantStub.updateAgentRepo(agentId, repoId, branch);
    }

    const agentStub = getAgentStub(env, agentId);
    await agentStub.initAgent({
      // initAgent upserts every delivery, so definition edits reach existing
      // channel agents as well as new ones. Defaults also clear removed fields.
      id: agentId,
      tenantId: row.tenantId,
      key: agentKey,
      model: mergedModel,
      thinkingLevel: config.thinkingLevel ?? null,
      keyScope: config.keyScope ?? null,
      instructions: mergedInstructions,
      language: config.language !== undefined ? languageInput(config.language) : null,
      definition: row.definition,
      tools: config.tools ?? [],
      mcpServers: config.mcpServers ?? [],
      toolIdentity: config.toolIdentity ?? null,
      builtins: config.builtins ?? [],
      skills: config.skills ?? [],
      repoId,
      lineage: repo?.lineage ?? null,
      branch,
      queue: { mode: config.queue?.mode ?? "each", windowMs: config.queue?.windowMs ?? 0 },
      spendLimitUsd: config.spendLimitUsd ?? 10,
      idleTtlSeconds: config.idleTtlSeconds ?? 86400,
      compactThresholdTokens: config.compactThresholdTokens ?? 0,
      compactOnIdle: config.compactOnIdle ?? null,
      dreaming: {
        enabled: config.dreaming?.enabled ?? false,
        idleSeconds: config.dreaming?.idleSeconds ?? 3600,
      },
    });

    const runRecord = await agentStub.startRun({
      prompt: promptText,
      ...(webhookSettings?.sender ? { actor: webhookSettings.sender } : {}),
      ...(deliveryKey ? { idempotencyKey: `channel:${row.id}:${deliveryKey}` } : {}),
      wait: options?.wait ?? true,
    });

    if (dynamicReplyUrl) {
      const replyBase: Omit<Extract<QueueMessagePayload, { kind: "channel_reply" }>, "replyText"> = {
        kind: "channel_reply",
        tenantId: row.tenantId,
        channelId: row.id,
        channelKind: row.kind,
        outboundUrl: dynamicReplyUrl,
        sealedSecret: row.sealedSecret,
        threadId,
        agentId,
        runId: runRecord.id,
      };
      if (runRecord.text) {
        // The run already ran and was billed: the reply goes on the agent's durable outbox, which
        // retries delivery, rather than a Queue send whose failure dropped it silently.
        await agentStub.enqueueOutboundDelivery({ ...replyBase, replyText: runRecord.text });
      } else if (
        runRecord.status === "queued" ||
        runRecord.status === "running" ||
        runRecord.status === "input_required"
      ) {
        // Async delivery (`wait: false`, e.g. legacy `/channels/webhook/:id`): persist the reply
        // destination durably in AgentDO so run settlement enqueues delivery once completed.
        await agentStub.registerChannelReplyOnRunComplete(runRecord.id, replyBase);
      }
    }

    return {
      ok: true,
      accepted: true,
      channelId: row.id,
      threadId,
      agentId,
      agentKey,
      runId: runRecord.id,
      status: runRecord.status,
      reply: runRecord.text,
    };
  } catch (error) {
    // startRun's durable idempotency key protects the run if the RPC response
    // was lost. Releasing the claim lets a failed delivery retry preparation.
    if (deliveryKey) await tenantStub.releaseChannelDelivery(row.id, deliveryKey);
    throw error;
  }
}
