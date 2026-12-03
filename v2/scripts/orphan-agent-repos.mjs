#!/usr/bin/env node
// DRY RUN ONLY: lists one account's repos that look left behind by deleted agents. It deletes nothing, and has no
// option to; deleting them is a separate, deliberate decision (DELETE /v2/repos/:repoId per repo).
//
//   node scripts/orphan-agent-repos.mjs --key-file <file with the account's API key> [--base https://run.camelai.com]
//
// Since owned repos (repos.owner_agent_id, set when a repo is provisioned for an agent), deleting an agent deletes
// its repo when nothing else uses it. Repos provisioned before that have no owner and are never deleted
// automatically. This lists them: repos with no `ownerAgentId`, named like an agent's provisioned workspace
// (`<agent key>-repo`), that no current agent, definition or channel names. A repo the caller created and named
// `...-repo` itself would match too, and so does the repo of a forked agent (`POST /v2/agents/:id/fork` names it
// `<new key>-repo` without an owner): read the list before deleting anything. Delegate forks (`<child key>-fork`) are
// listed apart, as `forks`; they have no owner either.
//
// The key file holds the API key alone, or JSON with `apiKey`. It is never printed. Output: JSON on stdout.
import { readFileSync } from "node:fs";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
if (!args["key-file"]) {
  console.error("usage: orphan-agent-repos.mjs --key-file <file> [--base <url>]");
  process.exit(2);
}
const BASE = args.base ?? "https://run.camelai.com";
const keyText = readFileSync(args["key-file"], "utf8").trim();
const KEY = keyText.startsWith("{") ? JSON.parse(keyText).apiKey : keyText;

async function get(path) {
  const res = await fetch(BASE + path, { headers: { Authorization: `Bearer ${KEY}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

const { repos } = await get("/v2/repos");
const agents = [];
for (let cursor; ;) {
  const page = await get(`/v2/agents?limit=200&order=id${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  agents.push(...page.agents);
  if (!page.nextCursor) break;
  cursor = page.nextCursor;
}
const { definitions } = await get("/v2/definitions");
let channels = [];
try {
  ({ channels } = await get("/v2/channels"));
} catch (e) {
  // An account without channels access: say so rather than guess it has none.
  console.error(`channels not read (${e.message}); repos a channel names could be listed`);
}

const used = new Map();
const note = (repoId, by) => repoId && used.set(repoId, [...(used.get(repoId) ?? []), by]);
for (const a of agents) note(a.repoId, `agent ${a.key}`);
for (const d of definitions) note(d.config?.repoId, `definition ${d.slug}`);
for (const c of channels) note(c.agentConfig?.repoId ?? c.config?.repoId, `channel ${c.id}`);
const keys = new Set(agents.map((a) => a.key));

const candidates = [];
const forks = [];
const kept = { owned: 0, used: 0, otherName: 0 };
for (const r of repos) {
  if (r.ownerAgentId) { kept.owned++; continue; }
  if (used.has(r.repoId)) { kept.used++; continue; }
  const m = /^(.*)-(repo|fork)$/.exec(r.name);
  if (!m) { kept.otherName++; continue; }
  const row = { repoId: r.repoId, name: r.name, createdAt: new Date(r.createdAt).toISOString(), agentKeyExists: keys.has(m[1]) };
  (m[2] === "fork" ? forks : candidates).push(row);
}
console.log(JSON.stringify({
  dryRun: true,
  base: BASE,
  repos: repos.length,
  agents: agents.length,
  candidates,
  forks,
  notCandidates: kept,
  next: "Nothing was deleted. To delete a candidate: DELETE /v2/repos/<repoId> (its lineage goes with it).",
}, null, 2));
