import { emailRunTitle, runTitle } from "../../agent/run-title.ts";
import { bytesToHex, constantTimeEqual, fromBase64Url } from "../../crypto.ts";
import { assertSafeWebhookUrl, isValidSlackResponseUrl } from "../../lib/webhook-url.ts";
import { ApiError, type ChannelWebhookSettings, type Env } from "../../types.ts";
import { CHANNEL_CONTRACT, type ChannelAdapter } from "../contract.ts";

/**
 * The `http` kind: the declarative adapter, and the SDK/embedding channel.
 *
 * Its verification and parsing are exactly v2's existing `webhookSettings` behaviour (moved here from
 * worker/src/channels.ts unchanged), so legacy webhook channels keep working byte for byte. On top of it, a caller
 * may name its own end user (`endUser`), which with `scope: "user"` gives one agent per end user, and may ask for
 * the reply as a stream (`Accept: text/event-stream` or `?stream=1`).
 *
 * The HTTP kind runs synchronously (the response carries the run) and so does not use `parse`/`send` through the
 * outbox; ChannelDO.ingestHttp drives it.
 */

export const HTTP_MANIFEST = {
  contract: CHANNEL_CONTRACT,
  id: "http",
  version: "1.0.0",
  label: "HTTP",
  egressHosts: [],
  secrets: [],
  capabilities: {
    threads: true,
    edit: false,
    typing: false,
    buttons: false,
    files: { in: false, out: false, maxOutBytes: 0, maxInBytes: 0 },
    maxTextLength: 1_000_000,
    streaming: "none",
    proactive: "none",
    // Replies carry the run id: a receiver deduplicates on it.
    idempotentSend: true,
    typingIntervalMs: 0,
  },
  rateLimits: [],
  ack: { deadlineMs: 30_000 },
  scopes: ["thread", "user", "shared", "key"],
  access: ["anyone"],
} as const satisfies ChannelAdapter["manifest"];

const SLACK_SIGNATURE_MAX_SKEW_SECONDS = 300;

export async function verifyChannelSignature(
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

export interface HttpInboundRow {
  kind: string;
  outboundUrl: string | null;
  webhookSettings?: ChannelWebhookSettings;
}

export interface ParsedHttpInbound {
  threadId: string;
  promptText: string;
  title: string | null;
  replyUrl: string | null;
  endUser?: string;
}

const END_USER = /^[A-Za-z0-9._:@+-]{1,128}$/;

/**
 * The legacy extraction (Slack-shaped bodies, email-shaped bodies, generic JSON with webhookSettings), unchanged, plus
 * `endUser` for SDK callers. `allowBodyReplyUrl` is true only when the request was signed.
 */
export function parseHttpInbound(
  env: Env,
  row: HttpInboundRow,
  rawBody: string,
  body: Record<string, unknown>,
  allowBodyReplyUrl: boolean,
): ParsedHttpInbound {
  const webhookSettings = row.webhookSettings;
  let threadId = "default";
  let promptText = "";
  let title: string | null;
  let replyUrl = row.outboundUrl;
  let endUser: string | undefined;

  if (row.kind === "slack" || (body.event && !webhookSettings)) {
    const ev = (body.event && typeof body.event === "object" ? body.event : body) as Record<string, unknown>;
    threadId = String(ev.thread_ts ?? ev.ts ?? body.threadId ?? "default");
    const titleText = ev.text ?? body.text ?? body.prompt;
    title = runTitle(titleText, "slack");
    promptText = String(titleText ?? "");
    if (allowBodyReplyUrl && isValidSlackResponseUrl(body.response_url)) {
      replyUrl = body.response_url.trim();
    }
  } else if (row.kind === "email") {
    threadId = String(body.inReplyTo ?? body.threadId ?? body.messageId ?? body.from ?? "default");
    const content = body.text ?? body.body ?? body.prompt;
    title = emailRunTitle(body.subject, content);
    const subject = typeof body.subject === "string" ? `Subject: ${body.subject}\n\n` : "";
    promptText = `${subject}${String(content ?? "")}`.trim();
  } else {
    if (body.endUser !== undefined) {
      if (typeof body.endUser !== "string" || !END_USER.test(body.endUser)) {
        throw new ApiError(400, "invalid_request", "endUser must be 1-128 characters of letters, digits and . _ : @ + -");
      }
      endUser = body.endUser;
    }
    threadId = String(webhookSettings?.conversationKey ?? body.threadId ?? body.conversationId ??
      webhookSettings?.sender ?? "default");
    const titleText = body.text ?? body.prompt ?? body.message;
    title = runTitle(titleText, "http");
    promptText = String(titleText ?? "");
    if (webhookSettings?.promptPrefix !== undefined || (webhookSettings && !promptText.trim())) {
      const prefix = webhookSettings.promptPrefix !== undefined ? `${webhookSettings.promptPrefix}\n\n` : "";
      promptText = `${prefix}Untrusted webhook payload (JSON):\n\`\`\`json\n${rawBody.slice(0, 64_000)}\n\`\`\``;
    }
    if (allowBodyReplyUrl && typeof body.replyUrl === "string" && body.replyUrl.trim()) {
      replyUrl = assertSafeWebhookUrl(body.replyUrl, env).toString();
    }
  }
  return { threadId, promptText, title, replyUrl, ...(endUser ? { endUser } : {}) };
}

export function httpDeliveryKey(headers: Headers, settings?: ChannelWebhookSettings): string | undefined {
  return [
    settings?.idHeader ? headers.get(settings.idHeader) : null,
    headers.get("idempotency-key"),
    headers.get("webhook-id"),
  ].map(value => value?.trim()).find(value => Boolean(value));
}

/** The http kind is driven by ChannelDO.ingestHttp; these satisfy the interface for listing and tests. */
export const httpAdapter: ChannelAdapter = {
  manifest: HTTP_MANIFEST,
  async connect() {
    return { account: {} };
  },
  async disconnect() {},
  async verify() {
    return true;
  },
  async parse() {
    return { events: [] };
  },
  async fetchFile() {
    throw new Error("The http channel has no files");
  },
  async send() {
    throw new Error("The http channel replies through its outboundUrl or the response stream");
  },
};
