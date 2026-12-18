import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";

const root = resolve(dirname(expect.getState().testPath!), "../..");
const web = join(root, "console/web");
const client = join(web, "lib/client");
const inside = (file: string, dir: string) => file === dir || file.startsWith(dir + sep);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if ([".git", ".wrangler", "node_modules", "dist"].includes(entry.name)) return [];
      return sources(path);
    }
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

it.each(["v2", "v3"])("only the client switches and matching test can import the %s adapter", version => {
  const adapter = join(client, version);
  const violations: string[] = [];
  // api.ts selects the client. index-source.ts selects the shell's session list, which starts before any page loads api.ts.
  const allowed = [join(client, "api.ts"), join(client, "index-source.ts"), join(root, `console/test/client-${version}-adapter.test.ts`)];
  for (const file of sources(join(root, "console"))) {
    if (allowed.includes(file) || inside(file, adapter)) continue;
    const source = readFileSync(file, "utf8");
    if (!source.includes(version)) continue;
    for (const [, specifier] of source.matchAll(/\b(?:from|import|require)\s*(?:\(\s*)?["'`]([^"'`]+)["'`]/g)) {
      const [path] = specifier.split(/[?#]/);
      const target = path.startsWith("@/") ? resolve(web, path.slice(2)) : resolve(dirname(file), path);
      if (inside(target, adapter)) violations.push(`${relative(root, file)} imports ${specifier}`);
    }
  }
  expect(violations).toEqual([]);
});

it("public types declare product fields without inheriting wire contracts", () => {
  const source = readFileSync(join(client, "types.ts"), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  expect(source).not.toMatch(/\b(?:import|Omit|Pick|extends)\b/);
  const wireFields = [
    "agentId", "agentKey", "definition", "definitionSlug", "definitionId", "userId", "busyAgents",
    "needsInput", "running", "latestRun", "latestFailed", "toolCallId", "agentMs", "toolCalls", "toolCallCount",
    "agentRevision", "agentName", "sessionToken", "userFirstSeenSince", "userFirstSeenUntil", "distinctUsers",
    "eligibleUsers", "convertedUsers", "userConversionRate", "affectedUsers", "browserCalls", "maxIdenticalToolCalls",
    "session_id", "session_ms", "agent_id", "definition_slug",
  ];
  // The v3 handoff receipt refers to the original call. Step identifiers elsewhere use product names.
  const withoutHandoff = source.replace(/handoff\?\s*:\s*\{[^}]*\}/g, "");
  expect(withoutHandoff).not.toMatch(/\bcallId\b["']?\s*\??\s*:/);
  // SlotBucket.running counts occupied slots. The legacy session flag is still forbidden.
  const withoutSlotCount = source.replace(/(export type SlotBucket = \{[^}]*?)\brunning: number;/, "$1");
  for (const name of wireFields) {
    expect(withoutSlotCount).not.toMatch(new RegExp(`\\b${name}\\b["']?\\s*\\??\\s*:`));
  }
});
