/**
 * Sandbox instance types need no container class per size: under the `durable_object` scheduling policy the instance
 * type is chosen at each `ctx.container.start()` (developers.cloudflare.com/containers/platform/limits). These check
 * that every Worker config keeps that true, and that its default size is one camelRun prices (lib/vm-size.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { VM_SIZES } from "../worker/src/lib/vm-size.ts";

const read = (path: string) =>
  JSON.parse(
    readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,(\s*[}\]])/g, "$1"),
  ) as {
    vars?: Record<string, string>;
    containers?: Array<{ class_name: string; scheduling_policy?: string; instance_type?: string }>;
    durable_objects?: { bindings?: Array<{ name: string; class_name: string }> };
  };

const CONFIGS = [
  "worker/wrangler.production.jsonc",
  "worker/wrangler.production-camelfs.jsonc",
  "worker/wrangler.production-tenant.jsonc",
  "worker/wrangler.pilot.jsonc",
  "worker/wrangler.chiridion-staging.jsonc",
  "worker/wrangler.example.jsonc",
  "worker/wrangler.jsonc",
  "self-host/wrangler.jsonc",
  "self-host/wrangler.celld.jsonc",
];

test("every config's default instance type is a priced size", () => {
  for (const path of CONFIGS) {
    const v = read(path).vars?.CAMELFS_CONTAINER_INSTANCE;
    if (v === undefined) continue;
    assert.ok((VM_SIZES as readonly string[]).includes(v), `${path}: CAMELFS_CONTAINER_INSTANCE '${v}' is not one of ${VM_SIZES.join(", ")}`);
  }
});

test("one workspace container class serves every size: durable_object scheduling, no fixed instance_type", () => {
  for (const path of CONFIGS) {
    const cfg = read(path);
    const sizes = cfg.vars?.CAMELFS_VM_SIZES === "on";
    for (const c of cfg.containers ?? []) {
      if (c.class_name !== "CamelfsContainerDO") continue;
      if (sizes) {
        assert.equal(c.scheduling_policy, "durable_object", `${path}: with sizes on, the instance type must be chosen per start`);
        assert.equal(c.instance_type, undefined, `${path}: a fixed instance_type would override every agent's size`);
      } else if (c.instance_type !== undefined) {
        // A fixed machine (self-hosted workerd with Docker): its one size is the default, and sizes stay off.
        assert.equal(c.instance_type, cfg.vars?.CAMELFS_CONTAINER_INSTANCE ?? "standard-1", `${path}: the default is the container's size`);
      }
    }
    const classes = (cfg.durable_objects?.bindings ?? []).filter((b) => b.class_name === "CamelfsContainerDO");
    assert.ok(classes.length <= 1, `${path}: one CamelfsContainerDO binding, not one per size`);
  }
  const celld = read("self-host/wrangler.celld.jsonc");
  assert.notEqual(celld.vars?.CAMELFS_VM_SIZES, "on", "self-host runs one size");
  // Its one size is the one its container is, declared as the default: an agent there is reported and billed at it.
  assert.equal(celld.vars?.CAMELFS_CONTAINER_INSTANCE, "standard-1");
});

test("production, pilot and staging turn sizes on", () => {
  for (const path of ["worker/wrangler.production.jsonc", "worker/wrangler.production-camelfs.jsonc", "worker/wrangler.production-tenant.jsonc", "worker/wrangler.pilot.jsonc", "worker/wrangler.chiridion-staging.jsonc"]) {
    const vars = read(path).vars ?? {};
    assert.equal(vars.CAMELFS_VM_SIZES, "on", path);
    assert.equal(vars.CAMELFS_CONTAINER_INSTANCE, "standard-2", `${path}: standard-2 is the default`);
  }
});
