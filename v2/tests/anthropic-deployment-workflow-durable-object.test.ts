// tests/helpers/anthropic-deployment-workflow-suite.ts on the durable_object durable-task engine (the self-host
// engine). One engine per file: a test file that starts a second Worker disturbs the Workers of the files beside it.
import { deploymentWorkflowSuite } from "./helpers/anthropic-deployment-workflow-suite.ts";

deploymentWorkflowSuite("durable_object");
