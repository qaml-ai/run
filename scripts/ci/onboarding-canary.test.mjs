import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checks, issueBody, missingSecrets, redact, REQUIRED_SECRETS, runChecks } from "./onboarding-canary.mjs";

const script = fileURLToPath(new URL("./onboarding-canary.mjs", import.meta.url));

test("a run without its secrets fails at once and names every missing one", () => {
  assert.deepEqual(missingSecrets({}), REQUIRED_SECRETS);
  assert.deepEqual(missingSecrets({ CANARY_TENANT_KEY: "x", CANARY_MCP_CLIENT_ID: " ", CANARY_MCP_REFRESH_TOKEN: "y", CANARY_SECRETS_TOKEN: "z" }), ["CANARY_MCP_CLIENT_ID"]);
  let failure;
  try {
    execFileSync(process.execPath, [script, "run"], { env: { PATH: process.env.PATH }, stdio: "pipe", encoding: "utf8" });
  } catch (error) {
    failure = error;
  }
  assert.equal(failure?.status, 2);
  assert.match(failure.stderr, /::error::The onboarding canary is not configured\. Missing secrets: CANARY_TENANT_KEY, CANARY_MCP_CLIENT_ID, CANARY_MCP_REFRESH_TOKEN, CANARY_SECRETS_TOKEN/);
});

test("the issue never carries a token or an email address", () => {
  const leaked = "HTTP 401 for Bearer aro_abc.def with cr_live_tnt_1.secret and arr_xyz, user person@example.com, ghp_TOKEN";
  const text = redact(leaked);
  for (const secret of ["aro_abc", "cr_live_tnt_1.secret", "arr_xyz", "person@example.com", "ghp_TOKEN"]) assert.ok(!text.includes(secret), `${secret} in ${text}`);
  const body = issueBody(
    [{ name: "discovery", ok: true, ms: 12 }, { name: "mcp_first_run", ok: false, ms: 40, detail: `send_message: failed | ${leaked}` }],
    { runUrl: "https://github.com/qaml-ai/run/actions/runs/1", origin: "https://run.camelai.com" },
  );
  assert.match(body, /\| `mcp_first_run` \| \*\*failed\*\* \|/);
  assert.match(body, /Failed: `mcp_first_run`\./);
  assert.ok(!/aro_abc|cr_live_tnt_1\.secret|person@example\.com/.test(body));
});

test("every check runs, in order, and one failure does not stop the rest", async () => {
  const names = checks({}).map(([name]) => name);
  assert.deepEqual(names, ["discovery", "registration", "authorize", "oauth_refresh", "mcp_tools", "mcp_first_run", "api_first_run"]);
  const results = await runChecks({}, [
    ["a", async () => {}],
    ["b", async () => { throw new Error("boom"); }],
    ["c", async () => {}],
  ]);
  assert.deepEqual(results.map((r) => [r.name, r.ok]), [["a", true], ["b", false], ["c", true]]);
  assert.equal(results[1].detail, "boom");
});
