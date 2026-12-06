// The probe alone: the platform's floor.
export { ProbeDO } from "./probe-do.ts";
export default { fetch: () => new Response(null, { status: 404 }) };
