import { Effect, Option, Schema } from "effect";
import { CamelRunFailure, runCamelRun } from "./errors.ts";
import { parseJson } from "./json.ts";

/** Validates the fields of a parsed webhook envelope. */
export const WebhookEventSchema = Schema.Struct({
  id: Schema.mutableKey(Schema.String),
  type: Schema.mutableKey(Schema.String),
  tenantId: Schema.mutableKey(Schema.String),
  createdAt: Schema.mutableKey(Schema.Number),
  data: Schema.mutableKey(Schema.Unknown),
});

/** The envelope camelRun POSTs to a webhook endpoint (`POST /v2/webhooks`). */
export interface WebhookEvent<TData = Record<string, unknown>> extends Omit<typeof WebhookEventSchema.Type, "data"> {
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
const decodeHex = Schema.decodeOption(Schema.Uint8ArrayFromHex);

function toBytes(payload: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof payload === "string") return encoder.encode(payload);
  return payload instanceof Uint8Array ? payload : new Uint8Array(payload);
}

const invalidSignature = (message: string) => new CamelRunFailure({ message, code: "webhook_signature_invalid" });

/** Verify a webhook delivery and report signature and payload errors as `CamelRunFailure`. */
export const verifyWebhookEffect = Effect.fn("CamelRun.verifyWebhook")(function*<TData = Record<string, unknown>>(options: VerifyWebhookOptions) {
  const header = options.signature?.trim();
  if (!header) return yield* invalidSignature("Missing X-CamelRun-Signature header");
  if (!options.secret) return yield* invalidSignature("Missing webhook secret");
  let timestamp: number | undefined;
  const signatures: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === "v1" && value) {
      const bytes = Option.getOrUndefined(decodeHex(value));
      if (bytes) signatures.push(bytes);
    }
  }
  if (timestamp === undefined || signatures.length === 0) return yield* invalidSignature("Malformed X-CamelRun-Signature header");
  const tolerance = options.toleranceSeconds ?? 300;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) return yield* invalidSignature("Webhook signature timestamp is outside the tolerance");

  const body = toBytes(options.payload);
  const prefix = encoder.encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix, 0);
  signed.set(body, prefix.length);
  const matches = yield* Effect.promise(async () => {
    const key = await crypto.subtle.importKey("raw", encoder.encode(options.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    // Web Crypto compares signatures in constant time.
    for (const sig of signatures) if (await crypto.subtle.verify("HMAC", key, new Uint8Array(sig), signed)) return true;
    return false;
  });
  if (!matches) return yield* invalidSignature("Webhook signature does not match");

  // Preserve the signed JSON as received, including extra fields and the native parse error.
  return yield* Effect.try({
    try: () => parseJson(new TextDecoder().decode(signed.subarray(prefix.length))) as WebhookEvent<TData>,
    catch: (cause) => new CamelRunFailure({ message: "Webhook payload is not JSON", code: "webhook_payload_invalid", cause }),
  });
});

/**
 * Check a webhook delivery's `X-CamelRun-Signature` and return its parsed envelope. The signature is
 * HMAC-SHA256 over `"<t>.<raw body>"` with the endpoint's secret. Throws `CamelRunError` with code
 * `webhook_signature_invalid` when the header is missing or malformed, the timestamp is outside the
 * tolerance, or no `v1` signature matches.
 */
export function verifyWebhook<TData = Record<string, unknown>>(options: VerifyWebhookOptions): Promise<WebhookEvent<TData>> {
  return runCamelRun(verifyWebhookEffect<TData>(options));
}
