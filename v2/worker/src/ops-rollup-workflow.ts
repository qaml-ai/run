/**
 * The ops rollup Workflow (`ops-rollup.ts` holds its steps; `v2/docs/OPS_ROLLUP.md`). Its own file so code that only
 * reads the rollup does not import `cloudflare:workers`' WorkflowEntrypoint.
 */
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { runLegacy } from "./api/support.ts";
import { runTaskWithTelemetry } from "./effect/telemetry.ts";
import { DurableWorkflow } from "./lib/durable-workflow.ts";
import {
  OPS_ROLLUP_BATCH,
  OPS_ROLLUP_CUSTOMER_HEALTH,
  captureBatchEffect,
  captureCustomerHealthEffect,
  copyRegistryEffect,
  finishSlotEffect,
  type OpsRollupParams,
  type OpsRollupTotals,
} from "./ops-rollup.ts";
import type { Env } from "./types.ts";

const STEP = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" } as const;

export class OpsRollupWorkflow extends DurableWorkflow<Env, OpsRollupParams> {
  run(event: Readonly<WorkflowEvent<OpsRollupParams>>, step: WorkflowStep): Promise<OpsRollupTotals> {
    return runTaskWithTelemetry(this.env, "OpsRollupWorkflow.run", () => this.#run(event, step));
  }

  async #run(event: Readonly<WorkflowEvent<OpsRollupParams>>, step: WorkflowStep): Promise<OpsRollupTotals> {
    const { slot, asOf } = event.payload;
    const registered = await step.do("registry", STEP, () => runLegacy(copyRegistryEffect(this.env, slot, asOf)));
    const totals: OpsRollupTotals = { registered, captured: 0, legacy: 0, missing: 0, failed: 0 };
    for (let batch = 0; batch * OPS_ROLLUP_BATCH < registered; batch++) {
      const r = await step.do(`batch-${batch}`, STEP, () => runLegacy(captureBatchEffect(this.env, slot, asOf, batch)));
      totals.captured += r.captured;
      totals.legacy += r.legacy;
      totals.missing += r.missing;
      totals.failed += r.failed;
    }
    // The hourly slot (and an operator's named one) also keeps the customer-health lists.
    if (!/T\d\d(15|30|45)$/.test(slot)) {
      for (const [days, limit] of OPS_ROLLUP_CUSTOMER_HEALTH) {
        await step.do(`customer-health-${days}-${limit}`, STEP, () => runLegacy(
          captureCustomerHealthEffect(this.env, slot, asOf, days, limit),
        ));
      }
    }
    await step.do("finish", STEP, () => runLegacy(finishSlotEffect(this.env, slot, totals)));
    return totals;
  }
}

