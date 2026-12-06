// Loads what an AgentDO-only script would, plus the probe.
export { AgentDO } from "../../worker/src/agent-do.ts";
export { ProbeDO } from "./probe-do.ts";
export default { fetch: () => new Response(null, { status: 404 }) };
