import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("production and pilot observe VM anomalies in log mode with quotas disabled", () => {
  for (const name of ["production", "pilot"]) {
    const source = readFileSync(new URL(`../worker/wrangler.${name}.jsonc`, import.meta.url), "utf8");
    const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ""));
    assert.equal(config.vars.NEW_TENANT_QUOTAS_ENABLED, "false", name);
    assert.equal(config.vars.AUTO_SUSPEND_ENABLED, "true", name);
    assert.equal(config.vars.AUTO_SUSPEND_MODE, "log", name);
    assert.deepEqual(config.durable_objects.code_update_strategy, { mode: "deferred", max_delay: 86400 }, name);
  }
});
