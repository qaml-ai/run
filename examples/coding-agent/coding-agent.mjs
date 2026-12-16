// A minimal Devin-style coding agent on camelRun v2.
//
// 1. Creates a fresh workspace repo and seeds it with ./fixture (a tiny project with a bug and a failing test).
// 2. Upserts a keyed agent on that repo with the `files` and `bash` builtins.
// 3. Gives it a LOCAL tool, `submit_patch`, that runs here in this process (where your own credentials live).
// 4. Streams the run, then prints status, changed files, usage and timings.
// 5. Deletes the agent and the repo (pass --keep to skip).
//
//   export CAMELRUN_API_KEY=cr_live_...
//   node coding-agent.mjs [--keep]
import { CamelRun, defineTool } from "@camelai/run";
import { readdir, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const here = dirname(fileURLToPath(import.meta.url));
const keep = process.argv.includes("--keep");
const debug = process.env.DEBUG_EVENTS === "1";
const model = process.env.CAMELRUN_MODEL ?? "azure/gpt-6-luna";
const agentKey = `x-demo-coding-${Date.now().toString(36)}`;
const outDir = join(here, "out");
await rm(outDir, { recursive: true, force: true });

const client = new CamelRun(); // reads CAMELRUN_API_KEY (and CAMELRUN_URL, default https://run.camelai.com)

// ── 1. A fresh repo, seeded with the fixture ───────────────────────────────────────────────────────────────────────
async function listFiles(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFiles(p)));
    else out.push(p);
  }
  return out;
}
const fixtureDir = join(here, "fixture");
const puts = await Promise.all(
  (await listFiles(fixtureDir)).map(async (p) => ({ path: relative(fixtureDir, p), content: await readFile(p, "utf8") })),
);
const repo = await client.repos.create({ name: agentKey });
const seed = await client.repos.write(repo.repoId, { message: "seed: slugify with a bug", author: "example", puts });
console.log(`repo ${repo.repoId} seeded at ${seed.commit.slice(0, 12)} (${seed.changed.join(", ")})`);

// ── 2. The local tool: runs in THIS process, never in camelRun ─────────────────────────────────────────────────────
// In real use this is where you'd push a branch and `gh pr create` with your own GitHub token.
// Here it writes the patch to ./out instead and contacts nobody.
let submitted = null;
const submitPatch = defineTool({
  name: "submit_patch",
  description: "Submit your fix for review once the tests pass. Call exactly once, at the end.",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "PR title, imperative, under 70 characters" },
      summary: { type: "string", description: "What was wrong, what you changed, and the test result" },
    },
    required: ["title", "summary"],
  },
  execute: async ({ title, summary }) => {
    const diff = await client.repos.diff(repo.repoId, { from: seed.commit, to: "refs/heads/main" });
    await mkdir(join(outDir, "files"), { recursive: true });
    for (const f of diff.files ?? []) {
      if (f.status === "deleted") continue;
      const { content } = await client.repos.read(repo.repoId, { path: f.path });
      await mkdir(dirname(join(outDir, "files", f.path)), { recursive: true });
      await writeFile(join(outDir, "files", f.path), content ?? "");
    }
    const patch = (diff.files ?? []).map((f) => f.patch ?? `(${f.status} ${f.path})`).join("\n");
    await writeFile(join(outDir, "PR.md"), `# ${title}\n\n${summary}\n\n\`\`\`diff\n${patch}\n\`\`\`\n`);
    submitted = { title, files: (diff.files ?? []).map((f) => f.path) };
    console.log(`\n[local] submit_patch: wrote out/PR.md (${submitted.files.join(", ") || "no changes"})`);
    // Answer in the MCP-style content shape. A plain object or string return currently comes back to the model as
    // "returned structuredOutput but declares no structuredOutputSchema" when the call goes through codemode (README).
    return { content: [{ type: "text", text: `Patch submitted: ${submitted.files.join(", ")}` }] };
  },
});

// ── 3. The agent ───────────────────────────────────────────────────────────────────────────────────────────────────
const agent = await client.agents.upsert(agentKey, {
  model,
  repoId: repo.repoId,
  builtins: ["files", "bash"],
  tools: [submitPatch],
  instructions: [
    "You are a careful software engineer working in /workspace.",
    "1. Read the repo. 2. Run `npm test` with bash. 3. Fix the code, never the tests.",
    "4. Re-run `npm test` until every test passes. 5. Call submit_patch with a title and summary. Be brief.",
  ].join("\n"),
});

// ── 4. Run it and stream ───────────────────────────────────────────────────────────────────────────────────────────
const t0 = performance.now();
const ms = () => Math.round(performance.now() - t0);
const t = { firstEvent: null, firstText: null, firstBash: null };
const toolCalls = [];
const commands = new Map(); // callId -> bash command
let lastTestOk = null; // did the last `npm test` the agent ran pass?

const stream = agent.stream("The slugify tests are failing. Fix the bug and submit a patch.");
for await (const ev of stream) {
  t.firstEvent ??= ms();
  const d = ev.data ?? {};
  if (debug) console.log(`\n[${ms()}ms] ${ev.type} ${JSON.stringify(d).slice(0, 300)}`);
  if (ev.type === "text_delta" || ev.type === "text_reset") {
    if (d.delta || d.text) t.firstText ??= ms();
  } else if (ev.type === "tool_call_start" && d.name !== "codemode") {
    // The model calls tools from short codemode scripts; print the real tool calls inside them.
    if (d.name === "bash") (t.firstBash ??= ms()), commands.set(d.callId, d.args?.command ?? "");
    toolCalls.push(d.name);
    console.log(`\n→ ${d.name}: ${d.name === "bash" ? d.args?.command : JSON.stringify(d.args ?? {}).slice(0, 100)}`);
  } else if (ev.type === "tool_call_end" && d.name !== "codemode") {
    if (/npm (run )?test/.test(commands.get(d.callId) ?? "")) lastTestOk = d.ok;
    console.log(d.ok ? "  ✓" : `  ✗ ${d.error ?? "failed"}`);
  }
}
const run = await stream.result;
const wall = ms();
// A retry can replace provisional text. Print the answer once, after the live tool activity.
console.log(run.text);

console.log("\n\n── result ──");
console.log(`run ${run.id}  status=${run.status}`);
if (run.error) console.log("error:", run.error);
console.log("filesChanged:", run.filesChanged);
console.log(`tool calls (${toolCalls.length}): ${toolCalls.join(", ")}`);
const u = run.usage;
console.log(
  `usage: ${u.inputTokens} in (${u.cacheReadTokens ?? 0} cached) / ${u.outputTokens} out tokens, $${u.costUsd.toFixed(5)}, ` +
    `vm ${u.vmMs} ms (boot ${u.vmBootMs ?? "?"} ms, ${u.vmBootSource ?? "?"}), server firstToken ${u.firstTokenMs ?? "?"} ms`,
);
console.log(
  `timings (ms, from just before the run request): first event ${t.firstEvent}, first bash call ${t.firstBash}, ` +
    `first text token ${t.firstText}, total ${wall}`,
);
console.log(`last npm test passed: ${lastTestOk}; submit_patch called locally: ${submitted ? "yes" : "no"}`);

// ── 5. Clean up ────────────────────────────────────────────────────────────────────────────────────────────────────
if (keep) {
  console.log(`--keep: left agent ${agentKey} and repo ${repo.repoId}`);
} else {
  await client.agents.delete(agentKey);
  await client.repos.delete(repo.repoId);
  console.log(`deleted agent ${agentKey} and repo ${repo.repoId}`);
}
client.close();
process.exitCode = run.status === "completed" && lastTestOk && submitted ? 0 : 1;
