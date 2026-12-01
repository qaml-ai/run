import { CamelRunError } from "./types.ts";

/** The envelope camelRun POSTs to a webhook endpoint (`POST /v2/webhooks`). */
export interface WebhookEvent<TData = Record<string, unknown>> {
  id: string;
  type: string;
  tenantId: string;
  createdAt: number;
  data: TData;
}

export interface VerifyWebhookOptions {
  /** The raw request body, exactly as received (before any JSON parsing). */
  payload: string | Uint8Array | ArrayBuffer;
  /** The `X-CamelRun-Signature` header: `t=<unix seconds>,v1=<hex HMAC-SHA256>`. */
  signature: string | null | undefined;
  /** The endpoint's secret, as `POST /v2/webhooks` returned it. */
  secret: string;
  /** How old a signature may be, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** The current time in unix seconds, for tests. */
  now?: number;
}

const encoder = new TextEncoder();

function toBytes(payload: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof payload === "string") return encoder.encode(payload);
  return payload instanceof Uint8Array ? payload : new Uint8Array(payload);
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function fail(message: string): never {
  throw new CamelRunError(message, { code: "webhook_signature_invalid" });
}

/**
 * Check a webhook delivery's `X-CamelRun-Signature` and return its parsed envelope. The signature is
 * HMAC-SHA256 over `"<t>.<raw body>"` with the endpoint's secret. Throws `CamelRunError` with code
 * `webhook_signature_invalid` when the header is missing or malformed, the timestamp is outside the
 * tolerance, or no `v1` signature matches.
 */
export async function verifyWebhook<TData = Record<string, unknown>>(options: VerifyWebhookOptions): Promise<WebhookEvent<TData>> {
  const header = options.signature?.trim();
  if (!header) fail("Missing X-CamelRun-Signature header");
  if (!options.secret) fail("Missing webhook secret");
  let timestamp: number | undefined;
  const signatures: Uint8Array<ArrayBuffer>[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === "v1") { const bytes = hexToBytes(value); if (bytes) signatures.push(bytes); }
  }
  if (timestamp === undefined || signatures.length === 0) fail("Malformed X-CamelRun-Signature header");
  const tolerance = options.toleranceSeconds ?? 300;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) fail("Webhook signature timestamp is outside the tolerance");

  const body = toBytes(options.payload);
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const key = await crypto.subtle.importKey("raw", encoder.encode(options.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  let ok = false;
  // subtle.verify compares in constant time.
  for (const sig of signatures) if (await crypto.subtle.verify("HMAC", key, sig, signed)) { ok = true; break; }
  if (!ok) fail("Webhook signature does not match");

  try {
    return JSON.parse(new TextDecoder().decode(body)) as WebhookEvent<TData>;
  } catch (cause) {
    throw new CamelRunError("Webhook payload is not JSON", { code: "webhook_payload_invalid", cause });
  }
}
