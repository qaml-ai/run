// Loads what today's single script loads (the static closure of worker/src/index.ts), plus the probe.
export * from "../../worker/src/index.ts";
export { default } from "../../worker/src/index.ts";
export { ProbeDO } from "./probe-do.ts";
