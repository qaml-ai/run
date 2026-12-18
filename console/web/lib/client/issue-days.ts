import type { IssueGroupsQuery } from "./types";

const instant = (ms: number) => "'" + new Date(ms).toISOString() + "'";
const dayMs = 86_400_000;

// A pair of timestamps per count exceeds the SQL guard at 90 days. Compute a
// bucket index once instead. Within a UTC month it's the UTC day of month plus
// an offset, which changes at local midnight. Adjacent UTC dates usually have
// the same rule. Keep separate rules across month boundaries and DST changes.
function dayIndex({ buckets, until }: IssueGroupsQuery) {
  const rules: { start: number; offset: string }[] = [];
  let i = 0;
  for (let start = Math.floor(buckets[0] / dayMs) * dayMs; start < until; start += dayMs) {
    const date = new Date(start).getUTCDate();
    const changes: string[] = [];
    // A UTC date can contain zero, one or two local midnights.
    while (i < buckets.length && buckets[i] < start + dayMs) {
      const clock = new Date(buckets[i]).toISOString().slice(11, 16);
      if (clock !== "00:00") changes.push(`WHEN SUBSTR(CAST(ts AS VARCHAR), 12, 5) < '${clock}' THEN ${i - 1 - date}`);
      i++;
    }
    const offset = changes.length ? `CASE ${changes.join(" ")} ELSE ${i - 1 - date} END` : String(i - 1 - date);
    if (rules.at(-1)?.offset !== offset) rules.push({ start, offset });
  }
  // Rows before the first bucket still contribute to first_seen, but have no daily count.
  const offsets = rules.reverse().map(({ start, offset }) => `WHEN ts >= ${instant(start)} THEN ${offset}`);
  return `CAST(SUBSTR(CAST(ts AS VARCHAR), 9, 2) AS INTEGER) + CASE ${offsets.join(" ")} END`;
}

export function issueDays(q: IssueGroupsQuery, source: string, queue: boolean) {
  const long = q.buckets.length > 30;
  const fields = q.buckets.map((start, i) => {
    const ts = queue ? "a.ts" : "ts";
    const day = long ? `idx = ${i}` : `${ts} >= ${instant(start)} AND ${ts} < ${instant(q.buckets[i + 1] ?? q.until)}`;
    if (queue) return `, COUNT(CASE WHEN ${day} THEN 1 END) AS d${i}`;
    return `, COUNT(DISTINCT CASE WHEN ${day} THEN ${long ? "rid" : "NULLIF(run_id, '')"} END) AS d${i}`;
  }).join("");
  if (!long) return { fields, source };
  const select = queue ? "a.ts, a.user_id" :
    "ts, issue_key, layer, category, tool_name, run_id, NULLIF(run_id, '') AS rid, run_status, user_id, error_summary, model";
  return { fields, source: `FROM (SELECT ${select}, ${dayIndex(q)} AS idx ${source}) AS a` };
}
