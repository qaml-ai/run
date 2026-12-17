import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";

const root = resolve(dirname(expect.getState().testPath!), "../..");
const web = join(root, "console/web");
const client = join(web, "lib/client");
const v2 = join(client, "v2");
const insideV2 = (path: string) => path === v2 || path.startsWith(v2 + sep);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if ([".git", ".wrangler", "node_modules", "dist"].includes(entry.name) || insideV2(path)) return [];
      return sources(path);
    }
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

it("only the client switch (and the adapter's own test) imports the v2 adapter", () => {
  const violations: string[] = [];
  const allowed = [join(client, "api.ts"), join(root, "console/test/client-v2-adapter.test.ts")];
  for (const file of sources(join(root, "console"))) {
    if (allowed.includes(file)) continue;
    const source = readFileSync(file, "utf8");
    if (!source.includes("v2")) continue;
    for (const [, specifier] of source.matchAll(/\b(?:from|import|require)\s*(?:\(\s*)?["'`]([^"'`]+)["'`]/g)) {
      const [path] = specifier.split(/[?#]/);
      const target = path.startsWith("@/") ? resolve(web, path.slice(2)) : resolve(dirname(file), path);
      if (insideV2(target)) violations.push(`${relative(root, file)} imports ${specifier}`);
    }
  }
  expect(violations).toEqual([]);
});

it("public types declare product fields without inheriting wire contracts", () => {
  const source = readFileSync(join(client, "types.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  expect(source).not.toMatch(/\b(?:import|Omit|Pick|extends)\b/);
  const wireFields = [
    "agentId", "agentKey", "definition", "definitionSlug", "definitionId", "userId", "busyAgents",
    "needsInput", "running", "latestRun", "latestFailed", "callId", "toolCallId", "agentMs", "toolCalls", "toolCallCount",
  ];
  for (const name of wireFields) {
    expect(source).not.toMatch(new RegExp(`\\b${name}\\b["']?\\s*\\??\\s*:`));
  }
});
