import { normalize } from "./vendors.ts";

/**
 * Why a Go acceptance test failed or was skipped, in one line: the step's error (`Step 1/3 error: ...`), then, for a
 * plan that was not empty, the attributes it would change; else testing's `Error:` blocks; else the last lines.
 */
export function why(output: string[]): string {
  const text = output.join("");
  const step = /Step \d+\/\d+ error: ([^\n]+)/.exec(text)?.[1];
  const changes = [...text.matchAll(/^\s+([-+~] [a-z_]+\s+= [^\n]*-> [^\n]*)$/gm)].map((m) => m[1]!.replace(/\s+/g, " ").trim());
  const errors = [...text.matchAll(/Error: ([^\n]+)(?:\n\s*\n?\s*([^\n]+))?/g)].map((m) => `${m[1]}${m[2] ? ` ${m[2].trim()}` : ""}`);
  if (step && changes.length) return normalize(`${step} ${changes.filter((c) => !/updated_at|version/.test(c)).slice(0, 3).join("; ")}`);
  if (errors.length) return normalize(`${step ? `${step} ` : ""}${errors.slice(0, 2).join(" | ")}`);
  if (step) return normalize(step);
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(=== |--- |PASS|FAIL|ok |panic:)/.test(l));
  return normalize(lines.slice(-2).join(" | ") || "no output");
}
