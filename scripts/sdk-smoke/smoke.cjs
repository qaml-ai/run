// CommonJS consumer of the installed @camelai/run (the "require" export).
const assert = require("node:assert/strict");
const { CamelRun } = require("@camelai/run");

const { CamelRunV3 } = require("@camelai/run/v3");

(async () => {
  assert.equal((await new CamelRunV3().sessions.get("smoke")).status, "idle");
  const client = new CamelRun();
  const agent = await client.agents.upsert("smoke-cjs", {});
  const run = await agent.run("cjs");
  assert.equal(run.text, "echo: cjs");
  const history = await agent.history();
  assert.equal(history.length, 2);
  client.close();
  console.log("cjs ok");
})().catch((err) => { console.error(err); process.exit(1); });
