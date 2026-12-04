import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";
import { fromApiError, ProviderError, runApiEffect, ServiceUnavailableError, type DomainError } from "../effect/errors.ts";
import { ApiError, extractApiError, type Env } from "../types.ts";
import { EXEC_OUTPUT_LIMITS, readResponseTextBounded, ResponseTooLargeError } from "../lib/exec-output.ts";
import type { NetworkPolicy } from "../lib/network-policy.ts";
import { assertSandboxPolicyConfirmedEffect, sandboxPolicyKeys } from "../lib/sandbox-policy.ts";
import type { EgressSecretsProps } from "../lib/egress-secrets.ts";
import { deploymentVmSize, vmSizeKey, vmSizesSupported, type VmSize } from "../lib/vm-size.ts";
import type { VmEnvironment } from "./container-lifecycle.ts";

/**
 * 4: read-only workspaces; 5: environments (/env/install, `envKey` in the mount); 6: Claude Managed Agents' session
 * directory (sessionDir: /mnt/session) and `/workspace` as the workspace root; 7: Claude Managed Agents' memory store
 * mounts (memoryDir: /mnt/memory); 8: system packages (`system`, `stage`, `systemInstalled` in /env/install, `code` in
 * /env/status). The Worker replaces a container on another daemon.
 */
export const DAEMON_PROTOCOL = 8;

export function containerIo<A>(promise: () => PromiseLike<A>): Effect.Effect<A, DomainError> {
  return Effect.tryPromise({ try: promise, catch: (cause) => cause }).pipe(
    Effect.catch((cause) => {
      if (cause instanceof ApiError) return Effect.fail(fromApiError(cause));
      const details = extractApiError(cause);
      return details
        ? Effect.fail(legacyCamelfsError(details.status, details.code, details.message, details))
        : Effect.die(cause);
    }),
  );
}

export function legacyCamelfsError(
  status: number, code: string, message: string, extra?: ConstructorParameters<typeof ApiError>[3],
): DomainError {
  return fromApiError(new ApiError(status, code, message, extra));
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const isText = Schema.is(Schema.String);
const isErrorEnvelope = Schema.is(Schema.Struct({
  error: Schema.Struct({ code: Schema.optional(Schema.Unknown), message: Schema.optional(Schema.Unknown) }),
}));

export function decodeDaemonResponse<T>(
  status: number, text: string, backend: "camelfs" | "container",
): Effect.Effect<T, DomainError> {
  const result = decodeJson(text);
  const parsed = result._tag === "Success" ? result.success : null;
  if (status < 200 || status >= 300) {
    const error = isErrorEnvelope(parsed) ? parsed.error : undefined;
    const daemon = backend === "camelfs" ? "camelfsd" : "camelfs-cf-containerd";
    return Effect.fail(legacyCamelfsError(
      status,
      isText(error?.code) ? error.code : `${backend}_${status}`,
      isText(error?.message) ? error.message : text || `${daemon} HTTP ${status}`,
    ));
  }
  return Effect.succeed(parsed as T);
}

/** Default bound on one proxied daemon call; execs pass their own (timeout + grace). */
export const PROXY_DEFAULT_TIMEOUT_MS = 90_000;
export const PROXY_MAX_TIMEOUT_MS = 20 * 60_000;
/** Marshalling grace an exec call gets on top of the command's own timeout. */
export const EXEC_CALL_GRACE_MS = 30_000;
/** Longest command the Worker can wait for after reserving the proxy's marshalling grace. */
export const MAX_EXEC_TIMEOUT_S = Math.floor((PROXY_MAX_TIMEOUT_MS - EXEC_CALL_GRACE_MS) / 1000);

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
  return runApiEffect(callDaemon<T>(env, vmId, path, method, payload, mount));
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
    return yield* legacyCamelfsError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (containerStub && path === "/mount" && !mount?.prestarted) {
    const bound = yield* containerIo(() => containerStub.initializeLineage(vmId, mount?.network ?? null));
    // A container DO still on code from before network policies ignores the policy and returns nothing.
    yield* confirmContainerPolicy(sandboxPolicyKeys(mount?.network, null), { egressKey: bound?.egressKey });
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

  return yield* decodeDaemonResponse<T>(status, text, "container");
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
  return runApiEffect(prestart(env, vmId, network, environment, size, secrets));
}

const prestart = Effect.fn("CamelfsContainer.prestartRemote")(function*(
  env: Env, vmId: string, network: NetworkPolicy | null,
  environment?: VmEnvironment | null, size?: VmSize | null, secrets?: EgressSecretsProps | null,
) {
  const ns = env.CAMELFS_CONTAINER_DO;
  if (network && (env.CAMELFS_CONTAINER_URL || !ns)) {
    return yield* legacyCamelfsError(501, "network_policy_unsupported", "This camelfs deployment cannot limit a VM's network");
  }
  if (secrets?.bindings.length && (env.CAMELFS_CONTAINER_URL || !ns)) {
    return yield* legacyCamelfsError(501, "egress_secrets_unsupported", "This camelfs deployment has no egress gateway for vault environment variables");
  }
  if (environment && (env.CAMELFS_CONTAINER_URL || !ns)) {
    return yield* legacyCamelfsError(501, "environment_unsupported", "This camelfs deployment cannot boot a VM from an environment's snapshot");
  }
  if (size && size !== deploymentVmSize(env) && (!ns || !vmSizesSupported(env))) {
    return yield* legacyCamelfsError(501, "instance_type_unsupported", "This camelfs deployment cannot start a VM at a chosen instance type (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)");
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
  yield* confirmContainerPolicy(
    sandboxPolicyKeys(network, null, environment?.envKey, size ? vmSizeKey(size) : null, egress?.bindings),
    started,
  );
  return {
    coldStarted: started.coldStarted,
    bootMs: started.bootMs,
    execReadyMs: started.execReadyMs,
    // The hop into the container DO (creating it, on a cold boot), by two clocks: indicative, not exact.
    hopMs: Math.max(0, started.enteredAt - calledAt),
    initMs: started.initMs,
  };
});

function confirmContainerPolicy(
  expected: ReturnType<typeof sandboxPolicyKeys>,
  applied: { egressKey?: string; envKey?: string; sizeKey?: string } | undefined,
) {
  return assertSandboxPolicyConfirmedEffect("the workspace container", expected, {
    networkKey: applied?.egressKey,
    accessKey: "",
    envKey: applied?.envKey,
    sizeKey: applied?.sizeKey,
  });
}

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
    await stub.destroyContainer();
  }
}
