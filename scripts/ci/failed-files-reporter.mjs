// A node:test reporter for CI's v2-tests job: appends each test file with a failure, relative to the working
// directory, one per line, to the file named by LKGR_FAILED_FILES. The red-tip triage on `next`
// (.github/workflows/ci-red.yml) re-runs only these files. It writes synchronously because --test-force-exit can end
// the process before a reporter's stream is drained. It yields nothing, so its destination can be stdout
// (not /dev/null: node fails to fsync it).
import { appendFileSync } from "node:fs";
import { relative } from "node:path";

export default async function* failedFiles(source) {
  const out = process.env.LKGR_FAILED_FILES;
  const seen = new Set();
  for await (const event of source) {
    if (!out || event.type !== "test:fail" || !event.data.file) continue;
    const file = relative(process.cwd(), event.data.file);
    if (seen.has(file)) continue;
    seen.add(file);
    appendFileSync(out, `${file}\n`);
  }
}
