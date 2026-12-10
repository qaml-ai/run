// `tests/workflows-entry.test.ts` and `tests/hosted-mcp-workflows.test.ts`: the workflow-resume fixture (DO eviction,
// alarm wake, SQL peek, `/test-oauth-code`) plus the camelFS lineage object a coder host agent's `githubRepos` binds.
import base from "./workflow-resume-worker.ts";

export * from "./workflow-resume-worker.ts";
export { CamelfsLineageDO } from "../../worker/src/index.ts";

export default base;
