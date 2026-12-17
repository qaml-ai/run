export type Bucket = { value: number; n: number };
type Kind = "duration" | "money";

// Each width divides both boundaries of its tier. The last tier is open-ended.
const tiers = {
  duration: [[10_000, 100], [100_000, 1000], [600_000, 10_000], [Infinity, 60_000]],
  money: [[10, 0.01], [100, 0.1], [1000, 1], [Infinity, 10]],
};

export function bucketWidth(value: number, kind: Kind) {
  return tiers[kind].find(([until]) => value < until)![1];
}

function floorTo(col: string, width: number) {
  if (width >= 1) return `CAST(${col} / ${width} AS BIGINT) * ${width}`;
  // Casting 0.29 * 100 directly can truncate to 28. Compare the nearest grid
  // point to the original value so a value just below the boundary still floors.
  const scale = 1 / width;
  const nearest = `ROUND(${col} * ${scale})`;
  return `(${nearest} - CASE WHEN ${nearest} / ${scale}.0 > ${col} THEN 1 ELSE 0 END) / ${scale}.0`;
}

function bucket(col: string, kind: Kind) {
  const cases = tiers[kind].map(([until, width]) =>
    (Number.isFinite(until) ? `WHEN ${col} < ${until} THEN ` : "ELSE ") + floorTo(col, width));
  return `CASE ${cases.join(" ")} END`;
}

export const durationBucket = (col: string) => bucket(col, "duration");
export const moneyBucket = (col: string) => bucket(col, "money");

/** Monotonic bucketing preserves the bucket containing the k-th observation. */
export function nearestRank(histogram: Bucket[], p: number): number | null {
  let rank = Math.ceil(p * histogram.reduce((sum, { n }) => sum + n, 0));
  for (const { value, n } of [...histogram].sort((a, b) => a.value - b.value)) {
    rank -= n;
    if (rank <= 0 && n > 0) return value;
  }
  return null;
}
