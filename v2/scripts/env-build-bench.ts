// Environment build timeline on a deployed camelRun v2: create an agent whose sandbox installs system packages, then
// time every step until its first command succeeds.
//
//   CAMELRUN_URL=https://run-v2-pilot.camelai.dev CAMELRUN_API_KEY=... \
//     node --experimental-strip-types scripts/env-build-bench.ts [--case=units|texlive] [--network=limited|open]
//
// Each run uses a fresh allowed host, so the environment key is new and the build is cold. Two clocks: `first command`
// runs the command right after the agent is saved (as a user would: the run waits for the build), and a parallel
// poller of GET /v2/agents/:key every 250 ms records when the environment reported ready and its buildMs. Prints one
// JSON line per milestone (ms since the agent was saved) and a summary; the agent is deleted afterwards.
const baseUrl = (process.env.CAMELRUN_URL ?? "").replace(/\/+$/, "");
const apiKey = process.env.CAMELRUN_API_KEY;
if (!baseUrl || !apiKey) throw new Error("CAMELRUN_URL and CAMELRUN_API_KEY must be set");
const arg = (name: string, dflt: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const CASES: Record<string, { system: string[]; cmd: string; expect: string }> = {
  units: { system: ["units"], cmd: "units -t '1 mile' km", expect: "1.609344" },
  texlive: { system: ["texlive-latex-base"], cmd: "pdflatex --version | head -1", expect: "pdfTeX" },
};
const c = CASES[arg("case", "units")];
if (!c) throw new Error(`--case must be one of ${Object.keys(CASES).join(", ")}`);
const stamp = Date.now();
const key = `env-bench-${arg("case", "units")}-${stamp}`;
const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} ${res.status}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
};

const network = arg("network", "limited") === "limited"
  ? { allowedHosts: [`bench-${stamp}.example.com`], packageManagers: true }
  : null;
const t0 = Date.now();
const mark = (event: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: Date.now() - t0, event, ...extra }));
const agent = await api("PUT", `/v2/agents/${key}`, {
  model: "mock/default",
  builtins: ["bash"],
  ...(network ? { network } : {}),
  // A fresh setup env value makes a new environment key even with open networking.
  sandbox: { packages: { system: c.system }, env: { BENCH_STAMP: String(stamp) } },
});
mark("agent_saved", { id: agent.id });
let readyAt: number | null = null;
let last = "";
let done = false;
const poller = (async () => {
  while (!done) {
    try {
      const a = await api("GET", `/v2/agents/${agent.id}`);
      const s = a.sandboxStatus ?? a.sandbox?.status ?? {};
      const state = `${s.state}`;
      if (state !== last) { mark(`env_${state}`, { buildMs: s.buildMs, snapshotBytes: s.snapshotBytes, error: s.error?.code, buildPhases: s.buildPhases }); last = state; }
      if (state === "ready" && readyAt === null) readyAt = Date.now() - t0;
      if (state === "ready" || state === "failed") return;
    } catch (err) { mark("poll_error", { error: String(err).slice(0, 200) }); }
    await new Promise((r) => setTimeout(r, 250));
  }
})();
try {
  const run = await api("POST", `/v2/agents/${agent.id}/runs`, {
    prompt: `[CALL:bash ${JSON.stringify({ command: c.cmd, timeout: 600 })}]`,
    wait: true,
  }).catch((err) => ({ status: "error", text: String(err) }));
  let r = run;
  // Async runs: poll the run until it finishes.
  while (r?.status && !["completed", "failed", "error", "aborted"].includes(r.status) && r.id) {
    await new Promise((res) => setTimeout(res, 250));
    r = await api("GET", `/v2/agents/${agent.id}/runs/${r.id}`);
  }
  const text = String(r?.text ?? r?.output ?? JSON.stringify(r)).slice(0, 4000);
  const ok = text.includes(c.expect);
  const u = r?.usage ?? {};
  mark("first_command", { ok, environmentWaitMs: u.environmentWaitMs, vmBootMs: u.vmBootMs, ...(ok ? {} : { text: text.slice(0, 800) }) });
  await poller;
  console.log(JSON.stringify({ summary: true, case: arg("case", "units"), network: network ? "limited" : "open", envReadyMs: readyAt, firstCommandMs: Date.now() - t0, ok }));
} finally {
  done = true;
  await fetch(`${baseUrl}/v2/agents/${agent.id}`, { method: "DELETE", headers }).catch(() => {});
}
