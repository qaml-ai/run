#!/usr/bin/env node
// Long-memory eval for camelRun v2 agents on LongMemEval-S (xiaowu0162/longmemeval-cleaned, longmemeval_s_cleaned.json).
//
//   node --experimental-strip-types scripts/memory-eval.mjs --data <longmemeval_s_cleaned.json> \
//     --arms compact,history,history_dream,dream [--n 50] [--model azure/gpt-6-luna] [--judge azure/gpt-6.1-terra] \
//     [--concurrency 6] [--out results.jsonl] [--keep-last 20] [--max-usd 20] [--ids id1,id2] [--tag name]
//
// Per question: the haystack (about 50 sessions, ~115K tokens) is written into a fresh agent's history with
// POST /v2/agents/:key/import-history (one run id per session, createdAt = the session date, the date in the session's
// first user message), compacted once with POST /compact (keepLast) on the model under test, and, for the dream arms,
// dreamed once. Each arm then gets its own agent with the same history and that summary, asks the question in one
// run, a judge run grades the answer with LongMemEval's prompts, and the agents are deleted. Arms:
//   full           no compaction: the whole haystack stays in context (the ceiling)
//   compact        the compaction summary and the last keepLast messages (the baseline)
//   history        compact + the history tools; the summary carries the history hint
//   history_dream  history + MEMORY.md from the fixed dream, and the MEMORY.md prompt line
//   dream          compact + MEMORY.md from the fixed dream, and the MEMORY.md prompt line
//
// The history tools and the fixed dream run on production before they are deployed, as faithfully as the API
// allows: the tools are client tools (`client: true`) whose name, description, parameters and results come from
// worker/src/pi/history-core.ts over node:sqlite with the same FTS5 table and SQL; the hint is
// compactionHistoryHint() appended to the summary, given to /compact as its `summary`; the dream uses
// worker/src/pi/dream-core.ts's prompts and chunking through POST /v2/runs and writes MEMORY.md with the repo API.
// Differences from the deployed code are listed in the PR.
//
// Reads the key from $CAMELRUN_EVAL_KEY_FILE (default ~/.config/camelrun-eval/v2-tenant, JSON with apiKey). Never
// prints it. Stops starting questions once the tenant balance has dropped by --max-usd.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const core = await import(pathToFileURL(join(HERE, "../worker/src/pi/history-core.ts")).href);
const dreamCorePath = join(HERE, "../worker/src/pi/dream-core.ts");
const dreamCore = existsSync(dreamCorePath) ? await import(pathToFileURL(dreamCorePath).href) : null;

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "1" : all[i + 1]]);
    return acc;
  }, []),
);
const BASE = args.base ?? "https://run.camelai.com";
const KEY = JSON.parse(readFileSync(process.env.CAMELRUN_EVAL_KEY_FILE ?? join(homedir(), ".config/camelrun-eval/v2-tenant"), "utf8")).apiKey;
const MODEL = args.model ?? "azure/gpt-6-luna";
const JUDGE = args.judge ?? "azure/gpt-6.1-terra";
const N = Number(args.n ?? 50);
const ARMS = (args.arms ?? "compact,history,history_dream,dream").split(",");
const CONC = Number(args.concurrency ?? 6);
const OUT = args.out ?? `memory-eval-${Date.now()}.jsonl`;
const KEEP_LAST = Number(args["keep-last"] ?? 20);
const MAX_USD = Number(args["max-usd"] ?? 20);
const TAG = args.tag ?? `lme${Date.now().toString(36)}`;
const MAX_STEPS = Number(args["max-steps"] ?? 16);
if (ARMS.some((a) => a.includes("dream")) && !dreamCore) throw new Error("dream arms need worker/src/pi/dream-core.ts (the dream branch)");

const INSTRUCTIONS = [
  "You are a personal assistant in a long-running chat with the user. Earlier conversations with this user are part of your history.",
  "Answer the user's question about your past conversations concisely. If the information was never mentioned, say so.",
].join(" ");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, path, body, { allow = [], retry = method === "GET" } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(BASE + path, {
        method,
        headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15 * 60_000),
      });
    } catch (e) {
      // A network failure before any answer: retried only where a repeat is harmless (reads, judge and dream runs).
      if (attempt < 3 && retry) { await sleep(2000 * (attempt + 1)); continue; }
      throw new Error(`${method} ${path.split("?")[0]}: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ""}`);
    }
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
    if (res.ok || allow.includes(res.status)) return { status: res.status, json };
    if ((res.status === 429 || res.status >= 500) && attempt < 3 && retry) { await sleep(2000 * (attempt + 1)); continue; }
    const err = new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json).slice(0, 400)}`);
    err.status = res.status;
    throw err;
  }
}

function parseDate(s) {
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) \(\w+\) (\d{2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`unparsed LongMemEval date ${s}`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
}

/** The haystack as import-history messages; `seq` doubles as the emulated history position. */
function haystackMessages(q) {
  const out = [];
  let seq = 0;
  q.haystack_sessions.forEach((session, i) => {
    const date = q.haystack_dates[i];
    const runId = `run_lme_${String(i).padStart(3, "0")}`;
    const t0 = parseDate(date);
    session.forEach((turn, j) => {
      const text = j === 0 ? `[Conversation date: ${date}]\n${turn.content}` : turn.content;
      out.push({ seq: ++seq, runId, role: turn.role === "user" ? "user" : "assistant", content: { text },
        tokensEst: Math.ceil(text.length / 4), createdAt: t0 + j * 1000 });
    });
  });
  return out;
}
const docsOf = (msgs) => msgs.map((m) => ({ entryId: m.seq, runId: m.runId, role: m.role, createdAt: m.createdAt, text: m.content.text }));

/** The agent's index as the builtin keeps it, over node:sqlite. */
function historyIndex(msgs, keepLast) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query, ...bindings) {
      const stmt = db.prepare(query);
      const rows = /^\s*(SELECT|WITH)|RETURNING/i.test(query) ? stmt.all(...bindings) : (stmt.run(...bindings), []);
      return { toArray: () => rows };
    },
  };
  core.ensureHistoryTables(sql);
  const docs = docsOf(msgs);
  core.indexDocs(sql, docs, docs.at(-1).entryId);
  const read = async ({ minEntryId, maxEntryId, limit }) =>
    docs.filter((d) => d.entryId >= minEntryId && (maxEntryId === undefined || d.entryId <= maxEntryId)).slice(0, limit);
  const coverage = { scannedThrough: docs.at(-1).entryId, newest: docs.at(-1).entryId, currentRunId: null };
  return {
    async call(name, a) {
      try {
        if (name === "history_search") return await core.historySearch(sql, a, read, coverage);
        if (name === "history_read") return await core.historyRead(sql, a, read, coverage);
        if (name === "history_list") return core.historyList(sql, a, coverage);
        return { error: `unknown tool ${name}` };
      } catch (e) {
        return { error: e.message };
      }
    },
    hint: core.compactionHistoryHint(docs.slice(0, Math.max(0, docs.length - keepLast))),
  };
}

function toolSpecs() {
  return core.HISTORY_TOOL_NAMES.map((name) => {
    const t = core.HISTORY_TOOLS[name];
    const properties = {};
    const required = [];
    for (const [k, p] of Object.entries(t.parameters)) {
      properties[k] = { type: p.type, description: p.description };
      if (!p.optional) required.push(k);
    }
    return { name, description: t.description, parameters: { type: "object", properties, required }, client: true };
  });
}

const JUDGE_PROMPTS = {
  default: (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "temporal-reasoning": (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "knowledge-update": (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "single-session-preference": (q, a, r) => `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${q}\n\nRubric: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  abstention: (q, a, r) => `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${q}\n\nExplanation: ${a}\n\nModel Response: ${r}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`,
};

async function judge(q, response) {
  const kind = q.question_id.endsWith("_abs") ? "abstention" : (JUDGE_PROMPTS[q.question_type] ? q.question_type : "default");
  const { json } = await api("POST", "/v2/runs", { model: JUDGE, input: JUDGE_PROMPTS[kind](q.question, String(q.answer), response) }, { retry: true });
  const text = String(json.text ?? json.output ?? "").trim().toLowerCase();
  if (!/\b(yes|no)\b/.test(text)) throw new Error(`judge answered without a verdict: ${text.slice(0, 120)}`);
  return { correct: /^yes\b/.test(text) || (!/\bno\b/.test(text) && /\byes\b/.test(text)), judgeCostUsd: json.usage?.costUsd ?? json.costUsd ?? null };
}

const runCost = (j) => Number(j?.usage?.costUsd ?? j?.costUsd ?? 0);

/** The fixed dream, as dreaming runs it: every message, in chunks for the model's window, each folded into the file. */
async function dream(msgs, contextWindow) {
  const lines = msgs.map((m) => dreamCore.dreamItemLine({ seq: m.seq, role: m.role, createdAt: m.createdAt, text: m.content.text }));
  let memory = "";
  let cost = 0;
  const budget = dreamCore.dreamChunkBudgetChars({ contextWindow, maxTokens: 16_000 }, 0);
  const chunks = dreamCore.dreamChunks(lines, budget).slice(0, 8);
  for (let i = 0; i < chunks.length; i++) {
    // The budget is recomputed per pass in production from the file's size at the start; one pass here.
    const { json } = await api("POST", "/v2/runs", {
      model: MODEL,
      instructions: dreamCore.DREAM_SYSTEM_PROMPT,
      input: dreamCore.dreamUserPrompt(memory, chunks[i], i + 1, chunks.length, false),
    }, { retry: true });
    cost += runCost(json);
    const next = dreamCore.cleanMemoryDoc(String(json.text ?? ""));
    if (!next) throw new Error("dream answered an empty MEMORY.md");
    memory = next;
  }
  return { memory, cost, chunks: chunks.length };
}

async function importInto(key, msgs) {
  for (let i = 0; i < msgs.length; i += 200) {
    await api("POST", `/v2/agents/${encodeURIComponent(key)}/import-history`, { messages: msgs.slice(i, i + 200), append: i > 0 });
  }
}

/** One run that answers the history tools' client calls with the local index, until it ends. */
async function ask(key, prompt, index) {
  const started = await api("POST", `/v2/agents/${encodeURIComponent(key)}/runs`, {
    prompt, wait: true, whileRunning: "queue", maxSteps: MAX_STEPS, spendLimitUsd: 1,
  });
  let run = started.json.run ?? started.json;
  const toolCalls = [];
  for (let guard = 0; guard < 60; guard++) {
    if (run.status === "input_required") {
      const pending = (run.inputs ?? []).filter((i) => i.status === "pending");
      if (!pending.length) throw new Error("input_required without a pending input");
      for (const inp of pending) {
        const p = inp.prompt ?? {};
        if (!p.clientTool || !index) throw new Error(`unexpected input ${JSON.stringify(p).slice(0, 200)}`);
        const out = await index.call(p.tool, p.args ?? {});
        toolCalls.push({ tool: p.tool, args: p.args, error: typeof out === "object" ? out.error : undefined, chars: typeof out === "string" ? out.length : 0 });
        const answer = typeof out === "string" ? { content: [{ type: "text", text: out }] } : { is_error: true, error: out.error };
        // A repeat after a dropped connection finds the input answered (409): that is the answer we sent.
        await api("POST", `/v2/agents/${encodeURIComponent(key)}/inputs/${inp.id}`, { answer }, { retry: true, allow: [409] });
      }
    } else if (run.status === "queued" || run.status === "running") {
      await sleep(1500);
    } else {
      return { run, toolCalls };
    }
    run = (await api("GET", `/v2/agents/${encodeURIComponent(key)}/runs/${run.id}`)).json;
    run = run.run ?? run;
  }
  throw new Error("run did not finish after 60 polls");
}

async function runQuestion(q, arms) {
  const msgs = haystackMessages(q);
  const t0 = Date.now();
  const shared = { qid: q.question_id, type: q.question_type, model: MODEL, messages: msgs.length };
  const created = [];
  const repos = [];
  const recs = [];
  const k = (arm) => `${TAG}-${arm.replace(/_/g, "-")}-${q.question_id}`.slice(0, 120);
  try {
    // Compaction once, on the model under test.
    let summary = null;
    if (arms.some((a) => a !== "full")) {
      const key = k("base");
      await api("PUT", `/v2/agents/${encodeURIComponent(key)}`, { model: MODEL, instructions: INSTRUCTIONS, builtins: [], spendLimitUsd: 2 });
      created.push(key);
      await importInto(key, msgs);
      const c = await api("POST", `/v2/agents/${encodeURIComponent(key)}/compact`, { keepLast: KEEP_LAST });
      summary = String(c.json.summary ?? "");
      if (!summary) throw new Error("compaction returned no summary");
    }
    let dreamed = null;
    if (arms.some((a) => a.includes("dream"))) dreamed = await dream(msgs, 1_050_000);
    const index = historyIndex(msgs, KEEP_LAST);

    for (const arm of arms) {
      const rec = { ...shared, arm, dreamCost: arm.includes("dream") ? dreamed.cost : 0 };
      const key = k(arm);
      const t1 = Date.now();
      try {
        const withHistory = arm.startsWith("history");
        const withDream = arm.includes("dream");
        let repoId;
        if (withDream) {
          const repo = await api("POST", "/v2/repos", { name: `${key}-ws` });
          repoId = repo.json.repoId;
          repos.push(repoId);
          await api("POST", `/v2/repos/${repoId}/write`, { message: "dream: consolidate MEMORY.md", puts: [{ path: "MEMORY.md", content: dreamed.memory + "\n" }] });
          rec.memoryChars = dreamed.memory.length;
          rec.dreamChunks = dreamed.chunks;
        }
        await api("PUT", `/v2/agents/${encodeURIComponent(key)}`, {
          model: MODEL,
          // The builtins' system prompt lines, as sections add them after the instructions.
          instructions: INSTRUCTIONS + (withHistory ? `\n\n${core.HISTORY_PROMPT_LINE}` : "") + (withDream ? `\n\n${dreamCore.MEMORY_FILE_PROMPT_LINE}` : ""),
          builtins: ["files"],
          ...(withHistory ? { tools: toolSpecs() } : {}),
          ...(repoId ? { repoId } : {}),
          spendLimitUsd: 2,
        });
        created.push(key);
        await importInto(key, msgs);
        if (arm !== "full") {
          const s = summary + (withHistory ? index.hint : "");
          const c = await api("POST", `/v2/agents/${encodeURIComponent(key)}/compact`, { summary: s, keepLast: KEEP_LAST });
          rec.compactedCount = c.json.compactedCount;
          rec.summaryChars = s.length;
        }
        const { run, toolCalls } = await ask(key, `Current date: ${q.question_date}\n\n${q.question}`, withHistory ? index : null);
        rec.status = run.status;
        rec.answer = String(run.text ?? "");
        rec.runCostUsd = runCost(run);
        rec.runUsage = run.usage ?? null;
        rec.builtinToolCalls = (run.toolCalls ?? []).map((t) => t.name);
        rec.historyToolCalls = toolCalls;
        if (run.status !== "completed") throw new Error(`run ended ${run.status}: ${JSON.stringify(run.error ?? null).slice(0, 200)}`);
        Object.assign(rec, await judge(q, rec.answer));
      } catch (e) {
        rec.error = String(e.message ?? e).slice(0, 500);
      }
      rec.ms = Date.now() - t1;
      recs.push(rec);
    }
  } catch (e) {
    for (const arm of arms) if (!recs.find((r) => r.arm === arm)) recs.push({ ...shared, arm, error: `setup: ${String(e.message ?? e).slice(0, 400)}` });
  } finally {
    for (const key of created) {
      try { await api("DELETE", `/v2/agents/${encodeURIComponent(key)}`, undefined, { allow: [404] }); }
      catch (e) { recs.forEach((r) => (r.deleteError = String(e.message).slice(0, 200))); }
    }
    for (const repoId of repos) {
      try { await api("DELETE", `/v2/repos/${repoId}`, undefined, { allow: [404, 409] }); }
      catch (e) { recs.forEach((r) => (r.repoDeleteError = String(e.message).slice(0, 200))); }
    }
  }
  recs.forEach((r) => (r.questionMs = Date.now() - t0));
  return recs;
}

function pick(data) {
  if (args.ids) { const ids = new Set(args.ids.split(",")); return data.filter((q) => ids.has(q.question_id)); }
  // Stratified by type with a fixed seed, in LongMemEval's type proportions (the same draw as phase 1 for a given --n).
  let s = 20261203; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const byType = {};
  for (const q of data) (byType[q.question_type] ??= []).push(q);
  const picked = [];
  for (const [, qs] of Object.entries(byType)) {
    const want = Math.max(2, Math.round((N * qs.length) / data.length));
    const pool = [...qs];
    for (let i = 0; i < want && pool.length; i++) picked.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
  }
  return picked;
}

const data = JSON.parse(readFileSync(args.data, "utf8"));
let questions = pick(data);
if (args.first) questions = questions.slice(0, Number(args.first));
const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !r.error).map((r) => `${r.qid}|${r.arm}`) : []);
const jobs = questions.map((q) => ({ q, arms: ARMS.filter((a) => !done.has(`${q.question_id}|${a}`)) })).filter((j) => j.arms.length);
const balance = async () => (await api("GET", "/v2/billing")).json.balanceUsd;
const startBalance = await balance();
console.log(`questions=${questions.length} arms=${ARMS.join(",")} jobs=${jobs.length} model=${MODEL} judge=${JUDGE} balance=$${startBalance.toFixed(2)} out=${OUT}`);
let next = 0, stop = false;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (!stop && next < jobs.length) {
    const { q, arms } = jobs[next++];
    const recs = await runQuestion(q, arms);
    for (const rec of recs) {
      appendFileSync(OUT, JSON.stringify(rec) + "\n");
      console.log(`${rec.arm.padEnd(14)} ${rec.qid.padEnd(16)} ${rec.type.padEnd(26)} ${rec.error ? "ERROR " + rec.error.slice(0, 160) : (rec.correct ? "correct" : "wrong  ")} tools=${rec.historyToolCalls?.length ?? 0}`);
    }
    const spent = startBalance - (await balance());
    console.log(`  spent so far $${spent.toFixed(3)}`);
    if (spent > MAX_USD) { stop = true; console.log(`spend cap reached: $${spent.toFixed(2)}`); }
  }
}));
const spent = startBalance - (await balance());
const rows = readFileSync(OUT, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
for (const arm of ARMS) {
  const rs = rows.filter((r) => r.arm === arm && !r.error && r.model === MODEL);
  const ok = rs.filter((r) => r.correct).length;
  console.log(`${arm}: ${ok}/${rs.length} = ${(100 * ok / Math.max(1, rs.length)).toFixed(1)}%  errors=${rows.filter((r) => r.arm === arm && r.error).length}`);
}
console.log(`balance spent this invocation: $${spent.toFixed(4)}`);
