import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * AlarmJobs caches the alarm it armed, so a direct `setAlarm`/`deleteAlarm` in AgentDO's code would leave the
 * cache wrong. Every alarm call of AgentDO and its pi host goes through `worker/src/lib/alarm-jobs.ts`. (The other
 * Durable Objects own their alarms and are not scanned; `lib/durable-task-do.ts` is one, the durable_object engine.)
 */
const src = fileURLToPath(new URL("../worker/src/", import.meta.url));

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (name.endsWith(".ts")) yield path;
  }
}

test("AgentDO's code never calls setAlarm, deleteAlarm or getAlarm outside alarm-jobs.ts", () => {
  const agentCode = ["agent-do.ts", ...[...sources(join(src, "pi")), ...sources(join(src, "lib"))].map((p) => relative(src, p))]
    .filter((p) => p !== join("lib", "alarm-jobs.ts") && p !== join("lib", "durable-task-do.ts"));
  const offenders: string[] = [];
  for (const file of agentCode) {
    readFileSync(join(src, file), "utf8").split("\n").forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, "");
      if (/\b(setAlarm|deleteAlarm|getAlarm)\s*\(/.test(code)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
  // The scan sees alarm-jobs.ts's own calls, so a renamed method would fail here rather than pass silently.
  assert.match(readFileSync(join(src, "lib", "alarm-jobs.ts"), "utf8"), /storage\.setAlarm\(/);
});
