/**
 * The Worker's side of sandbox environments (lib/sandbox-env.ts): find or start an environment's build at its holder
 * (`CamelfsContainerDO` named `environmentHolderName`), and wait for it before a VM boots from its snapshot.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { ConflictError, InternalDefectError, ServiceUnavailableError, toApiError, type DomainError } from "../effect/errors.ts";
import type { ApiError, Env } from "../types.ts";
import type { NetworkPolicy } from "../lib/network-policy.ts";
import { confirmedHolderEffect, sandboxEnvKey, type SandboxEnvironment, type SandboxEnvStatus } from "../lib/sandbox-env.ts";
import { environmentHolderName, type VmEnvironment } from "./container-do.ts";

type HolderStatus = SandboxEnvStatus & { snapshotId?: string; envProtocol?: number };

class HolderRpcError extends Schema.TaggedError<HolderRpcError>()("HolderRpcError", { cause: Schema.Unknown }) {}

const holderRpc = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new HolderRpcError({ cause }) });

const run = <A>(effect: Effect.Effect<A, DomainError | HolderRpcError>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "HolderRpcError" ? error.cause : toApiError(error))));

const holder = Effect.fn("SandboxEnvironment.holder")(function*(env: Env, tenantId: string, envKey: string) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns || env.CAMELFS_CONTAINER_URL) {
    return yield* new InternalDefectError({
      legacyStatus: 501,
      code: "environment_unsupported",
      message: "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots",
      cause: undefined,
    });
  }
  return ns.get(ns.idFromName(environmentHolderName(tenantId, envKey)));
});

const ensure = Effect.fn("SandboxEnvironment.ensure")(function*(
  env: Env, tenantId: string, spec: SandboxEnvironment, network: NetworkPolicy | null | undefined, retry?: boolean,
) {
  const envKey = yield* holderRpc(() => sandboxEnvKey(spec, network));
  const stub = yield* holder(env, tenantId, envKey);
  const raw = yield* holderRpc(() => stub.environmentEnsure({
    tenantId, envKey, spec, network: network ?? null, ...(retry ? { retry: true } : {}),
  }));
  const { snapshotId: _hidden, envProtocol: _p, ...status } = yield* confirmedHolderEffect(spec, raw as HolderStatus);
  return status;
});

/** Starts the environment's build if it has none for this image yet (`retry` also after a failure); returns its state. */
export function ensureSandboxEnvironment(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
  opts: { retry?: boolean } = {},
): Promise<SandboxEnvStatus> {
  return run(ensure(env, tenantId, spec, network, opts.retry));
}

const getStatus = Effect.fn("SandboxEnvironment.status")(function*(
  env: Env, tenantId: string, spec: SandboxEnvironment, network: NetworkPolicy | null | undefined,
) {
  const envKey = yield* holderRpc(() => sandboxEnvKey(spec, network));
  const stub = yield* holder(env, tenantId, envKey);
  const raw = (yield* holderRpc(() => stub.environmentStatus(tenantId, envKey))) as HolderStatus | null;
  if (!raw) return null;
  const { snapshotId: _hidden, envProtocol: _p, ...status } = yield* confirmedHolderEffect(spec, raw);
  return status;
});

/** The environment's state without starting anything (null: never built for this image). */
export function sandboxEnvironmentStatus(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
): Promise<SandboxEnvStatus | null> {
  return run(getStatus(env, tenantId, spec, network));
}

function environmentFailed(status: SandboxEnvStatus): ConflictError {
  const tail = status.error?.logTail ? `\n--- install log (tail) ---\n${status.error.logTail.slice(-4000)}` : "";
  return new ConflictError({
    code: "environment_failed",
    message: `The sandbox environment ${status.envKey} failed to build (${status.error?.code ?? "unknown"}): ${status.error?.message ?? "no detail"}. ` +
      `Fix the packages or setup commands (a changed definition builds at once; saving the same one again retries after 10 minutes).${tail}`,
  });
}

export function environmentFailedError(status: SandboxEnvStatus): ApiError {
  return toApiError(environmentFailed(status));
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
  return run(awaitReady(env, tenantId, spec, network, waitMs));
}

const awaitReady = Effect.fn("SandboxEnvironment.awaitReady")(function*(
  env: Env, tenantId: string, spec: SandboxEnvironment, network: NetworkPolicy | null | undefined, waitMs: number,
) {
  const envKey = yield* holderRpc(() => sandboxEnvKey(spec, network));
  const stub = yield* holder(env, tenantId, envKey);
  const deadline = (yield* Clock.currentTimeMillis) + waitMs;
  const input = { tenantId, envKey, spec, network: network ?? null };
  // The holder answers as soon as the build ends (environmentAwait), so the VM boots right after the snapshot.
  const awaitHolder = Effect.retry(Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) => holderRpc(() => stub.environmentAwait(input, Math.max(0, deadline - now)))),
  ), {
    schedule: Schedule.spaced(1_000),
    // The holder was reset mid-wait (a deploy, an eviction: the platform marks those retryable); its build state is
    // durable, so ask again. Anything else fails the command as before.
    while: ({ cause }) => Clock.currentTimeMillis.pipe(Effect.map((now) =>
      Boolean((cause as { retryable?: boolean } | null)?.retryable) && !(now + 1_000 > deadline))),
  });
  for (;;) {
    const raw = (yield* awaitHolder) as HolderStatus;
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

const reportRestoreFailed = Effect.fn("SandboxEnvironment.reportRestoreFailed")(function*(
  env: Env, tenantId: string, environment: VmEnvironment, error: string,
) {
  const stub = yield* holder(env, tenantId, environment.envKey);
  yield* holderRpc(() => stub.environmentRestoreFailed(tenantId, environment.envKey, environment.snapshotId, error));
});

/** A VM could not start from the snapshot: the holder builds it again. */
export function reportEnvironmentRestoreFailed(env: Env, tenantId: string, environment: VmEnvironment, error: string): Promise<void> {
  return run(reportRestoreFailed(env, tenantId, environment, error));
}
