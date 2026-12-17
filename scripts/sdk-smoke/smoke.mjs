// ESM consumer of the installed @camelai/run: upsert -> run -> stream -> history against the stub.
import assert from "node:assert/strict";
import { CamelRun, CamelRunError, verifyWebhook } from "@camelai/run";

import { CamelRunV3 } from "@camelai/run/v3";

assert.equal((await new CamelRunV3().sessions.get("smoke")).id, "agt_smoke");
const client = new CamelRun(); // CAMELRUN_API_KEY and CAMELRUN_URL from the environment
const agent = await client.agents.upsert("smoke-esm", { instructions: "Be brief." });
assert.equal(agent.key, "smoke-esm");
const run = await agent.run("hello");
assert.equal(run.status, "completed");
assert.equal(run.text, "echo: hello");
const stream = agent.stream("stream");
let text = "";
for await (const event of stream) if (event.type === "text_delta") text += event.data.delta;
assert.equal(text, "echo: stream");
assert.equal((await stream.result).status, "completed");
const history = await agent.history();
assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
assert.equal((await client.decisions.decide({ input: "x", choices: ["a", "b"] })).choice, "a");
await assert.rejects(verifyWebhook({ payload: "{}", signature: "t=1,v1=00", secret: "s" }), CamelRunError);
await client.agents.delete("smoke-esm");
client.close();
console.log("esm ok");
