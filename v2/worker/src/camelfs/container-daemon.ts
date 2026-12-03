import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";
import { ProviderError, ServiceUnavailableError } from "../effect/errors.ts";
import type { Env } from "../types.ts";
import type { CamelfsContainerDO } from "./container-do.ts";
import { EXEC_OUTPUT_LIMITS, readResponseTextBounded, ResponseTooLargeError } from "../lib/exec-output.ts";
import { sandboxNetworkKey, type NetworkPolicy } from "../lib/network-policy.ts";
import { assertSandboxPolicyConfirmed } from "../lib/sandbox-policy.ts";
import { vmEgressKey, type EgressSecretsProps } from "../lib/egress-secrets.ts";
import { deploymentVmSize, vmSizeKey, vmSizesSupported, type VmSize } from "../lib/vm-size.ts";
import { containerIo, daemonHttpError, parseDaemonJson, runContainer } from "./container-effect.ts";
import type { VmEnvironment } from "./container-lifecycle.ts";

/** Default bound on one proxied daemon call; execs pass their own (timeout + grace). */
export const PROXY_DEFAULT_TIMEOUT_MS = 90_000;
export const PROXY_MAX_TIMEOUT_MS = 20 * 60_000;
/** Marshalling grace an exec call gets on top of the command's own timeout. */
export const EXEC_CALL_GRACE_MS = 30_000;

/** Time bound for one daemon call: an exec runs for its own timeout plus marshalling grace. */
export function daemonCallTimeoutMs(path: string, payload: unknown): number | undefined {
  if (!path.startsWith("/exec")) return undefined;
  const timeoutS = (payload as { timeoutS?: number } | undefined)?.timeoutS;
  if (typeof timeoutS !== "number" || !(timeoutS > 0)) return undefined;
  return timeoutS * 1000 + EXEC_CALL_GRACE_MS;
}

export function callContainerDaemon<T>(
  env: Env,
  vmId: string,
  path: string,
  method: "GET" | "POST" = "POST",
  payload?: unknown,
  /**
   * `/mount` only: the VM's network policy, fixed for its life. `prestarted`: `prestartContainer` already bound the
   * container to this VM under this policy and confirmed it, so the mount does not bind it again.
   */
  mount?: { network?: NetworkPolicy | null; prestarted?: boolean },
): Promise<T> {
  return runContainer(callDaemon<T>(env, vmId, path, method, payload, mount));
}

const fetchLocalDaemon = Effect.fn("CamelfsContainer.fetchLocalDaemon")(function*(
  request: HttpClientRequest.HttpClientRequest, timeoutMs: number,
) {
  const egress = yield* EgressHttpClient;
  return yield* egress.fetchWithPolicy(request, {
    attemptTimeoutMs: timeoutMs,
    totalTimeoutMs: timeoutMs,
    maxResponseBytes: EXEC_OUTPUT_LIMITS.daemonResponseBytes,
  }).pipe(
    Effect.catchTags({
      PayloadTooLargeError: () => Effect.fail(daemonResponseTooLarge(EXEC_OUTPUT_LIMITS.daemonResponseBytes)),
      ProviderError: (error) => Effect.die(new Error(error.message)),
      UpstreamTimeoutError: (error) => Effect.die(new DOMException(error.message, "TimeoutError")),
    }),
  );
}, Effect.provide(EgressHttpClient.layer));

const callDaemon = Effect.fn("CamelfsContainer.callDaemon")(function*<T>(
  env: Env, vmId: string, path: string, method: "GET" | "POST",
  payload?: unknown, mount?: { network?: NetworkPolicy | null; prestarted?: boolean },
) {
  const bodyStr = payload !== undefined ? JSON.stringify(payload) : undefined;
  const timeoutMs = daemonCallTimeoutMs(path, payload);
  let status: number;
  let text: string;

  const containerStub = env.CAMELFS_CONTAINER_DO?.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
  // Bind before the VM can start fetching. Later exec/collect/ack calls keep the immutable
  // binding and need no additional inter-DO RPC on their request path.
  if (mount?.network && (env.CAMELFS_CONTAINER_URL || !containerStub)) {
    // A local daemon override or a missing container binding has no egress control: refuse, never run unrestricted.
    return yield* daemonHttpError(null, 501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (containerStub && path === "/mount" && !mount?.prestarted) {
    const bound = yield* containerIo(() => containerStub.initializeLineage(vmId, mount?.network ?? null));
    // A container DO still on code from before network policies ignores the policy and returns nothing.
    yield* containerIo(async () => assertSandboxPolicyConfirmed("the workspace container", { networkKey: sandboxNetworkKey(mount?.network), accessKey: "" }, {
      networkKey: (bound as { egressKey?: string } | undefined)?.egressKey,
      accessKey: "",
    }));
  }

  if (env.CAMELFS_CONTAINER_URL) {
    const token = env.CAMELFS_CONTAINER_TOKEN;
    if (!token) {
      return yield* new ServiceUnavailableError({
        code: "container_auth_missing",
        message: "CAMELFS_CONTAINER_TOKEN is required for the local daemon override",
      });
    }
    const base = env.CAMELFS_CONTAINER_URL.replace(/\/+$/, "");
    let request = HttpClientRequest.make(method)(`${base}${path}`, {
      headers: {
        // The local router starts one daemon per container, as production runs one container per DO.
        "X-Camel-Vm-Id": vmId,
        "X-Camelfs-Daemon-Token": token,
      },
    });
    if (bodyStr !== undefined) request = HttpClientRequest.bodyText(request, bodyStr, "application/json");
    const bound = Math.min(timeoutMs ?? PROXY_DEFAULT_TIMEOUT_MS, PROXY_MAX_TIMEOUT_MS);
    const result = yield* fetchLocalDaemon(request, bound);
    status = result.response.status;
    text = decoder.decode(result.bytes);
  } else if (containerStub) {
    const res = yield* containerIo(() => containerStub.proxy(path, method, bodyStr, timeoutMs));
    status = res.status;
    text = res.text;
  } else {
    return yield* new ServiceUnavailableError({
      code: "compute_not_configured",
      message: "Neither CAMELFS_CONTAINER_URL nor CAMELFS_CONTAINER_DO binding is configured",
    });
  }

  const parsed = parseDaemonJson(text);
  if (status < 200 || status >= 300) {
    return yield* daemonHttpError(parsed, status, `container_${status}`, text || `camelfs-cf-containerd HTTP ${status}`);
  }
  return parsed as T;
});

const decoder = new TextDecoder();

/**
 * A cold boot's container start, begun before the boot's other work (`CamelfsContainerDO.prestart`): binds the container
 * to the VM under its network policy, confirms the egress it echoes (lib/sandbox-policy.ts), and starts it. Its
 * `/mount` then passes `prestarted`. Without a container binding (an external daemon) it does nothing; a limited VM there
 * is refused, as `/mount` refuses it.
 */
export function prestartContainer(
  env: Env,
  vmId: string,
  network: NetworkPolicy | null,
  environment?: VmEnvironment | null,
  /** The instance type the VM runs at, always named (the lineage resolves the default): the container is bound to it. */
  size?: VmSize | null,
  secrets?: EgressSecretsProps | null,
): Promise<{ coldStarted: boolean; bootMs: number; execReadyMs: number; hopMs: number; initMs: number } | null> {
  return runContainer(prestart(env, vmId, network, environment, size, secrets));
}

const prestart = Effect.fn("CamelfsContainer.prestartRemote")(function*(
  env: Env, vmId: string, network: NetworkPolicy | null,
  environment?: VmEnvironment | null, size?: VmSize | null, secrets?: EgressSecretsProps | null,
) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (network && (env.CAMELFS_CONTAINER_URL || !ns)) {
    return yield* daemonHttpError(null, 501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (secrets?.bindings.length && (env.CAMELFS_CONTAINER_URL || !ns)) {
    return yield* daemonHttpError(null, 501, "egress_secrets_unsupported", "This camelfs deployment has no egress gateway for vault environment variables");
  }
  if (environment && (env.CAMELFS_CONTAINER_URL || !ns)) {
    return yield* daemonHttpError(null, 501, "environment_unsupported", "This camelfs deployment cannot boot a VM from an environment's snapshot");
  }
  if (size && size !== deploymentVmSize(env) && (!ns || !vmSizesSupported(env))) {
    return yield* daemonHttpError(null, 501, "instance_type_unsupported", "This camelfs deployment cannot start a VM at a chosen instance type (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)");
  }
  if (!ns) return null;
  const calledAt = yield* Clock.currentTimeMillis;
  // A container DO is new per VM (its id is the VM's), so it runs this code: it binds and echoes the named size and
  // vault variables.
  const egress = secrets?.bindings.length ? secrets : null;
  const stub = ns.get(ns.idFromName(vmId));
  const started = yield* containerIo(() => size || egress
    ? stub.prestart(vmId, network, environment ?? null, size ?? null, egress)
    : stub.prestart(vmId, network, environment ?? null));
  // A container DO from before environments (or sizes, or vault variables) ignores the field and echoes none: refused,
  // never the bare image, another size, or a VM without its gateway.
  yield* containerIo(async () => assertSandboxPolicyConfirmed("the workspace container", {
    networkKey: vmEgressKey(network, egress?.bindings),
    accessKey: "",
    ...(environment ? { envKey: environment.envKey } : {}),
    ...(size ? { sizeKey: vmSizeKey(size) } : {}),
  }, {
    networkKey: (started as { egressKey?: string } | undefined)?.egressKey,
    accessKey: "",
    envKey: (started as { envKey?: string } | undefined)?.envKey,
    sizeKey: (started as { sizeKey?: string } | undefined)?.sizeKey,
  }));
  return {
    coldStarted: started.coldStarted,
    bootMs: started.bootMs,
    execReadyMs: started.execReadyMs,
    // The hop into the container DO (creating it, on a cold boot), by two clocks: indicative, not exact.
    hopMs: Math.max(0, started.enteredAt - calledAt),
    initMs: started.initMs,
  };
});

function daemonResponseTooLarge(maxBytes: number): ProviderError {
  return new ProviderError({
    code: "container_response_too_large",
    message: `camelfs-cf-containerd response exceeded ${maxBytes} bytes`,
  });
}

/** A daemon response is read up to EXEC_OUTPUT_LIMITS.daemonResponseBytes; past that it is an error, not a buffer. */
export const readDaemonResponseText = Effect.fn("CamelfsContainer.readDaemonResponseText")((res: Response) =>
  Effect.tryPromise({
    try: () => readResponseTextBounded(res, EXEC_OUTPUT_LIMITS.daemonResponseBytes),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) => err instanceof ResponseTooLargeError ? Effect.fail(daemonResponseTooLarge(err.maxBytes)) : Effect.die(err)),
  ),
);

export async function destroyContainerInstance(env: Env, vmId: string): Promise<void> {
  if (env.CAMELFS_CONTAINER_DO && !env.CAMELFS_CONTAINER_URL) {
    const stub = env.CAMELFS_CONTAINER_DO.get(env.CAMELFS_CONTAINER_DO.idFromName(vmId));
    await (stub as unknown as CamelfsContainerDO).destroyContainer();
  }
}
