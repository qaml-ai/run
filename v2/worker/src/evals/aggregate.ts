/** Summarize eval trials and compare variants or runs without reading stored state. */

import { apiError } from "../lib/error-codes.ts";
import type { CaseResult, EvalComparison, VariantSummary } from "./types.ts";

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1]!;
}

function round(value: number, places: number): number {
  return Number(value.toFixed(places));
}

function gradedStats(results: CaseResult[]) {
  let passed = 0;
  let failed = 0;
  let score = 0;
  for (const trial of results) {
    if (trial.status === "pass") passed++;
    else if (trial.status === "fail") failed++;
    else continue;
    score += trial.score ?? 0;
  }
  const n = passed + failed;
  return { n, passed, failed, passRate: n ? passed / n : null, meanScore: n ? score / n : null };
}

function roundMetric(value: number | null, places: number): number | null {
  return value === null ? null : round(value, places);
}

/** Summarize the supplied trials for one variant. */
export function summarizeVariant(name: string, model: string | null, planned: number, results: CaseResult[]): VariantSummary {
  const { n, passed, failed, passRate, meanScore } = gradedStats(results);
  let graderErrors = 0;
  let runErrors = 0;
  let diverged = 0;
  let skipped = 0;
  let totalCost = 0;
  let ranCost = 0;
  let judgeCost = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const durations: number[] = [];
  for (const trial of results) {
    const { status, metrics } = trial;
    if (status === "grader_error") graderErrors++;
    if (status === "run_error") runErrors++;
    if (status === "diverged") diverged++;
    if (status === "skipped") {
      skipped++;
    } else {
      ranCost += metrics.costUsd;
      if (metrics.durationMs !== null) durations.push(metrics.durationMs);
    }
    totalCost += metrics.costUsd;
    inputTokens += metrics.inputTokens;
    outputTokens += metrics.outputTokens;
    for (const grader of trial.graders) judgeCost += grader.costUsd ?? 0;
  }
  const ran = results.length - skipped;
  return {
    name, model, planned, n, passed, failed, graderErrors, runErrors, skipped,
    ...(diverged || results.some(r => r.source) ? { diverged } : {}),
    passRate: roundMetric(passRate, 4),
    meanScore: roundMetric(meanScore, 4),
    costUsd: { total: round(totalCost, 6), mean: ran ? round(ranCost / ran, 6) : null },
    judgeCostUsd: round(judgeCost, 6),
    inputTokens,
    outputTokens,
    latencyMs: { p50: percentile(durations, 0.5), p90: percentile(durations, 0.9) },
  };
}

function delta(other: number | null, baseline: number | null, places?: number): number | null {
  if (other === null || baseline === null) return null;
  const difference = other - baseline;
  return places === undefined ? difference : round(difference, places);
}

export function compareVariants(summaries: VariantSummary[], results: CaseResult[]): EvalComparison | null {
  if (summaries.length < 2) return null;
  const [baseline, ...others] = summaries;
  const comparison: EvalComparison = {
    baseline: baseline.name,
    deltas: others.map((other) => ({
      variant: other.name,
      baseline: baseline.name,
      passRate: delta(other.passRate, baseline.passRate, 4),
      meanScore: delta(other.meanScore, baseline.meanScore, 4),
      costUsdMean: delta(other.costUsd.mean, baseline.costUsd.mean, 6),
      latencyP50Ms: delta(other.latencyMs.p50, baseline.latencyMs.p50),
      latencyP90Ms: delta(other.latencyMs.p90, baseline.latencyMs.p90),
    })),
    disagreements: [],
    ungradedCases: [],
  };

  const names = new Set(summaries.map((s) => s.name));
  const cases = new Map<string, Map<string, CaseResult[]>>();
  for (const result of results) {
    if (!names.has(result.variant)) continue;
    let variants = cases.get(result.caseId);
    if (!variants) cases.set(result.caseId, variants = new Map());
    let trials = variants.get(result.variant);
    if (!trials) variants.set(result.variant, trials = []);
    trials.push(result);
  }
  for (const caseId of [...cases.keys()].sort()) {
    const variants = cases.get(caseId)!;
    const stats = summaries.map(({ name }) => {
      const trials = variants.get(name) ?? [];
      return { name, ...gradedStats(trials), statuses: trials.map((trial) => trial.status) };
    });
    if (stats.some((s) => s.passRate === null)) {
      comparison.ungradedCases.push(caseId);
    } else if (stats.some((s) => s.passRate !== stats[0]!.passRate)) {
      comparison.disagreements.push({
        caseId,
        variants: Object.fromEntries(stats.map(({ name, passRate, meanScore, statuses }) => [name, {
          passRate: roundMetric(passRate, 4),
          meanScore: roundMetric(meanScore, 4),
          statuses,
        }])),
      });
    }
  }
  return comparison;
}

interface ComparableRun {
  id: string;
  summary: VariantSummary[];
  results: CaseResult[];
}

function selectVariant(run: ComparableRun, variant?: string): { summary: VariantSummary; results: CaseResult[] } {
  const selected = variant === undefined ? run.summary[0] : run.summary.find((s) => s.name === variant);
  if (!selected) {
    const message = variant === undefined ? "has no variants" : `has no variant "${variant}"`;
    throw apiError("invalid_request", `Run "${run.id}" ${message}`);
  }
  const name = `${run.id}:${selected.name}`;
  return {
    summary: { ...selected, name },
    results: run.results.filter((r) => r.variant === selected.name).map((r) => ({ ...r, variant: name })),
  };
}

export function compareRuns(
  a: ComparableRun,
  b: ComparableRun,
  opts?: { variantA?: string; variantB?: string },
): EvalComparison {
  const left = selectVariant(a, opts?.variantA);
  const right = selectVariant(b, opts?.variantB);
  return compareVariants([left.summary, right.summary], [...left.results, ...right.results])!;
}
