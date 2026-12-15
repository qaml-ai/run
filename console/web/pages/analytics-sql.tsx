import { useState } from "react";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { plural } from "@/lib/format";
import { SQL_MAX_LIMIT } from "../../../v2/shared/observability";

interface SqlResult {
  columns: { name: string }[];
  rows: Record<string, unknown>[];
  cut: boolean;
  coverage: { note?: string };
}

export function AnalyticsSql() {
  const [result, setResult] = useState<SqlResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  function clear() {
    setResult(undefined);
    setError(undefined);
  }

  async function run(data: FormData) {
    clear();
    setBusy(true);
    const limit = data.get("limit");
    try {
      setResult(await api<SqlResult>("/v2/analytics/sql", {
        method: "POST", body: { sql: data.get("sql"), limit: limit ? Number(limit) : undefined },
      }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mt-8 min-w-0 space-y-4 border p-4 text-sm">
      <summary className="cursor-pointer font-medium">Analytics SQL</summary>
      <p className="text-muted-foreground">Read runs, calls, errors, admission_events, outcomes or events. Set the date range in your query.</p>
      <form onSubmit={e => { e.preventDefault(); void run(new FormData(e.currentTarget)); }} onChange={clear}>
        <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-end gap-3">
          <Label className="grid w-full">SQL query
            <Textarea name="sql" required spellCheck={false} className="font-mono" defaultValue="SELECT * FROM runs ORDER BY ts DESC LIMIT 10" />
          </Label>
          <div className="grid gap-1.5">
            <Label htmlFor="sql-limit" optional>Row limit</Label>
            <Input id="sql-limit" name="limit" type="number" min={1} max={SQL_MAX_LIMIT} placeholder="100" />
          </div>
          <Button type="submit">{busy ? "Running…" : "Run query"}</Button>
        </fieldset>
      </form>
      <ErrorAlert title="Query failed" error={error} />
      {result && <>
        <p role="status">{plural(result.rows.length, "row")}{result.cut && " · Results truncated. Select fewer columns or page with OFFSET."} {result.coverage.note}</p>
        {!!result.columns.length && <TableFrame>
          <Table aria-label="SQL results" className="font-mono text-xs">
            <TableHeader><TableRow>{result.columns.map(({ name }) => <TableHead key={name} className="normal-case">{name}</TableHead>)}</TableRow></TableHeader>
            <TableBody>{result.rows.map((row, i) => <TableRow key={i}>
              {result.columns.map(({ name }) => <TableCell key={name} className="max-w-sm break-words whitespace-pre-wrap">
                {row[name] == null ? <EmptyCell label="NULL" /> : typeof row[name] === "string" ? row[name] : JSON.stringify(row[name])}
              </TableCell>)}
            </TableRow>)}</TableBody>
          </Table>
        </TableFrame>}
        <details><summary className="cursor-pointer">Coverage</summary>
          <pre className="overflow-auto py-2 text-xs">{JSON.stringify(result.coverage, null, 2)}</pre>
        </details>
      </>}
    </details>
  );
}
