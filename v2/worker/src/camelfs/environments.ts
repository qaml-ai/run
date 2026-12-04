/**
 * The Worker's side of sandbox environments (lib/sandbox-env.ts): find or start an environment's build at its holder
 * (`CamelfsContainerDO` named `environmentHolderName`), and wait for it before a VM boots from its snapshot.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { ConflictError, runApiEffect, ServiceUnavailableError } from "../effect/errors.ts";
import type { Env } from "../types.ts";
import type { NetworkPolicy } from "../lib/network-policy.ts";
import { confirmedHolderEffect, sandboxEnvKey, type SandboxEnvironment, type SandboxEnvStatus } from "../lib/sandbox-env.ts";
import { environmentHolderName, environmentUnsupported } from "./container-environment.ts";
import type { VmEnvironment } from "./container-lifecycle.ts";

type HolderStatus = SandboxEnvStatus & { snapshotId?: string; envProtocol?: number };

const holder = Effect.fn("SandboxEnvironment.holder")(function*(env: Env, tenantId: string, envKey: string) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns || env.CAMELFS_CONTAINER_URL) {
    return yield* environmentUnsupported();
  }
  return ns.get(ns.idFromName(environmentHolderName(tenantId, envKey)));
});

const environmentTarget = Effect.fn("SandboxEnvironment.target")(function*(
  env: Env, tenantId: string, spec: SandboxEnvironment, network: NetworkPolicy | null | undefined,
) {
  const envKey = yield* Effect.promise(() => sandboxEnvKey(spec, network));
  const stub = yield* holder(env, tenantId, envKey);
  return { stub, input: { tenantId, envKey, spec, network: network ?? null } };
});

function publicStatus(spec: SandboxEnvironment, raw: HolderStatus) {
  return confirmedHolderEffect(spec, raw).pipe(Effect.map(({ snapshotId: _id, envProtocol: _protocol, ...status }) => status));
}

/** Starts the environment's build if it has none for this image yet (`retry` also after a failure); returns its state. */
export function ensureSandboxEnvironment(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
  opts: { retry?: boolean } = {},
): Promise<SandboxEnvStatus> {
  return runApiEffect(Effect.gen(function*() {
    const { stub, input } = yield* environmentTarget(env, tenantId, spec, network);
    const raw = yield* Effect.promise(() => stub.environmentEnsure({ ...input, ...(opts.retry ? { retry: true } : {}) }));
    return yield* publicStatus(spec, raw);
  }));
}

/** The environment's state without starting anything (null: never built for this image). */
export function sandboxEnvironmentStatus(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
): Promise<SandboxEnvStatus | null> {
  return runApiEffect(Effect.gen(function*() {
    const { stub, input } = yield* environmentTarget(env, tenantId, spec, network);
    const raw = yield* Effect.promise(() => stub.environmentStatus(tenantId, input.envKey));
    return raw ? yield* publicStatus(spec, raw) : null;
  }));
}

function environmentFailed(status: SandboxEnvStatus): ConflictError {
  const tail = status.error?.logTail ? `\n--- install log (tail) ---\n${status.error.logTail.slice(-4000)}` : "";
  return new ConflictError({
    code: "environment_failed",
    message: `The sandbox environment ${status.envKey} failed to build (${status.error?.code ?? "unknown"}): ${status.error?.message ?? "no detail"}. ` +
      `Fix the packages or setup commands (a changed definition builds at once; saving the same one again retries after 10 minutes).${tail}`,
  });
}

/**
 * The ready environment a VM boots from, waiting up to `waitMs` for a pending build. A failed build throws
 * `409 environment_failed` (with the install log's tail), a build still pending after the wait `503 environment_pending`:
 * nothing boots the bare image instead.
 */
export function readySandboxEnvironment(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
  waitMs: number,
): Promise<VmEnvironment> {
  return runApiEffect(awaitReady(env, tenantId, spec, network, waitMs));
}

const awaitReady = Effect.fn("SandboxEnvironment.awaitReady")(function*(
  env: Env, tenantId: string, spec: SandboxEnvironment, network: NetworkPolicy | null | undefined, waitMs: number,
) {
  const { stub, input } = yield* environmentTarget(env, tenantId, spec, network);
  const { envKey } = input;
  const deadline = (yield* Clock.currentTimeMillis) + waitMs;
  // The holder answers as soon as the build ends (environmentAwait), so the VM boots right after the snapshot.
  const awaitHolder = Effect.retry(Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => Effect.tryPromise({
      try: () => stub.environmentAwait(input, Math.max(0, deadline - now)),
      catch: (cause) => cause,
    })),
  ), {
    schedule: Schedule.spaced(1_000),
    // The holder was reset mid-wait (a deploy, an eviction: the platform marks those retryable); its build state is
    // durable, so ask again. Anything else fails the command as before.
    while: (cause) => Clock.currentTimeMillis.pipe(Effect.map((now) =>
      Boolean((cause as { retryable?: boolean } | null)?.retryable) && !(now + 1_000 > deadline))),
  }).pipe(Effect.orDie);
  for (;;) {
    const raw = yield* awaitHolder;
    const status = yield* confirmedHolderEffect(spec, raw);
    if (status.state === "ready" && status.snapshotId) return { envKey, snapshotId: status.snapshotId };
    if (status.state === "failed") return yield* environmentFailed(status);
    if ((yield* Clock.currentTimeMillis) >= deadline) {
      return yield* new ServiceUnavailableError({
        code: "environment_pending",
        message: `The sandbox environment ${envKey} is still being built (packages and setup commands install once); retry shortly`,
      });
    }
  }
});

/** A VM could not start from the snapshot: the holder builds it again. */
export function reportEnvironmentRestoreFailed(env: Env, tenantId: string, environment: VmEnvironment, error: string): Promise<void> {
  return runApiEffect(Effect.gen(function*() {
    const { envKey, snapshotId } = environment;
    const stub = yield* holder(env, tenantId, envKey);
    yield* Effect.promise(() => stub.environmentRestoreFailed(tenantId, envKey, snapshotId, error));
  }));
}
