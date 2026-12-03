import * as Effect from "effect/Effect";
import { BadRequestError, ServiceUnavailableError, toApiError } from "../effect/errors.ts";

type DeploymentEnv = { CAMELFS_BACKEND?: string; STRIPE_MODE?: string };
type MockModelEnv = DeploymentEnv & { ALLOW_MOCK_MODELS?: string };
const loopbackOverride = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}(\/[A-Za-z0-9/._-]*)?$/;

/** The deployed runtimes: Cloudflare camelFS (production, pilot, staging) or live Stripe. Tests are neither. */
export function isProductionRuntime(env: DeploymentEnv): boolean {
  return env.CAMELFS_BACKEND === "cloudflare" || env.STRIPE_MODE === "live";
}

/**
 * A test-only upstream override (`MEDIA_OPENAI_BASE_URL`, `VOICE_OPENAI_BASE_URL`, `VOICE_ELEVENLABS_BASE_URL`):
 * honoured only off production and only for a loopback http URL, like `WEB_SEARCH_*`. Anything else is ignored, so a
 * stray variable can never send platform keys to another host.
 */
export function testOverrideUrl(env: DeploymentEnv, value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && !isProductionRuntime(env) && loopbackOverride.test(trimmed) ? trimmed.replace(/\/+$/, "") : undefined;
}

/** Exactly `mock` or `mock/<id>`: never a model that merely starts with "mock". */
export function isMockModel(model: string | undefined | null): boolean {
  const m = (model ?? "").trim();
  return m === "mock" || m.startsWith("mock/");
}

export const assertMockModelAllowedEffect = Effect.fn("RuntimeEnv.assertMockModelAllowed")(function*(
  env: MockModelEnv, model: string | undefined | null, tenantAllowed: () => Promise<boolean>,
) {
  if (!isMockModel(model) || !isProductionRuntime(env) || env.ALLOW_MOCK_MODELS === "1") return;
  if (yield* Effect.promise(async () => tenantAllowed())) return;
  return yield* new BadRequestError({
    code: "mock_model_disabled", message: `Model '${model}' is a test model and is not available to this account`,
  });
});

/**
 * Mock models answer with canned output and bill nothing. Off production (and in tests, `ALLOW_MOCK_MODELS=1`) anyone
 * may run them; on a production runtime only an operator-made account may (the per-tenant check: `tenantAllowed`,
 * TenantDO.mockModelsAllowed), so synthetic probes keep working and customers get `mock_model_disabled`.
 */
export function assertMockModelAllowed(
  env: MockModelEnv, model: string | undefined | null, tenantAllowed: () => Promise<boolean>,
): Promise<void> {
  return Effect.runPromise(assertMockModelAllowedEffect(env, model, tenantAllowed).pipe(Effect.mapError(toApiError)));
}

export const requireProductionBindingEffect = Effect.fn("RuntimeEnv.requireProductionBinding")(function*<T>(
  env: DeploymentEnv, name: string, binding: T | undefined,
): Effect.fn.Return<T | undefined, ServiceUnavailableError> {
  if (binding === undefined && isProductionRuntime(env)) {
    return yield* new ServiceUnavailableError({ code: "binding_missing", message: `This runtime has no ${name} binding` });
  }
  return binding;
});

/**
 * A binding a production runtime must have (`MEDIA_BUCKET`, ...): missing there is a configuration error (503
 * `binding_missing`), never a feature quietly skipped. Off production (tests) the caller's optional path applies.
 */
export function requireProductionBinding<T>(env: DeploymentEnv, name: string, binding: T | undefined): T | undefined {
  return Effect.runSync(requireProductionBindingEffect(env, name, binding).pipe(Effect.mapError(toApiError)));
}
