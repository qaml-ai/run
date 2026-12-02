// tests/helpers/camelfs-base-snapshot-suite.ts on the durable_object durable-task engine. One engine per file: a
// test file that starts a second Worker disturbs the Workers of the test files running beside it.
import { camelfsBaseSnapshotSuite } from "./helpers/camelfs-base-snapshot-suite.ts";

camelfsBaseSnapshotSuite("durable_object");
