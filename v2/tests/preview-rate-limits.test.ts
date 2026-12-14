import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the WAF proposal is disabled and scoped to two exact human preview paths", () => {
  const rules = JSON.parse(
    readFileSync(new URL("../../docs/operations/preview-rate-limits.example.json", import.meta.url), "utf8"),
  );
  const paths = ["/v2/previews/browser", "/console/v2/previews/claim"];
  assert.equal(rules.length, paths.length);
  for (const [i, path] of paths.entries()) {
    const rule = rules[i];
    assert.equal(rule.enabled, false);
    assert.equal(
      rule.expression,
      `(http.host eq "run.camelai.com" and http.request.method eq "POST" and http.request.uri.path eq "${path}")`,
    );
    assert.equal(rule.action, "block");
    assert.equal(rule.action_parameters.response.status_code, 429);
    assert.deepEqual(rule.ratelimit, {
      characteristics: ["cf.colo.id", "ip.src"],
      period: 60,
      requests_per_period: [240, 60][i],
      mitigation_timeout: 60,
    });
  }
});
