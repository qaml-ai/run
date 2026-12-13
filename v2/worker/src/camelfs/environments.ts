/**
 * The Worker's side of sandbox environments (lib/sandbox-env.ts): find or start an environment's build at its holder
 * (`CamelfsContainerDO` named `environmentHolderName`), and wait for it before a VM boots from its snapshot.
 */
import { ApiError, type Env } from "../types.ts";
import { isBindingPending } from "../lib/transfer-window.ts";
import type { NetworkPolicy } from "../lib/network-policy.ts";
import { sandboxBuildSpec, sandboxEnvKey, type SandboxEnvironment, type SandboxEnvStatus } from "../lib/sandbox-env.ts";
import { environmentHolderName, type VmEnvironment } from "./container-do.ts";

type HolderStatus = SandboxEnvStatus & { snapshotId?: string };

function holder(env: Env, tenantId: string, envKey: string) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (!ns || env.CAMELFS_CONTAINER_URL) {
    throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
  }
  return ns.get(ns.idFromName(environmentHolderName(tenantId, envKey)));
}

/** What the holder builds: the sandbox without its services (callers check sandboxBuildSpec for an environment first). */
function buildSpec(spec: SandboxEnvironment): SandboxEnvironment {
  return sandboxBuildSpec(spec) ?? {};
}

/** Starts the environment's build if it has none for this image yet (`retry` also after a failure); returns its state. */
export async function ensureSandboxEnvironment(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
  opts: { retry?: boolean } = {},
): Promise<SandboxEnvStatus> {
  const envKey = await sandboxEnvKey(spec, network);
  const { snapshotId: _hidden, ...status } = await holder(env, tenantId, envKey).environmentEnsure({
    tenantId,
    envKey,
    spec: buildSpec(spec),
    network: network ?? null,
    ...(opts.retry ? { retry: true } : {}),
  }) as HolderStatus;
  return status;
}

/** The environment's state without starting anything (null: never built for this image). */
export async function sandboxEnvironmentStatus(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
): Promise<SandboxEnvStatus | null> {
  const envKey = await sandboxEnvKey(spec, network);
  const status = await holder(env, tenantId, envKey).environmentStatus(tenantId, envKey) as HolderStatus | null;
  if (!status) return null;
  const { snapshotId: _hidden, ...rest } = status;
  return rest;
}

export function environmentFailedError(status: SandboxEnvStatus): ApiError {
  const tail = status.error?.logTail ? `\n--- install log (tail) ---\n${status.error.logTail.slice(-4000)}` : "";
  return new ApiError(
    409,
    "environment_failed",
    `The sandbox environment ${status.envKey} failed to build (${status.error?.code ?? "unknown"}): ${status.error?.message ?? "no detail"}. ` +
      `Fix the packages or setup commands (a changed definition builds at once; saving the same one again retries after 10 minutes).${tail}`,
  );
}

/**
 * The ready environment a VM boots from, waiting up to `waitMs` for a pending build. A failed build throws
 * `409 environment_failed` (with the install log's tail), a build still pending after the wait `503 environment_pending`:
 * nothing boots the bare image instead.
 */
export async function readySandboxEnvironment(
  env: Env,
  tenantId: string,
  spec: SandboxEnvironment,
  network: NetworkPolicy | null | undefined,
  waitMs: number,
): Promise<VmEnvironment> {
  const envKey = await sandboxEnvKey(spec, network);
  const deadline = Date.now() + waitMs;
  const input = { tenantId, envKey, spec: buildSpec(spec), network: network ?? null };
  for (;;) {
    // The holder answers as soon as the build ends (environmentAwait), so the VM boots right after the snapshot.
    // Use a fresh stub each attempt: a binding-pending reset evicts the previous instance.
    let raw: HolderStatus;
    try {
      raw = await holder(env, tenantId, envKey).environmentAwait(input, Math.max(0, deadline - Date.now())) as HolderStatus;
    } catch (err) {
      // The holder was reset mid-wait (a deploy, an eviction: the platform marks those retryable; a transfer window
      // answers camelfs_binding_pending). Its build state is durable, so ask again. Anything else fails as before.
      const retryable = Boolean((err as { retryable?: boolean } | null)?.retryable) || isBindingPending(err);
      if (!retryable || Date.now() + 1_000 > deadline) throw err;
      await new Promise((r) => setTimeout(r, 1_000));
      continue;
    }
    const status = raw;
    if (status.state === "ready" && status.snapshotId) return { envKey, snapshotId: status.snapshotId };
    if (status.state === "failed") throw environmentFailedError(status);
    if (Date.now() >= deadline) {
      throw new ApiError(503, "environment_pending", `The sandbox environment ${envKey} is still being built (packages and setup commands install once); retry shortly`);
    }
  }
}

/** A VM could not start from the snapshot: the holder builds it again. */
export async function reportEnvironmentRestoreFailed(env: Env, tenantId: string, environment: VmEnvironment, error: string): Promise<void> {
  await holder(env, tenantId, environment.envKey).environmentRestoreFailed(tenantId, environment.envKey, environment.snapshotId, error);
}
