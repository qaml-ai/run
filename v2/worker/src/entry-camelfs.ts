// Entry of the camelfs Worker script, camelrun-v2-prod-camelfs (worker/wrangler.production-camelfs.jsonc;
// docs/operations/do-script-split-runbook.md): CamelfsLineageDO, CamelfsContainerDO and the container's outbound
// gateways, which it reaches through ctx.exports, so they must live in the same script. A cold isolate of this script
// loads ~260 KiB instead of the API Worker's ~4.3 MB (docs/perf/do-script-split-2026-12-05.md). Nothing here may import
// tenant-do.ts, agent-do.ts or pi/models.ts: tests/do-script-split.test.ts keeps it small. The full src/index.ts
// entry exports both classes and the gateways for single-script deployments and rollback by reverse transfer.
export { CamelfsLineageDO } from "./camelfs/lineage-do.ts";
export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "./camelfs/container-do.ts";
export { CamelfsObjectIndexDO } from "./camelfs/object-index.ts";

/** Only Durable Object RPC reaches this script; it has no routes and no workers.dev URL. */
export default {
  fetch(_request: Request): Response {
    return new Response(null, { status: 404 });
  },
};
