// tests/helpers/openai-automation-workflow-suite.ts on the cloudflare_workflows durable-task engine. One engine per file: a
// test file that starts a second Worker disturbs the Workers of the test files running beside it.
import { automationWorkflowSuite } from "./helpers/openai-automation-workflow-suite.ts";

automationWorkflowSuite("cloudflare_workflows");
