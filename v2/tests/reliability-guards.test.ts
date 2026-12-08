// Ratchets for the reliability helpers in `worker/src/lib/reliable.ts` (see AGENTS.md, "Reliability helpers").
// - Raw global `fetch(` calls are allowed only where they are today; new outbound calls use `fetchChecked`.
// - Hand-rolled `Promise.race` timeouts are allowed only where they are today; new ones use `withTimeout`.
// - Every `new ApiError(<status>, "<code>")` matches the status in `lib/error-codes.ts`.
// The allowlists count per file. When you move a call to the helpers, lower the count (or drop the file): the test
// fails on a stale count too, so the lists only shrink.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { API_ERROR_CODES } from "../worker/src/lib/error-codes.ts";

const SRC = join(import.meta.dirname, "..", "worker", "src");
/** The helpers themselves. */
const SANCTIONED = new Set(["lib/reliable.ts"]);

function sources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) out.push({ file: relative(SRC, path).split("\\").join("/"), text: readFileSync(path, "utf8") });
    }
  };
  walk(SRC);
  return out.sort((a, b) => a.file.localeCompare(b.file));
}

/** Global fetch calls: `fetch(` not after `.`/an identifier, or `globalThis.fetch(`; method declarations (`fetch(req: Request)`) are not calls. */
function rawFetchCount(text: string): number {
  let n = 0;
  for (const m of text.matchAll(/(?<![.\w$])fetch\(|globalThis\.fetch\(/g)) {
    const rest = text.slice(m.index + m[0].length, m.index + m[0].length + 80);
    if (/^\s*[A-Za-z_$][\w$]*\??\s*:/.test(rest)) continue;
    n++;
  }
  return n;
}

/** `Promise.race(` with a timer or deadline within six lines of it. */
function raceTimeoutCount(text: string): number {
  const lines = text.split("\n");
  let n = 0;
  lines.forEach((line, i) => {
    if (!line.includes("Promise.race(")) return;
    const window = lines.slice(Math.max(0, i - 6), i + 7).join("\n");
    if (/setTimeout|AbortSignal\.timeout|sleep\(|deadline|timeout/i.test(window)) n++;
  });
  return n;
}

/** Raw fetch calls in worker/src today (file: count). Phase 2 moves them to fetchChecked and lowers these. */
const RAW_FETCH_ALLOWLIST: Record<string, number> = {
  "billing-stripe.ts": 1,
  "browser-session/page-helper.ts": 1,
  "camelfs/container-do.ts": 3,
  "lib/cdp.ts": 1,
  "media.ts": 3,
  "ops-api.ts": 1,
  "pi/models.ts": 1,
  "signup-guard.ts": 1,
  "voice/elevenlabs.ts": 1,
};

/** Promise.race timeouts in worker/src today (file: count). Move them to withTimeout and lower these. */
const RACE_TIMEOUT_ALLOWLIST: Record<string, number> = {
  "browser-session/manager.ts": 1,
  "canary.ts": 1,
  "lib/durable-task-do.ts": 1,
  "pi/harness-host.ts": 1,
  "svg-render.ts": 2,
  "voice/openai.ts": 1,
};

/**
 * Codes thrown today with a status other than the registry's (code: the other statuses). Found when the registry
 * was added; each is a fix to make (pick one status, change the call sites, drop the entry), not a precedent.
 */
const KNOWN_STATUS_MISMATCHES: Record<string, number[]> = {
  agent_exists: [412],
  browser_session_lost: [500, 502],
  decision_model_unavailable: [400],
  invalid_browser_engine: [500],
  invalid_credentials: [422],
  invalid_image: [422],
  invalid_signature: [400],
  invalid_stripe_event: [400],
  missing_provider_key: [409],
  model_unavailable: [409],
  ops_window_not_rolled_up: [503],
  realtime_unpriced: [500],
  stripe_unavailable: [502],
};

function ratchet(t: { diagnostic(msg: string): void }, name: string, helper: string, allow: Record<string, number>, count: (text: string) => number) {
  const found: Record<string, number> = {};
  for (const { file, text } of sources()) {
    if (SANCTIONED.has(file)) continue;
    const n = count(text);
    if (n) found[file] = n;
  }
  const total = Object.values(allow).reduce((a, b) => a + b, 0);
  t.diagnostic(`${name} allowlist: ${Object.keys(allow).length} files, ${total} occurrences`);
  const problems: string[] = [];
  for (const [file, n] of Object.entries(found)) {
    const allowed = allow[file] ?? 0;
    if (n > allowed) problems.push(`${file}: ${n} ${name} (allowed ${allowed}); use ${helper} from worker/src/lib/reliable.ts`);
  }
  for (const [file, allowed] of Object.entries(allow)) {
    const n = found[file] ?? 0;
    if (n < allowed) problems.push(`${file}: ${n} ${name}, allowlist says ${allowed}; lower it in tests/reliability-guards.test.ts`);
  }
  assert.deepEqual(problems, [], problems.join("\n"));
}

test("no new raw fetch( in worker/src: outbound calls use fetchChecked", (t) => {
  ratchet(t, "raw fetch(", "fetchChecked", RAW_FETCH_ALLOWLIST, rawFetchCount);
});

test("no new Promise.race timeouts in worker/src: deadlines use withTimeout", (t) => {
  ratchet(t, "Promise.race timeout", "withTimeout", RACE_TIMEOUT_ALLOWLIST, raceTimeoutCount);
});

test("the guards' scanners see what they should", () => {
  assert.equal(rawFetchCount(`await fetch(url, { method: "POST" }); x.fetch(req); env.SVC.fetch(req);`), 1);
  assert.equal(rawFetchCount(`async fetch(request: Request): Promise<Response> {}\n  fetch(req: Request, env: Env) {}`), 0);
  assert.equal(rawFetchCount(`const f = (i, init) => globalThis.fetch(i, init);`), 1);
  assert.equal(raceTimeoutCount(`const t = new Promise((_, r) => setTimeout(r, 5));\nawait Promise.race([p, t]);`), 1);
  assert.equal(raceTimeoutCount(`await Promise.race([a, b]);`), 0);
});

test("every new ApiError(status, code) in worker/src matches the error-code registry", (t) => {
  const registry = API_ERROR_CODES as Record<string, { status: number }>;
  const seen = new Map<string, Map<number, string[]>>();
  for (const { file, text } of sources()) {
    for (const m of text.matchAll(/new ApiError\(\s*(\d{3})\s*,\s*(["'`])([A-Za-z0-9_.:-]+)\2\s*,/g)) {
      const status = Number(m[1]);
      const code = m[3];
      const line = text.slice(0, m.index).split("\n").length;
      const byStatus = seen.get(code) ?? new Map<number, string[]>();
      byStatus.set(status, [...(byStatus.get(status) ?? []), `${file}:${line}`]);
      seen.set(code, byStatus);
    }
  }
  const problems: string[] = [];
  const mismatches: Record<string, number[]> = {};
  for (const [code, byStatus] of seen) {
    const info = registry[code];
    if (!info) {
      problems.push(`"${code}" is not in worker/src/lib/error-codes.ts (${[...byStatus.values()].flat().join(", ")}); add it`);
      continue;
    }
    const other = [...byStatus.keys()].filter((s) => s !== info.status).sort((a, b) => a - b);
    if (other.length) mismatches[code] = other;
    for (const status of other) {
      if (!KNOWN_STATUS_MISMATCHES[code]?.includes(status)) {
        problems.push(`"${code}" is thrown with ${status} at ${byStatus.get(status)!.join(", ")}, but the registry says ${info.status}`);
      }
    }
  }
  for (const [code, statuses] of Object.entries(KNOWN_STATUS_MISMATCHES)) {
    for (const status of statuses) {
      if (!mismatches[code]?.includes(status)) problems.push(`"${code}" is no longer thrown with ${status}: drop it from KNOWN_STATUS_MISMATCHES`);
    }
  }
  t.diagnostic(`${seen.size} codes in use, ${Object.keys(registry).length} in the registry, ${Object.keys(KNOWN_STATUS_MISMATCHES).length} known mismatches`);
  for (const [code, statuses] of Object.entries(mismatches)) {
    t.diagnostic(`mismatch ${code}: registry ${registry[code].status}, also ${statuses.map((s) => `${s} at ${seen.get(code)!.get(s)!.join(", ")}`).join("; ")}`);
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("vault key material is read only by crypto.ts", () => {
  for (const { file, text } of sources()) {
    if (file === "crypto.ts" || file === "types.ts") continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function check(node: ts.Node) {
      const property = ts.isPropertyAccessExpression(node) ? node.name : ts.isElementAccessExpression(node) ? node.argumentExpression
        : ts.isBindingElement(node) ? node.propertyName ?? node.name : undefined;
      if (property && (ts.isIdentifier(property) || ts.isStringLiteralLike(property))) {
        assert.ok(!["VAULT_SECRET", "VAULT_SECRET_NEXT"].includes(property.text), file);
      }
      ts.forEachChild(node, check);
    }
    check(source);
  }
});
