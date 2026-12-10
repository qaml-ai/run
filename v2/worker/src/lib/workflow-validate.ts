/**
 * `POST /v2/workflows/validate`: what is wrong with a workflow script before it runs, at no spend. No JavaScript parser
 * ships in the Worker (a bundled one would use most of its size headroom and lengthen cold start):
 *
 * - **Syntax** is checked by compiling the script in the codemode sandbox Worker it would run in (QuickJS), as the body
 *   of an async function that is never called, so a `SyntaxError` comes back with the line as written.
 * - **Lint** is a regular-expression pass over the source (comments and strings are not understood, so it can be
 *   fooled; it is a convenience, not a guarantee): unknown `wf.*` methods with what to use instead (the same hints the
 *   script's `wf` Proxy throws at run time, workflows.ts WF_METHOD_HINTS), `Date.now()` / `new Date()` /
 *   `Math.random()` (a resumed script replays from its step cache by position and arguments, so a value that differs
 *   on replay re-runs or misses steps), and secret-looking literals.
 * - **The secret-literal check is a footgun guard, not a security control.** It catches a pasted token by its prefix;
 *   `"gh" + "p_..."` defeats it. Tokens belong in stored credentials (`PUT /v2/credentials/:key`), never in a script.
 * - **The plan** is what can be counted without running it: the `wf.run` call sites (a loop or `wf.map` multiplies
 *   them, so it is not a child count) and the budget rules that will apply. No cost estimate: there is no measured
 *   cost per kind of workflow to base one on, and a wrong estimate is worse than none.
 *
 * Preflight of the request (the stored credential, the notify webhook, `{ definition }` targets) is the route's.
 */
import { RemoteCodemodeSandbox, type CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { SWARM_RUNAWAY_SPEND_FACTOR } from "../swarm/types.ts";
import type { Env } from "../types.ts";
import { WF_METHOD_HINTS, WF_METHODS } from "../workflows.ts";

export interface WorkflowIssue {
  /** 1-based line in the script as sent, when known. */
  line?: number;
  code: string;
  message: string;
  fixHint: string;
}

export interface WorkflowLint {
  errors: WorkflowIssue[];
  warnings: WorkflowIssue[];
  wfRunCallSites: number;
  methods: string[];
  definitions: string[];
}

/** The validation's own time in the sandbox: compiling never needs more (the script is not run). */
const COMPILE_TIMEOUT_MS = 10_000;

const lineAt = (code: string, index: number): number => {
  let line = 1;
  for (let i = 0; i < index && i < code.length; i++) if (code.charCodeAt(i) === 10) line++;
  return line;
};

/** Edit distance, for "did you mean" on a misspelled method (names are short, so the quadratic table is fine). */
function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}

const METHOD_LIST = WF_METHODS.map((m) => `wf.${m}`).join(", ");

/** What to use instead of `wf.<name>`: the named hint, else the nearest real method, else the list. */
export function wfMethodFixHint(name: string): string {
  const hint = WF_METHOD_HINTS[name];
  if (hint) return hint;
  const near = WF_METHODS.map((m) => ({ m, d: editDistance(name.toLowerCase(), m) })).sort((x, y) => x.d - y.d)[0];
  if (near && near.d <= 2) return `did you mean wf.${near.m}?`;
  return `use one of ${METHOD_LIST}`;
}

/** Token prefixes worth refusing in a script: GitHub, OpenAI-style, Anthropic, AWS, Slack, camelRun keys, PEM keys. */
const SECRET_PATTERNS: Array<{ re: RegExp; what: string }> = [
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g, what: "a GitHub token" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{40,}/g, what: "a GitHub fine-grained token" },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, what: "an Anthropic API key" },
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g, what: "an API secret key" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, what: "an AWS access key id" },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, what: "a Slack token" },
  { re: /\bcr_live_[A-Za-z0-9_]{16,}/g, what: "a camelRun API key" },
  { re: /\bagt_tok_[A-Za-z0-9_]{16,}/g, what: "a camelRun agent token" },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, what: "a private key" },
];

/** The regex pass (see the module comment for what it can and cannot see). */
export function lintWorkflowCode(code: string): WorkflowLint {
  const errors: WorkflowIssue[] = [];
  const warnings: WorkflowIssue[] = [];
  const methods = new Set<string>();
  const unknownSeen = new Set<string>();
  // `wf.x`, `itemWf.x`, `branchWf.x`, `phaseWf.x`: any identifier that is or ends in wf / Wf.
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    const receiver = m[1]!;
    if (receiver !== "wf" && !/Wf$/.test(receiver)) continue;
    const name = m[2]!;
    if ((WF_METHODS as readonly string[]).includes(name)) {
      methods.add(name);
      continue;
    }
    if (unknownSeen.has(name)) continue;
    unknownSeen.add(name);
    errors.push({
      line: lineAt(code, m.index ?? 0),
      code: "unknown_wf_method",
      message: `${receiver}.${name} is not a workflow method (it would throw when the script reaches it)`,
      fixHint: wfMethodFixHint(name),
    });
  }
  const nondeterministic: Array<{ re: RegExp; code: string; what: string }> = [
    { re: /\bDate\s*\.\s*now\s*\(/g, code: "nondeterministic_time", what: "Date.now()" },
    { re: /\bnew\s+Date\s*\(\s*\)/g, code: "nondeterministic_time", what: "new Date()" },
    { re: /\bMath\s*\.\s*random\s*\(/g, code: "nondeterministic_random", what: "Math.random()" },
  ];
  for (const rule of nondeterministic) {
    const first = rule.re.exec(code);
    if (!first) continue;
    warnings.push({
      line: lineAt(code, first.index),
      code: rule.code,
      message: `${rule.what} gives another value when the workflow resumes after a restart and replays its steps; a step whose arguments change misses the cache and runs again`,
      fixHint: `compute it once inside a cached step, e.g. const t = await wf.step("now", () => ${rule.what})`,
    });
  }
  for (const { re, what } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    const hit = re.exec(code);
    if (!hit) continue;
    errors.push({
      line: lineAt(code, hit.index),
      code: "secret_literal",
      message: `The script appears to contain ${what}. A script is stored with the workflow and sent to the sandbox; it is not a place for secrets`,
      fixHint: "store the secret as a credential (PUT /v2/credentials/:key) and pass its key (for a repository: credential), then rotate the one that was pasted",
    });
  }
  const wfRunCallSites = [...code.matchAll(/(?<![\w$.])(?:wf|[A-Za-z_$][\w$]*Wf)\s*\.\s*run\s*\(/g)].length;
  const definitions = [...new Set([...code.matchAll(/\bdefinition\s*:\s*(["'])([A-Za-z0-9._/-]{1,128})\1/g)].map((m) => m[2]!))];
  return { errors, warnings, wfRunCallSites, methods: [...methods].sort(), definitions };
}

/**
 * Compiles the script in the codemode sandbox without running it. Returns the syntax error (with its line as written)
 * or null. The script goes to the AsyncFunction constructor as a JSON string, so no text of it can close the function
 * early and run at the top level (and a script that would break out of the engine's wrapper does not pass here). The
 * constructor's own header lines are measured with a probe whose error line is known, so the line reported is the
 * script's. The function is never called: no step runs and nothing is spent.
 */
export async function compileWorkflowCode(
  env: Pick<Env, "CODEMODE_SANDBOX">,
  code: string,
  instanceName: string,
  remote?: () => CodemodeRemote,
): Promise<WorkflowIssue | null> {
  const resolveRemote = remote ?? (() => {
    const binding = env.CODEMODE_SANDBOX;
    if (!binding) throw new Error("CODEMODE_SANDBOX Durable Object binding is not configured on this Worker");
    return binding.getByName(instanceName) as unknown as CodemodeRemote;
  });
  const sandbox = new RemoteCodemodeSandbox({
    remote: resolveRemote,
    globals: [],
    timeoutMs: COMPILE_TIMEOUT_MS,
    interruptBudget: 10_000,
    memoryLimitBytes: 16 * 1024 * 1024,
  });
  const outcome = await sandbox.execute(
    `const AF = Object.getPrototypeOf(async function () {}).constructor;
const where = (e) => String((e && e.stack) || "") + "\\n" + String((e && e.message) || "");
let probe = "";
try { new AF("wf", "\\n\\n)"); } catch (e) { probe = where(e); }
try { new AF("wf", ${JSON.stringify(code)}); return { ok: true }; }
catch (e) { return { ok: false, name: String((e && e.name) || "Error"), message: String((e && e.message) || ""), where: where(e), probe }; }`,
  );
  if (!outcome.ok) {
    return { code: "compile_failed", message: `The validator could not compile the script: ${outcome.error.message}`, fixHint: "retry; if it persists, run the workflow and read its error" };
  }
  const res = outcome.value as { ok: boolean; name?: string; message?: string; where?: string; probe?: string } | undefined;
  if (!res || res.ok) return null;
  // The probe's error is on its body's line 3: what the sandbox reports there, minus 3, is the header's offset.
  const lineOf = (text: string | undefined) => {
    const m = /:(\d+):\d+/.exec(text ?? "") ?? /line (\d+)/i.exec(text ?? "");
    return m ? Number(m[1]) : undefined;
  };
  const probeLine = lineOf(res.probe);
  const rawLine = lineOf(res.where);
  const line = probeLine !== undefined && rawLine !== undefined ? rawLine - (probeLine - 3) : undefined;
  const isSyntax = res.name === "SyntaxError";
  return {
    ...(line !== undefined && line >= 1 ? { line } : {}),
    code: isSyntax ? "syntax_error" : "compile_failed",
    message: `${res.name ?? "Error"}: ${res.message || "the script did not compile"}`,
    fixHint: isSyntax
      ? "the script is the body of an async function with wf in scope: use await freely and return the result; check brackets and quotes near the line"
      : "the script must compile as the body of an async function (async (wf) => { <script> })",
  };
}

/** The budget rules a workflow will run under, as validate reports them (no estimate: see the module comment). */
export function workflowBudgetPlan(budgetUsd: number | undefined, required: boolean): Record<string, unknown> {
  return {
    budgetUsd: budgetUsd ?? null,
    required,
    pausesAtUsd: budgetUsd ?? null,
    stopsAtUsd: budgetUsd !== undefined ? Number((budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR).toFixed(6)) : null,
    rule: `Spend is counted as child runs report it (nothing is reserved up front). At budgetUsd the workflow pauses (status idle, task.idle notification) until the budget is raised with POST .../resume; at ${SWARM_RUNAWAY_SPEND_FACTOR}x budgetUsd it stops (workflow_budget_exceeded).`,
  };
}
