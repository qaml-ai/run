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

test("only split Durable Object classes (camelFS and Tenant/SignupGuard) claim isolateFirst", async () => {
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
  const requiredClasses = new Set(["CamelfsLineageDO", "CamelfsContainerDO", "TenantDO", "SignupGuardDO"]);
  const requiredFiles = ["camelfs/container-do.ts", "camelfs/lineage-do.ts", "tenant-do.ts", "signup-guard-do.ts"];
  const found = new Set<string>();
  const missing: string[] = [];
  const unexpected: string[] = [];
  for (const file of files) {
    const rel = file.slice(root.length);
    if (rel === "lib/isolate-first.ts") continue;
    const text = readFileSync(file, "utf8");
    const claims = /claimIsolateFirst\(|newActivation\(/.test(text);
    if (claims && !requiredFiles.includes(rel)) unexpected.push(rel);
    for (const m of text.matchAll(/export class (\w+) extends DurableObject(?:<[^>]*>)?/g)) {
      if (!requiredClasses.has(m[1])) continue;
      found.add(m[1]);
      if (!claims) missing.push(`${rel}: ${m[1]}`);
    }
  }
  assert.deepEqual([...missing], []);
  assert.deepEqual([...unexpected].sort(), []);
  assert.deepEqual([...requiredClasses].sort(), [...found].sort());
});
