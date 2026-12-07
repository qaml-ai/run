import { CamelRun, defineTool } from "@camelai/run";
const client = new CamelRun(); // CAMELRUN_API_KEY
const { repoId } = await client.repos.create(); // a fresh workspace with one bug and a failing test
await client.repos.write(repoId, { puts: [
  { path: "sum.js", content: "export const sum = (a, b) => a - b;\n" },
  { path: "sum.test.js", content: 'import test from "node:test"; import assert from "node:assert";\nimport { sum } from "./sum.js";\ntest("sum", () => assert.equal(sum(2, 3), 5));\n' },
] });
const submitPatch = defineTool({ // runs HERE, in your process: in real use, `gh pr create` with your own token
  name: "submit_patch", description: "Open a PR once the tests pass",
  parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  execute: async ({ title }) => {
    const { content } = await client.repos.read(repoId, { path: "sum.js" });
    console.log(`PR "${title}":\n${content}`);
    return { content: [{ type: "text", text: "PR opened" }] };
  },
});
const agent = await client.agents.upsert("x-demo-coding-snippet", {
  repoId, builtins: ["files", "bash"], tools: [submitPatch], model: "openrouter/openai/gpt-6-luna",
  instructions: "Run `node --test`, fix the code (never the tests) until it passes, then call submit_patch.",
});
const stream = agent.stream("The tests are failing. Fix it.");
for await (const ev of stream) if (ev.type === "tool_call_start" && ev.data.name !== "codemode") console.log("→", ev.data.name, ev.data.args.command ?? "");
const run = await stream.result;
console.log(run.status, run.filesChanged, `$${run.usage.costUsd}`);
await agent.delete(); await client.repos.delete(repoId); client.close();
