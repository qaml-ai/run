#!/usr/bin/env node
// Deletes what a crashed or killed benchmark run left behind: every agent named `agent-sandbox-bench-*` with its
// sessions, and every Anthropic-SDK environment named `agent-sandbox-bench-*`, on the surfaces whose keys are set
// (the same BENCH_* variables and --keys-file / --camelrun-key-file options as bench.mjs). bench.mjs cleans up after
// itself; this is for when it could not. OpenAI-SDK environments have no delete API and are listed, not deleted.
//
//   node sweep.mjs [--dry-run] [--surfaces=...]
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { readFileSync } from "node:fs";

const PREFIX = "agent-sandbox-bench-";
const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
const dry = process.argv.includes("--dry-run");
const keys = { anthropic: process.env.BENCH_ANTHROPIC_API_KEY, openai: process.env.BENCH_OPENAI_API_KEY, camelrun: process.env.BENCH_CAMELRUN_API_KEY };
if (arg("keys-file", "")) {
  for (const line of readFileSync(arg("keys-file"), "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?(BENCH_ANTHROPIC_API_KEY|BENCH_OPENAI_API_KEY|BENCH_CAMELRUN_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY)=(.+)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim().replace(/^["']|["']$/g, "");
    if (/ANTHROPIC/.test(m[1])) keys.anthropic ||= v; else if (/OPENAI/.test(m[1])) keys.openai ||= v; else keys.camelrun ||= v;
  }
}
if (arg("camelrun-key-file", "")) keys.camelrun ||= JSON.parse(readFileSync(arg("camelrun-key-file"), "utf8")).apiKey;
const camel = (process.env.BENCH_CAMELRUN_URL || "https://run.camelai.com").replace(/\/+$/, "");
const SURFACES = {
  anthropic: { sdk: "anthropic", key: "anthropic", baseURL: "https://api.anthropic.com" },
  openai: { sdk: "openai", key: "openai", baseURL: "https://api.openai.com/v1" },
  "camelrun-anthropic": { sdk: "anthropic", key: "camelrun", baseURL: `${camel}/anthropic` },
  "camelrun-openai": { sdk: "openai", key: "camelrun", baseURL: `${camel}/openai/v1` },
};
const act = async (label, fn) => {
  if (dry) return console.log("would delete", label);
  try { await fn(); console.log("deleted", label); } catch (e) { console.log("FAILED", label, e?.status ?? "", String(e?.message ?? e).slice(0, 160)); }
};

for (const name of arg("surfaces", Object.keys(SURFACES).join(",")).split(",")) {
  const s = SURFACES[name];
  if (!s) throw new Error(`Unknown surface '${name}'`);
  if (!keys[s.key]) { console.log(`${name}: no key, skipped`); continue; }
  if (s.sdk === "anthropic") {
    const c = new Anthropic({ apiKey: keys[s.key], baseURL: s.baseURL });
    for await (const a of c.beta.agents.list()) {
      if (!a.name?.startsWith(PREFIX) || a.archived_at) continue;
      for await (const ses of c.beta.sessions.list({ agent_id: a.id })) await act(`${name} session ${ses.id}`, () => c.beta.sessions.delete(ses.id));
      await act(`${name} agent ${a.id}`, () => c.beta.agents.archive(a.id));
    }
    for await (const e of c.beta.environments.list()) {
      if (e.name?.startsWith(PREFIX) && !e.archived_at) await act(`${name} environment ${e.id}`, () => c.beta.environments.delete(e.id));
    }
  } else {
    const c = new OpenAI({ apiKey: keys[s.key], baseURL: s.baseURL });
    for await (const a of c.beta.agents.list()) {
      if (!a.name?.startsWith(PREFIX)) continue;
      for await (const ses of c.beta.agents.sessions.list({ agent_id: a.id })) await act(`${name} session ${ses.id}`, () => c.beta.agents.sessions.delete(ses.id));
      await act(`${name} agent ${a.id}`, () => c.beta.agents.delete(a.id));
    }
  }
}
