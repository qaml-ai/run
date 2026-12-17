import { CamelRun } from "@camelai/run";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type { Client } from "./core/api.ts";

/** A failed camelRun call, with the API's error code (`agent_exists`, `definition_exists`, ...) and status. */
export class CamelRunApiError extends Data.TaggedError("CamelRunApiError")<{
  message: string;
  code?: string;
  status?: number;
  cause?: unknown;
}> {}

/**
 * The camelRun client the providers call. Its value is an Effect, resolved on the first API call, so building the
 * provider layer (and planning a stack with nothing to change) never needs credentials.
 */
export class CamelRunClient extends Context.Service<CamelRunClient, Effect.Effect<Client, CamelRunApiError>>()(
  "CamelRun.Client",
) {}

/** `CAMELRUN_API_KEY`, and `CAMELRUN_BASE_URL` for a self-hosted camelRun: the Terraform provider's variables. */
export const fromEnv = () =>
  Layer.succeed(
    CamelRunClient,
    Effect.gen(function* () {
      const apiKey = yield* Config.Redacted("CAMELRUN_API_KEY");
      const baseUrl = yield* Config.String("CAMELRUN_BASE_URL").pipe(Config.withDefault(""));
      return new CamelRun({ apiKey: Redacted.value(apiKey), ...(baseUrl ? { baseUrl } : {}) }) as Client;
    }).pipe(
      Effect.mapError(
        (cause) => new CamelRunApiError({ message: `camelRun credentials: set CAMELRUN_API_KEY (${String(cause)})`, code: "missing_api_key", cause }),
      ),
    ),
  );

/** An explicit client, for tests or a key from a secret manager. */
export const fromClient = (client: Client) => Layer.succeed(CamelRunClient, Effect.succeed(client));

function toApiError(what: string, err: unknown): CamelRunApiError {
  const e = err as { message?: unknown; code?: unknown; status?: unknown };
  const code = typeof e?.code === "string" ? e.code : undefined;
  const status = typeof e?.status === "number" ? e.status : undefined;
  const detail = typeof e?.message === "string" ? e.message : String(err);
  return new CamelRunApiError({
    message: `${what}: ${code ? `${code}: ` : ""}${detail}`,
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    cause: err,
  });
}

/** Runs one lifecycle step from src/core against the client, as an Effect that fails with a {@link CamelRunApiError}. */
export const call = <A>(what: string, f: (client: Client) => Promise<A>) =>
  Effect.gen(function* () {
    const client = yield* yield* CamelRunClient;
    return yield* Effect.tryPromise({ try: () => f(client), catch: (err) => toApiError(what, err) });
  });
