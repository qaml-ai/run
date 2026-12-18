import { SQL_MAX_QUERY_CHARS } from "./sql-limits";

// The SQL guard accepts single-quoted strings with doubled quotes.
export const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";

// Size batches after quoting, including any pagination appended later.
export function inQueries(start: string, values: string[], end: string, reserve = 0) {
  const room = SQL_MAX_QUERY_CHARS - start.length - end.length - reserve;
  const queries: string[] = [];
  let batch = "";
  for (const value of new Set(values)) {
    const key = literal(value);
    if (key.length > room) throw new RangeError("A single ID or issue key exceeds the SQL query limit.");
    if (batch && batch.length + key.length + 2 > room) {
      queries.push(start + batch + end);
      batch = "";
    }
    batch += (batch ? ", " : "") + key;
  }
  if (batch) queries.push(start + batch + end);
  return queries;
}
