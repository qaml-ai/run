// Egress throughput benchmark: the same downloads from a sandbox with direct internet and from one on limited
// networking (every HTTP and HTTPS request through CamelfsEgressGateway), on a deployed camelRun v2.
//
//   CAMELRUN_URL=https://run-v2-pilot.camelai.dev CAMELRUN_API_KEY=... \
//     node --experimental-strip-types scripts/egress-bench.ts [--only=limited|direct] [--rounds=N]
//
// Under an existing tenant (its API key; the mock model, so no provider keys are needed) it creates two bash agents,
// deletes them when done, and runs scripts/egress-bench.sh in
// each: one large download over HTTPS and over HTTP, four parallel downloads, 50 small requests on one connection,
// 20 small requests each on a new connection, and an apt index fetch (`apt-get update` of trixie, trixie-updates and
// trixie-security into a scratch directory). It prints one line per case: bytes, seconds, MB/s and, for small
// requests, milliseconds per request. The limited agent may reach deb.debian.org and snapshot.debian.org
// (--package-managers adds the registries, for a --script that installs packages).
import { readFileSync } from "node:fs";
import { CamelRun } from "../sdk/src/index.ts";

const baseUrl = (process.env.CAMELRUN_URL ?? "").replace(/\/+$/, "");
const apiKey = process.env.CAMELRUN_API_KEY;
if (!baseUrl || !apiKey) throw new Error("CAMELRUN_URL and CAMELRUN_API_KEY must be set");
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const rounds = Number(process.argv.find((a) => a.startsWith("--rounds="))?.slice(9) ?? 1);

// --script=<file> runs another script in the same two sandboxes (e.g. one that traces a single case) and prints all of
// its output.
const scriptArg = process.argv.find((a) => a.startsWith("--script="))?.slice(9);
const script = readFileSync(scriptArg ?? new URL("./egress-bench.sh", import.meta.url), "utf8");
const command = `echo ${Buffer.from(script).toString("base64")} | base64 -d > /tmp/egress-bench.sh && bash /tmp/egress-bench.sh`;
const HOSTS = ["deb.debian.org", "snapshot.debian.org"];

const camel = new CamelRun({ baseUrl, apiKey });

for (const mode of ["direct", "limited"] as const) {
  if (only && only !== mode) continue;
  const agent = await camel.agents.upsert(`egress-bench-${mode}-${Date.now()}`, {
    model: "mock/default",
    builtins: ["bash"],
    // --package-managers: the registries too (pip, npm, ...), for a --script that installs packages.
    ...(mode === "limited" ? { network: { allowedHosts: HOSTS, ...(process.argv.includes("--package-managers") ? { packageManagers: true } : {}) } } : {}),
  } as Parameters<typeof camel.agents.upsert>[1]);
  try {
    for (let round = 1; round <= rounds; round++) {
      const t0 = Date.now();
      const run = await agent.run(`[CALL:bash ${JSON.stringify({ command, timeout: 900 })}]`);
      const text = run.text ?? "";
      const lines = text.split("\n").map((l) => /BENCH.*$/.exec(l)?.[0]).filter((l): l is string => Boolean(l));
      console.log(`== ${mode} round ${round} (${run.status}, ${Date.now() - t0} ms)`);
      if (scriptArg) console.log(text.replace(/^\[mock\/[^\]]*\][^\n]*?bash=/, ""));
      else if (!lines.length) console.log(text.slice(0, 2000));
      else for (const l of lines) console.log(`${mode.padEnd(8)} ${l}`);
    }
  } finally {
    await fetch(`${baseUrl}/v2/agents/${agent.id}`, { method: "DELETE", headers: { Authorization: `Bearer ${apiKey}` } })
      .catch((err) => console.error(`deleting ${agent.id}:`, err));
  }
}
