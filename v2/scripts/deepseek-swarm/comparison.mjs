#!/usr/bin/env node
// COMPUTED comparison: the swarm's MEASURED per-agent token counts and running time, priced at other platforms'
// published list prices (pricing.json). Every row is labelled: the camelRun row is MEASURED, every other row is
// COMPUTED, and a camelRun figure scaled to an N larger than the measured N is COMPUTED and "projected". A figure never
// mixes the two.
//
//   node comparison.mjs <results.json> [--n 1000] [--pricing pricing.json]

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const r8 = (x) => Number(Number(x).toFixed(8));

export function loadPricing(path = join(here, "pricing.json")) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Token cost for one agent's counts at a rate card (USD per 1M tokens). */
export function tokenCostUsd(t, rates) {
  return r8(
    ((t.uncachedInput ?? 0) * rates.input + (t.cacheRead ?? 0) * rates.cacheRead + (t.cacheWrite ?? 0) * (rates.cacheWrite5m ?? rates.input) + (t.output ?? 0) * rates.output) /
      1e6,
  );
}

/** USD per second of one sandbox at an E2B-style per-resource rate. */
export function sandboxUsdPerSecond(s) {
  return s.vcpu * s.usdPerVcpuSecond + s.memoryGiB * s.usdPerGiBSecond;
}

/**
 * Lower bound on wall time for N agents on a platform with a concurrency cap and a create-rate limit: the creates alone
 * take N / rate seconds, and N agents run in ceil(N / cap) waves of the measured median run time.
 */
export function wallFloorMs({ n, maxConcurrent, createsPerSecond, medianRunMs }) {
  const createMs = (n / createsPerSecond) * 1000;
  const wavesMs = Math.ceil(n / maxConcurrent) * medianRunMs;
  return Math.round(Math.max(createMs, wavesMs));
}

/**
 * computeComparison(summary, pricing, { projectN })
 *   summary: metrics.summarize() output (MEASURED)
 * Returns { measuredN, projectN, rows: [{ id, label, basis, projected, n, totalUsd, perAgentUsd, wallMs?, wallFloorMs?,
 *   components, source, checkedAt, verify, notes }] }
 */
export function computeComparison(summary, pricing, { projectN } = {}) {
  const n = summary.cost.agentsWithUsage;
  const per = summary.tokens.perAgent;
  const perAgentRunningSec = n ? summary.agentMs.sum / 1000 / n : 0;
  const medianRunMs = summary.runMs.p50 ?? 0;
  const rows = [];

  rows.push({
    id: "camelrun-measured",
    label: `camelRun + ${summary.model} (${summary.instanceType})`,
    basis: "MEASURED",
    projected: false,
    n,
    totalUsd: summary.cost.totalUsd,
    perAgentUsd: summary.cost.perAgentUsd,
    wallMs: summary.wallMs,
    components: { vmUsdIncluded: summary.cost.vmUsdIncluded },
    source: "RunRecord.usage.costUsd summed over the runs (vmUsd is included in costUsd)",
    checkedAt: null,
    verify: false,
    notes: null,
  });

  const target = projectN && projectN > n ? projectN : null;
  if (target && n) {
    rows.push({
      id: "camelrun-projected",
      label: `camelRun + ${summary.model}, projected to ${target}`,
      basis: "COMPUTED",
      projected: true,
      n: target,
      totalUsd: r8(summary.cost.perAgentUsd * target),
      perAgentUsd: summary.cost.perAgentUsd,
      wallMs: null,
      components: {},
      source: `measured $/agent at N=${n} x ${target}`,
      checkedAt: null,
      verify: false,
      notes: `Projected, not measured: linear in N. Wall time at ${target} is not projected (it depends on ramp, quotas and cold boots).`,
    });
  }

  const priceAt = (count) => {
    for (const [id, e] of Object.entries(pricing.entries)) {
      const tokensUsd = tokenCostUsd(per, e.tokens);
      let perAgentUsd = tokensUsd;
      const components = { tokensUsdPerAgent: tokensUsd };
      let wallFloor = null;
      const notes = [e.notes].filter(Boolean);
      if (e.kind === "managed-agents") {
        const runtime = r8((perAgentRunningSec / 3600) * e.runtimeUsdPerSessionHour);
        components.runtimeUsdPerAgent = runtime;
        perAgentUsd = r8(tokensUsd + runtime);
        notes.push("Session running time taken as camelRun's measured agent running time (usage.agentMs).");
      } else if (e.kind === "sandbox-plus-tokens") {
        const sandbox = r8(perAgentRunningSec * sandboxUsdPerSecond(e.sandbox));
        components.sandboxUsdPerAgent = sandbox;
        perAgentUsd = r8(tokensUsd + sandbox);
        const cap = e.plan.maxConcurrentSandboxes;
        wallFloor = wallFloorMs({ n: count, maxConcurrent: cap, createsPerSecond: e.limits.sandboxCreatesPerSecond, medianRunMs });
        components.planUsdPerMonth = e.plan.usdPerMonth;
        notes.push(`Sandbox lifetime taken as the measured agent running time. Plan fee ($${e.plan.usdPerMonth}/month) not included in the per-run figure. Wall time is a floor: ${count} creates at ${e.limits.sandboxCreatesPerSecond}/s and ceil(${count}/${cap}) waves of the measured median run (${Math.round(medianRunMs)} ms).`);
      }
      rows.push({
        id: count === n ? id : `${id}-at-${count}`,
        label: count === n ? e.label : `${e.label}, at ${count}`,
        basis: "COMPUTED",
        projected: count !== n,
        n: count,
        totalUsd: r8(perAgentUsd * count),
        perAgentUsd,
        wallMs: null,
        wallFloorMs: wallFloor,
        components,
        source: e.source,
        checkedAt: e.checkedAt,
        verify: Boolean(e.verify || e.limits?.sandboxCreatesPerSecondVerify),
        notes: notes.join(" "),
      });
    }
  };
  if (n) priceAt(n);
  if (target && n) priceAt(target);

  return {
    measuredN: n,
    projectN: target,
    caveats: [
      "Token counts are DeepSeek's for this task; Claude may take more or fewer turns and tokens, and tokenizers differ.",
      "Model quality is not equal; compare success rates, not only dollars.",
      "Claude Haiku 5.5 is close to DeepSeek in token price: the difference there is quality per dollar and wall time.",
    ],
    rows,
  };
}

function fmtUsd(x) {
  return x === null || x === undefined ? "-" : `$${Number(x).toFixed(x < 1 ? 6 : 2)}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  if (!file) {
    console.error("usage: node comparison.mjs <results.json> [--n 1000] [--pricing pricing.json]");
    process.exit(2);
  }
  const results = JSON.parse(readFileSync(file, "utf8"));
  const cmp = computeComparison(results.summary, loadPricing(opt("pricing")), { projectN: Number(opt("n") ?? 0) || undefined });
  for (const r of cmp.rows) {
    console.log(
      `${r.basis.padEnd(8)} ${r.projected ? "projected " : ""}${r.label}: N=${r.n} total ${fmtUsd(r.totalUsd)} (${fmtUsd(r.perAgentUsd)}/agent)` +
        (r.wallMs ? ` wall ${(r.wallMs / 1000).toFixed(1)} s` : "") +
        (r.wallFloorMs ? ` wall >= ${(r.wallFloorMs / 1000).toFixed(1)} s` : "") +
        (r.verify ? " [verify]" : ""),
    );
  }
  for (const c of cmp.caveats) console.log(`note: ${c}`);
}
