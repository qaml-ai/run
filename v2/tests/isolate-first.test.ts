import assert from "node:assert/strict";
import test from "node:test";
import { activationOf, claimIsolateFirst, newActivation, OBJECT_FIRST_SLACK_MS, resetIsolateFirstForTest } from "../worker/src/lib/isolate-first.ts";

test("only the first Durable Object an isolate constructs is isolate-first", () => {
  resetIsolateFirstForTest();
  assert.equal(claimIsolateFirst(), true);
  assert.equal(claimIsolateFirst(), false);
  assert.equal(newActivation().isolateFirst, false);
  resetIsolateFirstForTest();
  assert.equal(newActivation(1_000).isolateFirst, true);
});

test("a call is the object's first when it begins with the object's construction", () => {
  const cold = { isolateFirst: true, at: 1_000 };
  assert.deepEqual(activationOf(cold, 1_000), { isolateFirst: true, objectFirst: true });
  assert.deepEqual(activationOf(cold, 1_000 + OBJECT_FIRST_SLACK_MS + 1), { isolateFirst: false, objectFirst: false });
  assert.deepEqual(activationOf({ isolateFirst: false, at: 1_000 }, 1_000), { isolateFirst: false, objectFirst: true });
});

test("only Lineage and Container Durable Object classes claim isolateFirst", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = new URL("../worker/src/", import.meta.url).pathname;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".ts")) files.push(join(dir, e.name));
    }
  };
  walk(root);
  const required = new Set(["CamelfsLineageDO", "CamelfsContainerDO"]);
  const found = new Set<string>();
  const missing: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/export class (\w+) extends DurableObject\b/g)) {
      if (!required.has(m[1])) continue;
      found.add(m[1]);
      if (!/claimIsolateFirst\(\)|newActivation\(\)/.test(text)) missing.push(`${file.slice(root.length)}: ${m[1]}`);
    }
  }
  assert.deepEqual([...missing], []);
  assert.deepEqual([...required].sort(), [...found].sort());
});
