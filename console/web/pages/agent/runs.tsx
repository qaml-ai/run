import { useEffect, useMemo, useState } from "react";
import { ChevronRight, History } from "lucide-react";
import { EmptyState, ErrorAlert } from "@/components/common";
import { PreciseMoney } from "@/components/money";
import { RelativeTime } from "@/components/relative-time";
import { Status } from "@/components/status";
import { buttonVariants } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useApi, type AgentDetail, type RunRecord, type StoredMessage } from "@/lib/api";
import { formatDuration, formatTokens, formatUsd } from "@/lib/format";
import { Link } from "@/lib/router";
import { inputText } from "@/lib/inputs";
import { runStatus } from "@/lib/status";
import { cn } from "@/lib/utils";
import { errorLabel } from "./errors";
import { firstLine, newestFirst, runDuration, transcriptsByRun, type RunTranscript } from "./run-history";

type RunList = { cursor: number; activeRunId: string | null; runs: RunRecord[] };

/**
 * Every recent run of one agent, newest first: what it was asked, what it answered, whether it failed and why, and
 * what it cost. A row opens the run in a drawer; the URL keeps `?run=` so a run can be shared.
 */
export function AgentRuns({ agent, onOpenRun }: { agent: AgentDetail; onOpenRun: (id: string) => void }) {
  const base = `/v2/agents/${encodeURIComponent(agent.id)}`;
  const running = agent.status === "running";
  const list = useApi<RunList>(`${base}/runs`, running ? 5_000 : 30_000);
  const history = useApi<{ messages: StoredMessage[] }>(`${base}/history?before=latest&limit=200`);
  const [filter, setFilter] = useState<"all" | "failed">("all");
  const runs = useMemo(() => newestFirst(list.data?.runs ?? []), [list.data]);
  const transcripts = useMemo(() => transcriptsByRun(history.data?.messages ?? []), [history.data]);
  const failed = runs.filter(run => run.status === "failed").length;
  const shown = filter === "failed" ? runs.filter(run => run.status === "failed") : runs;

  // Refresh when a new tool round arrives or the newest run changes state.
  const newest = runs[0] ? `${runs[0].id}:${runs[0].status}:${runs[0].toolCalls.length}` : "";
  const { reload: reloadHistory } = history;
  useEffect(() => {
    if (newest) void reloadHistory();
  }, [newest, reloadHistory]);

  if (list.error && !list.data) return <ErrorAlert error={list.error} />;
  if (!list.data) return <RunsSkeleton />;

  return (
    <>
      {runs.length === 0 ? (
        <EmptyState
          icon={<History />}
          title="No runs yet"
          action={<Link to={`sessions/${agent.id}`} className={buttonVariants()}>Open chat</Link>}
          docs="concepts"
          docsLabel="Runs docs"
        >
          A run is one message to the agent and everything it does to answer it. Send one from the chat or from your code.
        </EmptyState>
      ) : (
        <>
          <div className="mb-4 flex items-center justify-between gap-3">
            {failed > 0 ? (
              <ToggleGroup value={[filter]} onValueChange={value => setFilter(value[0] as "all" | "failed")} aria-label="Show">
                <ToggleGroupItem value="all">All</ToggleGroupItem>
                <ToggleGroupItem value="failed">
                  Failed
                  <span className="text-muted-foreground font-mono text-xs tabular-nums">{failed}</span>
                </ToggleGroupItem>
              </ToggleGroup>
            ) : <span />}
            <p className="text-muted-foreground text-[13px]/5 tabular-nums">
              {runs.length === 1 ? "1 recent run" : `${runs.length} recent runs`}
            </p>
          </div>
          <TableFrame>
            <Table className="max-sm:block">
              <TableHeader className="max-sm:hidden">
                <TableRow className="hover:bg-transparent">
                  <TableHead>Run</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead numeric className="hidden md:table-cell">Started</TableHead>
                  <TableHead numeric className="hidden lg:table-cell">Took</TableHead>
                  <TableHead numeric className="hidden md:table-cell">Tokens</TableHead>
                  <TableHead numeric className="max-md:hidden">Cost</TableHead>
                  <TableHead className="w-10"><span className="sr-only">Open</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="max-sm:block">
                {shown.map(run => (
                  <RunRow key={run.id} run={run} transcript={transcripts.get(run.id)} onOpen={() => onOpenRun(run.id)} />
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        </>
      )}
    </>
  );
}

function RunRow({ run, transcript, onOpen }: { run: RunRecord; transcript?: RunTranscript; onOpen: () => void }) {
  // Line one is the prompt and line two the reply, or the error when it failed. Runs older than the recent history
  // have no prompt to show: their reply (or error) is the only line.
  const prompt = firstLine(transcript?.prompt);
  const reply = firstLine(run.text || transcript?.reply);
  // A run waiting for a reply has none yet: what it asks is its second line.
  const asks = run.status === "input_required" ? run.inputs?.find(input => input.status === "pending") : undefined;
  const second = run.status === "failed"
    ? run.error?.message || errorLabel(run.error?.code)
    : run.status === "queued"
      ? run.queuePosition !== undefined ? `Queued (#${run.queuePosition})…` : "Queued…"
      : asks ? inputText(asks) : reply || (run.status === "running" ? "Working…" : "No reply");
  const tokens = (run.usage?.inputTokens ?? 0) + (run.usage?.outputTokens ?? 0);
  const took = runDuration(run);
  return (
    <TableRow
      lines={2}
      tabIndex={0}
      aria-label={`Open run: ${prompt || second}`}
      className="focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset max-sm:grid max-sm:h-auto max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-start max-sm:gap-x-3 max-sm:px-3 max-sm:py-3"
      onClick={onOpen}
      onKeyDown={event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <TableCell className="w-full max-w-0 max-sm:block max-sm:max-w-none max-sm:p-0">
        {/* Without its prompt, the reply stands alone, in regular weight, so it doesn't read as a prompt. */}
        <TableName className={cn(!prompt && "font-normal")}>{prompt || second}</TableName>
        {prompt && <TableMeta>{second}</TableMeta>}
        <TableMeta className="mt-0.5 text-xs/4 tabular-nums md:hidden">
          <RelativeTime value={run.startedAt} />
          {tokens > 0 && ` · ${formatTokens(tokens)} tokens`}
          {` · ${formatUsd(run.usage?.costUsd ?? 0)}`}
        </TableMeta>
      </TableCell>
      <TableCell className="max-sm:block max-sm:p-0 max-sm:text-right">
        {/* The badge, 2px, then the class: 38px, inside the 52px of a two-line row. */}
        <div className="flex flex-col items-start gap-0.5 max-sm:items-end">
          <Status status={runStatus(run.status)} />
          {run.status === "failed" && <span className="text-destructive text-xs/4 font-medium">{errorLabel(run.error?.code)}</span>}
        </div>
      </TableCell>
      <TableCell numeric className="text-muted-foreground hidden md:table-cell"><RelativeTime value={run.startedAt} /></TableCell>
      <TableCell numeric className="text-muted-foreground hidden lg:table-cell">{took === undefined ? <EmptyCell /> : formatDuration(took)}</TableCell>
      <TableCell numeric className="text-muted-foreground hidden font-mono text-xs md:table-cell">{tokens ? formatTokens(tokens) : <EmptyCell className="font-sans" />}</TableCell>
      <TableCell numeric className="font-mono text-xs max-md:hidden">
        <PreciseMoney usd={run.usage?.costUsd ?? 0} />
      </TableCell>
      <TableCell className="text-muted-foreground text-right max-sm:hidden">
        <ChevronRight className="ml-auto size-4" aria-hidden="true" />
      </TableCell>
    </TableRow>
  );
}

function RunsSkeleton() {
  return (
    <TableFrame aria-busy="true" aria-label="Loading runs">
      {Array.from({ length: 6 }, (_, at) => (
        <div key={at} className={cn("flex items-center gap-4 border-b px-3 py-3.5 last:border-0")}>
          <div className="grid flex-1 gap-2">
            <Skeleton className="h-3.5 w-2/3 max-w-sm" />
            <Skeleton className="h-3 w-1/2 max-w-xs" />
          </div>
          <Skeleton className="hidden h-3 w-16 md:block" />
          <Skeleton className="h-3 w-12" />
        </div>
      ))}
    </TableFrame>
  );
}
