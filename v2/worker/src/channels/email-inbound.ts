import { bytesToHex } from "../crypto.ts";
import { CONSOLE_ACCOUNTS_DO_NAME } from "../tenant/shared.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type Env } from "../types.ts";
import { getChannelStub } from "./stub.ts";

/**
 * Email channels' inbound mail: Cloudflare Email Routing hands each message for a channel address (a literal rule
 * or the catch-all, "Send to a Worker") to the Worker's `email()` handler, which lands here.
 *
 * The raw message is stored in R2 (MEDIA_BUCKET, `channels/<id>/mail/<sha256>.eml`) and the ChannelDO gets its key:
 * a message can be 25 MiB, more than an RPC should carry, and attachments are read back from it. The ChannelDO
 * verifies (only this handler makes `transport: "email"` requests), parses, deduplicates by recipient and Message-ID,
 * records, and only then does this handler return, which is Cloudflare's acknowledgement.
 *
 * A permanent problem (no such address, a disabled channel) is `setReject`. Anything else throws: Cloudflare answers
 * the sending server with a temporary failure and it retries.
 */

/** Email Routing's own limit. */
const MAX_RAW_BYTES = 25 * 1024 * 1024;

function domains(env: Env): string[] {
  return (env.CHANNEL_EMAIL_DOMAIN ?? "").split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
}

async function readRaw(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
  }
  const raw = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return raw;
}

export async function receiveChannelEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ type: "channel_email_inbound", ...fields }));
  const to = message.to.trim().toLowerCase();
  const domain = to.slice(to.lastIndexOf("@") + 1);
  if (!domains(env).includes(domain)) {
    log({ rejected: "unknown_domain" });
    message.setReject("This address does not receive mail");
    return;
  }
  if (message.rawSize > MAX_RAW_BYTES) {
    message.setReject("Message too large");
    return;
  }
  const registry = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
  const local = to.slice(0, to.lastIndexOf("@"));
  // Subaddressing: `support+billing@` reaches `support@` unless it has a route of its own.
  const route = await registry.resolveChannelEmailRoute(to) ??
    (local.includes("+") ? await registry.resolveChannelEmailRoute(`${local.slice(0, local.indexOf("+"))}@${domain}`) : null);
  if (!route) {
    log({ rejected: "no_channel" });
    message.setReject("No such address");
    return;
  }
  if (!env.MEDIA_BUCKET) {
    // A deployment problem, not the sender's: a temporary failure, so the mail arrives once it is fixed.
    throw new Error("Email channels need the MEDIA_BUCKET R2 binding to store received mail");
  }
  const raw = await readRaw(message.raw, MAX_RAW_BYTES);
  if (!raw) {
    message.setReject("Message too large");
    return;
  }
  const hash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)));
  const key = `channels/${route.channelId}/mail/${hash}.eml`;
  await env.MEDIA_BUCKET.put(key, raw, { httpMetadata: { contentType: "message/rfc822" } });
  try {
    await getChannelStub(env, route.channelId).ingest({
      tenantId: route.tenantId,
      channelId: route.channelId,
      request: {
        transport: "email",
        method: "EMAIL",
        url: `mailto:${to}`,
        headers: { "x-envelope-from": message.from.toLowerCase(), "x-envelope-to": to, "x-raw-sha256": hash },
        body: "",
        storedKey: key,
      },
    });
    log({ accepted: true, channel: route.channelId, bytes: raw.byteLength });
  } catch (error) {
    const known = extractApiError(error);
    if (known && known.status >= 400 && known.status < 500) {
      log({ rejected: known.code, channel: route.channelId });
      message.setReject(known.code === "channel_disabled" ? "This address is disabled" : "This address can't take this message");
      return;
    }
    log({ failed: known?.code ?? (error as Error)?.message, channel: route.channelId });
    throw error;
  }
}
