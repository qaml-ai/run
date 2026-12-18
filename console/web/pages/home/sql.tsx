import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ErrorAlert } from "@/components/common";
import { PreviewBreadcrumb } from "@/components/obs/placeholder";
import { PageHeader } from "@/components/page-header";
import { ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { sql } from "@/lib/client/analytics";
import { SQL_MAX_LIMIT } from "@/lib/client/sql-limits";
import type { SqlResult } from "@/lib/client/types";
import { formatCount } from "@/lib/time-words";
import { cn } from "@/lib/utils";

const EXAMPLE = "SELECT * FROM runs ORDER BY ts DESC LIMIT 10";
const DEFAULT_LIMIT = 100;

type Row = Record<string, unknown>;

/** Short values stay on one line; long text and JSON wrap inside the cell. */
const wraps = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value) ?? "").length > 40;

function cell(value: unknown) {
  if (value == null) return <EmptyCell label="NULL" />;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** A read-only SQL console over the account's own runs, calls, errors, admission events, outcomes and events. */
export function SqlPage() {
  const [result, setResult] = useState<SqlResult<Row>>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  function clear() {
    setResult(undefined);
    setError(undefined);
  }

  async function run(data: FormData) {
    clear();
    setBusy(true);
    const limit = Number(data.get("limit")) || DEFAULT_LIMIT;
    try {
      setResult(await sql<Row>(String(data.get("sql") ?? ""), limit));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy) void run(new FormData(event.currentTarget));
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) form.current?.requestSubmit();
  };

  const cut = result && (result.cut || result.truncated || result.coverage.truncated);
  return (
    <>
      <PageHeader
        breadcrumb={<PreviewBreadcrumb to="" label="Home" />}
        title="Query with SQL"
        description="Read your runs, calls, errors, admission events, outcomes and events. Set the date range in the query."
      />
      <form ref={form} onSubmit={submit} className="grid gap-4">
        <fieldset className="grid min-w-0 gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="sql-query">SQL query</Label>
            <Textarea id="sql-query" name="sql" required spellCheck={false} readOnly={busy} aria-busy={busy} onKeyDown={onKeyDown}
              className="min-h-24 font-mono text-xs/5 md:text-xs/5" defaultValue={EXAMPLE} />
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="sql-limit" optional>Row limit</Label>
              <Input id="sql-limit" name="limit" type="number" min={1} max={SQL_MAX_LIMIT} placeholder={String(DEFAULT_LIMIT)} className="w-32" />
            </div>
            <Button type="submit" disabled={busy}>{busy ? "Running…" : "Run query"}</Button>
            <span className="text-muted-foreground hidden pb-1.5 text-[13px]/5 sm:inline">or press {/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"} Enter</span>
          </div>
        </fieldset>
      </form>
      <div className="mt-8 min-w-0">
        <ErrorAlert title="The query failed" error={error} />
        {result && (
          <section aria-label="Results" className="grid gap-3">
            <p role="status" className="text-muted-foreground text-[13px]/5">
              {cut ? `The first ${formatCount(result.rows.length)} rows. There are more: select fewer columns, or page with OFFSET.`
                : `${formatCount(result.rows.length)} ${result.rows.length === 1 ? "row" : "rows"}`}
              {result.coverage.note && " · " + result.coverage.note}
            </p>
            {result.columns.length > 0 && (
              <TableFrame>
                <Table aria-label="Query results">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      {result.columns.map(({ name }) => <TableHead key={name} className="font-mono text-xs/5 normal-case">{name}</TableHead>)}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.rows.map((row, i) => (
                      <TableRow key={i}>
                        {result.columns.map(({ name }) => (
                          <TableCell key={name} numeric={typeof row[name] === "number"}
                            className={cn("font-mono text-xs/5", wraps(row[name]) && "max-w-sm break-words whitespace-pre-wrap")}>
                            {cell(row[name])}
                          </TableCell>
                        ))}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableFrame>
            )}
            <Collapsible>
              <CollapsibleTrigger className="group/coverage text-muted-foreground hover:text-foreground focus-visible:ring-ring focus-visible:ring-offset-background flex cursor-pointer items-center gap-1.5 text-[13px]/5 outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
                <ChevronRight className="size-3.5 transition-transform duration-150 group-data-panel-open/coverage:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
                Coverage
              </CollapsibleTrigger>
              <CollapsibleContent>
                <pre className="overflow-auto pt-3 font-mono text-xs/5">{JSON.stringify(result.coverage, null, 2)}</pre>
              </CollapsibleContent>
            </Collapsible>
          </section>
        )}
      </div>
    </>
  );
}
