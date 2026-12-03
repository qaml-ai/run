import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fromApiError, toApiError, type DomainError } from "../effect/errors.ts";
import { ApiError, extractApiError } from "../types.ts";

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

export function runContainer<A>(operation: Effect.Effect<A, DomainError>): Promise<A> {
  return Effect.runPromise(operation.pipe(Effect.mapError(toApiError)));
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const isText = Schema.is(Schema.String);
const isErrorEnvelope = Schema.is(Schema.Struct({
  error: Schema.Struct({ code: Schema.optional(Schema.Unknown), message: Schema.optional(Schema.Unknown) }),
}));

export function parseDaemonJson(text: string): unknown {
  const result = decodeJson(text);
  return result._tag === "Success" ? result.success : null;
}

export function daemonHttpError(parsed: unknown, status: number, defaultCode: string, defaultMessage: string): DomainError {
  const error = isErrorEnvelope(parsed) ? parsed.error : undefined;
  return legacyCamelfsError(
    status,
    isText(error?.code) ? error.code : defaultCode,
    isText(error?.message) ? error.message : defaultMessage,
  );
}

/** The VM's sandbox allowed hosts (sorted), or null for unrestricted; fixed by `initializeLineage`. */
export const NETWORK_KEY = "egress-allowed-hosts-v1";
/**
 * A denylist VM's blocked hosts (sorted; absent for an allowlist or unrestricted). NETWORK_KEY is then [], so code from
 * before denylists, which reads only NETWORK_KEY, starts the container with no host allowed: closed, never open.
 */
export const BLOCKED_KEY = "egress-blocked-hosts-v1";
/** The egress the running container was started with ("" unrestricted, `limited:<hosts>`, `blocked:<hosts>`, `|secrets:…` with vault variables). */
export const STARTED_EGRESS_KEY = "egress-started-v1";
/** A holder's build container that continues from its system packages' snapshot ({ id }); absent: the bare image. */
export const ENV_BUILD_BASE_KEY = "env-build-base-v1";
/** Which role this DO plays besides a VM container: "environment" (an environment holder); unset for a VM. */
export const ROLE_KEY = "role-v1";

/**
 * 4: read-only workspaces; 5: environments (/env/install, `envKey` in the mount); 6: Claude Managed Agents' session
 * directory (sessionDir: /mnt/session) and `/workspace` as the workspace root; 7: Claude Managed Agents' memory store
 * mounts (memoryDir: /mnt/memory); 8: system packages (`system`, `stage`, `systemInstalled` in /env/install, `code` in
 * /env/status). The Worker replaces a container on another daemon.
 */
export const DAEMON_PROTOCOL = 8;

