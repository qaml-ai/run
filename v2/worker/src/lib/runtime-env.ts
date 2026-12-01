import { ApiError } from "../types.ts";

/** The deployed runtimes: Cloudflare camelFS (production, pilot, staging) or live Stripe. Tests are neither. */
export function isProductionRuntime(env: { CAMELFS_BACKEND?: string; STRIPE_MODE?: string }): boolean {
  return env.CAMELFS_BACKEND === "cloudflare" || env.STRIPE_MODE === "live";
}

/**
 * A test-only upstream override (`MEDIA_OPENAI_BASE_URL`, `VOICE_OPENAI_BASE_URL`, `VOICE_ELEVENLABS_BASE_URL`):
 * honoured only off production and only for a loopback http URL, like `WEB_SEARCH_*`. Anything else is ignored, so a
 * stray variable can never send platform keys to another host.
 */
export function testOverrideUrl(
  env: { CAMELFS_BACKEND?: string; STRIPE_MODE?: string },
  value: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || isProductionRuntime(env)) return undefined;
  return /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}(\/[A-Za-z0-9/._-]*)?$/.test(trimmed) ? trimmed.replace(/\/+$/, "") : undefined;
}

/** Exactly `mock` or `mock/<id>`: never a model that merely starts with "mock". */
export function isMockModel(model: string | undefined | null): boolean {
  const m = (model ?? "").trim();
  return m === "mock" || m.startsWith("mock/");
}

/**
 * Mock models answer with canned output and bill nothing, so a production runtime refuses them unless the operator
 * set `ALLOW_MOCK_MODELS=1` (tests that run with the Cloudflare camelFS backend do).
 */
export function assertMockModelAllowed(
  env: { CAMELFS_BACKEND?: string; STRIPE_MODE?: string; ALLOW_MOCK_MODELS?: string },
  model: string | undefined | null,
): void {
  if (!isMockModel(model)) return;
  if (isProductionRuntime(env) && env.ALLOW_MOCK_MODELS !== "1") {
    throw new ApiError(400, "mock_model_disabled", `Model '${model}' is a test model and is not available on this runtime`);
  }
}

/**
 * A binding a production runtime must have (`MEDIA_BUCKET`, ...): missing there is a configuration error (503
 * `binding_missing`), never a feature quietly skipped. Off production (tests) the caller's optional path applies.
 */
export function requireProductionBinding<T>(
  env: { CAMELFS_BACKEND?: string; STRIPE_MODE?: string },
  name: string,
  binding: T | undefined,
): T | undefined {
  if (binding === undefined && isProductionRuntime(env)) {
    throw new ApiError(503, "binding_missing", `This runtime has no ${name} binding`);
  }
  return binding;
}
