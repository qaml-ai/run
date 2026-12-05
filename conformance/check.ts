/**
 * The ratchet: fail when a vendor's pass count in results.json is below conformance/baseline.json.
 *
 *   node --experimental-strip-types check.ts            # compare (CI)
 *   node --experimental-strip-types check.ts --raise    # raise the baseline to the current counts (never lowers)
 *
 * The baseline only goes up. Lowering it is a reviewed edit of baseline.json, with the reason in the PR. A case that
 * passed in the checked-in results and fails now is listed, even when the count holds (another case started passing).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VendorResults } from "./run.ts";

const HERE = new URL(".", import.meta.url).pathname;
type Baseline = Record<string, { pass: number; sdk: string; version: string }>;

const results = (JSON.parse(readFileSync(join(HERE, "results.json"), "utf8")) as { vendors: Record<string, VendorResults> }).vendors;
const baselinePath = join(HERE, "baseline.json");
const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline;

/** results.json as committed at HEAD, to name the cases that stopped passing. */
function committed(): Record<string, VendorResults> | null {
  try {
    const text = execFileSync("git", ["show", "HEAD:conformance/results.json"], { cwd: HERE, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
    return (JSON.parse(text) as { vendors: Record<string, VendorResults> }).vendors;
  } catch {
    return null;
  }
}

if (process.argv.includes("--raise")) {
  for (const [name, v] of Object.entries(results)) {
    const was = baseline[name]?.pass ?? 0;
    if (v.totals.pass > was) baseline[name] = { pass: v.totals.pass, sdk: v.sdk, version: v.version };
    console.log(`${name}: baseline ${Math.max(was, v.totals.pass)} (was ${was}, now ${v.totals.pass})`);
  }
  writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + "\n");
  process.exit(0);
}

let failed = false;
const before = committed();
for (const [name, v] of Object.entries(results)) {
  const want = baseline[name]?.pass;
  const now = v.totals.pass;
  const regressed = before?.[name]
    ? v.cases.filter((c) => c.status !== "pass" && before[name]!.cases.find((p) => p.id === c.id)?.status === "pass")
    : [];
  for (const c of regressed) console.log(`${name}: ${c.id} passed at HEAD and now ${c.status}: ${c.reason}`);
  if (want === undefined) {
    console.error(`${name}: no baseline in conformance/baseline.json; run \`npm run check -- --raise\``);
    failed = true;
  } else if (now < want) {
    console.error(`${name}: ${now} cases pass, below the baseline of ${want} (${v.sdk} ${v.version}). Fix the regression; the baseline is not lowered to make CI pass.`);
    failed = true;
  } else {
    console.log(`${name}: ${now}/${v.totals.total} pass (baseline ${want})${now > want ? "; raise it with `npm run check -- --raise`" : ""}`);
  }
}
process.exit(failed ? 1 : 0);
