// Smoke test for a self-hosted camelRun v2 API Worker (plain workerd, wrangler dev or celld).
//
//   CAMELRUN_URL=http://127.0.0.1:8787 ADMIN_SECRET=... \
//     node --experimental-strip-types self-host/smoke.ts [--skip=bash,ws,...] [--browser-session]
//
// --browser-session adds a Chromium session check (BrowserShim sessions on BROWSER_CDP_URL); it needs a Chrome.
// Runs on the deterministic mock model. Each check prints PASS or FAIL with the error; the exit
// code is the number of failures.
import { CamelRun } from "../sdk/src/index.ts";
import { buildAgentWsUrl } from "../sdk/src/tools.ts";

const baseUrl = (process.env.CAMELRUN_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
const adminKey = process.env.ADMIN_SECRET;
if (!adminKey) throw new Error("ADMIN_SECRET must be set");
const skip = new Set((process.argv.find((a) => a.startsWith("--skip="))?.slice(7) ?? "").split(",").filter(Boolean));
const browserSession = process.argv.includes("--browser-session");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVQImWP4z8Dwn4EBAAj+Af/KOtJRAAAAAElFTkSuQmCC";

let failures = 0;
async function check(name: string, fn: () => Promise<string | void>) {
  if (skip.has(name)) { console.log(`SKIP ${name}`); return; }
  const t0 = Date.now();
  try {
    const note = await fn();
    console.log(`PASS ${name} (${Date.now() - t0} ms)${note ? `: ${note}` : ""}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} (${Date.now() - t0} ms): ${err instanceof Error ? err.message : String(err)}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

await check("health", async () => {
  const res = await fetch(`${baseUrl}/healthz`);
  assert(res.ok, `/healthz ${res.status}: ${await res.text()}`);
});

const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey, name: `smoke-${Date.now()}`, initialCreditsUsd: 5 });
const camel = new CamelRun({ baseUrl, apiKey });
console.log("tenant created (TenantDO storage)");

await check("agent-mock", async () => {
  const agent = await camel.agents.upsert("smoke-chat", { model: "mock/default", builtins: [] });
  const run = await agent.run("hello self-host");
  assert(run.status === "completed", `run ${run.status}: ${JSON.stringify(run).slice(0, 400)}`);
  assert(/hello self-host/.test(run.text), `unexpected text ${run.text}`);
  return run.text.slice(0, 60);
});

await check("r2-media", async () => {
  const up = await fetch(`${baseUrl}/v2/media`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "image/png" },
    body: Buffer.from(PNG, "base64"),
  });
  const body = await up.json() as { id?: string; url?: string };
  assert(up.ok && body.url, `upload ${up.status}: ${JSON.stringify(body)}`);
  const got = await fetch(`${baseUrl}${body.url}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  const bytes = Buffer.from(await got.arrayBuffer());
  assert(got.ok && bytes.equals(Buffer.from(PNG, "base64")), `read back ${got.status} ${bytes.length} bytes`);
  return `wrote and read ${body.id}`;
});

await check("bash", async () => {
  const repo = await camel.repos.create({ name: `smoke-repo-${Date.now()}` });
  const agent = await camel.agents.upsert("smoke-coder", { model: "mock/default", repoId: repo.repoId, builtins: ["files", "bash"] });
  const w = await agent.run(`Seed [CALL:write {"path":"seed.txt","content":"from-r2\\n"}]`);
  assert(w.status === "completed", `write ${w.status}: ${w.text}`);
  const r = await agent.run(`Shell [CALL:bash {"command":"cat seed.txt && echo shell-ok > out.txt && uname -sr && id -u && cat /proc/mounts | grep -cE 'fuse|overlay'"}]`);
  assert(r.status === "completed", `bash ${r.status}: ${JSON.stringify(r).slice(0, 600)}`);
  assert(/from-r2/.test(r.text) && !/error/i.test(r.text.split("\n")[0] ?? ""), `bash output: ${r.text.slice(0, 600)}`);
  const out = await camel.repos.read(repo.repoId, { path: "out.txt" });
  assert(out.content === "shell-ok\n", `commit after bash: ${JSON.stringify(out)}`);
  return r.text.replace(/\s+/g, " ").slice(0, 200);
});

await check("ai-shim", async () => {
  // An unmapped Cloudflare provider must reach AiShim and fail there by name; nothing else answers.
  const agent = await camel.agents.upsert("smoke-search", {
    model: "mock/default", builtins: ["web_search"], search: { provider: "cloudflare-linkup" },
  });
  const run = await agent.run('[CALL:web_search {"query":"self host"}]');
  assert(/search_provider_not_configured: Cloudflare Web Search provider 'linkup' is not mapped/.test(run.text),
    `web_search did not reach the AI shim: ${run.text.slice(0, 400)}`);
});

await check("ai-run", async () => {
  // A Cloudflare-hosted decision model must reach AiShim.run: an answer when Workers AI REST is configured, else
  // ai_run_not_configured by name. Either proves the binding; nothing else answers in its place.
  const res = await fetch(`${baseUrl}/v2/decisions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ input: "I was charged twice", choices: ["billing", "technical"], model: "cloudflare/clef-flash" }),
  });
  const text = await res.text();
  if (res.ok) return `answered: ${text.slice(0, 120)}`;
  assert(/ai_run_not_configured/.test(text), `decision did not reach AiShim.run: ${res.status} ${text.slice(0, 400)}`);
  return "ai_run_not_configured (no Workers AI REST configured)";
});

if (browserSession) await check("browser-session", async () => {
  const agent = await camel.agents.upsert("smoke-browser", { model: "mock/default", builtins: ["browser"] });
  const page = 'data:text/html,<title>Smoke</title><input aria-label=\\"Name\\">';
  const first = await agent.run(`[CALL:browser_open({"url":"${page}","name":"smoke","engine":"chromium"})] [CALL:browser_type({"ref":"e1","text":"Ada"})]`);
  assert(/Opened browser session 'smoke'/.test(first.text) && /Typed 3 character/.test(first.text), `open: ${first.text.slice(0, 600)}`);
  const second = await agent.run('[CALL:browser_snapshot({"session":"smoke"})] [CALL:browser_close({"session":"smoke"})]');
  assert(/: "Ada"/.test(second.text) && !/rebuilt/.test(second.text), `the session did not keep its page across runs: ${second.text.slice(0, 600)}`);
  assert(/Closed browser session 'smoke'/.test(second.text), `close: ${second.text.slice(0, 400)}`);
  return "opened, kept its page across runs, closed";
});

await check("ws+schedule", async () => {
  const agent = await camel.agents.upsert("smoke-sched", { model: "mock/default", builtins: [] });
  const frames: string[] = [];
  const ws = new WebSocket(buildAgentWsUrl(baseUrl, agent.id, apiKey));
  ws.addEventListener("message", (e) => frames.push(String(e.data)));
  const opened = await Promise.race([
    new Promise<boolean>((r) => ws.addEventListener("open", () => r(true))),
    new Promise<boolean>((r) => ws.addEventListener("error", () => r(false))),
    sleep(10_000).then(() => false),
  ]);
  assert(opened, "WebSocket did not open");
  ws.send(JSON.stringify({ type: "ping" }));
  const marker = `scheduled-${Date.now()}`;
  // The SDK's schedule type has no one-shot `runAt` yet; the API takes it.
  const created = await fetch(`${baseUrl}/v2/agents/${agent.id}/schedules`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ runAt: Date.now() + 3_000, prompt: marker }),
  });
  assert(created.status === 201, `schedule ${created.status}: ${await created.text()}`);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !frames.some((f) => f.includes(marker) && f.includes("mock/"))) await sleep(250);
  ws.close();
  assert(frames.some((f) => f.includes('"pong"')), `no pong among ${frames.length} frames`);
  assert(frames.some((f) => f.includes(marker)), `alarm never ran the schedule; ${frames.length} frames`);
  return `${frames.length} frames, alarm fired`;
});

// Agent deletion is a durable task: DELETE answers 202 and its engine (DurableTaskDO on self-host) finishes it.
await check("agent-delete", async () => {
  const agent = await camel.agents.upsert("smoke-delete", { model: "mock/default", builtins: [] });
  const auth = { Authorization: `Bearer ${apiKey}` };
  const del = await fetch(`${baseUrl}/v2/agents/${agent.id}`, { method: "DELETE", headers: auth });
  const accepted = await del.json() as { status?: string; statusUrl?: string };
  assert(del.status === 202 && accepted.statusUrl, `DELETE ${del.status}: ${JSON.stringify(accepted)}`);
  const deadline = Date.now() + 60_000;
  let last: { status?: string } = accepted;
  while (Date.now() < deadline && last.status === "deleting") {
    await sleep(250);
    last = await (await fetch(`${baseUrl}${accepted.statusUrl}`, { headers: auth })).json() as { status?: string };
  }
  assert(last.status === "deleted", `deletion ${JSON.stringify(last)}`);
  return "202, then deleted";
});

camel.close?.();
console.log(failures ?`${failures} check(s) failed` : "all checks passed");
process.exit(failures);
