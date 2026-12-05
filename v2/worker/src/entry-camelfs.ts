// Entry of the camelfs Worker script in the DO script-split prototype (docs/perf/do-script-split-2026-12-05.md):
// CamelfsLineageDO, CamelfsContainerDO and the container's outbound gateways (which it reaches through ctx.exports, so
// they must live in the same script). A cold isolate of this script loads ~250 KiB instead of the API Worker's ~4.3 MB.
// Nothing here may import tenant-do.ts, agent-do.ts or pi/models.ts: tests/do-script-split.test.ts keeps it small.
export { CamelfsLineageDO } from "./camelfs/lineage-do.ts";
export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "./camelfs/container-do.ts";

export default {
  fetch(): Response {
    return new Response(null, { status: 404 });
  },
};
