import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ApiError, type Env, type RpcStub } from "../types.ts";
import { fromApiError, isDomainError, toApiError, type DomainError } from "../effect/errors.ts";
import type { CamelfsLineageDO } from "./lineage-do.ts";

export class LineageFailure extends Schema.TaggedError<LineageFailure>()("LineageFailure", {
  cause: Schema.Defect(),
}) {}

export function lineageFailure(cause: unknown): DomainError | LineageFailure {
  if (isDomainError(cause)) return cause;
  if (cause instanceof ApiError) return fromApiError(cause);
  return new LineageFailure({ cause });
}

export const restoreLineageFailure = (error: DomainError | LineageFailure): unknown =>
  error._tag === "LineageFailure" ? error.cause : toApiError(error);

export const lineageRpc = Effect.fn("CamelfsLineage.rpc")(<A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: lineageFailure }).pipe(Effect.mapError(restoreLineageFailure)),
);

export function isVmLostError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 410 && err.code === "vm_lost";
}

export function isVmUnavailableError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 410);
}

export function getCamelfsLineageStub(env: Env, lineage: string): RpcStub<CamelfsLineageDO> {
  if (!env.CAMELFS_LINEAGE_DO) {
    throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO binding is not configured");
  }
  return env.CAMELFS_LINEAGE_DO.get(
    env.CAMELFS_LINEAGE_DO.idFromName(lineage),
  ) as unknown as RpcStub<CamelfsLineageDO>;
}
