/**
 * The self-host entry: the camelRun Worker plus the AI and BROWSER stand-ins (`shims.ts`), so one workerd service can
 * bind `AI` and `BROWSER` to its own `AiShim` and `BrowserShim` entrypoints. See `docs/operations/self-host.md`.
 */
export { default } from "../worker/src/index.ts";
export * from "../worker/src/index.ts";
export { AiShim, BrowserShim } from "./shims.ts";
