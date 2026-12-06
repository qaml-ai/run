// Loads what a camelfs-only script would (CamelfsLineageDO, CamelfsContainerDO and its gateways), plus the probe.
export { CamelfsLineageDO } from "../../worker/src/camelfs/lineage-do.ts";
export { CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway } from "../../worker/src/camelfs/container-do.ts";
export { ProbeDO } from "./probe-do.ts";
export default { fetch: () => new Response(null, { status: 404 }) };
