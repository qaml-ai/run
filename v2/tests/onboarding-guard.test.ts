/**
 * Onboarding (must pass): the group stays whole and wired. CI's "Onboarding (must pass)" job runs every
 * `tests/onboarding-*.test.ts`, the `ci` gate requires it, and AGENTS.md names it for auth, OAuth, MCP, signup,
 * billing and spend-limit changes. Removing a file or the job, or skipping a test, fails here.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`, "utf8");

const GROUP = [
  "onboarding-mcp-oauth.test.ts",
  "onboarding-console-api.test.ts",
  "onboarding-account-email.test.ts",
  "onboarding-compat.test.ts",
  "onboarding-spend-limits.test.ts",
  "onboarding-guard.test.ts",
];

test("onboarding: the must-pass group is whole, required by CI and named in AGENTS.md", () => {
  const present = readdirSync(`${root}v2/tests`).filter((f) => f.startsWith("onboarding-") && f.endsWith(".test.ts"));
  for (const file of GROUP) assert.ok(present.includes(file), `v2/tests/${file} is part of the onboarding group`);

  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /\n  onboarding:\n    name: Onboarding \(must pass\)/, "ci.yml has the onboarding job");
  assert.match(ci, /files=\(tests\/onboarding-\*\.test\.ts\)/, "the job runs every onboarding file");
  const gate = /\n  ci:\n[\s\S]*?needs: \[([^\]]+)\]/.exec(ci)?.[1] ?? "";
  assert.ok(gate.split(/,\s*/).includes("onboarding"), `the ci gate needs onboarding: [${gate}]`);

  const agents = read("AGENTS.md");
  assert.match(agents, /Onboarding \(must pass\)/);
  for (const area of ["auth", "OAuth", "MCP", "signup", "billing", "spend limits"]) assert.ok(agents.includes(area), `AGENTS.md names ${area}`);

  // Nothing in the group is skipped. A `todo` is allowed only with the issue it waits for.
  for (const file of GROUP) {
    const source = read(`v2/tests/${file}`);
    assert.doesNotMatch(source, /\{\s*skip:|\.skip\(|test\.only|\{\s*only:/, `${file} skips or narrows tests`);
    for (const todo of source.matchAll(/todo:\s*"([^"]*)"/g)) assert.match(todo[1]!, /#\d+/, `${file}: a todo names its issue`);
  }
});
