export type UsualRange = { low: number; high: number };

/** Compute from the 28 days before the selected range, per filtered agent (mock F, ROUND5 D). */
export function usualRange(values: number[], { low = 0.15, high = 0.85, minSamples = 14 } = {}): UsualRange | undefined {
  const samples = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!samples.length || samples.length < minSamples) return undefined;
  const rank = (p: number) => samples[Math.max(0, Math.ceil(p * samples.length) - 1)];
  return { low: rank(low), high: rank(high) };
}

export function isUnusual(value: number, range: UsualRange | undefined) {
  return !!range && Number.isFinite(value) && (value < range.low || value > range.high);
}

export function formatUsual(range: UsualRange, format: (value: number) => string) {
  return `usually ${format(range.low)}–${format(range.high)}`;
}
