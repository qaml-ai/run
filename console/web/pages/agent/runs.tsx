import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ChevronRight, History, Link2, Loader2, RotateCcw, X } from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import { CodeBlock, CopyButton, EmptyState, ErrorAlert } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { Status, Tag } from "@/components/status";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, useApi, type AgentDetail, type RunRecord, type StoredMessage } from "@/lib/api";
import { formatDateTime, formatDuration, formatTokens, formatUsd, formatUsdPrecise } from "@/lib/format";
import { Link, navigate, useSearch } from "@/lib/router";
import { runStatus } from "@/lib/status";
import { cn } from "@/lib/utils";
import { errorLabel } from "./errors";
import { firstLine, newestFirst, runDuration, transcriptsByRun, type RunToolCall, type RunTranscript } from "./run-history";

type RunList = { cursor: number; activeRunId: string | null; runs: RunRecord[] };


/**
 * Every recent run of one agent, newest first: what it was asked, what it answered, whether it failed and why, and
 * what it cost. A row opens the run in a sheet; the URL keeps `?run=` so a run can be shared.
 */
export function AgentRuns({ agent }: { agent: AgentDetail }) {
  const base = `/v2/agents/${encodeURIComponent(agent.id)}`;
  const running = agent.status === "running";
  const list = useApi<RunList>(`${base}/runs`, running ? 5_000 : 30_000);
  // One read of the recent conversation gives each run its prompt and tool calls (a run record has neither).
  const history = useApi<{ messages: StoredMessage[] }>(`${base}/history?before=latest&limit=200`);
  const [filter, setFilter] = useState<"all" | "failed">("all");
  const openId = new URLSearchParams(useSearch()).get("run") ?? undefined;

  const runs = useMemo(() => newestFirst(list.data?.runs ?? []), [list.data]);
  const transcripts = useMemo(() => transcriptsByRun(history.data?.messages ?? []), [history.data]);
  const failed = runs.filter(run => run.status === "failed").length;
  const shown = filter === "failed" ? runs.filter(run => run.status === "failed") : runs;

  // A run that finishes adds to the history: read it again when the newest run changes state.
  const newest = runs[0] ? `${runs[0].id}:${runs[0].status}` : "";
  const { reload: reloadHistory } = history;
  useEffect(() => {
    if (newest) void reloadHistory();
  }, [newest, reloadHistory]);

  const open = (runId?: string) => navigate(`agents/${agent.id}/runs${runId ? `?run=${encodeURIComponent(runId)}` : ""}`, { replace: true });

  if (list.error && !list.data) return <ErrorAlert error={list.error} />;
  if (!list.data) return <RunsSkeleton />;

  return (
    <>
      {runs.length === 0 ? (
        <EmptyState
          icon={<History />}
          title="No runs yet"
          action={<Link to={`agents/${agent.id}`} className={buttonVariants()}>Open chat</Link>}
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
                  <RunRow key={run.id} run={run} transcript={transcripts.get(run.id)} onOpen={() => open(run.id)} />
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        </>
      )}
      <RunSheet
        agent={agent}
        runId={openId}
        listed={runs.find(run => run.id === openId)}
        transcript={openId ? transcripts.get(openId) : undefined}
        onClose={() => open()}
      />
    </>
  );
}

function RunRow({ run, transcript, onOpen }: { run: RunRecord; transcript?: RunTranscript; onOpen: () => void }) {
  // Line one is the prompt and line two the reply, or the error when it failed. Runs older than the recent history
  // have no prompt to show: their reply (or error) is the only line.
  const prompt = firstLine(transcript?.prompt);
  const reply = firstLine(run.text || transcript?.reply);
  const second = run.status === "failed" ? run.error?.message || errorLabel(run.error?.code) : reply || (run.status === "running" || run.status === "queued" ? "Working…" : "No reply");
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
        <Money value={run.usage?.costUsd ?? 0} />
      </TableCell>
      <TableCell className="text-muted-foreground text-right max-sm:hidden">
        <ChevronRight className="ml-auto size-4" aria-hidden="true" />
      </TableCell>
    </TableRow>
  );
}

/** Two decimals, with the exact figure in a tooltip when rounding hides it. */
function Money({ value }: { value: number }) {
  const short = formatUsd(value);
  const exact = formatUsdPrecise(value);
  if (short === exact) return <>{short}</>;
  return (
    <Tooltip>
      <TooltipTrigger delay={300} render={<span />} className="cursor-default">{short}</TooltipTrigger>
      <TooltipContent side="top">{exact}</TooltipContent>
    </Tooltip>
  );
}

/**
 * One run, in full: the error first when it failed, then the prompt, the reply as the chat renders it, each tool call
 * (open one to see what went in and came out), files it changed, and the numbers. A failed run can be run again.
 */
function RunSheet({ agent, runId, listed, transcript, onClose }: {
  agent: AgentDetail;
  runId?: string;
  listed?: RunRecord;
  transcript?: RunTranscript;
  onClose: () => void;
}) {
  const agentId = agent.id;
  // A shared link can name a run older than the recent list: read that one by its id.
  const [fetched, setFetched] = useState<RunRecord>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    setFetched(undefined);
    setError(undefined);
    if (!runId || listed) return;
    let cancelled = false;
    api<RunRecord>(`/v2/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`)
      .then(run => { if (!cancelled) setFetched(run); })
      .catch(caught => { if (!cancelled) setError((caught as Error).message); });
    return () => { cancelled = true; };
  }, [agentId, runId, listed]);
  const run = listed ?? fetched;

  return (
    <Sheet open={!!runId} onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent className="sm:max-w-[560px]">
        {run ? <RunDetail agent={agent} run={run} transcript={transcript} /> : (
          <>
            <SheetHeader>
              <SheetTitle>Run</SheetTitle>
              <SheetDescription className="font-mono">{runId}</SheetDescription>
            </SheetHeader>
            <SheetBody>
              {error ? <ErrorAlert error={error} title="This run couldn't be loaded" className="mb-0" /> : <Skeleton className="h-40 w-full" />}
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function RunDetail({ agent, run, transcript }: { agent: AgentDetail; run: RunRecord; transcript?: RunTranscript }) {
  const status = runStatus(run.status);
  const took = runDuration(run);
  const failed = run.status === "failed";
  const live = run.status === "running" || run.status === "queued" || run.status === "input_required";
  const reply = run.text || transcript?.reply;
  const tools: RunToolCall[] = transcript?.toolCalls.length
    ? transcript.toolCalls
    : run.toolCalls.map(call => ({ id: call.id, name: call.name, failed: !call.ok }));
  const usage = run.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 };

  return (
    <>
      <SheetHeader>
        <div className="flex items-center gap-2.5">
          <SheetTitle>Run</SheetTitle>
          <Status status={status} />
          <CopyLink />
        </div>
        <SheetDescription>
          {formatDateTime(run.startedAt)}
          {took !== undefined ? ` · took ${formatDuration(took)}` : run.status === "running" ? " · still running" : ""}
        </SheetDescription>
      </SheetHeader>
      <SheetBody className="gap-7">
        {run.status === "failed" && (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>{errorLabel(run.error?.code)}</AlertTitle>
            <AlertDescription className="break-words">{run.error?.message || "The run failed without a message."}</AlertDescription>
          </Alert>
        )}

        {/* A failed run shows only what it has: the footer says why a prompt it doesn't know can't be sent again. */}
        {(transcript?.prompt || transcript?.files.length || !failed) && (
          <Part label="Prompt">
            {transcript?.prompt ? (
              <div className="bg-card border px-3.5 py-3 text-sm/5 break-words whitespace-pre-wrap">{transcript.prompt}</div>
            ) : !transcript?.files.length && (
              <p className="text-muted-foreground text-[13px]/5">Not in the agent's recent history.</p>
            )}
            {transcript && transcript.files.length > 0 && (
              <div className={cn("flex flex-wrap gap-1.5", transcript.prompt && "mt-2")}>{transcript.files.map(path => <Tag key={path}>{path}</Tag>)}</div>
            )}
          </Part>
        )}

        {(reply || !failed) && (
          <Part label="Reply">
            {reply ? (
              <AgentMarkdown text={reply} />
            ) : (
              <p className="text-muted-foreground text-[13px]/5">{live ? "No reply yet." : "No reply."}</p>
            )}
          </Part>
        )}

        {tools.length > 0 && (
          <Part label={`Tool calls · ${tools.length}`}>
            <div className="divide-y border">
              {tools.map(tool => <ToolCallRow key={tool.id} tool={tool} />)}
            </div>
          </Part>
        )}

        {run.filesChanged.length > 0 && (
          <Part label="Files changed">
            <div className="flex flex-wrap gap-1.5">{run.filesChanged.map(path => <Tag key={path}>{path}</Tag>)}</div>
          </Part>
        )}

        <Part label="Details">
          <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]/5">
            <dt className="text-muted-foreground self-center">Run ID</dt>
            <dd className="flex min-w-0 items-center gap-1 font-mono text-xs">
              <span className="truncate">{run.id}</span>
              <CopyButton value={run.id} label="Copy run ID" />
            </dd>
            <dt className="text-muted-foreground">Started</dt>
            <dd>{formatDateTime(run.startedAt)}</dd>
            {run.endedAt && (
              <>
                <dt className="text-muted-foreground">Finished</dt>
                <dd>{formatDateTime(run.endedAt)}{took !== undefined && <span className="text-muted-foreground"> · {formatDuration(took)}</span>}</dd>
              </>
            )}
            <dt className="text-muted-foreground">Tokens</dt>
            <dd className="font-mono text-xs/5 tabular-nums">
              {usage.inputTokens || usage.outputTokens ? `${formatTokens(usage.inputTokens)} in · ${formatTokens(usage.outputTokens)} out` : <EmptyCell className="font-sans" />}
            </dd>
            <dt className="text-muted-foreground">Cost</dt>
            <dd className="font-mono text-xs/5 tabular-nums">{formatUsdPrecise(usage.costUsd)}</dd>
            {usage.vmMs > 0 && (
              <>
                <dt className="text-muted-foreground">Running time</dt>
                <dd className="tabular-nums">{formatDuration(usage.vmMs)}</dd>
              </>
            )}
            {run.actor && (
              <>
                <dt className="text-muted-foreground">Started by</dt>
                {run.actor === "schedule"
                  ? <dd>Schedule</dd>
                  : <dd className="font-mono text-xs/5 break-all">{run.actor}</dd>}
              </>
            )}
          </dl>
        </Part>
      </SheetBody>
      {failed && <RunAgain agent={agent} transcript={transcript} />}
    </>
  );
}

/**
 * A failed run's way forward: send its prompt to the agent again, as a new message in its conversation (queued behind
 * a run in progress), then open Chat, where the reply shows. The footer says so before the click. A prompt the recent
 * history doesn't hold can't be sent, and an agent waiting on a person would have that question cancelled by a new
 * message: both say why instead of offering it.
 */
function RunAgain({ agent, transcript }: { agent: AgentDetail; transcript?: RunTranscript }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const prompt = transcript?.prompt;
  const attachments = transcript?.attachments ?? [];
  const asks = agent.lastRun?.status === "input_required" ? agent.lastRun.inputs?.filter(input => input.status === "pending") ?? [] : [];
  const waiting = agent.lastRun?.status === "input_required";
  const waitsOn = asks.length > 0 && asks.every(input => input.kind === "question") ? "answer" : "approval";
  const chat = <Link to={`agents/${agent.id}`} className="text-foreground font-medium underline underline-offset-4">Chat</Link>;

  async function send() {
    if (!prompt || sending || waiting) return;
    setSending(true);
    setError(undefined);
    try {
      await api<RunRecord>(`/v2/agents/${encodeURIComponent(agent.id)}/runs`, {
        method: "POST",
        body: { prompt, whileRunning: "queue", wait: false, ...(attachments.length ? { files: attachments } : {}) },
      });
      navigate(`agents/${agent.id}`);
    } catch (caught) {
      setError((caught as Error).message);
      setSending(false);
    }
  }

  if (!prompt) {
    return (
      <SheetFooter>
        <p className="text-muted-foreground text-[13px]/5">
          This run's prompt is no longer among the conversation's recent messages, so it can't be sent again from here.
        </p>
      </SheetFooter>
    );
  }

  const files = attachments.length === 1 ? "its file" : `its ${attachments.length} files`;
  return (
    <SheetFooter className="max-sm:flex-col sm:items-center sm:gap-4">
      <div id="run-again-about" className="grid min-w-0 flex-1 gap-1 text-[13px]/5">
        {waiting ? (
          <p className="text-muted-foreground">
            {agent.key} is waiting for your {waitsOn} in {chat}. Answer it first: a new message would cancel it.
          </p>
        ) : (
          <p className="text-muted-foreground">
            Sends the prompt above{attachments.length ? `, with ${files},` : ""} to {agent.key} again, as a new message in its
            conversation{agent.status === "running" ? "; it starts when the current run ends" : ""}. Chat opens to show the reply.
          </p>
        )}
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </div>
      <Button className="shrink-0" aria-describedby="run-again-about" disabled={sending || waiting} onClick={() => void send()}>
        {sending ? <Loader2 className="animate-spin" data-icon="inline-start" /> : <RotateCcw data-icon="inline-start" />}
        Run again
      </Button>
    </SheetFooter>
  );
}

/** Copies this page's address, which opens this same run for whoever follows it. */
function CopyLink() {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      className="ml-auto"
      onClick={async () => {
        await navigator.clipboard.writeText(location.href);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check data-icon="inline-start" /> : <Link2 data-icon="inline-start" />}
      {copied ? "Copied" : "Copy link"}
    </Button>
  );
}

/** A section of the run sheet under a quiet label (Figtree 12/500, muted). */
function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="grid gap-2">
      <h3 className="text-muted-foreground text-xs/4 font-medium">{label}</h3>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** A tool call: its name and whether it worked; open it for the arguments and the result. */
function ToolCallRow({ tool }: { tool: RunToolCall }) {
  const mark = tool.failed
    ? <X className="text-destructive size-3.5 shrink-0" aria-label="Failed" />
    : <Check className="text-muted-foreground size-3.5 shrink-0" aria-label="Worked" />;
  if (!tool.args && tool.result === undefined) {
    return (
      <div className="flex h-9 items-center gap-2 px-3">
        {mark}
        <span className="font-mono text-[13px]">{tool.name}</span>
      </div>
    );
  }
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/tool hover:bg-muted/60 focus-visible:ring-ring flex h-9 w-full cursor-pointer items-center gap-2 px-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
        {mark}
        <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{tool.name}</span>
        <ChevronRight className="text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/tool:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-2 border-t p-3">
          {tool.args && <CodeBlock code={tool.args} language="Arguments" maxHeight={200} />}
          {tool.result !== undefined && <CodeBlock code={tool.result || "(empty)"} language={tool.failed ? "Error" : "Result"} maxHeight={200} />}
        </div>
      </CollapsibleContent>
    </Collapsible>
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
