#!/usr/bin/env node
// Long-memory eval for camelRun v2 agents on LongMemEval-S (xiaowu0162/longmemeval-cleaned, longmemeval_s_cleaned.json).
//
//   node scripts/memory-eval.mjs --data <longmemeval_s_cleaned.json> --arms full,compact,compact_dream \
//     [--n 40] [--model azure/gpt-6-luna] [--judge azure/gpt-6.1-terra] [--concurrency 6] [--out results.jsonl]
//     [--keep-last 20] [--max-usd 20] [--ids id1,id2]
//
// Per question and arm: a fresh agent; the question's haystack (about 50 sessions, ~115K tokens) is written into its
// history with POST /v2/agents/:key/import-history (one run id per session, createdAt = the session date, and the date
// in the session's first user message); then per arm:
//   full           nothing more: the whole haystack stays in context (the ceiling)
//   compact        POST /compact with keepLast (pi's CompactionTask; the summary replaces the older turns)
//   compact_dream  compact, then POST /dream (writes /workspace/MEMORY.md)
//   history*       (phase 2) as above with builtins: ["history"]
// then one run asks the question, a judge run grades the answer with LongMemEval's prompts, and the agent is deleted.
// Reads the key from $CAMELRUN_EVAL_KEY_FILE (default ~/.config/camelrun-eval/v2-tenant, JSON with apiKey). Never
// prints it. Stops starting new questions once the tenant balance has dropped by --max-usd.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
const N = Number(args.n ?? 40);
const ARMS = (args.arms ?? "full,compact,compact_dream").split(",");
const CONC = Number(args.concurrency ?? 6);
const OUT = args.out ?? `memory-eval-${Date.now()}.jsonl`;
const KEEP_LAST = Number(args["keep-last"] ?? 20);
const MAX_USD = Number(args["max-usd"] ?? 20);
const RUN_TAG = args.tag ?? `lme${Date.now().toString(36)}`;
const INSTRUCTIONS = [
  "You are a personal assistant in a long-running chat with the user. Earlier conversations with this user are part of your history.",
  "Notes from earlier conversations may be in /workspace/MEMORY.md.",
  "Answer the user's question about your past conversations concisely. If the information was never mentioned, say so.",
].join(" ");
const ARM_INSTRUCTIONS = {
  history: " You can search your full conversation history with the history tools; use them before answering.",
};

async function api(method, path, body, { allow = [] } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15 * 60_000),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
    if (res.ok || allow.includes(res.status)) return { status: res.status, json };
    if ((res.status === 429 || res.status >= 500) && attempt < 3 && method !== "POST") { await sleep(2000 * (attempt + 1)); continue; }
    const err = new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json).slice(0, 400)}`);
    err.status = res.status; err.body = json;
    throw err;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseDate(s) {
  // "2023/05/20 (Sat) 02:21"
  const m = /^(\d{4})\/(\d{2})\/(\d{2}) \(\w+\) (\d{2}):(\d{2})$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : Date.now();
}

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

const JUDGE_PROMPTS = {
  default: (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "temporal-reasoning": (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "knowledge-update": (q, a, r) => `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${q}\n\nCorrect Answer: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  "single-session-preference": (q, a, r) => `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${q}\n\nRubric: ${a}\n\nModel Response: ${r}\n\nIs the model response correct? Answer yes or no only.`,
  abstention: (q, a, r) => `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${q}\n\nExplanation: ${a}\n\nModel Response: ${r}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`,
};

async function judge(q, response) {
  const kind = q.question_id.endsWith("_abs") ? "abstention" : (JUDGE_PROMPTS[q.question_type] ? q.question_type : "default");
  const { json } = await api("POST", "/v2/runs", { model: JUDGE, input: JUDGE_PROMPTS[kind](q.question, String(q.answer), response) });
  const text = String(json.text ?? json.output ?? "").trim().toLowerCase();
  if (!/^(yes|no)\b/.test(text) && !/\byes\b|\bno\b/.test(text)) throw new Error(`judge answered without a verdict: ${text.slice(0, 120)}`);
  return { correct: /^yes\b/.test(text) || (!/\bno\b/.test(text) && /\byes\b/.test(text)), judgeCostUsd: json.costUsd ?? json.usage?.costUsd ?? null };
}

async function balance() {
  return (await api("GET", "/v2/billing")).json.balanceUsd;
}

async function runOne(q, arm) {
  const key = `${RUN_TAG}-${arm.replace(/_/g, "-")}-${q.question_id}`.slice(0, 120);
  const t0 = Date.now();
  const rec = { qid: q.question_id, type: q.question_type, arm, model: MODEL, key };
  const tools = arm.startsWith("history") ? ["files", "history"] : ["files"];
  try {
    await api("PUT", `/v2/agents/${encodeURIComponent(key)}`, {
      model: MODEL,
      instructions: INSTRUCTIONS + (arm.startsWith("history") ? ARM_INSTRUCTIONS.history : ""),
      builtins: tools,
      spendLimitUsd: 1,
    });
    const msgs = haystackMessages(q);
    rec.messages = msgs.length;
    rec.haystackChars = msgs.reduce((n, m) => n + m.content.text.length, 0);
    for (let i = 0; i < msgs.length; i += 200) {
      await api("POST", `/v2/agents/${encodeURIComponent(key)}/import-history`, { messages: msgs.slice(i, i + 200), append: i > 0 });
    }
    if (arm !== "full" && arm !== "history_full") {
      const c = await api("POST", `/v2/agents/${encodeURIComponent(key)}/compact`, { keepLast: KEEP_LAST });
      rec.compactedCount = c.json.compactedCount;
      rec.summaryChars = String(c.json.summary ?? "").length;
    }
    if (arm.endsWith("dream")) {
      const d = await api("POST", `/v2/agents/${encodeURIComponent(key)}/dream`, {});
      rec.memoryChars = String(d.json.summary ?? "").length;
      if (!d.json.ok) throw new Error(`dream did not complete: ${JSON.stringify(d.json).slice(0, 200)}`);
    }
    const run = await api("POST", `/v2/agents/${encodeURIComponent(key)}/runs`, {
      prompt: `Current date: ${q.question_date}\n\n${q.question}`,
      wait: true,
      whileRunning: "queue",
      maxSteps: 12,
      spendLimitUsd: 0.5,
    });
    const r = run.json.run ?? run.json;
    rec.status = r.status;
    rec.answer = String(r.text ?? r.output ?? "");
    rec.runCostUsd = r.costUsd ?? r.usage?.costUsd ?? null;
    rec.runUsage = r.usage ?? null;
    rec.toolCalls = r.toolCalls ?? r.stats?.toolCalls ?? null;
    if (r.status !== "completed") throw new Error(`run ended ${r.status}: ${JSON.stringify(r.error ?? null).slice(0, 200)}`);
    Object.assign(rec, await judge(q, rec.answer));
  } catch (e) {
    rec.error = String(e.message ?? e).slice(0, 500);
  } finally {
    try { await api("DELETE", `/v2/agents/${encodeURIComponent(key)}`, undefined, { allow: [404] }); rec.deleted = true; }
    catch (e) { rec.deleted = false; rec.deleteError = String(e.message).slice(0, 200); }
    rec.ms = Date.now() - t0;
  }
  return rec;
}

function pick(data) {
  if (args.ids) { const ids = new Set(args.ids.split(",")); return data.filter((q) => ids.has(q.question_id)); }
  // Stratified by type with a fixed seed, in LongMemEval's type proportions (abstention questions included as drawn).
  let s = 20261203; const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  const byType = {};
  for (const q of data) (byType[q.question_type] ??= []).push(q);
  const picked = [];
  for (const [type, qs] of Object.entries(byType)) {
    const want = Math.max(2, Math.round((N * qs.length) / data.length));
    const pool = [...qs];
    for (let i = 0; i < want && pool.length; i++) picked.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]);
  }
  return picked.slice(0, Math.max(N, picked.length));
}

const data = JSON.parse(readFileSync(args.data, "utf8"));
const questions = pick(data);
const done = new Set(existsSync(OUT) ? readFileSync(OUT, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => !r.error).map((r) => `${r.qid}|${r.arm}`) : []);
const jobs = questions.flatMap((q) => ARMS.map((arm) => ({ q, arm }))).filter((j) => !done.has(`${j.q.question_id}|${j.arm}`));
const startBalance = await balance();
console.log(`questions=${questions.length} arms=${ARMS.join(",")} jobs=${jobs.length} model=${MODEL} judge=${JUDGE} balance=$${startBalance.toFixed(2)} out=${OUT}`);
let next = 0, stop = false;
await Promise.all(Array.from({ length: CONC }, async () => {
  while (!stop && next < jobs.length) {
    const { q, arm } = jobs[next++];
    const rec = await runOne(q, arm);
    appendFileSync(OUT, JSON.stringify(rec) + "\n");
    console.log(`${rec.arm.padEnd(14)} ${rec.qid.padEnd(16)} ${rec.type.padEnd(26)} ${rec.error ? "ERROR " + rec.error.slice(0, 160) : (rec.correct ? "correct" : "wrong  ")} ${(rec.ms / 1000).toFixed(0)}s`);
    const spent = startBalance - (await balance());
    if (spent > MAX_USD) { stop = true; console.log(`spend cap reached: $${spent.toFixed(2)}`); }
  }
}));
const spent = startBalance - (await balance());
const rows = readFileSync(OUT, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
for (const arm of ARMS) {
  const rs = rows.filter((r) => r.arm === arm && !r.error);
  const ok = rs.filter((r) => r.correct).length;
  console.log(`${arm}: ${ok}/${rs.length} = ${(100 * ok / Math.max(1, rs.length)).toFixed(1)}%  errors=${rows.filter((r) => r.arm === arm && r.error).length}`);
}
console.log(`balance spent this invocation: $${spent.toFixed(4)}`);
