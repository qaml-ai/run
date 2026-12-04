#!/usr/bin/env node
// Measures what the `history` builtin's index costs on a deployed Worker (the pilot), with mock models:
// the SQLite rows written for a lazy backfill of a real LongMemEval-S haystack, and per run after it.
//
//   node scripts/history-pilot-check.mjs --data <longmemeval_s_cleaned.json> [--base https://run-v2-pilot.camelai.dev]
//     [--key-file ~/.config/camelrun-eval/v2-pilot-tenant] [--turns 10]
//
// The key file is JSON with `apiKey`, or the key alone (a pilot tenant that can use mock/* models). Never printed. The agent it makes
// is deleted at the end. Rows written are the index's own count (`historyIndex.rowsWritten` on GET /v2/agents/:id),
// summed from each statement's `rowsWritten`, which is what Durable Object SQLite billing reads.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const BASE = args.base ?? "https://run-v2-pilot.camelai.dev";
// A JSON file with `apiKey`, or the key alone.
const keyText = readFileSync(args["key-file"] ?? join(homedir(), ".config/camelrun-eval/v2-pilot-tenant"), "utf8").trim();
const KEY = keyText.startsWith("{") ? JSON.parse(keyText).apiKey : keyText;
const TURNS = Number(args.turns ?? 10);

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json;
}

const q = JSON.parse(readFileSync(args.data, "utf8"))[0];
let seq = 0;
const messages = q.haystack_sessions.flatMap((s, i) => s.map((t, j) => ({
  seq: ++seq, runId: `run_lme_${i}`, role: t.role === "user" ? "user" : "assistant",
  content: { text: t.content }, tokensEst: Math.ceil(t.content.length / 4), createdAt: Date.UTC(2023, 4, 1) + i * 86_400_000 + j * 1000,
})));
const textBytes = messages.reduce((n, m) => n + Buffer.byteLength(m.content.text), 0);
const key = `history-pilot-check-${Date.now().toString(36)}`;
const index = async () => (await api("GET", `/v2/agents/${key}`)).historyIndex;
try {
  await api("PUT", `/v2/agents/${key}`, { model: "mock/default", instructions: "Helper.", builtins: ["history"] });
  for (let i = 0; i < messages.length; i += 200) {
    await api("POST", `/v2/agents/${key}/import-history`, { messages: messages.slice(i, i + 200), append: i > 0 });
  }
  const before = await index();
  const search = await api("POST", `/v2/agents/${key}/runs`, { prompt: '[CALL:history_search({"query":"degree graduated"})]', wait: true });
  const run = search.run ?? search;
  if (run.status !== "completed" || !/history_search=\d+ results?/.test(run.text)) throw new Error(`search run: ${run.status} ${String(run.text).slice(0, 200)}`);
  const backfill = await index();
  for (let i = 0; i < TURNS; i++) await api("POST", `/v2/agents/${key}/runs`, { prompt: `Turn ${i}: note that my locker number is ${1000 + i}.`, wait: true });
  // After-run indexing runs in the background: give the last one a moment.
  await new Promise((r) => setTimeout(r, 3000));
  const after = await index();
  const perMessageBackfill = (backfill.rowsWritten - (before?.rowsWritten ?? 0)) / (backfill.messages - (before?.messages ?? 0));
  const turnRows = after.rowsWritten - backfill.rowsWritten;
  const turnMsgs = after.messages - backfill.messages;
  console.log(JSON.stringify({
    base: BASE,
    haystack: { messages: messages.length, textBytes },
    beforeFirstToolCall: before ?? null,
    afterBackfill: backfill,
    afterTurns: after,
    rowsPerMessageBackfill: Number(perMessageBackfill.toFixed(3)),
    rowsPerRun: Number((turnRows / TURNS).toFixed(2)),
    messagesPerRun: Number((turnMsgs / TURNS).toFixed(2)),
    usdPerMillionMessages: Number((perMessageBackfill * 1).toFixed(2)),
  }, null, 2));
} finally {
  await api("DELETE", `/v2/agents/${key}`).catch((e) => console.error("delete failed:", e.message));
}
