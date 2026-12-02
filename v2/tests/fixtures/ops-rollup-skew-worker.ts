/**
 * A TenantDO on code from before the ops rollup RPC (deferred code updates keep one up to a day): calling either new
 * method fails as an absent RPC method does. `tests/ops-rollup.test.ts` checks the rollup reads it with
 * `getOpsSnapshot` instead and gets the same figures.
 */
import { TenantDO } from "../../worker/src/index.ts";

export { default } from "../../worker/src/index.ts";
export * from "../../worker/src/index.ts";

const absent = (name: string) => new TypeError(`The RPC receiver does not implement the method "${name}".`);

export class OldTenantDO extends TenantDO {
  override async opsRollupSupport(): Promise<{ version: number }> {
    throw absent("opsRollupSupport");
  }

  override async getOpsRollup(): Promise<never> {
    throw absent("getOpsRollup");
  }
}
