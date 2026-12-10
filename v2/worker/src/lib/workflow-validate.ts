/**
 * `POST /v2/workflows/validate`: what is wrong with a workflow script before it runs, at no spend. No JavaScript parser
 * ships in the Worker (a bundled one would use most of its size headroom and lengthen cold start):
 *
 * - **Syntax** is checked by compiling the script in the codemode sandbox Worker it would run in (QuickJS), as the body
 *   of an async function that is never called, so a `SyntaxError` comes back with the line as written.
 * - **Lint** is a regular-expression pass over the source (comments and strings are not understood, so it can be
 *   fooled; it is a convenience, not a guarantee): unknown `camelrun.*` / `wf.*` methods with what to use instead
 *   (the same hints the script's Proxy throws at run time, workflows.ts WF_METHOD_HINTS), `Date.now()` /
 *   `new Date()` / `Math.random()` (a resumed script replays from its step cache by position and arguments, so a
 *   value that differs on replay re-runs or misses steps), literal/dynamic `model` checks, and secret-looking literals.
 * - **The secret-literal check is a footgun guard, not a security control.** It catches a pasted token by its prefix;
 *   `"gh" + "p_..."` defeats it. Tokens belong in stored credentials (`PUT /v2/credentials/:key`), never in a script.
 * - **The plan** is what can be counted without running it: the `camelrun.run` / `wf.run` call sites (a loop or
 *   `map` multiplies them, so it is not a child count), referenced definitions/models, and the budget rules that
 *   will apply. No cost estimate: there is no measured cost per kind of workflow to base one on, and a wrong
 *   estimate is worse than none.
 *
 * Preflight of the request (the stored credential, the notify webhook, `{ definition }` targets) is the route's.
 */
import { RemoteCodemodeSandbox, type CodemodeRemote } from "@earendil-works/pi-codemode/portable";
import { SWARM_RUNAWAY_SPEND_FACTOR } from "../swarm/types.ts";
import type { Env } from "../types.ts";
import { WF_METHOD_HINTS, WF_METHODS } from "../workflows.ts";
import { editDistance } from "./workflow-models.ts";

export interface WorkflowIssue {
  /** 1-based line in the script as sent, when known. */
  line?: number;
  code: string;
  message: string;
  fixHint: string;
}

export interface WorkflowLiteralModelRef {
  model: string;
  line: number;
}

export interface WorkflowLint {
  errors: WorkflowIssue[];
  warnings: WorkflowIssue[];
  wfRunCallSites: number;
  methods: string[];
  definitions: string[];
  models: WorkflowLiteralModelRef[];
}

/** The validation's own time in the sandbox: compiling never needs more (the script is not run). */
const COMPILE_TIMEOUT_MS = 10_000;

const lineAt = (code: string, index: number): number => {
  let line = 1;
  for (let i = 0; i < index && i < code.length; i++) if (code.charCodeAt(i) === 10) line++;
  return line;
};

const isWorkflowReceiver = (receiver: string): boolean =>
  receiver === "wf" || receiver === "camelrun" || /Wf$/.test(receiver);

/** What to use instead of `wf.<name>` or `camelrun.<name>`: the named hint, else the nearest real method, else the list. */
export function wfMethodFixHint(name: string, prefix: "wf" | "camelrun" = "wf"): string {
  const hint = WF_METHOD_HINTS[name];
  if (hint) return prefix === "camelrun" ? hint.replace(/\bwf\./g, "camelrun.") : hint;
  const near = WF_METHODS.map((m) => ({ m, d: editDistance(name.toLowerCase(), m) })).sort((x, y) => x.d - y.d)[0];
  if (near && near.d <= 2) return `did you mean ${prefix}.${near.m}?`;
  const list = WF_METHODS.map((m) => `${prefix}.${m}`).join(", ");
  return `use one of ${list} (${prefix === "camelrun" ? "wf" : "camelrun"}.* is also accepted)`;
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

const JS_MASK_RE =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g;

/** Scans workflow options & targets (`{ config: { model } }`, `{ definition, model }`, `camelrun`/`wf.{run,agent,parallel}`). */
function scanWorkflowModels(code: string): { models: WorkflowLiteralModelRef[]; dynamicWarnings: WorkflowIssue[] } {
  const lits = new Map<number, { end: number; value: string }>();
  const masked = code.replace(JS_MASK_RE, (tok, off: number) => {
    const q = tok[0]!;
    if (q === "/") return tok.replace(/[^\n]/g, " ");
    let val: string | null = null;
    if (q === '"') {
      try { const p = JSON.parse(tok); if (typeof p === "string") val = p; } catch {}
    } else if (q === "'" || !tok.includes("${")) {
      val = tok.slice(1, -1).replace(/\\([nrt\\'"`])/g, (_, c: string) => c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c);
    }
    if (val !== null) lits.set(off, { end: off + tok.length, value: val });
    if (q !== "`" && (val === "model" || val === "config" || val === "definition" || val === "prompt")) {
      return q + val + q;
    }
    return q + tok.slice(1, -1).replace(/[^\n]/g, " ") + q;
  });

  const findClose = (open: number, o: string, c: string) => {
    for (let d = 0, i = open; i < masked.length; i++) {
      if (masked[i] === o) d++;
      else if (masked[i] === c && --d === 0) return i;
    }
    return -1;
  };
  const topLevel = (open: number, close: number) => {
    let out = "";
    for (let d = 0, i = open + 1; i < close; i++) {
      const ch = masked[i]!;
      if (ch === "(" || ch === "{" || ch === "[") out += d++ === 0 ? ch : " ";
      else if (ch === ")" || ch === "}" || ch === "]") out += d > 0 && --d === 0 ? ch : " ";
      else out += d === 0 ? ch : " ";
    }
    return out;
  };

  const models: WorkflowLiteralModelRef[] = [];
  const dynamicWarnings: WorkflowIssue[] = [];
  const seenPos = new Set<number>();

  const scanObj = (open: number, reqRe: RegExp | null, recurseConfig: boolean) => {
    if (masked[open] !== "{") return;
    const close = findClose(open, "{", "}");
    if (close === -1) return;
    const flat = topLevel(open, close);
    if (recurseConfig) {
      for (const cm of flat.matchAll(/(?:^|,)\s*(?:["']config["']|config)\s*:\s*\{/g)) {
        scanObj(open + 1 + cm.index! + cm[0].length - 1, null, false);
      }
    }
    if (reqRe && !reqRe.test(flat)) return;
    const mm = /(?:^|,)\s*(?:(["'])model\1\s*:\s*([^,]+)|model(?:\s*:\s*([^,]+)|(?=\s*(?:,|$))))/.exec(flat);
    if (!mm) return;
    const pos = open + 1 + mm.index + mm[0].search(/["'m]/);
    if (seenPos.has(pos)) return;
    seenPos.add(pos);
    const line = lineAt(code, pos);
    const rhs = mm[2] ?? mm[3];
    if (rhs !== undefined) {
      let vs = open + 1 + mm.index + mm[0].length - rhs.length;
      let ve = vs + rhs.length;
      while (vs < ve && /\s/.test(masked[vs]!)) vs++;
      while (ve > vs && /\s/.test(masked[ve - 1]!)) ve--;
      const raw = masked.slice(vs, ve);
      if (raw === "undefined" || raw === "null") return;
      const lit = lits.get(vs);
      if (lit && lit.end === ve) {
        models.push({ model: lit.value, line });
        return;
      }
    }
    dynamicWarnings.push({
      line,
      code: "dynamic_model",
      message: "Model is dynamic; runtime check still applies",
      fixHint: "use a literal model id string from GET /v2/models",
    });
  };

  const splitTopStarts = (open: number, close: number) => {
    const out: number[] = [];
    const flat = topLevel(open, close);
    let idx = 0;
    for (const part of flat.split(",")) {
      const sp = part.search(/\S/);
      out.push(sp === -1 ? -1 : open + 1 + idx + sp);
      idx += part.length + 1;
    }
    return out;
  };

  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "{") scanObj(i, /(?:^|,)\s*(?:["']definition["']|definition)\s*(?::|,|$)/, true);
  }
  for (const m of masked.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(run|agent|parallel)\s*\(/g)) {
    if (!isWorkflowReceiver(m[1]!)) continue;
    const paren = (m.index ?? 0) + m[0]!.length - 1;
    const closeParen = findClose(paren, "(", ")");
    if (closeParen === -1) continue;
    const args = splitTopStarts(paren, closeParen);
    const method = m[2]!;
    if (method === "run") {
      if (args[0] !== undefined && args[0] >= 0) scanObj(args[0], null, true);
      if (args[2] !== undefined && args[2] >= 0) scanObj(args[2], null, false);
    } else if (method === "agent" && args[1] !== undefined && args[1] >= 0) {
      scanObj(args[1], null, false);
    } else if (method === "parallel" && args[0] !== undefined && masked[args[0]] === "[") {
      const ac = findClose(args[0], "[", "]");
      if (ac !== -1) {
        for (const s of splitTopStarts(args[0], ac)) {
          if (s >= 0) scanObj(s, /(?:^|,)\s*(?:["']prompt["']|prompt)\s*(?::|,|$)/, false);
        }
      }
    }
  }
  return { models, dynamicWarnings };
}

/** The regex pass (see the module comment for what it can and cannot see). */
export function lintWorkflowCode(code: string): WorkflowLint {
  const errors: WorkflowIssue[] = [];
  const warnings: WorkflowIssue[] = [];
  const methods = new Set<string>();
  const unknownSeen = new Set<string>();
  // `wf.x`, `camelrun.x`, `itemWf.x`, `branchWf.x`, `phaseWf.x`: any identifier that is `wf`, `camelrun`, or ends in `Wf`.
  for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    const receiver = m[1]!;
    if (!isWorkflowReceiver(receiver)) continue;
    const name = m[2]!;
    if ((WF_METHODS as readonly string[]).includes(name)) {
      methods.add(name);
      continue;
    }
    const seenKey = `${receiver}.${name}`;
    if (unknownSeen.has(seenKey)) continue;
    unknownSeen.add(seenKey);
    errors.push({
      line: lineAt(code, m.index ?? 0),
      code: "unknown_wf_method",
      message: `${receiver}.${name} is not a workflow method (it would throw when the script reaches it)`,
      fixHint: wfMethodFixHint(name, receiver === "camelrun" ? "camelrun" : "wf"),
    });
  }
  const stepPrefix = /\bcamelrun\s*\./.test(code) && !/\bwf\s*\./.test(code) ? "camelrun" : "wf";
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
      fixHint: `compute it once inside a cached step, e.g. const t = await ${stepPrefix}.step("now", () => ${rule.what})`,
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
  const wfRunCallSites = [...code.matchAll(/(?<![\w$.])(?:wf|camelrun|[A-Za-z_$][\w$]*Wf)\s*\.\s*run\s*\(/g)].length;
  const definitions = [...new Set([...code.matchAll(/\bdefinition\s*:\s*(["'])([A-Za-z0-9._/-]{1,128})\1/g)].map((m) => m[2]!))];
  const { models, dynamicWarnings } = scanWorkflowModels(code);
  warnings.push(...dynamicWarnings);
  return { errors, warnings, wfRunCallSites, methods: [...methods].sort(), definitions, models };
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
const wrap = (src) => "return (async () => {\\n" + src + "\\n})()";
let probe = "";
try { new AF("wf", "camelrun", wrap("\\n\\n)")); } catch (e) { probe = where(e); }
try { new AF("wf", "camelrun", wrap(${JSON.stringify(code)})); return { ok: true }; }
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
      ? "the script is the body of an async function with camelrun (alias wf) in scope: use await freely and return the result; check brackets and quotes near the line"
      : "the script must compile as the body of an async function (async (wf, camelrun) => { <script> })",
  };
}

/** The budget rules a workflow will run under, as validate reports them (no estimate: see the module comment). */
export function workflowBudgetPlan(budgetUsd: number | undefined, required: boolean, maxUsd?: number): Record<string, unknown> {
  return {
    budgetUsd: budgetUsd ?? null,
    required,
    ...(maxUsd !== undefined ? { maxUsd } : {}),
    pausesAtUsd: budgetUsd ?? null,
    stopsAtUsd: budgetUsd !== undefined ? Number((budgetUsd * SWARM_RUNAWAY_SPEND_FACTOR).toFixed(6)) : null,
    rule: `Spend is counted as child runs report it (nothing is reserved up front). At budgetUsd the workflow pauses (status idle, task.idle notification) until the budget is raised with POST .../resume; at ${SWARM_RUNAWAY_SPEND_FACTOR}x budgetUsd it stops (workflow_budget_exceeded).`,
  };
}
