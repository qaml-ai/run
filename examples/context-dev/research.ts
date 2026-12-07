// A camelRun agent with live web access through Context.dev's hosted MCP server (keyless: no account, no key).
// Run: CAMELRUN_API_KEY=cr_live_... npx tsx research.ts
import { CamelRun } from "@camelai/run";

const client = new CamelRun(); // reads CAMELRUN_API_KEY
const agent = await client.agents.upsert("x-ctxdev-research", {
  model: "anthropic/claude-haiku-5-5",
  instructions: "Answer with live web data from your tools. Cite source URLs.",
  mcpServers: [{
    name: "context",
    url: "https://mcp.context.dev/mcp", // keyless: web-search and web-scrape with basic options
    allowTools: ["web-search", "web-scrape"], // the server lists 51 tools; the rest need a key
    deferred: false, // offer both up front instead of behind tool_search
  }],
});

for (const prompt of [
  "What did Cloudflare most recently announce about Durable Objects? Cite sources.",
  "Scrape https://developers.cloudflare.com/durable-objects/release-notes/ and summarize the 3 newest entries with dates.",
]) {
  const started = Date.now();
  const run = await agent.run(prompt);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n> ${prompt}\n${run.text}`);
  // MCP tools run inside the model's `codemode` scripts: list the Context.dev calls those scripts made.
  const scripts = (await agent.events({ runId: run.id })).filter((e) => e.type === "tool_call_start");
  const calls = scripts.flatMap((e) => JSON.stringify(e.data).match(/context__web_\w+/g) ?? []);
  console.log(`tools: ${run.toolCalls.length} codemode scripts (${run.toolCalls.filter((c) => !c.ok).length} failed) -> ${calls.join(", ")}`);
  const { inputTokens, outputTokens, costUsd } = run.usage;
  console.log(`${seconds}s, ${inputTokens} in / ${outputTokens} out tokens, $${costUsd.toFixed(4)}`);
}
client.close();
