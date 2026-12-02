// tests/helpers/abuse-controls-suite.ts on the cloudflare_workflows durable-task engine. One engine per file: a
// test file that starts a second Worker disturbs the Workers of the test files running beside it.
import { abuseControlsSuite } from "./helpers/abuse-controls-suite.ts";

abuseControlsSuite("cloudflare_workflows");
