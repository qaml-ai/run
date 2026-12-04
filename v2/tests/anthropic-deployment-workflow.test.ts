// tests/helpers/anthropic-deployment-workflow-suite.ts on the cloudflare_workflows durable-task engine. One engine per
// file: a test file that starts a second Worker disturbs the Workers of the test files running beside it.
import { deploymentWorkflowSuite } from "./helpers/anthropic-deployment-workflow-suite.ts";

deploymentWorkflowSuite("cloudflare_workflows");
